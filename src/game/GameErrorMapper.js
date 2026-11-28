import { Service } from '../core/index.js';
import { GameError, GameErrorCode } from './GameError.js';

/**
 * Правила распознавания «сырых» ошибок игрового API.
 *
 * Таблица данных: если сообщение содержит `match`, ошибка получает
 * соответствующий `code` и готовый текст для пользователя.
 */
const RULES = [
  {
    match: 'another ip address',
    code: GameErrorCode.IP_BOUND,
    message:
      'VK-токен привязан к другому IP. Войдите в игру с устройства пользователя или добавьте аккаунт заново.',
  },
  {
    match: ['revoke access', 'invalid access_token', 'user authorization failed'],
    code: GameErrorCode.TOKEN_INVALID,
    message: 'VK-токен аккаунта недействителен — добавьте аккаунт заново.',
  },
  {
    match: 'webview_url',
    code: GameErrorCode.NOT_INSTALLED,
    message: 'В этом аккаунте не установлена игра «Работники 2.0».',
  },
  {
    match: 'игровой модуль',
    code: GameErrorCode.MODULE_MISSING,
    message: 'Игровой модуль недоступен на сервере — обратитесь к администрации.',
  },
  {
    // Локальный баланс устарел: игра отказывает в покупке точнее нашей проверки.
    match: 'недостаточно монет',
    code: GameErrorCode.INSUFFICIENT_FUNDS,
    message: 'Недостаточно монет на балансе — игра отклонила покупку.',
  },
  {
    // Покупка у игрока из со-клана запрещена правилами игры — пропускаем его.
    // Текст игры в разных местах пишется и с дефисом, и без.
    match: ['со-клана', 'соклана', 'co-клана'],
    code: GameErrorCode.COCLAN_BUY_FORBIDDEN,
    message: 'Игра запрещает покупку у со-клана.',
  },
  {
    // Работник закован владельцем — у такого игрока, как правило, закованы
    // все работники: пропускаем его целиком.
    match: ['под цепями', 'в цепях'],
    code: GameErrorCode.WORKER_FETTERED,
    message: 'Работник под цепями — купить его нельзя.',
  },
  {
    // Игра не даёт купить ещё одного работника: достигнут её лимит.
    // Дальше покупать бессмысленно — скуп по этой причине останавливается.
    match: ['превышено максимальное количество работников', 'максимальное количество работников'],
    code: GameErrorCode.MAX_WORKERS_REACHED,
    message: 'Достигнуто максимальное количество работников — игра больше не даёт покупать.',
  },
  {
    match: '429',
    code: GameErrorCode.RATE_LIMIT,
    message: 'Игра ограничила частоту запросов — попробуйте через минуту.',
  },
  {
    match: 'rate limit',
    code: GameErrorCode.RATE_LIMIT,
    message: 'Игра ограничила частоту запросов — попробуйте через минуту.',
  },
  {
    // Ответ «слишком часто» может прийти и статусом 400 — это тоже лимит.
    match: 'слишком часто',
    code: GameErrorCode.RATE_LIMIT,
    message: 'Игра ограничила частоту запросов — попробуйте через минуту.',
  },
];

/**
 * Преобразование ошибок игрового API в понятные `GameError`.
 *
 * Одиночка без состояния: `GameErrorMapper.getInstance()`.
 */
export class GameErrorMapper extends Service {
  static #instance = null;

  /** Единственный экземпляр маппера. */
  static getInstance() {
    if (!GameErrorMapper.#instance) {
      GameErrorMapper.#instance = new GameErrorMapper();
    }

    return GameErrorMapper.#instance;
  }

  /** Приводит произвольную ошибку к `GameError`. */
  map(error, { accountId = null } = {}) {
    // Уже размеченная ошибка с известным кодом — не переписываем.
    if (error instanceof GameError && error.code !== GameErrorCode.UNKNOWN) {
      return error;
    }

    const raw = String(error?.message ?? error ?? '').trim();
    const rule = GameErrorMapper.#findRule(raw);

    if (rule) {
      return new GameError(rule.code, rule.message, { accountId, cause: error });
    }

    // `GameError` без кода (например, созданный выше по стеку) — пробуем
    // доопределить по тексту, иначе он так и останется `unknown`.
    if (error instanceof GameError) {
      return error;
    }

    return new GameError(
      GameErrorCode.UNKNOWN,
      raw ? `Не удалось получить данные игры: ${raw}` : 'Не удалось получить данные игры.',
      { accountId, cause: error },
    );
  }

  /** Ищет правило по тексту ошибки (регистр не важен). */
  static #findRule(raw) {
    const lower = raw.toLowerCase();

    return (
      RULES.find((item) => {
        const matches = Array.isArray(item.match) ? item.match : [item.match];
        return matches.some((m) => lower.includes(m));
      }) ?? null
    );
  }
}
