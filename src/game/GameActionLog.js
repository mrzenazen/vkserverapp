import { Observable } from '../core/index.js';

/** Уровень записи журнала действий. */
export const GameLogLevel = {
  INFO: 'info',
  ERROR: 'error',
};

/**
 * Журнал действий по игровому аккаунту.
 *
 * Хранит последние записи (новые первыми) и публикует каждую новую запись
 * через `appended`, поэтому транспорт узнаёт о ней без опроса.
 *
 * Формат строки: `[ ID:<accountId>] [ДД.ММ.ГГГГ ЧЧ:ММ] <текст>`.
 */
export class GameActionLog {
  /** Сколько последних записей храним в памяти. */
  static LIMIT = 200;

  #entries = [];
  #lastId = 0;

  constructor({ accountId }) {
    /** Идентификатор аккаунта (он же ID игрока). */
    this.accountId = Number(accountId);
    /** Публикует новую запись журнала. */
    this.appended = new Observable();
  }

  /** Добавляет запись указанного уровня. */
  append(level, message, at = Date.now()) {
    const entry = {
      id: (this.#lastId += 1),
      at,
      level,
      text: GameActionLog.format(this.accountId, at, message),
    };

    this.#entries.unshift(entry);

    if (this.#entries.length > GameActionLog.LIMIT) {
      this.#entries.length = GameActionLog.LIMIT;
    }

    this.appended.publish(entry);

    return entry;
  }

  /** Записывает успешное действие. */
  info(message) {
    return this.append(GameLogLevel.INFO, message);
  }

  /** Записывает ошибку. */
  error(message) {
    return this.append(GameLogLevel.ERROR, `ОШИБКА! ${message}`);
  }

  /** Снимок журнала (новые записи первыми). */
  snapshot() {
    return [...this.#entries];
  }

  /** Очищает журнал (по запросу пользователя); `#lastId` не сбрасывается. */
  clear() {
    this.#entries = [];
  }

  /** Строка журнала в формате отображения. */
  static format(accountId, at, message) {
    return `[ ID:${accountId}] [${GameActionLog.timestamp(at)}] ${message}`;
  }

  /** Дата и время в формате `ДД.ММ.ГГГГ ЧЧ:ММ`. */
  static timestamp(at) {
    const date = new Date(at);
    const pad = (value) => String(value).padStart(2, '0');

    return (
      `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}`
    );
  }
}
