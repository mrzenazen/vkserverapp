/**
 * Протокол обмена между мини-приложением и сервером.
 *
 * Любое сообщение — конверт `{ type, payload, requestId? }`. `requestId`
 * клиент указывает, чтобы сопоставить ответ с запросом.
 *
 * Константы типов — это данные; разбор и проверки инкапсулирует
 * `MessageParser` (см. ниже).
 */
import { Service } from './core/index.js';

/** Сообщения клиента → сервера. */
export const ClientMessages = {
  /** Регистрация соединения за пользователем: `{ userId }`. */
  HELLO: 'hello',
  /** Полная синхронизация состояния аккаунтов: `{ accounts, selectedId, revision }`. */
  ACCOUNTS_SYNC: 'accounts:sync',
  /** Запрос текущего состояния аккаунтов с сервера. */
  ACCOUNTS_GET: 'accounts:get',
  /** Обновление баланса: `{ balance }`. */
  BALANCE_UPDATE: 'balance:update',
  /** Мини-игра: авторизация аккаунта в игре `{ accountId }`. */
  GAME_AUTH: 'game:auth',
  /** Мини-игра: разовый запрос состояния `{ accountId }`. */
  GAME_REFRESH: 'game:refresh',
  /** Мини-игра: включить поток обновлений `{ accountId, intervalMs? }`. */
  GAME_SUBSCRIBE: 'game:subscribe',
  /** Мини-игра: выключить поток обновлений `{ accountId }`. */
  GAME_UNSUBSCRIBE: 'game:unsubscribe',
  /** Мини-игра: завершить игровую сессию аккаунта `{ accountId }`. */
  GAME_LOGOUT: 'game:logout',
  /** Мини-игра: токен аккаунта заменён — сбросить игровую сессию `{ accountId }`. */
  GAME_TOKEN_UPDATE: 'game:token:update',
  /** Мини-игра: запустить скуп работников `{ accountId, minPrice, maxPrice }`. */
  GAME_BUYOUT_START: 'game:buyout:start',
  /** Мини-игра: запустить скуп на всех аккаунтах (те же поля, без accountId). */
  GAME_BUYOUT_START_ALL: 'game:buyout:start:all',
  /** Мини-игра: остановить скуп работников `{ accountId }`. */
  GAME_BUYOUT_STOP: 'game:buyout:stop',
  /** Мини-игра: остановить скуп на всех аккаунтах (без payload). */
  GAME_BUYOUT_STOP_ALL: 'game:buyout:stop:all',
  /** Мини-игра: очистить журнал действий `{ accountId }`. */
  GAME_LOG_CLEAR: 'game:log:clear',
  /** Мини-игра: подхватить живую сессию после перезахода `{ accountId, intervalMs? }`. */
  GAME_RESUME: 'game:resume',
  /** Мини-игра: список игроков топа `{ accountId }`. */
  GAME_TOP_GET: 'game:top:get',
  /** Мини-игра: список кланов `{ accountId }`. */
  GAME_GROUPS_GET: 'game:groups:get',
  /** Мини-игра: карточка игрока `{ accountId, vkid }`. */
  GAME_PLAYER_GET: 'game:player:get',
  /** Мини-игра: собрать доход `{ accountId }`. */
  GAME_INCOME: 'game:income:collect',
  /** Мини-игра: включить/выключить автосбор дохода `{ accountId, enabled }`. */
  GAME_INCOME_AUTO_COLLECT: 'game:income:auto:collect',
  /** Мини-игра: активировать промокод `{ accountId, code }`. */
  GAME_PROMO_ENTER: 'game:promo:enter',
  /** Включить/выключить локального бота аккаунта `{ accountId, enabled }`. */
  GAME_BOT_TOGGLE: 'game:bot:toggle',
  /** Настроить задержку удаления сообщения бота `{ accountId, delayMs }`. */
  GAME_BOT_DELETE_DELAY: 'game:bot:delete:delay',
  /** Запросить историю сборов дохода `{ accountId }`. */
  GAME_INCOME_HISTORY_GET: 'game:income:history:get',
  /** Проверка связи. */
  PING: 'ping',
};

