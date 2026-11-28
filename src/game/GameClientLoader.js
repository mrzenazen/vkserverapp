import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { SERVER_ROOT } from '../config.js';
import { Service } from '../core/index.js';
import { GameError, GameErrorCode } from './GameError.js';

/**
 * Загрузчик клиента игры «Работники 2.0» (модуль `slaves2GIGA`).
 *
 * Модуль игры скопирован внутрь сервера в `server/vendor/slaves/api/`
 * и не зависит от внешнего репозитория. Сборка мини-приложения от него
 * не зависит, а сбой загрузки не роняет сервер.
 *
 * Одиночка: `GameClientLoader.getInstance()`.
 */
export class GameClientLoader extends Service {
  static #instance = null;

  #module = null;

  /** Единственный экземпляр загрузчика. */
  static getInstance() {
    if (!GameClientLoader.#instance) {
      GameClientLoader.#instance = new GameClientLoader();
    }

    return GameClientLoader.#instance;
  }

  /**
   * Кандидаты расположения модуля игры (первый существующий побеждает):
   *  1. `server/vendor/slaves/api/index.mjs` — модуль скопирован к серверу;
   *  2. `GAME_API_MODULE` из окружения — явный путь (опционально).
   */
  get candidates() {
    return [
      process.env.GAME_API_MODULE ? path.resolve(process.env.GAME_API_MODULE) : null,
      path.resolve(SERVER_ROOT, 'vendor', 'slaves', 'api', 'index.mjs'),
    ].filter(Boolean);
  }

  /** Путь к найденному модулю игры. */
  resolvePath() {
    const candidates = this.candidates;
    const found = candidates.find((candidate) => existsSync(candidate));

    if (!found) {
      throw new GameError(
        GameErrorCode.MODULE_MISSING,
        `не удалось найти игровой модуль. Проверено: ${candidates.join(' | ')}. ` +
          'Задайте путь переменной GAME_API_MODULE.',
      );
    }

    return found;
  }

  /** Загружает (однократно) и возвращает модуль игры. */
  async load() {
    if (this.#module) {
      return this.#module;
    }

    const modulePath = this.resolvePath();

    try {
      this.#module = await import(pathToFileURL(modulePath).href);
    } catch (error) {
      throw new GameError(
        GameErrorCode.MODULE_MISSING,
        `не удалось загрузить игровой модуль «${modulePath}»: ${error.message}`,
        { cause: error },
      );
    }

    return this.#module;
  }
}
