import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

import { config } from './config.js';
import { UserStateRepository } from './domain/index.js';
import { GameHub } from './game/index.js';
import { logger } from './logger.js';
import { HttpResponder, SocketRegistry, StaticFileServer, VkOAuthClient } from './net/index.js';
import { ClientMessages, MessageParser, ServerMessages } from './protocol.js';
import { Service } from './core/index.js';

/**
 * Сервер мини-приложения — композиционный корень приложения.
 *
 * Один процесс, который:
 *  1. отдаёт HTTP: `/health` и статику собранного мини-приложения;
 *  2. принимает WebSocket-соединения и маршрутизирует сообщения протокола;
 *  3. хранит состояние пользователей (`UserStateRepository`);
 *  4. делегирует игровые сообщения `GameHub` и отправляет его события в сокеты.
 *
 * Все зависимости — сервисы-одиночки и вспомогательные классы; сам сервер
 * только собирает их и связывает слои друг с другом.
 */
export class AppServer {
  #parser = MessageParser.getInstance();
  #users = UserStateRepository.getInstance();
  #sockets = SocketRegistry.getInstance();
  #game = GameHub.getInstance();
  #staticFiles;
  #vkOAuth = new VkOAuthClient(config.vkAuth ?? {});

  constructor() {
    this.httpServer = createServer((req, res) => this.#handleHttp(req, res));
    this.wss = new WebSocketServer({ server: this.httpServer, path: config.wsPath });
    this.#staticFiles = new StaticFileServer({ rootDir: config.staticDir });

    // Игровой хаб публикует события — транспорт отправляет их в сокеты.
    this.#bindGameEvents();

    this.wss.on('connection', (socket) => this.#handleConnection(socket));
    this.wss.on('error', (error) => logger.error('Ошибка WebSocket-сервера:', error.message));
  }

  /** Поднимает сервер: загружает состояние и начинает слушать порт. */
  async start() {
    await this.#users.load();

    // Запускаем проверку на застарелые сессии
    this.#game.registry?.startStaleCheck();

    this.httpServer.listen(config.port, config.host, () => {
      logger.info(`Сервер запущен: http://${config.host}:${config.port} (ws: ${config.wsPath})`);
      logger.info(
        this.#staticFiles.isEnabled
          ? `Статика мини-приложения: ${config.staticDir}`
          : 'Статика не настроена — задайте STATIC_DIR, чтобы раздавать мини-приложение',
      );
      logger.info(`Хранилище состояния: ${config.dataFile}`);
      logger.info(
        this.#vkOAuth.isEnabled
          ? `Авторизация VK ID включена (client_id: ${config.vkAuth.clientId})`
          : 'Авторизация VK ID выключена — задайте VK_CLIENT_ID и VK_CLIENT_SECRET в server/.env',
      );
      logger.info('Установлена защита от вечных циклов и утечек памяти');
    });

    // Регистрируем обработчики graceful shutdown
    this.#registerShutdownHandlers();
  }

  /** Регистрирует обработчики сигналов для корректного завершения. */
  #registerShutdownHandlers() {
    const shutdown = this.#createShutdownHandler();

    this.#registerGracefulSignals(shutdown);
    this.#registerErrorHandlers(shutdown);
  }

  /** Создаёт функцию graceful shutdown. */
  #createShutdownHandler() {
    return async (signal) => {
      logger.info(`Получен сигнал ${signal} — начинаю graceful shutdown...`);

      try {
        await this.#performShutdown();
        process.exit(0);
      } catch (error) {
        logger.error('[shutdown] ошибка при завершении:', error);
        process.exit(1);
      }
    };
  }

  /** Выполняет шаги graceful shutdown. */
  async #performShutdown() {
    this.#game.registry?.pauseUser('*');
    logger.info('[shutdown] опрос всех сессий остановлен');

    this.wss.close(() => {
      logger.info('[shutdown] WebSocket закрыт');
    });

    this.httpServer.close(() => {
      logger.info('[shutdown] HTTP сервер закрыт');
    });

    await this.#users.save();
    logger.info('[shutdown] состояние сохранено на диск');

