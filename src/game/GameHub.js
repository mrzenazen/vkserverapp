import { Observable, Service } from '../core/index.js';
import { UserStateRepository } from '../domain/index.js';
import { logger } from '../logger.js';
import { ClientMessages, MessageParser, ServerMessages } from '../protocol.js';
import { GameError, GameErrorCode } from './GameError.js';
import { GameErrorMapper } from './GameErrorMapper.js';
import { GameSessionRegistry } from './GameSessionRegistry.js';
import { botService } from './BotService.js';

/** Пауза между обновлениями снимка по умолчанию (мс). */
const DEFAULT_INTERVAL_MS = 20_000;

/** Минимальная пауза обновлений (мс) — защита от лимитов игры. */
const MIN_INTERVAL_MS = 5_000;

/** Максимальная пауза обновлений (мс). */
const MAX_INTERVAL_MS = 60_000;

/** Пауза перед записью состояния на диск при потоке покупок (мс). */
const STATE_SAVE_DEBOUNCE_MS = 1_500;

/**
 * Мост между сокетом мини-приложения и игровым API «Работники 2.0».
 *
 * Принимает сообщения `game:*`, ведёт по одной игровой сессии на аккаунт
 * каждого пользователя и публикует исходящие сообщения в поток `outgoing`.
 * Транспорт (отправка в сокеты) подписывается на этот поток, поэтому хаб
 * ничего не знает про WebSocket.
 *
 * Одиночка: `GameHub.getInstance()`.
 */
export class GameHub extends Service {
  static #instance = null;

  /** Поток исходящих сообщений: `{ socket, userId, type, payload }`. */
  outgoing = new Observable();

  #registry = GameSessionRegistry.getInstance();
  #accounts = UserStateRepository.getInstance();
  #parser = MessageParser.getInstance();

  /** Сессии, к событиям которых хаб уже подписан. */
  #bound = new WeakSet();
  /** Аккаунты, по которым отказ «лимит работников» уже записан в лог. */
  #maxWorkersReported = new Set();

  /** Таймер отложенного сохранения состояния на диск. */
  #saveTimer = null;

  /** Серверный таймер автосбора дохода (работает независимо от клиента). */
  #incomeAutoCollectTimer = null;

  /** Локальный бот (опрашивает VK API от имени токенов аккаунтов). */
  #botService = botService;

  /** Задержка удаления сообщения бота (мс) по аккаунтам. */
  #botDeleteDelays = new Map();

  /** Интервал проверки автосбора (10 минут). */
  static INCOME_AUTO_COLLECT_INTERVAL_MS = 10 * 60 * 1_000;

  /** Единственный экземпляр хаба. */
  static getInstance() {
    if (!GameHub.#instance) {
      GameHub.#instance = new GameHub();
    }

    return GameHub.#instance;
  }

