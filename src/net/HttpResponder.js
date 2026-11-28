import { createReadStream } from 'node:fs';
import path from 'node:path';

/** MIME-типы для раздачи статики мини-приложения. */
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/**
 * Формирование HTTP-ответов сервера.
 *
 * Единая точка знания о MIME-типах и формате JSON-ответов.
 */
export class HttpResponder {
  /** MIME-тип по расширению файла. */
  static mediaTypeFor(filePath) {
    return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  }

  /** Отправляет JSON-ответ. */
  static json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  /** Отправляет файл потоком с корректным MIME-типом. */
  static file(res, filePath) {
    res.writeHead(200, { 'Content-Type': HttpResponder.mediaTypeFor(filePath) });
    const stream = createReadStream(filePath);

    stream.on('error', () => {
      res.writeHead(404);
      res.end('Not found');
    });

    stream.pipe(res);
  }
}