    setTimeout(() => {
      logger.info('[shutdown] принудительный exit');
      process.exit(0);
    }, 5000);
  }

  /** Регистрирует обработчики SIGINT / SIGTERM. */
  #registerGracefulSignals(shutdown) {
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  }

  /** Регистрирует обработчики uncaughtException / unhandledRejection. */
  #registerErrorHandlers(shutdown) {
    process.on('uncaughtException', (error) => {
      logger.error('[uncaughtException] необрабатываемое исключение:', error);
      shutdown('uncaughtException');
    });

    process.on('unhandledRejection', (reason) => {
      logger.error('[unhandledRejection] необрабатываемое отклонение:', reason);
    });
  }

  // ------------------------------------------------------------------
  // HTTP
  // ------------------------------------------------------------------

  /** Обрабатывает HTTP-запрос: `/health`, `/auth/vk/*` или статика. */
  #handleHttp(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/health') {
      const registry = this.#game.registry;
      HttpResponder.json(res, 200, {
        status: 'ok',
        users: this.#users.count(),
        sessions: registry?.sessionCount ?? 0,
        uptimeSec: Math.round(process.uptime()),
        memory: process.memoryUsage().heapUsed / 1024 / 1024,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (url.pathname.startsWith('/auth/vk/')) {
      void this.#handleAuthHttp(req, res, url);
      return;
    }

    if (this.#staticFiles.serve(url.pathname, res)) {
      return;
    }

    HttpResponder.json(res, 404, { error: 'Not found' });
  }

  // ------------------------------------------------------------------
  // Авторизация VK ID (OAuth 2.1 + PKCE)
  // ------------------------------------------------------------------

  /**
   * Маршруты авторизации VK ID.
   *
   *  - `GET  /auth/vk/config`  — публичный конфиг (включена ли авторизация,
   *    client_id; секрет никогда не отдаётся);
   *  - `POST /auth/vk/profile` — проверка access_token пользователя через
   *    `users.get` (выполняется на сервере, CORS не мешает);
   *  - `POST /auth/vk/token`   — обмен кода подтверждения на access_token
   *    + профиль пользователя (секрет используется только на сервере).
   */
  async #handleAuthHttp(req, res, url) {
    // CORS нужен для dev-разработки (vite на другом порту); в проде мини-апп
    // и API раздаются одним origin.
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    if (url.pathname === '/auth/vk/config' && req.method === 'GET') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(this.#vkOAuth.getPublicConfig()));
      return;
    }

    if (url.pathname === '/auth/vk/profile' && req.method === 'POST') {
      try {
        const payload = await AppServer.#readJsonBody(req);
        const token = typeof payload?.token === 'string' ? payload.token.trim() : '';

        if (!token) {
          res.writeHead(400, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Не указан access_token' }));
          return;
        }

        // Токен проверяется на сервере: клиент не упирается в CORS VK API.
        const profile = await this.#vkOAuth.fetchProfile(token);

        res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ profile }));
      } catch (error) {
        logger.warn(`[auth] проверка токена не удалась — ${error.message}`);
        res.writeHead(502, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.message }));
      }
      return;
    }

    if (url.pathname === '/auth/vk/token' && req.method === 'POST') {
      try {
        const payload = await AppServer.#readJsonBody(req);
        const { code, codeVerifier, deviceId, redirectUri, state } = payload;

        if (![code, codeVerifier, deviceId, redirectUri].every((value) => typeof value === 'string' && value)) {
          res.writeHead(400, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Некорректные данные запроса' }));
          return;
        }

        const result = await this.#vkOAuth.exchangeCode({
          code,
          codeVerifier,
          deviceId,
          redirectUri,
          state: typeof state === 'string' ? state : '',
        });

        logger.info(`[auth] VK ID: код обменян, пользователь ${result.userId}`);
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            accessToken: result.accessToken,
            profile: result.profile,
          }),
        );
      } catch (error) {
        logger.warn(`[auth] VK ID: ошибка обмена кода — ${error.message}`);
        res.writeHead(502, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.message }));
      }
      return;
    }

    res.writeHead(404, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  /** Читает JSON-тело запроса (лимит 32 КБ). */
  static #readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;

      req.on('data', (chunk) => {
        size += chunk.length;

        if (size > 32 * 1024) {
          reject(new Error('Слишком большой запрос'));
          req.destroy();
          return;
        }

        chunks.push(chunk);
      });

      req.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          resolve(parsed && typeof parsed === 'object' ? parsed : {});
        } catch {
          reject(new Error('Некорректный JSON'));
        }
      });

      req.on('error', reject);
    });
  }

  // ------------------------------------------------------------------
  // WebSocket
  // ------------------------------------------------------------------

  /** Подписывает транспорт на исходящие события игрового хаба. */
  #bindGameEvents() {
    this.#game.outgoing.subscribe(({ socket, userId, type, payload }) => {
      if (socket) {
        this.#sockets.sendTo(socket, type, payload);
        return;
      }

      if (userId) {
        this.#sockets.sendToUser(userId, type, payload);
      }
    });
  }

  /** Настраивает новое соединение и подписки на его события. */
  #handleConnection(socket) {
    /** Пользователь, за которым закреплено соединение (после `hello`). */
    socket.userId = null;
    socket.isAlive = true;

    socket.on('pong', () => {
      socket.isAlive = true;
    });

    socket.on('message', (raw) => this.#handleRawMessage(socket, raw));
    socket.on('close', () => this.#handleDisconnect(socket));
    socket.on('error', () => socket.terminate());
  }

  /** Разбирает сообщение сокета и передаёт его маршрутизатору. */
  #handleRawMessage(socket, raw) {
    const message = this.#parser.parse(raw.toString());

    if (!message) {
      this.#sockets.sendTo(socket, ServerMessages.ERROR, { message: 'Некорректное сообщение' });
      return;
    }

    try {
      this.#route(socket, message);
    } catch (error) {
      logger.error('Ошибка обработки сообщения:', error);
      this.#sockets.sendTo(socket, ServerMessages.ERROR, { message: 'Внутренняя ошибка сервера' });
    }
  }

  /** Маршрутизирует сообщение протокола по обработчикам. */
  #route(socket, message) {
    // Игровые сообщения (`game:*`) обрабатывает отдельный модуль.
    if (this.#game.handleMessage(socket, message)) {
      return;
    }

    const handlers = {
      [ClientMessages.HELLO]: (s, m) => this.#handleHello(s, m),
      [ClientMessages.ACCOUNTS_SYNC]: (s, m) => this.#handleAccountsSync(s, m),
      [ClientMessages.ACCOUNTS_GET]: (s) => this.#handleAccountsGet(s),
      [ClientMessages.BALANCE_UPDATE]: (s, m) => this.#handleBalanceUpdate(s, m),
      [ClientMessages.PING]: (s) => {
        this.#sockets.sendTo(s, ServerMessages.PONG, { serverTime: Date.now() });
      },
    };

    const handler = handlers[message.type];
    if (handler) {
      handler(socket, message);
      return;
    }

    this.#sockets.sendTo(socket, ServerMessages.ERROR, {
      message: `Неизвестный тип сообщения: ${message.type}`,
    });
  }

  /** Регистрирует соединение за пользователем и отправляет состояние. */
  #handleHello(socket, message) {
    const userId = String(message.payload?.userId ?? '').trim();

    if (!userId) {
      this.#sockets.sendTo(socket, ServerMessages.ERROR, { message: 'hello: требуется userId' });
      return;
    }

    socket.userId = userId;
    this.#sockets.register(userId, socket);

    logger.info(`Пользователь подключился: ${userId}`);
    this.#sockets.sendTo(socket, ServerMessages.HELLO_OK, { userId, serverTime: Date.now() });
    this.#sendAccountsState(socket, userId);
    this.#sendBalanceState(socket, userId);
  }

  /**
   * Полная синхронизация состояния аккаунтов.
   *
   * Сервер — источник истины по ревизии: увеличивает её, сохраняет на диск,
   * подтверждает отправителю и рассылает свежее состояние остальным
   * соединениям того же пользователя (например, второму устройству).
   */
  #handleAccountsSync(socket, message) {
    const { requestId } = message;
    const userId = socket.userId;

    if (!userId) {
      this.#sockets.sendTo(socket, ServerMessages.ERROR, {
        message: 'Сначала отправьте hello',
        requestId,
      });
      return;
    }

    if (!this.#parser.isValidAccountsPayload(message.payload)) {
      this.#sockets.sendTo(socket, ServerMessages.ERROR, {
        message: 'Некорректный payload accounts:sync',
        requestId,
      });
      return;
    }

    // Настройки — опциональная часть payload: невалидные просто не применяются.
    const settings = this.#parser.isValidSettingsPayload(message.payload.settings)
      ? message.payload.settings
      : undefined;

    const state = this.#users.get(userId);
    const revision = state.applyAccountsSync({
      accounts: message.payload.accounts,
      selectedId: message.payload.selectedId,
      settings,
    });

    void this.#users.save().then(
      () => {
        logger.info(
          `Состояние ${userId} сохранено (аккаунтов: ${state.accounts.length}, ревизия: ${revision})`,
        );
        this.#sockets.sendTo(socket, ServerMessages.ACCOUNTS_SAVED, {
          revision,
          savedAt: state.updatedAt,
          requestId,
        });
        this.#broadcastAccountsState(userId, socket);
      },
      (error) => {
        logger.error('Не удалось сохранить состояние:', error);
        this.#sockets.sendTo(socket, ServerMessages.ERROR, {
          message: 'Не удалось сохранить состояние',
          requestId,
        });
      },
    );
  }

  /** Отправляет текущее состояние аккаунтов и баланс пользователя. */
  #handleAccountsGet(socket) {
    if (!socket.userId) {
      this.#sockets.sendTo(socket, ServerMessages.ERROR, { message: 'Сначала отправьте hello' });
      return;
    }

    this.#sendAccountsState(socket, socket.userId);
    this.#sendBalanceState(socket, socket.userId);
  }

  /** Обновляет баланс пользователя и рассылает состояние. */
  #handleBalanceUpdate(socket, message) {
    const { requestId } = message;
    const userId = socket.userId;
    const balance = message.payload?.balance;

    if (!userId) {
      this.#sockets.sendTo(socket, ServerMessages.ERROR, {
        message: 'Сначала отправьте hello',
        requestId,
      });
      return;
    }

    if (typeof balance !== 'number' || !Number.isFinite(balance)) {
      this.#sockets.sendTo(socket, ServerMessages.ERROR, {
        message: 'Некорректный баланс',
        requestId,
      });
      return;
    }

    const state = this.#users.get(userId);
    state.setBalance(balance);

    void this.#users.save().then(
      () => {
        logger.info(`Баланс ${userId} обновлён: ${balance} (сохранено)`);
        this.#sockets.sendTo(socket, ServerMessages.BALANCE_UPDATED, {
          balance,
          updatedAt: state.balanceUpdatedAt,
          requestId,
        });

        // Остальным соединениям этого же пользователя — свежий баланс.
        this.#sockets.sendToOtherSockets(
          userId,
          socket,
          ServerMessages.BALANCE_STATE,
          state.toBalancePayload(),
        );
      },
      (error) => {
        logger.error('Не удалось сохранить баланс:', error);
        this.#sockets.sendTo(socket, ServerMessages.ERROR, {
          message: 'Не удалось сохранить баланс',
          requestId,
        });
      },
    );
  }

  // ------------------------------------------------------------------
  // Рассылка
  // ------------------------------------------------------------------

  /** Отправляет состояние аккаунтов пользователя в соединение. */
  #sendAccountsState(socket, userId) {
    this.#sockets.sendTo(
      socket,
      ServerMessages.ACCOUNTS_STATE,
      this.#users.get(userId).toClientPayload(),
    );
  }

  /** Отправляет баланс пользователя в соединение. */
  #sendBalanceState(socket, userId) {
    this.#sockets.sendTo(
      socket,
      ServerMessages.BALANCE_STATE,
      this.#users.get(userId).toBalancePayload(),
    );
  }

  /** Рассылает состояние аккаунтов остальным соединениям пользователя. */
  #broadcastAccountsState(userId, exceptSocket) {
    for (const other of this.#sockets.socketsOf(userId)) {
      if (other !== exceptSocket) {
        this.#sendAccountsState(other, userId);
      }
    }
  }

  /** Снимает соединение с пользователя и приостанавливает игровой опрос. */
  #handleDisconnect(socket) {
    const userId = socket.userId;
    if (!userId) return;

    const isLastSocket = this.#sockets.unregister(userId, socket);
    logger.info(`Пользователь отключился: ${userId}`);

    if (isLastSocket) {
      this.#game.handleUserOffline(userId);
    }
  }
}