/** Сообщения сервера → клиенту. */
export const ServerMessages = {
  /** Подтверждение регистрации: `{ userId, serverTime }`. */
  HELLO_OK: 'hello:ok',
  /** Актуальное состояние аккаунтов: `{ accounts, selectedId, revision }`. */
  ACCOUNTS_STATE: 'accounts:state',
  /** Подтверждение сохранения: `{ revision, savedAt }`. */
  ACCOUNTS_SAVED: 'accounts:saved',
  /** Актуальный баланс: `{ balance }`. */
  BALANCE_STATE: 'balance:state',
  /** Подтверждение обновления баланса: `{ balance, updatedAt }`. */
  BALANCE_UPDATED: 'balance:updated',
  /** Мини-игра: авторизация прошла `{ accountId, player }`. */
  GAME_AUTH_OK: 'game:auth:ok',
  /** Мини-игра: снимок состояния `{ accountId, snapshot, updatedAt }`. */
  GAME_STATE: 'game:state',
  /** Мини-игра: требуется другой токен/доступ `{ accountId, reason, message }`. */
  GAME_AUTH_REQUIRED: 'game:auth:required',
  /** Мини-игра: ошибка операции `{ accountId, code, message }`. */
  GAME_ERROR: 'game:error',
  /** Мини-игра: сводка массового запуска `{ results: [{ accountId, ok, error }] }`. */
  GAME_BUYOUT_ALL_RESULT: 'game:buyout:all',
  /** Мини-игра: записи журнала действий `{ accountId, entries, snapshot }`. */
  GAME_LOG: 'game:log',
  /** Мини-игра: новые покупки работников `{ accountId, purchases }`. */
  GAME_PURCHASES: 'game:purchases',
  /** Мини-игра: игроки топа рейтинга `{ accountId, members }`. */
  GAME_TOP: 'game:top',
  /** Мини-игра: список кланов `{ accountId, groups, myGroupVkid }`. */
  GAME_GROUPS: 'game:groups',
  /** Мини-игра: карточка игрока `{ accountId, player }`. */
  GAME_PLAYER: 'game:player',
  /** Мини-игра: доход собран `{ accountId, collected, balance }`. */
  GAME_INCOME_OK: 'game:income:ok',
  /** Мини-игра: промокод активирован `{ accountId, code, reward, balance }`. */
  GAME_PROMO_OK: 'game:promo:ok',
  /** Состояние локального бота аккаунта `{ accountId, enabled, running, lastError }`. */
  GAME_BOT_STATE: 'game:bot:state',
  /** История сборов дохода аккаунта `{ accountId, history: [{at, amount, balance}] }`. */
  GAME_INCOME_HISTORY: 'game:income:history',
  /** Ответ на ping: `{ serverTime }`. */
  PONG: 'pong',
  /** Ошибка обработки: `{ message, requestId? }`. */
  ERROR: 'error',
};

/**
 * Разбор и валидация сообщений протокола.
 *
 * Сервис без состояния: `MessageParser.getInstance()`.
 */
export class MessageParser extends Service {
  static #instance = null;

  /** Единственный экземпляр парсера. */
  static getInstance() {
    if (!MessageParser.#instance) {
      MessageParser.#instance = new MessageParser();
    }

    return MessageParser.#instance;
  }

  /** Разбирает сырое сообщение сокета в конверт (или `null`, если битое). */
  parse(raw) {
    try {
      const data = JSON.parse(raw);

      return data && typeof data.type === 'string' ? data : null;
    } catch {
      return null;
    }
  }

  /** Проверяет payload сообщения `accounts:sync`. */
  isValidAccountsPayload(payload) {
    if (!payload || !Array.isArray(payload.accounts)) {
      return false;
    }

    return payload.accounts.every(
      (account) =>
        account &&
        typeof account.id === 'number' &&
        typeof account.accessToken === 'string',
    );
  }

  /**
   * Проверяет payload настроек: плоский объект из простых значений
   * (строки, числа, булевы, null). Расширяется новыми ключами без правок сервера.
   */
  isValidSettingsPayload(settings) {
    if (settings === undefined || settings === null) {
      return true; // настройки опциональны
    }

    if (typeof settings !== 'object' || Array.isArray(settings)) {
      return false;
    }

    const keys = Object.keys(settings);

    if (keys.length > 30) {
      return false;
    }

    return keys.every((key) => {
      const value = settings[key];

      return (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        value === null
      );
    });
  }

  /**
   * Проверяет payload игрового сообщения: обязателен числовой `accountId`
   * (идентификатор ВК-аккаунта, выбранного в мини-приложении).
   */
  isValidGamePayload(payload) {
    if (!payload || typeof payload !== 'object') {
      return false;
    }

    const accountId = Number(payload.accountId);
    return Number.isFinite(accountId) && accountId > 0;
  }

