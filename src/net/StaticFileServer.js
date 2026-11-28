import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import { HttpResponder } from './HttpResponder.js';

/** Результат разрешения пути запроса. */
const Resolution = {
  FILE: 'file',
  FORBIDDEN: 'forbidden',
  MISSING: 'missing',
};

/**
 * Раздача собранной статики мини-приложения (режим SPA).
 *
 * Отдаёт файлы из каталога сборки, подставляет корневой `index.html`
 * для неизвестных путей и защищает от выхода за пределы каталога.
 */
export class StaticFileServer {
  #rootDir;

  constructor({ rootDir = null } = {}) {
    this.#rootDir = rootDir ? path.resolve(rootDir) : null;
  }

  /** Настроена ли раздача статики. */
  get isEnabled() {
    return this.#rootDir !== null;
  }

  /**
   * Пытается ответить на запрос файлом.
   *
   * @returns {boolean} `true`, если ответ отправлен (иначе — 404 на усмотрение вызывающего)
   */
  serve(pathname, res) {
    if (!this.#rootDir) {
      return false;
    }

    const { status, filePath } = this.#resolve(pathname);

    if (status === Resolution.FORBIDDEN) {
      HttpResponder.json(res, 403, { error: 'Forbidden' });
      return true;
    }

    if (status === Resolution.FILE) {
      HttpResponder.file(res, filePath);
      return true;
    }

    return this.#serveSpaFallback(res);
  }

  /** Отдаёт корневой `index.html` (фолбэк для клиентской маршрутизации). */
  #serveSpaFallback(res) {
    const indexFile = path.join(this.#rootDir, 'index.html');

    if (!existsSync(indexFile)) {
      return false;
    }

    HttpResponder.file(res, indexFile);
    return true;
  }

  /** Разрешает путь запроса в файл внутри каталога статики. */
  #resolve(pathname) {
    const requested = path.normalize(
      path.join(this.#rootDir, decodeURIComponent(pathname)),
    );

    // Защита от выхода за пределы каталога статики.
    if (!requested.startsWith(this.#rootDir)) {
      return { status: Resolution.FORBIDDEN, filePath: null };
    }

    if (existsSync(requested) && statSync(requested).isDirectory()) {
      const indexFile = path.join(requested, 'index.html');
      return existsSync(indexFile)
        ? { status: Resolution.FILE, filePath: indexFile }
        : { status: Resolution.MISSING, filePath: null };
    }

    return existsSync(requested)
      ? { status: Resolution.FILE, filePath: requested }
      : { status: Resolution.MISSING, filePath: null };
  }
}
