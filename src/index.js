/**
 * Точка входа сервера.
 *
 * Создаёт единственный экземпляр `AppServer` и запускает его.
 * Запуск: `npm start` (или `node src/index.js`) из папки `server`.
 * Конфигурация — через переменные окружения / файл `.env` (см. `.env.example`).
 */
import { AppServer } from './AppServer.js';
import { logger } from './logger.js';

const server = new AppServer();

server.start().catch((error) => {
  logger.error('Не удалось запустить сервер:', error);
  process.exitCode = 1;
});
