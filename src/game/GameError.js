/** Коды ошибок игрового слоя — единый словарь для сервера и клиента. */
export const GameErrorCode = {
  /** VK-токен привязан к другому IP. */
  IP_BOUND: 'ip-bound',
  /** Токен отозван или недействителен. */
  TOKEN_INVALID: 'token-invalid',
  /** Игра не установлена у владельца токена. */
  NOT_INSTALLED: 'not-installed',
  /** Игровой модуль недоступен на сервере (не найден или не загрузился). */
  MODULE_MISSING: 'module-missing',
  /** Игра отклонила покупку: не хватает монет на балансе. */
  INSUFFICIENT_FUNDS: 'insufficient-funds',
  /** Игра запрещает покупку у игрока из со-клана — такого пропускаем. */
  COCLAN_BUY_FORBIDDEN: 'coclan-buy-forbidden',
  /** Работник закован владельцем («под цепями») — купить нельзя. */
  WORKER_FETTERED: 'worker-fettered',
  /**
   * Игра достигла максимума работников: «Превышено максимальное количество
   * работников». Покупка невозможна в принципе — скуп останавливаем.
   */
  MAX_WORKERS_REACHED: 'max-workers-reached',
  /** Игра ограничила частоту запросов. */
  RATE_LIMIT: 'rate-limit',
  /** У аккаунта нет токена доступа. */
  NO_TOKEN: 'no-token',
  /** Сессия игры ещё не авторизована. */
  NOT_AUTHORIZED: 'not-authorized',
  /** Аккаунт не найден в списке пользователя. */
  ACCOUNT_NOT_FOUND: 'account-not-found',
  /** Некорректные данные запроса. */
  BAD_REQUEST: 'bad-request',
  /** Соединение не зарегистрировано (`hello` не отправлен). */
  NO_SESSION: 'no-session',
  /** Сессия истекла (длительность или бездействие). */
  SESSION_EXPIRED: 'session-expired',
  /** Непредвиденная ошибка. */
  UNKNOWN: 'unknown',
};

/** Коды, при которых нужен другой доступ к игре, а не повтор запроса. */
const AUTH_CODES = new Set([
  GameErrorCode.IP_BOUND,
  GameErrorCode.TOKEN_INVALID,
  GameErrorCode.NOT_INSTALLED,
  GameErrorCode.NO_TOKEN,
  GameErrorCode.NOT_AUTHORIZED,
  GameErrorCode.SESSION_EXPIRED,
]);

/**
 * Ошибка игрового слоя.
 *
 * Всегда несёт машинный `code` и готовое сообщение для пользователя,
 * поэтому наружу отдаётся через `toPayload()` без дополнительной обработки.
 */
export class GameError extends Error {
  constructor(code, message, { accountId = null, cause = null } = {}) {
    super(message);
    this.name = 'GameError';
    this.code = code;
    this.accountId = accountId;
    this.cause = cause;
  }

  /** `true`, если проблему решает другой доступ к игре (а не повтор). */
  get requiresAuth() {
    return AUTH_CODES.has(this.code);
  }

  /** Полезная нагрузка для сообщения клиенту. */
  toPayload() {
    return {
      code: this.code,
      reason: this.code,
      message: this.message,
      ...(this.accountId === null ? {} : { accountId: this.accountId }),
    };
  }
}