  constructor() {
    super();
    this.#startIncomeAutoCollectTimer();
    this.#initBotCommandHandler();

    // Рассылаем клиенту ошибки и изменения состояния бота (Long Poll ошибки и т.д.).
    this.#botService.botStateChanged.subscribe(({ accountId, enabled, running, lastError }) => {
      const userId = this.#accounts.findUserIdByAccountId(accountId);
      if (!userId) {
        return;
      }

      this.#sendToUser(userId, ServerMessages.GAME_BOT_STATE, {
        accountId,
        enabled,
        running,
        lastError,
      });
    });
  }

  /** Инициализирует обработчик команд бота (активация промокода через игровую сессию). */
  #initBotCommandHandler() {
    this.#botService.setCommandHandler(async ({ accountId, peerId, messageId, code }) => {
      logger.info(`[бот] команда .промо получена: accountId=${accountId}, peerId=${peerId}, messageId=${messageId}, code=${code}`);

      // Находим пользователя по accountId.
      const userId = this.#accounts.findUserIdByAccountId(accountId);
      if (!userId) {
        logger.warn(`[бот] пользователь не найден для аккаунта ${accountId}`);
        return;
      }

      // Получаем токен аккаунта из состояния пользователя.
      const account = this.#accounts.findAccount(userId, accountId);
      if (!account?.accessToken) {
        logger.warn(`[бот] нет токена для активации промокода аккаунта ${accountId}`);
        return;
      }

      // Пробуем отредактировать сообщение пользователя сразу, без ожидания сессии.
      // Только личные сообщения, не шлём новые сообщения в беседы.
      const edited = await this.#botService.editMessage(peerId, messageId, `Активация промокода ${code}…`, account.accessToken);

      if (!edited) {
        this.#sendToUser(userId, ServerMessages.GAME_BOT_STATE, {
          accountId,
          enabled: true,
          running: false,
          lastError: 'VK API требует капчу для редактирования сообщений. Получите токен с правами messages.',
        });
        logger.warn(`[бот] не удалось отредактировать сообщение peer=${peerId} messageId=${messageId} для аккаунта ${accountId}`);
        return;
      }

      // Находим активную сессию игры для аккаунта.
      let session = null;
      for (const id of this.#accounts.userIds()) {
        const s = this.#registry.get(id, accountId);
        if (s && s.isConnected) {
          session = s;
          break;
        }
      }

      if (!session) {
        // Нет активной сессии — пытаемся создать временную.
        try {
          session = this.#registry.ensure(userId, {
            accountId,
            token: account.accessToken,
            purchases: this.#accounts.getGamePurchases(userId, accountId),
            purchaseTotals: this.#accounts.getGamePurchaseTotals(userId, accountId),
          });
          await session.connect();
        } catch (error) {
          const raw = error instanceof Error ? error.message : String(error);
          await this.#botService.editMessage(
            peerId,
            messageId,
            `Не удалось подключиться к игре: ${raw}`,
            account.accessToken,
          );
          logger.warn(`[бот] не удалось подключиться для активации промокода аккаунта ${accountId}: ${raw}`);
          return;
        }
      }

      try {
        const data = await session.enterPromoCode(code);
        const reward = data?.reward ?? null;
        const balance = Number(data?.balance ?? session.snapshot?.balance ?? 0);

        const rewardText = reward === null || reward === undefined
          ? '—'
          : typeof reward === 'string'
            ? reward
            : typeof reward === 'object'
              ? (reward.name ?? reward.title ?? reward.amount ?? JSON.stringify(reward))
              : String(reward);

        await this.#botService.editMessage(
          peerId,
          messageId,
          `Промокод ${code} активирован\nНаграда: ${rewardText}\nБаланс: ${balance}`,
          account.accessToken,
        );
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        // Извлекаем только message из JSON ошибки VK API, а не полный ответ.
        let message = raw;
        try {
          const jsonMatch = raw.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            if (parsed?.message) {
              message = parsed.message;
            }
          }
        } catch {
          // Не удалось распарсить JSON — используем исходную строку.
        }
        await this.#botService.editMessage(
          peerId,
          messageId,
          `Ошибка активации промокода ${code}: ${message}`,
          account.accessToken,
        );
      }

      // Ждем заданную задержку и удаляем отредактированное сообщение.
      const deleteDelayMs = this.#botDeleteDelays.get(accountId) ?? 2000;
      await new Promise((resolve) => setTimeout(resolve, deleteDelayMs));
      const deleted = await this.#botService.deleteMessage(peerId, messageId, account.accessToken);
      logger.info(`[бот] удаление сообщения peer=${peerId} message_id=${messageId}: ${deleted ? 'успех' : 'ошибка'}`);

      // Удаляем временную сессию если создавали.
      if (!this.#registry.get(userId, accountId)?.isConnected) {
        this.#registry.remove(userId, accountId);
      }
    });
  }

  /** Запускает серверный таймер автосбора дохода. */
  #startIncomeAutoCollectTimer() {
    if (this.#incomeAutoCollectTimer) {
      return;
    }

    this.#incomeAutoCollectTimer = setInterval(() => {
      void this.#collectIncomeForAutoCollectAccounts();
    }, GameHub.INCOME_AUTO_COLLECT_INTERVAL_MS);

    logger.info('[игра] серверный автосбор дохода: каждые 10 мин');
  }

  /** Останавливает серверный таймер автосбора дохода. */
  #stopIncomeAutoCollectTimer() {
    if (this.#incomeAutoCollectTimer) {
      clearInterval(this.#incomeAutoCollectTimer);
      this.#incomeAutoCollectTimer = null;
    }
  }

  /** Собирает доход для всех аккаунтов с включённым автосбором. */
  async #collectIncomeForAutoCollectAccounts() {
    const now = Date.now();

    for (const userId of this.#accounts.userIds()) {
      const accounts = (this.#accounts.get(userId).accounts ?? []);

      for (const account of accounts) {
        const accountId = Number(account.id);

        if (!account.accessToken) {
          continue;
        }

        const enabled = this.#accounts.getGameIncomeAutoCollect(userId, accountId);
        if (enabled !== true) {
          continue;
        }

        const lastCollected = this.#accounts.getGameIncomeLastCollectedAt(userId, accountId);

        if (lastCollected > 0 && now - lastCollected < GameHub.INCOME_AUTO_COLLECT_INTERVAL_MS) {
          continue;
        }

        let session = this.#registry.get(userId, accountId);
        let tempSession = false;

        if (!session || !session.isConnected) {
          tempSession = true;
          try {
            session = this.#registry.ensure(userId, {
              accountId,
              token: account.accessToken,
              purchases: this.#accounts.getGamePurchases(userId, accountId),
              purchaseTotals: this.#accounts.getGamePurchaseTotals(userId, accountId),
            });
            await session.connect();
          } catch (error) {
            logger.warn(
              `[игра] автосбор дохода аккаунта ${accountId} пользователя ${userId}: не удалось подключиться — ${error.message}`,
            );
            continue;
          }
        }

        if (!session.isConnected) {
          continue;
        }

        try {
          const oldBalance = Number(session.snapshot?.balance ?? 0);
          const data = await session.collectIncome();
          const newBalance = Number(data?.balance ?? session.snapshot?.balance ?? 0);
          const collected = Math.max(0, newBalance - oldBalance);

          this.#accounts.setGameIncomeLastCollectedAt(userId, accountId, Date.now());
          this.#scheduleStateSave();

          logger.info(
            `[игра] автосбор дохода аккаунта ${accountId} пользователя ${userId}: balance=${data?.balance ?? '?'}`,
          );

          // Запись в историю сборов дохода.
          if (collected > 0) {
            this.#accounts.addGameIncomeHistoryEntry(userId, accountId, {
              at: Date.now(),
              amount: collected,
              balance: newBalance,
            });
          }
        } catch (error) {
          logger.warn(
            `[игра] автосбор дохода аккаунта ${accountId} пользователя ${userId}: ${error.message}`,
          );
        } finally {
          if (tempSession) {
            this.#registry.remove(userId, accountId);
          }
        }
      }
    }
  }

  /** Реестр сессий (доступен для управления извне). */
  static get registry() {
    return GameHub.#instance?.#registry;
  }

  /**
   * Обрабатывает игровое сообщение.
   *
   * @returns {boolean} `true`, если тип сообщения относится к игре.
   */
  handleMessage(socket, message) {
    const handlers = {
      [ClientMessages.GAME_AUTH]: (s, m) => void this.#handleAuth(s, m),
      [ClientMessages.GAME_REFRESH]: (s, m) => void this.#handleRefresh(s, m),
      [ClientMessages.GAME_SUBSCRIBE]: (s, m) => this.#handleSubscribe(s, m),
      [ClientMessages.GAME_UNSUBSCRIBE]: (s, m) => this.#handleUnsubscribe(s, m),
      [ClientMessages.GAME_LOGOUT]: (s, m) => this.#handleLogout(s, m),
      [ClientMessages.GAME_TOKEN_UPDATE]: (s, m) => this.#handleTokenUpdate(s, m),
      [ClientMessages.GAME_INCOME]: (s, m) => void this.#handleIncomeCollect(s, m),
      [ClientMessages.GAME_INCOME_AUTO_COLLECT]: (s, m) => void this.#handleIncomeAutoCollect(s, m),
      [ClientMessages.GAME_PROMO_ENTER]: (s, m) => void this.#handlePromoEnter(s, m),
      [ClientMessages.GAME_BOT_TOGGLE]: (s, m) => void this.#handleBotToggle(s, m),
      [ClientMessages.GAME_BOT_DELETE_DELAY]: (s, m) => void this.#handleBotDeleteDelay(s, m),
      [ClientMessages.GAME_INCOME_HISTORY_GET]: (s, m) => void this.#handleIncomeHistoryGet(s, m),
      [ClientMessages.GAME_BUYOUT_START]: (s, m) => void this.#handleBuyoutStart(s, m),
      [ClientMessages.GAME_BUYOUT_START_ALL]: (s, m) => void this.#handleBuyoutStartAll(s, m),
  [ClientMessages.GAME_BUYOUT_STOP_ALL]: (s) => this.#handleBuyoutStopAll(s),
      [ClientMessages.GAME_BUYOUT_STOP]: (s, m) => this.#handleBuyoutStop(s, m),
      [ClientMessages.GAME_LOG_CLEAR]: (s, m) => this.#handleLogClear(s, m),
      [ClientMessages.GAME_RESUME]: (s, m) => this.#handleResume(s, m),
      [ClientMessages.GAME_TOP_GET]: (s, m) => void this.#handleTopGet(s, m),
      [ClientMessages.GAME_GROUPS_GET]: (s, m) => void this.#handleGroupsGet(s, m),
      [ClientMessages.GAME_PLAYER_GET]: (s, m) => void this.#handlePlayerGet(s, m),
    };

    const handler = handlers[message.type];
    if (handler) {
      handler(socket, message);
      return true;
    }

    return false;
  }

  /** Вызывается, когда у пользователя не осталось соединений. */
  handleUserOffline(userId) {
    this.#registry.pauseUser(userId);
    // Покупки уже могли измениться — сохраняем их до выключения процесса.
    void this.#saveStateNow();
    logger.info(`[игра] пользователь ${userId}: опрос приостановлен`);
  }

  /** Запоминает параметры запущенного скупа — чтобы поднять его после рестарта. */
  #rememberBuyout(session, start) {
    // Пользователь запустил скуп заново — разрешаем снова сообщать о лимите.
    this.#maxWorkersReported.delete(`${session.userId}:${session.accountId}`);

    this.#accounts.setGameBuyout(session.userId, session.accountId, {
      minPrice: start.minPrice,
      maxPrice: start.maxPrice,
      place: start.place,
      mode: start.mode,
      maxSpend: start.maxSpend,
      minBalance: start.minBalance,
      maxBuy: start.maxBuy,
      workersLimit: start.workersLimit,
      excludeGroups: start.excludeGroups,
      excludePlayers: start.excludePlayers,
      priorityPlayers: start.priorityPlayers,
    });
    this.#scheduleStateSave();
  }

  /** Поднимает скуп, который был активен до перезапуска сервера. */
  #restoreBuyout(session) {
    // Скуп уже запущен (например, повторный resume) — второй раз не трогаем.
    if (!session.isConnected || session.buyoutState) {
      return;
    }

    const saved = this.#accounts.getGameBuyout(session.userId, session.accountId);

    if (!saved) {
      return;
    }

    try {
      session.startBuyout({
        minPrice: saved.minPrice,
        maxPrice: saved.maxPrice,
        place: saved.place,
        mode: saved.mode,
        maxSpend: saved.maxSpend,
        minBalance: saved.minBalance,
        maxBuy: saved.maxBuy ?? null,
        workersLimit: saved.workersLimit ?? null,
        excludeGroups: saved.excludeGroups,
        excludePlayers: saved.excludePlayers ?? [],
        priorityPlayers: saved.priorityPlayers ?? [],
      });

      logger.info(`[игра] аккаунт ${session.accountId}: скуп восстановлен после перезапуска`);
    } catch (error) {
      logger.warn(
        `[игра] аккаунт ${session.accountId}: не удалось восстановить скуп — ${error.message}`,
      );
    }
  }

  /** Отложенно сохраняет состояние пользователей на диск (покупки и т.п.). */
  #scheduleStateSave() {
    if (this.#saveTimer) {
      return;
    }

    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      void this.#saveStateNow();
    }, STATE_SAVE_DEBOUNCE_MS);
  }

  /** Немедленно сохраняет состояние пользователей на диск. */
  async #saveStateNow() {
    try {
      await this.#accounts.save();
    } catch (error) {
      logger.warn(`[игра] не удалось сохранить состояние: ${error?.message ?? error}`);
    }
  }

  // ------------------------------------------------------------------
  // Обработчики сообщений
  // ------------------------------------------------------------------

  /** Авторизация аккаунта в игре и первый снимок состояния. */
  async #handleAuth(socket, message) {
    const session = this.#prepareSession(socket, message);
    if (!session) return;

    try {
      await session.connect();

      this.#sendToUser(socket.userId, ServerMessages.GAME_AUTH_OK, {
        accountId: session.accountId,
        player: session.snapshot?.toJSON() ?? null,
      });
      this.#sendState(session);
      this.#sendLog(session);
      // Скуп мог работать до перезапуска сервера — возвращаем его в строй.
      this.#restoreBuyout(session);
    } catch (error) {
      // При ошибке авторизации останавливаем скуп и удаляем сессию,
      // чтобы при повторном нажатии «Повторить» создавалась новая.
      this.#report(session.userId, session.accountId, error);
      this.#cleanupOnAuthError(session, socket);
    }
  }

  /** Разовый запрос снимка состояния (без включения потока). */
  async #handleRefresh(socket, message) {
    const session = this.#prepareSession(socket, message);
    if (!session) return;

    if (!session.isConnected) {
      this.#sendErrorToSocket(socket, GameHub.#notAuthorized(session.accountId));
      return;
    }

    await session.refresh();
  }

  /** Список игроков топа рейтинга — для окна выбора игрока. */
  async #handleTopGet(socket, message) {
    const session = this.#prepareSession(socket, message);
    if (!session) return;

    if (!session.isConnected) {
      this.#sendErrorToSocket(socket, GameHub.#notAuthorized(session.accountId));
      return;
    }

    try {
      const members = await session.readTopMembers();

      this.#sendToSocket(socket, ServerMessages.GAME_TOP, {
        accountId: session.accountId,
        members: (Array.isArray(members) ? members : []).map(GameHub.#mapTopMember),
      });
    } catch (error) {
      this.#sendErrorToSocket(
        socket,
        GameErrorMapper.getInstance().map(error, { accountId: session.accountId }),
      );
    }
  }

  /** Список кланов — для окна «Не закупать у кланов». */
  async #handleGroupsGet(socket, message) {
    const session = this.#prepareSession(socket, message);
    if (!session) return;

    if (!session.isConnected) {
      this.#sendErrorToSocket(socket, GameHub.#notAuthorized(session.accountId));
      return;
    }

    try {
      const { groups, myGroupVkid } = await session.readTopGroups();

      this.#sendToSocket(socket, ServerMessages.GAME_GROUPS, {
        accountId: session.accountId,
        groups: Array.isArray(groups) ? groups : [],
        myGroupVkid: Number(myGroupVkid) || 0,
      });
    } catch (error) {
      this.#sendErrorToSocket(
        socket,
        GameErrorMapper.getInstance().map(error, { accountId: session.accountId }),
      );
    }
  }

  /** Карточка игрока из топа — полная информация для модального окна. */
  async #handlePlayerGet(socket, message) {
    const request = this.#parser.parsePlayerGet(message.payload);

    if (!request) {
      // accountId пробуем вытащить из payload: без него клиент проигнорирует
      // ошибку и окно информации останется висеть на спиннере.
      const accountId = Number(message.payload?.accountId);

      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'game:player:get: некорректные данные.', {
          accountId: Number.isFinite(accountId) && accountId > 0 ? accountId : null,
        }),
      );
      return;
    }

    const session = this.#prepareSession(socket, message);
    if (!session) return;

    if (!session.isConnected) {
      this.#sendErrorToSocket(socket, GameHub.#notAuthorized(session.accountId));
      return;
    }

    try {
      const data = await session.readPlayerProfile(request.vkid);

      this.#sendToSocket(socket, ServerMessages.GAME_PLAYER, {
        accountId: session.accountId,
        player: GameHub.#mapPlayerCard(request.vkid, data),
      });
    } catch (error) {
      this.#sendErrorToSocket(
        socket,
        GameErrorMapper.getInstance().map(error, { accountId: session.accountId }),
      );
    }
  }

  /** Включает поток обновлений состояния для аккаунта. */
  #handleSubscribe(socket, message) {
    const session = this.#prepareSession(socket, message);
    if (!session) return;

    if (!session.isConnected) {
      this.#sendErrorToSocket(socket, GameHub.#notAuthorized(session.accountId));
      return;
    }

    const intervalMs = GameHub.#clampInterval(message.payload?.intervalMs);
    session.startPolling(intervalMs);
    this.#sendLog(session);

    logger.info(
      `[игра] пользователь ${socket.userId}: поток по аккаунту ${session.accountId} каждые ${intervalMs} мс`,
    );
  }

  /** Выключает поток обновлений для аккаунта. */
  #handleUnsubscribe(socket, message) {
    if (!this.#parser.isValidGamePayload(message.payload)) return;
    this.#registry.get(socket.userId, message.payload.accountId)?.stopPolling();
  }

  /** Завершает игровую сессию аккаунта. */
  #handleLogout(socket, message) {
    if (!this.#parser.isValidGamePayload(message.payload)) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'game:logout: некорректный accountId.'),
      );
      return;
    }

    const accountId = Number(message.payload.accountId);
    this.#registry.remove(socket.userId, accountId);

    logger.info(`[игра] пользователь ${socket.userId}: сессия аккаунта ${accountId} завершена`);
  }

  /** Собирает накопленный доход с аккаунта. */
  async #handleIncomeCollect(socket, message) {
    if (!this.#parser.isValidGamePayload(message.payload)) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'game:income:collect: некорректный accountId.'),
      );
      return;
    }

    const accountId = Number(message.payload.accountId);
    logger.info(`[игра] пользователь ${socket.userId}: запрос на сбор дохода, accountId=${accountId}`);

    const session = this.#prepareSession(socket, message);
    if (!session) return;

    if (!session.isConnected) {
      this.#sendErrorToSocket(socket, GameHub.#notAuthorized(session.accountId));
      return;
    }

    try {
      const oldBalance = Number(session.snapshot?.balance ?? 0);
      const data = await session.collectIncome();
      const newBalance = Number(data?.balance ?? session.snapshot?.balance ?? 0);
      const collected = Math.max(0, newBalance - oldBalance);

      logger.info(
        `[игра] аккаунт ${session.accountId}: collectIncome вернул balance=${data?.balance ?? 'undefined'}`,
      );

      this.#sendToSocket(socket, ServerMessages.GAME_INCOME_OK, {
        accountId: session.accountId,
        collected: true,
        amount: collected,
        balance: newBalance,
      });

      // Запись в историю сборов дохода.
      if (collected > 0) {
        this.#accounts.addGameIncomeHistoryEntry(socket.userId, session.accountId, {
          at: Date.now(),
          amount: collected,
          balance: newBalance,
        });
        this.#scheduleStateSave();

        this.#sendToSocket(socket, ServerMessages.GAME_INCOME_HISTORY, {
          accountId: session.accountId,
          history: this.#accounts.getGameIncomeHistory(socket.userId, session.accountId),
        });
      }

      logger.info(`[игра] аккаунт ${session.accountId}: доход собран`);
    } catch (error) {
      this.#sendErrorToSocket(
        socket,
        GameErrorMapper.getInstance().map(error, { accountId: session.accountId }),
      );
    }
  }

  /** Включает или выключает автосбор дохода для аккаунта (серверная настройка). */
  async #handleIncomeAutoCollect(socket, message) {
    if (!this.#parser.isValidGamePayload(message.payload)) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'game:income:auto:collect: некорректный accountId.'),
      );
      return;
    }

    const accountId = Number(message.payload.accountId);
    const enabled = message.payload.enabled === true;

    const session = this.#prepareSession(socket, message);
    if (!session) return;

    this.#accounts.setGameIncomeAutoCollect(socket.userId, accountId, enabled);
    this.#scheduleStateSave();

    logger.info(
      `[игра] пользователь ${socket.userId}: автосбор дохода аккаунта ${accountId} ${enabled ? 'включён' : 'выключен'}`,
    );
  }

  /** Активирует промокод для аккаунта через игровой API. */
  async #handlePromoEnter(socket, message) {
    const parsed = this.#parser.parsePromoEnter(message.payload);

    if (!parsed) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'game:promo:enter: некорректный accountId или код промокода.'),
      );
      return;
    }

    const { accountId, code } = parsed;

    const session = this.#prepareSession(socket, message);
    if (!session) return;

    if (!session.isConnected) {
      this.#sendErrorToSocket(socket, GameHub.#notAuthorized(session.accountId));
      return;
    }

    try {
      const data = await session.enterPromoCode(code);

      this.#sendToSocket(socket, ServerMessages.GAME_PROMO_OK, {
        accountId: session.accountId,
        code,
        reward: data?.reward ?? null,
        balance: Number(data?.balance ?? session.snapshot?.balance ?? 0),
      });

      logger.info(
        `[игра] аккаунт ${session.accountId}: промокод ${code} активирован, reward=${data?.reward ?? '?'}`,
      );
    } catch (error) {
      this.#sendErrorToSocket(
        socket,
        GameErrorMapper.getInstance().map(error, { accountId: session.accountId }),
      );
    }
  }

  /** Включает или выключает локального бота для аккаунта. */
  async #handleBotToggle(socket, message) {
    if (!this.#parser.isValidGamePayload(message.payload)) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'game:bot:toggle: некорректный accountId.'),
      );
      return;
    }

    const accountId = Number(message.payload.accountId);
    const enabled = message.payload.enabled === true;

    // Проверяем, что аккаунт есть в списке пользователя (без создания игровой сессии).
    const account = this.#accounts.findAccount(socket.userId, accountId);
    if (!account) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.ACCOUNT_NOT_FOUND, 'Аккаунт не найден в вашем списке.', {
          accountId,
        }),
      );
      return;
    }

    const accessToken = account.accessToken ?? null;

    this.#accounts.setGameBotEnabled(socket.userId, accountId, enabled);
    this.#scheduleStateSave();

    if (enabled && accessToken) {
      this.#botService.enable(accountId, accessToken);
    } else if (!enabled) {
      this.#botService.disable(accountId);
    } else if (enabled && !accessToken) {
      logger.warn(
        `[бот] аккаунт ${accountId}: токен доступа отсутствует, бот не запущен`,
      );
    }

    logger.info(
      `[игра] пользователь ${socket.userId}: бот аккаунта ${accountId} ${enabled ? 'включён' : 'выключен'}`,
    );

    // Сообщаем клиенту о новом состоянии бота.
    this.#sendToSocket(socket, ServerMessages.GAME_BOT_STATE, {
      accountId,
      enabled,
      running: enabled && this.#botService.isRunning(accountId),
      lastError: this.#botService.getState(accountId)?.lastError ?? null,
    });
  }

  /** Настраивает задержку удаления сообщения локального бота. */
  async #handleBotDeleteDelay(socket, message) {
    if (!this.#parser.isValidGamePayload(message.payload)) {
      return;
    }

    const accountId = Number(message.payload.accountId);
    const delayMs = Number(message.payload.delayMs);

    if (!accountId || !delayMs || delayMs < 0) {
      return;
    }

    this.#botDeleteDelays.set(accountId, delayMs);

    logger.info(
      `[игра] пользователь ${socket.userId}: задержка удаления сообщения бота аккаунта ${accountId}: ${delayMs} мс`,
    );
  }

  /** Отправляет клиенту историю сборов дохода аккаунта. */
  async #handleIncomeHistoryGet(socket, message) {
    if (!this.#parser.isValidGamePayload(message.payload)) {
      return;
    }

    const accountId = Number(message.payload.accountId);
    const history = this.#accounts.getGameIncomeHistory(socket.userId, accountId);

    this.#sendToSocket(socket, ServerMessages.GAME_INCOME_HISTORY, {
      accountId,
      history,
    });
  }

  /**
   * Токен аккаунта заменён в мини-приложении.
   *
   * Сбрасываем игровую сессию (и останавливаем скуп), чтобы новый токен
   * применился при следующей авторизации. Новый токен уже сохранён на сервере
   * через `accounts:sync`; здесь сессия лишь помечается на переподключение.
   */
  #handleTokenUpdate(socket, message) {
    if (!this.#parser.isValidGamePayload(message.payload)) {
      return;
    }

    const accountId = Number(message.payload.accountId);
    this.#registry.remove(socket.userId, accountId);

    logger.info(
      `[игра] пользователь ${socket.userId}: токен аккаунта ${accountId} обновлён — сессия сброшена`,
    );
  }

  /** Запускает (или обновляет диапазон цен) скупа работников аккаунта. */
  #handleBuyoutStart(socket, message) {
    const session = this.#prepareSession(socket, message);
    if (!session) return;

    const start = this.#parser.parseBuyoutStart(message.payload);
    if (!start) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'Некорректные параметры скупа.', {
          accountId: session.accountId,
        }),
      );
      return;
    }

    if (!session.isConnected) {
      this.#sendErrorToSocket(socket, GameHub.#notAuthorized(session.accountId));
      return;
    }

    try {
      session.startBuyout({
        minPrice: start.minPrice,
        maxPrice: start.maxPrice,
        place: start.place,
        mode: start.mode,
        maxSpend: start.maxSpend,
        minBalance: start.minBalance,
        maxBuy: start.maxBuy,
        workersLimit: start.workersLimit,
        excludeGroups: start.excludeGroups,
        excludePlayers: start.excludePlayers,
        priorityPlayers: start.priorityPlayers,
      });
      this.#sendState(session);
      this.#rememberBuyout(session, start);
      logger.info(
        `[игра] пользователь ${socket.userId}: скуп аккаунта ${session.accountId} ` +
          `(${start.place}/${start.mode}, ${start.minPrice}–${start.maxPrice}, ` +
          `остаток ${start.minBalance ?? '—'}, исключено кланов: ${start.excludeGroups.length}) запущен`,
      );
    } catch (error) {
      this.#report(session.userId, session.accountId, error);
    }
  }

  /** Запускает скуп на всех аккаунтах пользователя и присылает сводку. */
  async #handleBuyoutStartAll(socket, message) {
    if (!socket.userId) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.NO_SESSION, 'Сначала отправьте hello.'),
      );
      return;
    }

    // Массовый запуск: аккаунтов в payload нет — их перебирает сервер.
    const start = this.#parser.parseBuyoutStart(message.payload, { requireAccount: false });

    if (!start) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'Некорректные параметры скупа.'),
      );
      return;
    }

    const accounts = this.#accounts.get(socket.userId).accounts ?? [];
    const results = [];

    for (const account of accounts) {
      const accountId = Number(account.id);
      const name = String(account.firstName || account.lastName || accountId);

      if (!account.accessToken) {
        results.push({ accountId, name, ok: false, error: 'Нет токена доступа' });
        continue;
      }

      try {
        const session = this.#registry.ensure(socket.userId, {
          accountId,
          token: account.accessToken,
          purchases: this.#accounts.getGamePurchases(socket.userId, accountId),
          purchaseTotals: this.#accounts.getGamePurchaseTotals(socket.userId, accountId),
        });
        this.#syncPurchaseTotals(session);

        // Сессия могла быть не авторизована — подключаемся перед запуском.
        if (!session.isConnected) {
          await session.connect();
        }

        if (!session.isConnected) {
          results.push({ accountId, name, ok: false, error: 'Не удалось подключиться к игре' });
          continue;
        }

        session.startBuyout({
          minPrice: start.minPrice,
          maxPrice: start.maxPrice,
          place: start.place,
          mode: start.mode,
          maxSpend: start.maxSpend,
          minBalance: start.minBalance,
          maxBuy: start.maxBuy,
          workersLimit: start.workersLimit,
          excludeGroups: start.excludeGroups,
          excludePlayers: start.excludePlayers,
          priorityPlayers: start.priorityPlayers,
        });

        this.#rememberBuyout(session, start);
        this.#sendState(session);
        results.push({ accountId, name, ok: true, error: null });
      } catch (error) {
        results.push({
          accountId,
          name,
          ok: false,
          error: error?.message ?? 'Не удалось запустить скуп',
        });
      }
    }

    this.#sendToUser(socket.userId, ServerMessages.GAME_BUYOUT_ALL_RESULT, { results });
    logger.info(
      `[игра] пользователь ${socket.userId}: массовый запуск скупа — ` +
        `успешно ${results.filter((item) => item.ok).length} из ${results.length}`,
    );
  }

  /** Останавливает скуп на всех аккаунтах пользователя и присылает сводку. */
  #handleBuyoutStopAll(socket) {
    if (!socket.userId) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.NO_SESSION, 'Сначала отправьте hello.'),
      );
      return;
    }

    const accounts = this.#accounts.get(socket.userId).accounts ?? [];
    const results = [];

    for (const account of accounts) {
      const accountId = Number(account.id);
      const name = String(account.firstName || account.lastName || accountId);
      const session = this.#registry.get(socket.userId, accountId);

      // Скуп не запущен — это не ошибка, просто в сводке отмечаем «нечего останавливать».
      if (!session?.buyoutState) {
        results.push({ accountId, name, ok: false, error: 'Скуп не запущен' });
        continue;
      }

      try {
        session.stopBuyout();
        this.#sendState(session);
        // Пользователь остановил скуп осознанно — после рестарта не поднимаем.
        this.#accounts.clearGameBuyout(socket.userId, accountId);
        this.#scheduleStateSave();
        results.push({ accountId, name, ok: true, error: null });
      } catch (error) {
        results.push({
          accountId,
          name,
          ok: false,
          error: error?.message ?? 'Не удалось остановить скуп',
        });
      }
    }

    this.#sendToUser(socket.userId, ServerMessages.GAME_BUYOUT_ALL_RESULT, { results });
    logger.info(
      `[игра] пользователь ${socket.userId}: массовая остановка скупа — ` +
        `успешно ${results.filter((item) => item.ok).length} из ${results.length}`,
    );
  }

  /** Останавливает скуп работников аккаунта. */
  #handleBuyoutStop(socket, message) {
    const session = this.#prepareSession(socket, message);
    if (!session) return;

    try {
      session.stopBuyout();
      this.#sendState(session);
      // Пользователь остановил скуп осознанно — после рестарта не поднимаем.
      this.#accounts.clearGameBuyout(session.userId, session.accountId);
      this.#scheduleStateSave();
      logger.info(
        `[игра] пользователь ${socket.userId}: скуп аккаунта ${session.accountId} остановлен`,
      );
    } catch (error) {
      this.#report(session.userId, session.accountId, error);
    }
  }

  // ------------------------------------------------------------------
  // Вспомогательное
  /** Очищает журнал действий аккаунта и рассылает полный пустой снимок. */
  #handleLogClear(socket, message) {
    if (!socket.userId) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.NO_SESSION, 'Сначала отправьте hello.'),
      );
      return;
    }

    if (!this.#parser.isValidGamePayload(message.payload)) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'game:log:clear: некорректный accountId.'),
      );
      return;
    }

    const accountId = Number(message.payload.accountId);
    const session = this.#registry.get(socket.userId, accountId);

    // Сессии может не быть (например, после перезапуска) — журнал и так пуст.
    session?.actionLog.clear();
    // Статистика покупок живёт в журнале — очищаем её вместе с ним.
    session?.clearPurchases();
    this.#accounts.clearGamePurchases(socket.userId, accountId);
    this.#scheduleStateSave();

    this.#sendToUser(socket.userId, ServerMessages.GAME_LOG, {
      accountId,
      entries: [],
      full: true,
    });

    logger.info(`[игра] пользователь ${socket.userId}: журнал аккаунта ${accountId} очищен`);
  }

  /**
   * Подхватывает уже авторизованную сессию после перезахода клиента.
   *
   * Сервер не отличает «перезаход» от обычного входа, поэтому задача ресьюма —
   * молча возобновить поток по живой сессии и прислать состояние с текущим
   * скупом. Если сессии нет, ответ не отправляется: клиент остаётся в `idle`
   * и авторизуется вручную кнопкой (как и раньше).
   */
  #handleResume(socket, message) {
    if (!this.#parser.isValidGamePayload(message.payload)) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'game:resume: некорректный accountId.'),
      );
      return;
    }

    const accountId = Number(message.payload.accountId);
    const session = this.#registry.get(socket.userId, accountId);
    if (!session || !session.isConnected) return;

    const intervalMs = GameHub.#clampInterval(message.payload.intervalMs);
    session.startPolling(intervalMs);
    this.#sendState(session);
    this.#sendLog(session);

    logger.info(
      `[игра] пользователь ${socket.userId}: сессия аккаунта ${accountId} подхвачена (каждые ${intervalMs} мс)`,
    );
  }


  // ------------------------------------------------------------------

  /** Останавливает скуп и удаляет сессию при ошибке авторизации. */
  #cleanupOnAuthError(session, socket) {
    session.stopBuyout();
    this.#registry.remove(socket.userId, session.accountId);
  }

  /**
   * Проверяет сообщение и готовит игровую сессию аккаунта.
   * При проблеме публикует ошибку и возвращает `null`.
   */
  #prepareSession(socket, message) {
    if (!socket.userId) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.NO_SESSION, 'Сначала отправьте hello.'),
      );
      return null;
    }

    if (!this.#parser.isValidGamePayload(message.payload)) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.BAD_REQUEST, 'Некорректный accountId.'),
      );
      return null;
    }

    const accountId = Number(message.payload.accountId);
    const account = this.#accounts.findAccount(socket.userId, accountId);

    if (!account) {
      this.#sendErrorToSocket(
        socket,
        new GameError(GameErrorCode.ACCOUNT_NOT_FOUND, 'Аккаунт не найден в вашем списке.', {
          accountId,
        }),
      );
      return null;
    }

    if (!account.accessToken) {
      this.#sendErrorToSocket(
        socket,
        new GameError(
          GameErrorCode.NO_TOKEN,
          'У аккаунта нет токена доступа — добавьте аккаунт заново.',
          { accountId },
        ),
      );
      return null;
    }

    const session = this.#registry.ensure(socket.userId, {
      accountId,
      token: account.accessToken,
      // История покупок восстанавливается из хранилища (аналитика не теряется).
      purchases: this.#accounts.getGamePurchases(socket.userId, accountId),
      purchaseTotals: this.#accounts.getGamePurchaseTotals(socket.userId, accountId),
    });
    this.#syncPurchaseTotals(session);
    this.#bind(session);

    return session;
  }

  /**
   * Записывает историю и её «итого» обратно в хранилище.
   * Нужна после восстановления сессии: сессия могла свернуть устаревшие
   * покупки в агрегат, и это надо сохранить, пока процесс не упал.
   */
  #syncPurchaseTotals(session) {
    this.#accounts.setGamePurchases(session.userId, session.accountId, session.purchases);
    this.#accounts.setGamePurchaseTotals(
      session.userId,
      session.accountId,
      session.purchaseTotals,
    );
  }

  /** Подписывает хаб на события сессии (однократно). */
  #bind(session) {
    if (this.#bound.has(session)) {
      return;
    }

    this.#bound.add(session);

    session.snapshotUpdated.subscribe(({ snapshot, updatedAt }) => {
      this.#sendToUser(session.userId, ServerMessages.GAME_STATE, {
        accountId: session.accountId,
        snapshot: snapshot?.toJSON() ?? null,
        updatedAt,
        buyout: session.buyoutState,
        buyoutStoppedReason: session.lastBuyoutStopReason,
      });
    });

    // Скуп мог завершиться сам (нет денег, лимит покупок).
    // Шлём состояние сразу и убираем сохранённые параметры: иначе после
    // перезахода/рестарта сервера скуп поднялся бы и снова упёрся в тот же
    // отказ (пользователь видел бы «остановлен, но продолжает пытаться»).
    session.buyoutChanged.subscribe((payload) => {
      const reason = payload?.reason ?? null;

      if (reason) {
        this.#accounts.clearGameBuyout(session.userId, session.accountId);
        this.#scheduleStateSave();
        logger.info(
          `[игра] аккаунт ${session.accountId}: скуп остановлен сам — ${reason}`,
        );
      }

      this.#sendState(session);
    });

    // Новая покупка — шлём только её (полная история едет в `game:state`)
    // и сохраняем историю в хранилище, чтобы аналитика не сбрасывалась.
    session.purchasesChanged.subscribe(({ purchase }) => {
      // «Очистить журнал» — покупки и их «итого» обнуляются вместе с историей.
      this.#accounts.clearGamePurchaseTotals(session.userId, session.accountId);

      if (!purchase) {
        this.#accounts.clearGamePurchases(session.userId, session.accountId);
        this.#scheduleStateSave();
        return;
      }

      this.#sendToUser(session.userId, ServerMessages.GAME_PURCHASES, {
        accountId: session.accountId,
        purchases: [purchase],
      });

      this.#accounts.setGamePurchases(session.userId, session.accountId, session.purchases);
      this.#accounts.setGamePurchaseTotals(
        session.userId,
        session.accountId,
        session.purchaseTotals,
      );
      this.#scheduleStateSave();
    });

    session.failed.subscribe((error) => {
      this.#report(session.userId, session.accountId, error);
    });

    // Новая запись журнала действий уходит всем соединениям пользователя.
    session.actionLog.appended.subscribe((entry) => {
      this.#sendToUser(session.userId, ServerMessages.GAME_LOG, {
        accountId: session.accountId,
        entries: [entry],
        full: false,
      });
    });
  }

  /** Публикует текущий снимок состояния аккаунта. */
  #sendState(session) {
    this.#sendToUser(session.userId, ServerMessages.GAME_STATE, {
      accountId: session.accountId,
      snapshot: session.snapshot?.toJSON() ?? null,
      updatedAt: session.updatedAt,
      buyout: session.buyoutState,
      buyoutStoppedReason: session.lastBuyoutStopReason,
      purchases: session.purchases,
    });
  }

  /** Публикует полный снимок журнала действий аккаунта. */
  #sendLog(session) {
    this.#sendToUser(session.userId, ServerMessages.GAME_LOG, {
      accountId: session.accountId,
      entries: session.actionLog.snapshot(),
      full: true,
    });
  }

  /** Публикует ошибку: при проблеме доступа — `game:auth:required`. */
  #report(userId, accountId, error) {
    const gameError = GameErrorMapper.getInstance().map(error, { accountId });

    // Отказ «покупка у со-клана» — штатный пропуск, а не ошибка:
    // скуп уже пометил работника в skipped и берёт следующего.
    // Клиенту не шлём (иначе всплывало бы уведомление на каждую покупку).
    if (gameError.code === GameErrorCode.COCLAN_BUY_FORBIDDEN) {
      logger.info(`[игра] аккаунт ${accountId}: ${gameError.message} — работник пропущен`);
      return;
    }

    // Лимит работников — не ошибка сбоя, а сигнал продолжать проверку:
    // скуп остаётся активным и сам пробует снова через 10 минут.
    if (gameError.code === GameErrorCode.MAX_WORKERS_REACHED) {
      const session = this.#registry.get(userId, accountId);
      const key = `${userId}:${accountId}`;

      if (!this.#maxWorkersReported.has(key)) {
        this.#maxWorkersReported.add(key);
        logger.info(
          `[игра] аккаунт ${accountId}: ${gameError.message} — ` +
            `включена перепроверка докупки. ` +
            `Причина запроса: ${GameHub.#errorMessage(error)}`,
        );
        logger.info(`[игра] аккаунт ${accountId}: стек вызова — ${GameHub.#errorSource(error)}`);
      }

      if (session) {
        this.#sendState(session);
      }

      return;
    }

    logger.warn(`[игра] ошибка аккаунта ${accountId}: ${gameError.code} — ${gameError.message}`);

    this.#sendToUser(userId, GameHub.#messageTypeFor(gameError), gameError.toPayload());
  }

  /** Текст исходной ошибки (с причиной, если это обёртка `GameError`). */
  static #errorMessage(error) {
    if (error instanceof GameError) {
      return error.cause ? String(error.cause.message ?? error.cause) : error.message;
    }

    return String(error?.message ?? error ?? '—');
  }

  /** Стек вызова без служебных кадров маппера: где реально возник отказ. */
  static #errorSource(error) {
    const frames = String(error?.cause?.stack ?? error?.stack ?? '')
      .split('\n')
      .map((item) => item.trim())
      .filter((item) => item.startsWith('at '));

    const useful = frames.filter(
      (item) =>
        !item.includes('GameErrorMapper') &&
        !item.includes('GameError.js') &&
        !item.includes('node:internal'),
    );

    return (useful.length > 0 ? useful : frames).slice(0, 3).join(' | ') || 'источник не определён';
  }

  /** Публикует ошибку в конкретное соединение. */
  #sendErrorToSocket(socket, error) {
    this.#sendToSocket(socket, GameHub.#messageTypeFor(error), error.toPayload());
  }

  /** Публикует сообщение для всех соединений пользователя. */
  #sendToUser(userId, type, payload) {
    this.outgoing.publish({ socket: null, userId, type, payload });
  }

  /** Публикует сообщение для конкретного соединения. */
  #sendToSocket(socket, type, payload) {
    this.outgoing.publish({ socket, userId: socket.userId ?? null, type, payload });
  }

  /** Тип сообщения для ошибки: «нужен доступ» или обычная ошибка. */
  static #messageTypeFor(error) {
    return error.requiresAuth ? ServerMessages.GAME_AUTH_REQUIRED : ServerMessages.GAME_ERROR;
  }

  /** Плоская карточка игрока топа (`top.members`) для клиента. */
  static #mapTopMember(raw) {
    const styles = raw?.styles ?? null;

    return {
      vkid: GameHub.#toNumber(raw?.vkid),
      firstName: String(raw?.first_name ?? ''),
      lastName: String(raw?.last_name ?? ''),
      photoUrl: String(raw?.photo_url ?? ''),
      balance: GameHub.#toNumber(raw?.balance),
      slavesCount: GameHub.#toNumber(raw?.slaves_count),
      status: typeof styles?.status?.value === 'string' ? styles.status.value : null,
    };
  }

  /** Плоская карточка игрока (`slaves/:id/profile`) для клиента. */
  static #mapPlayerCard(vkid, data) {
    const group = data?.group ?? null;
    const styles = data?.styles ?? null;

    return {
      vkid: GameHub.#toNumber(data?.vkid ?? vkid),
      firstName: String(data?.first_name ?? ''),
      lastName: String(data?.last_name ?? ''),
      photoUrl: String(data?.photo_url ?? ''),
      balance: GameHub.#toNumber(data?.balance),
      slavesCount: GameHub.#toNumber(data?.slaves_count),
      income: GameHub.#toNumber(data?.income),
      job: String(data?.job ?? ''),
      status: typeof styles?.status?.value === 'string' ? styles.status.value : null,
      groupVkid: GameHub.#toNumber(group?.vkid),
      groupName: String(group?.name ?? group?.title ?? ''),
    };
  }

  /** Приводит значение игрового API к числу. */
  static #toNumber(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /** Ошибка «сессия игры ещё не авторизована». */
  static #notAuthorized(accountId) {
    return new GameError(GameErrorCode.NOT_AUTHORIZED, 'Сначала авторизуйтесь в игре.', {
      accountId,
    });
  }

  /** Ограничивает паузу обновлений допустимым диапазоном. */
  static #clampInterval(value) {
    const parsed = Number(value);

    if (!Number.isFinite(parsed) || parsed <= 0) {
      return DEFAULT_INTERVAL_MS;
    }

    return Math.max(MIN_INTERVAL_MS, Math.min(parsed, MAX_INTERVAL_MS));
  }
}