  /**
   * Разбирает payload скупа: `accountId` + диапазон цены + место закупки.
   *
   * Пустая нижняя граница означает `0`, пустая верхняя — «без ограничения».
   * `place` — `market` (по умолчанию) или `top` (обход топа игроков);
   * для `top` дополнительно: `mode` — `filter` (фильтр цены, по умолчанию)
   * или `ratio` (по соотношению цены-прибыли), `maxSpend` — лимит суммы
   * покупок в режиме `ratio` (`null` — без лимита).
   *
   * @param {object} payload сообщение `game:buyout:start`.
   * @param {{requireAccount?: boolean}} [options] `requireAccount: false` —
   *   для массового запуска, где аккаунт выбирает сервер.
   *
    * @returns {{accountId: number, minPrice: number, maxPrice: number,
    *   place: 'market'|'top', mode: 'filter'|'ratio', maxSpend: number|null,
    *   minBalance: number|null, maxBuy: number|null, workersLimit: number|null,
    *   excludeGroups: number[], excludePlayers: number[], priorityPlayers: number[]} | null}
    */
  parseBuyoutStart(payload, { requireAccount = true } = {}) {
    if (!payload || typeof payload !== 'object') {
      return null;
    }

    if (requireAccount && !this.isValidGamePayload(payload)) {
      return null;
    }

    const minPrice = payload.minPrice === undefined || payload.minPrice === null || payload.minPrice === ''
      ? 0
      : Number(payload.minPrice);

    const hasMax = payload.maxPrice !== undefined && payload.maxPrice !== null && payload.maxPrice !== '';
    const maxPrice = hasMax ? Number(payload.maxPrice) : Number.MAX_SAFE_INTEGER;

    if (!Number.isFinite(minPrice) || minPrice < 0) {
      return null;
    }

    if (!Number.isFinite(maxPrice) || maxPrice < minPrice) {
      return null;
    }

    const place = payload.place === undefined || payload.place === null || payload.place === ''
      ? 'market'
      : String(payload.place);

    if (place !== 'market' && place !== 'top') {
      return null;
    }

    const mode = payload.mode === undefined || payload.mode === null || payload.mode === ''
      ? 'filter'
      : String(payload.mode);

    if (mode !== 'filter' && mode !== 'ratio') {
      return null;
    }

    let maxSpend = null;
    if (payload.maxSpend !== undefined && payload.maxSpend !== null && payload.maxSpend !== '') {
      maxSpend = Number(payload.maxSpend);

      if (!Number.isFinite(maxSpend) || maxSpend <= 0) {
        return null;
      }
    }

    // Остаток на балансе, ниже которого скуп останавливается (`null` — без лимита).
    let minBalance = null;
    if (
      payload.minBalance !== undefined &&
      payload.minBalance !== null &&
      payload.minBalance !== ''
    ) {
      minBalance = Number(payload.minBalance);

      if (!Number.isFinite(minBalance) || minBalance < 0) {
        return null;
      }
    }

    // Максимальное количество работников к покупке за запуск (`null` — без лимита).
    let maxBuy = null;
    if (payload.maxBuy !== undefined && payload.maxBuy !== null && payload.maxBuy !== '') {
      maxBuy = Number(payload.maxBuy);

      if (!Number.isFinite(maxBuy) || maxBuy <= 0) {
        return null;
      }

      maxBuy = Math.trunc(maxBuy);
    }

    // Лимит работников на аккаунте: скуп идёт «доfill до максимума» и,
    // если игра уже отказала по лимиту, перепроверяет его раз в 10 минут.
    let workersLimit = null;
    if (
      payload.workersLimit !== undefined &&
      payload.workersLimit !== null &&
      payload.workersLimit !== ''
    ) {
      workersLimit = Number(payload.workersLimit);

      if (!Number.isFinite(workersLimit) || workersLimit <= 0) {
        return null;
      }

      workersLimit = Math.trunc(workersLimit);
    }

    return {
      accountId: Number(payload.accountId),
      minPrice,
      maxPrice,
      place,
      mode,
      maxSpend,
      minBalance,
      maxBuy,
      workersLimit,
      excludeGroups: MessageParser.parseExcludeGroups(payload.excludeGroups),
      excludePlayers: MessageParser.parseExcludeGroups(payload.excludePlayers),
      priorityPlayers: MessageParser.parseExcludeGroups(payload.priorityPlayers),
    };
  }

  /**
   * Разбирает список исключённых кланов: массив чисел или объектов `{ vkid }`.
   * Некорректные значения отбрасываются.
   *
   * @returns {number[]}
   */
  static parseExcludeGroups(value) {
    if (!Array.isArray(value)) {
      return [];
    }

    const seen = new Set();
    const groups = [];

    for (const item of value) {
      const vkid = Number(item?.vkid ?? item);

      if (!Number.isFinite(vkid) || vkid <= 0 || seen.has(vkid)) {
        continue;
      }

      seen.add(vkid);
      groups.push(vkid);
    }

    return groups;
  }

  /**
   * Разбирает payload запроса карточки игрока: `accountId` + `vkid`.
   *
   * @returns {{accountId: number, vkid: number} | null}
   */
  parsePlayerGet(payload) {
    if (!this.isValidGamePayload(payload)) {
      return null;
    }

    const vkid = Number(payload.vkid);

    if (!Number.isFinite(vkid) || vkid <= 0) {
      return null;
    }

    return { accountId: Number(payload.accountId), vkid };
  }

  /**
   * Разбирает payload активации промокода: `accountId` + `code`.
   *
   * @returns {{accountId: number, code: string} | null}
   */
  parsePromoEnter(payload) {
    if (!this.isValidGamePayload(payload)) {
      return null;
    }

    const code = String(payload.code ?? '').trim();

    if (!code) {
      return null;
    }

    return { accountId: Number(payload.accountId), code };
  }
}
