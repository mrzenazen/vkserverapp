import { Observable, Service } from '../core/index.js';
import { logger } from '../logger.js';

/**
 * Локальный бот на сервере: от имени токена игрока использует User Long Poll API
 * (messages.getLongPollServer + a_check) для получения входящих сообщений
 * и обработки команд вида `.промо <код>`.
 *
 * Живёт на сервере, поэтому использует прямой HTTP к VK API
 * с `access_token` игрока. Работает независимо от того, открыто ли
 * мини-приложение у пользователя.
 *
 * Внимание: метод messages.getLongPollServer с user-токеном требует права
 * `messages`. Для новых приложений это право не выдаётся VK автоматически —
 * оно может быть получено только для standalone-приложений или через
 * индивидуальное согласование с поддержкой VK (devsupport@corp.vk.com).
 * Если права нет, бот запишет ошибку в `lastError` и остановит опрос.
 */
export class BotService extends Service {
  /** @type {Map<number, {accountId:number, enabled:boolean, running:boolean, lastError:string|null}>} */
  states = new Map();

  /** @type {Map<number, ReturnType<typeof setInterval>>} */
  pollingTimers = new Map();

  /** @type {Map<number, {server:string, key:string, ts:number}>} */
  longPollSessions = new Map();

  /** @type {Set<number>} Уже обработанные message_id (защита от дублирования). */
  processedMessageIds = new Set();

  /** @type {((command:{accountId:number, peerId:number, messageId:number, code:string}) => Promise<void>) | undefined} */
  commandHandler;

  /** События изменения состояния бота (включая ошибки Long Poll). */
  botStateChanged = new Observable();

  /**
   * Состояние ботов по всем аккаунтам.
   * @returns {Array<{accountId:number, enabled:boolean, running:boolean, lastError:string|null}>}
   */
  getStates() {
    return [...this.states.values()];
  }

  /**
   * Состояние бота для конкретного аккаунта.
   * @param {number} accountId
   * @returns {{accountId:number, enabled:boolean, running:boolean, lastError:string|null} | undefined}
   */
  getState(accountId) {
    return this.states.get(accountId);
  }

  /** Бот включён для аккаунта? */
  isEnabled(accountId) {
    return this.states.get(accountId)?.enabled ?? false;
  }

  /** Бот сейчас в процессе опроса? */
  isRunning(accountId) {
    return this.states.get(accountId)?.running ?? false;
  }

  /** Устанавливает обработчик команд бота (вызывается из GameHub). */
  setCommandHandler(handler) {
    this.commandHandler = handler;
  }

  /** Включает бота для аккаунта и начинает опрос User Long Poll API от имени токена игрока. */
  enable(accountId, accessToken) {
    this.states.set(accountId, {
      accountId,
      enabled: true,
      running: true,
      lastError: null,
    });

    this.#publishState(accountId);

    if (!this.pollingTimers.has(accountId)) {
      this.startPolling(accountId, accessToken);
    }
  }

  /** Выключает бота для аккаунта и останавливает опрос. */
  disable(accountId) {
    const state = this.states.get(accountId);
    if (state) {
      this.states.set(accountId, { ...state, enabled: false, running: false, lastError: null });
      this.#publishState(accountId);
    }

    this.stopPolling(accountId);
  }

  /** Переключает состояние бота для аккаунта. */
  toggle(accountId, accessToken) {
    if (this.isEnabled(accountId)) {
      this.disable(accountId);
    } else {
      this.enable(accountId, accessToken);
    }
  }

  startPolling(accountId, accessToken) {
    const tick = async () => {
      const state = this.states.get(accountId);
      if (!state?.enabled) {
        return;
      }

      this.states.set(accountId, { ...state, running: true, lastError: null });

      try {
        await this.checkMessages(accountId, accessToken);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.states.set(accountId, {
          ...state,
          running: false,
          lastError: message,
        });
        this.#publishState(accountId);
        return;
      }

      this.#publishState(accountId);
    };

    const timer = setInterval(tick, 5_000);
    this.pollingTimers.set(accountId, timer);

    // Первый запуск сразу.
    void tick();
  }

