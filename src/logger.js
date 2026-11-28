/**
 * Класс простого логгера сервера.
 *
 * Единая точка вывода диагностики: уровень (info/warn/error) и время
 * добавляются автоматически.
 */
export class Logger {
  /** Текущее время в формате ISO. */
  static stamp() {
    return new Date().toISOString();
  }

  info(...args) {
    console.log(`[${Logger.stamp()}] [INFO] `, ...args);
  }

  warn(...args) {
    console.warn(`[${Logger.stamp()}] [WARN] `, ...args);
  }

  error(...args) {
    console.error(`[${Logger.stamp()}] [ERROR]`, ...args);
  }
}

/** Общий логгер сервера. */
export const logger = new Logger();
