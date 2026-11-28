import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Корень серверной части (папка `server`). */
export const SERVER_ROOT = path.resolve(__dirname, '..');

/** Значения по умолчанию. */
const DEFAULTS = {
  port: 8080,
  host: '0.0.0.0',
  wsPath: '/ws',
};

/**
 * Конфигурация сервера.
 *
 * Класс читает `.env` (не перезаписывая уже установленные переменные
 * окружения), применяет значения по умолчанию и отдаёт готовый набор
 * настроек. Создаётся один раз — `Config.getInstance()`.
 */
export class Config {
  static #instance = null;

  constructor({ port, host, wsPath, dataFile, staticDir, vkAuth }) {
    /** Порт HTTP + WebSocket. */
    this.port = port;
    /** Адрес, который слушает сервер. */
    this.host = host;
    /** Путь, по которому принимаются WebSocket-соединения. */
    this.wsPath = wsPath;
    /** Файл хранилища состояния. */
    this.dataFile = dataFile;
    /**
     * Папка со статикой мини-приложения (`../build` после `npm run build`).
     * Если не задана — HTTP отдаёт только `/health`.
     */
    this.staticDir = staticDir;
    /**
     * Ключи приложения VK ID для OAuth-авторизации (`VK_CLIENT_ID` /
     * `VK_CLIENT_SECRET` из окружения). Секрет НЕ покидает сервер.
     * `enabled: false` — авторизация через VK ID недоступна.
     */
    this.vkAuth = vkAuth;
  }

  /** Единственный экземпляр конфигурации. */
  static getInstance() {
    if (!Config.#instance) {
      Config.#instance = Config.#load();
    }

    return Config.#instance;
  }

  /** Собирает конфигурацию из окружения и значений по умолчанию. */
  static #load() {
    Config.#loadEnvFile();

    return new Config({
      port: Config.#readInt(process.env.PORT, DEFAULTS.port),
      host: process.env.HOST ?? DEFAULTS.host,
      wsPath: process.env.WS_PATH ?? DEFAULTS.wsPath,
      // Относительные пути окружения приводим к абсолютным: итог не зависит
      // от каталога, из которого запущен процесс.
      dataFile: process.env.DATA_FILE
        ? path.resolve(process.env.DATA_FILE)
        : path.join(SERVER_ROOT, 'data', 'state.json'),
      staticDir: process.env.STATIC_DIR ? path.resolve(process.env.STATIC_DIR) : null,
      // Ключи VK ID (OAuth): секрет живёт только на сервере.
      vkAuth: {
        clientId: process.env.VK_CLIENT_ID ?? '',
        clientSecret: process.env.VK_CLIENT_SECRET ?? '',
        scope: process.env.VK_OAUTH_SCOPE ?? '',
      },
    });
  }

  /**
   * Загружает `.env` из корня сервера, не перезаписывая уже установленные
   * переменные окружения. Зависимость от `dotenv` не нужна.
   */
  static #loadEnvFile() {
    try {
      const raw = readFileSync(path.join(SERVER_ROOT, '.env'), 'utf8');

      for (const line of raw.split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);

        if (match && process.env[match[1]] === undefined) {
          process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
        }
      }
    } catch {
      // Файл `.env` не обязателен — работаем на значениях по умолчанию.
    }
  }

  /** Разбирает целое число из переменной окружения. */
  static #readInt(value, fallback) {
    const parsed = Number.parseInt(value ?? '', 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
}

/** Общая конфигурация сервера. */
export const config = Config.getInstance();