  /** Публикует состояние бота для подписчиков (GameHub отправляет в сокет). */
  #publishState(accountId) {
    const state = this.states.get(accountId);
    if (state) {
      this.botStateChanged.publish({
        accountId,
        enabled: state.enabled,
        running: state.running,
        lastError: state.lastError ?? null,
      });
    }
  }

  stopPolling(accountId) {
    const timer = this.pollingTimers.get(accountId);
    if (timer) {
      clearInterval(timer);
      this.pollingTimers.delete(accountId);
    }
    this.longPollSessions.delete(accountId);
  }

  /** Проверяет входящие сообщения через User Long Poll API (user токен). */
  async checkMessages(accountId, accessToken) {
    let session = this.longPollSessions.get(accountId);

    if (!session) {
      // Получаем данные сессии Long Poll.
      session = await this.fetchLongPollServer(accountId, accessToken);
      this.longPollSessions.set(accountId, session);
    }

    let serverUrl = session.server;
    // VK API может вернуть сервер без протокола — добавляем https://.
    if (!serverUrl.startsWith('http://') && !serverUrl.startsWith('https://')) {
      serverUrl = 'https://' + serverUrl;
    }

    const url = new URL(serverUrl);
    url.searchParams.set('act', 'a_check');
    url.searchParams.set('key', session.key);
    url.searchParams.set('ts', String(session.ts ?? 0));
    url.searchParams.set('wait', '25');
    url.searchParams.set('mode', '2');
    url.searchParams.set('version', '3');

    const response = await fetch(url.toString(), { signal: AbortSignal.timeout(35_000) });
    const json = await response.json();

    if (json.failed) {
      if (json.failed === 1) {
        // История устарела — использовать новый ts.
        this.longPollSessions.set(accountId, { ...session, ts: json.ts });
        return;
      }

      if (json.failed === 2 || json.failed === 3) {
        // Ключ истёк или пользователь утрачен — перезапрашиваем сессию.
        const message = `Long Poll failed=${json.failed}`;
        logger.warn(`[бот] ${message} для аккаунта ${accountId}, перезапрос сессии`);
        this.states.set(accountId, {
          ...this.states.get(accountId),
          lastError: message,
        });
        this.#publishState(accountId);
        this.longPollSessions.delete(accountId);
        const newSession = await this.fetchLongPollServer(accountId, accessToken);
        this.longPollSessions.set(accountId, newSession);
        return;
      }

      throw new Error(`Long Poll failed=${json.failed}`);
    }

    session.ts = json.ts;
    this.longPollSessions.set(accountId, session);

    session.ts = json.ts;
    this.longPollSessions.set(accountId, session);

    for (const update of json.updates ?? []) {
      if (!Array.isArray(update) || update.length === 0) {
        continue;
      }

      const eventCode = update[0];

      // Сортируем события по типам — работаем только с новыми сообщениями (код 4).
      if (eventCode !== 4) {
        continue;
      }

      // Код 4 — новое сообщение.
      // Структура VK User Long Poll: [4, message_id, flags, peer_id(minor_id), timestamp, text, ...]
      if (update.length < 6) {
        continue;
      }

      const messageId = update[1];
      const flags = update[2];
      const peerId = update[3];
      const timestamp = update[4];
      const text = update[5] ?? '';

      logger.info(`[бот] сообщение message_id=${messageId} flags=${flags} peer_id=${peerId} для аккаунта ${accountId}: "${text}"`);

      const messageText = String(text).trim();

      // Команда .промо <код>
      const promoMatch = messageText.match(/^\.\s*промо\s+(.+)$/i);
      if (promoMatch && this.commandHandler) {
        const code = promoMatch[1].trim();

        // Только личные сообщения (не беседы, peer_id < 2000000000).
        if (peerId >= 2_000_000_000) {
          logger.info(`[бот] игнорируем сообщение из беседы peer_id=${peerId} для аккаунта ${accountId}`);
          return;
        }

        // Защита от дублирования одного и того же message_id.
        if (this.processedMessageIds.has(messageId)) {
          return;
        }
        this.processedMessageIds.add(messageId);

        // Очищаем старые записи (оставляем последние 1000).
        if (this.processedMessageIds.size > 1000) {
          const first = this.processedMessageIds.values().next().value;
          this.processedMessageIds.delete(first);
        }

        void this.commandHandler({
          accountId,
          peerId,
          messageId,
          code,
        });
      }
    }
  }

  /** Получает данные сессии Long Poll через messages.getLongPollServer. */
  async fetchLongPollServer(accountId, accessToken) {
    const response = await fetch(
      'https://api.vk.com/method/messages.getLongPollServer?' +
        new URLSearchParams({
          access_token: accessToken,
          v: '5.199',
          lp_version: '3',
        }),
    );

    if (!response.ok) {
      throw new Error(`VK API error: ${response.status}`);
    }

    const json = await response.json();

    if (json.error) {
      throw new Error(`VK API error: ${json.error.error_msg ?? json.error.error_code}`);
    }

    const { server, key, ts } = json.response ?? {};

    if (!server || !key) {
      throw new Error(`VK API error: не получены server/key для аккаунта ${accountId}`);
    }

    logger.info(`[бот] Long Poll сессия получена для аккаунта ${accountId}`);

    return { server, key, ts: ts ?? 0 };
  }

  /**
   * Обрабатывает команду .промо <код>: ожидает активации промокода,
   * ждёт 2 сек, удаляет отредактированное сообщение пользователя.
   * @param {number} accountId
   * @param {string} code
   * @param {number} peerId
   * @param {number} messageId
   * @param {string} accessToken
   */
  async handlePromoCommand(accountId, code, peerId, messageId, accessToken) {
    // Ожидаем, что обработчик команды (из GameHub) сам активирует промокод
    // через игровую сессию и отредактирует сообщение пользователя.
    // Здесь мы только ждем 2 секунды и удаляем отредактированное сообщение.
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    await this.deleteMessage(peerId, messageId, accessToken);
  }

  /** Редактирует сообщение через VK API (от имени игрока). Возвращает true при успехе. */
  async editMessage(peerId, messageId, text, accessToken) {
    try {
      const response = await fetch(
        'https://api.vk.com/method/messages.edit?' +
          new URLSearchParams({
            access_token: accessToken,
            v: '5.199',
            peer_id: String(peerId),
            message_id: String(messageId),
            message: text,
          }),
      );

      if (!response.ok) {
        logger.warn(`[бот] не удалось отредактировать сообщение peer ${peerId}: ${response.status}`);
        return false;
      }

      const json = await response.json();
      logger.info(`[бот] editMessage ответ VK API peer ${peerId} message_id ${messageId}: ${JSON.stringify(json)}`);
      if (json.error) {
        logger.warn(`[бот] не удалось отредактировать сообщение peer ${peerId}: ${json.error.error_msg ?? json.error.error_code}`);
        return false;
      }

      return true;
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      logger.warn(`[бот] не удалось отредактировать сообщение peer ${peerId}: ${raw}`);
      return false;
    }
  }

  /** Удаляет сообщение через VK API (от имени игрока). Возвращает true при успехе. */
  async deleteMessage(peerId, messageId, accessToken) {
    try {
      // Сначала получаем cmid (conversation message id) через messages.getById,
      // так как messages.delete требует cmids, а не message_id.
      const byIdResponse = await fetch(
        'https://api.vk.com/method/messages.getById?' +
          new URLSearchParams({
            access_token: accessToken,
            v: '5.199',
            message_ids: String(messageId),
          }),
      );

      if (!byIdResponse.ok) {
        logger.warn(`[бот] не удалось получить cmid сообщения peer ${peerId}: ${byIdResponse.status}`);
        return false;
      }

      const byIdJson = await byIdResponse.json();
      if (byIdJson.error) {
        logger.warn(`[бот] не удалось получить cmid сообщения peer ${peerId}: ${byIdJson.error.error_msg ?? byIdJson.error.error_code}`);
        return false;
      }

      const items = byIdJson.response?.items ?? [];
      const item = items.find((i) => i.id === messageId);
      const cmid = item?.conversation_message_id ?? null;

      if (!cmid) {
        logger.warn(`[бот] cmid не найден для message_id=${messageId} peer ${peerId}`);
        return false;
      }

      const response = await fetch(
        'https://api.vk.com/method/messages.delete?' +
          new URLSearchParams({
            access_token: accessToken,
            v: '5.199',
            peer_id: String(peerId),
            cmids: String(cmid),
            delete_for_all: '1',
          }),
      );

      if (!response.ok) {
        logger.warn(`[бот] не удалось удалить сообщение peer ${peerId} cmid=${cmid}: ${response.status}`);
        return false;
      }

      const json = await response.json();
      if (json.error) {
        logger.warn(`[бот] не удалось удалить сообщение peer ${peerId} cmid=${cmid}: ${json.error.error_msg ?? json.error.error_code}`);
        return false;
      }

      return true;
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      logger.warn(`[бот] не удалось удалить сообщение peer ${peerId}: ${raw}`);
      return false;
    }
  }
}

export const botService = new BotService();
