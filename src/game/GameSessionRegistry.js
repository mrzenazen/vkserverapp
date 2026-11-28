import { Service } from '../core/index.js';
import { logger } from '../logger.js';
import { GameSession } from './GameSession.js';

/** Максимум сессий на одного пользователя (защита от DoS). */
const MAX_SESSIONS_PER_USER = 10;

/** Периодичность проверки на застарелые сессии (1 минута). */
const STALE_CHECK_INTERVAL_MS = 60 * 1_000;

/**
 * Реестр игровых сессий: `Map<appUserId, Map<accountId, GameSession>>`.
 *
 * `appUserId` — пользователь мини-приложения, `accountId` — один из его
 * ВК-аккаунтов. Так данные игры каждого пользователя изолированы, а разные
 * аккаунты одного пользователя не мешают друг другу.
 *
 * Одиночка: `GameSessionRegistry.getInstance()`.
 */
export class GameSessionRegistry extends Service {
  static #instance = null;

  #byUser = new Map();
  #staleTimer = null;

  /** Единственный экземпляр реестра. */
  static getInstance() {
    if (!GameSessionRegistry.#instance) {
      GameSessionRegistry.#instance = new GameSessionRegistry();
    }

    return GameSessionRegistry.#instance;
  }

  /** Запускает периодическую проверку на застарелые сессии. */
  startStaleCheck() {
    if (this.#staleTimer) {
      return;
    }

    this.#staleTimer = setInterval(() => {
      this.#checkStaleSessions();
    }, STALE_CHECK_INTERVAL_MS);

    logger.info('[реестр] проверка на застарелые сессии: каждые 60 сек');
  }

  /** Останавливает проверку на застарелые сессии. */
  stopStaleCheck() {
    if (this.#staleTimer) {
      clearInterval(this.#staleTimer);
      this.#staleTimer = null;
    }
  }

  /** Проверяет все сессии на истечение срока. */
  #checkStaleSessions() {
    let cleaned = 0;

    for (const [userId, sessions] of this.#byUser) {
      for (const [accountId, session] of sessions) {
        if (session.isStale) {
          logger.info(
            `[реестр] пользователь ${userId}: сессия аккаунта ${accountId} истекла — удаляю`,
          );
          session.dispose();
          sessions.delete(accountId);
          cleaned++;
        }
      }
    }

    if (cleaned > 0) {
      logger.info(`[реестр] очищено ${cleaned} застарелых сессий`);
    }
  }

  /** Удаляет все сессии пользователя. */
  #removeAllSessions(userId, sessions) {
    for (const [accountId, session] of sessions) {
      session.dispose();
      logger.info(
        `[реестр] пользователь ${userId}: сессия аккаунта ${accountId} удалена`,
      );
    }
    sessions.clear();
  }

  /** Сессия пользователя по аккаунту (или `null`). */
  get(userId, accountId) {
    return this.#byUser.get(userId)?.get(Number(accountId)) ?? null;
  }

  /** Возвращает существующую сессию аккаунта или создаёт новую. */
  ensure(userId, { accountId, token, purchases = [] }) {
    const key = Number(accountId);
    let sessions = this.#byUser.get(userId);

    if (!sessions) {
      sessions = new Map();
      this.#byUser.set(userId, sessions);
    }

    // Проверяем лимит сессий
    if (!sessions.has(key) && sessions.size >= MAX_SESSIONS_PER_USER) {
      // Удаляем самую застарелую сессию
      this.#evictStalestSession(userId, sessions);
    }

    let session = sessions.get(key);

    if (!session) {
      session = new GameSession({
        userId,
        accountId: key,
        token,
        purchases,
        log: (message) => logger.info(`[игра] ${message}`),
      });
      sessions.set(key, session);
      logger.info(`[реестр] пользователь ${userId}: создана сессия аккаунта ${key}`);
    } else if (session.setToken(token)) {
      // Токен обновился — сессия со старым токеном сброшена, будет переподключение.
      logger.info(`[реестр] пользователь ${userId}: обновлён токен аккаунта ${key}`);
    }

    return session;
  }

  /** Удаляет самую застарелую сессию из списка. */
  #evictStalestSession(userId, sessions) {
    let oldestKey = null;
    let oldestTime = Infinity;

    for (const [accountId, session] of sessions) {
      if (session.updatedAt < oldestTime) {
        oldestTime = session.updatedAt;
        oldestKey = accountId;
      }
    }

    if (oldestKey !== null) {
      const evicted = sessions.get(oldestKey);
      evicted?.dispose();
      sessions.delete(oldestKey);
      logger.info(
        `[реестр] пользователь ${userId}: evict сессия аккаунта ${oldestKey} (лимит: ${MAX_SESSIONS_PER_USER})`,
      );
    }
  }

  /** Все сессии пользователя. */
  listForUser(userId) {
    return [...(this.#byUser.get(userId)?.values() ?? [])];
  }

  /** Удаляет сессию аккаунта. */
  remove(userId, accountId) {
    const sessions = this.#byUser.get(userId);

    if (!sessions) {
      return;
    }

    const key = Number(accountId);
    sessions.get(key)?.dispose();
    sessions.delete(key);

    if (sessions.size === 0) {
      this.#byUser.delete(userId);
    }
  }

  /** Останавливает опрос всех сессий пользователя (данные сохраняются). */
  pauseUser(userId) {
    this.listForUser(userId).forEach((session) => session.stopPolling());
  }

  /** Полностью очищает сессии пользователя. */
  removeUser(userId) {
    const sessions = this.#byUser.get(userId);
    if (sessions) {
      this.#removeAllSessions(userId, sessions);
      this.#byUser.delete(userId);
    }
  }

  /** Возвращает количество сессий. */
  get sessionCount() {
    let count = 0;
    for (const sessions of this.#byUser.values()) {
      count += sessions.size;
    }
    return count;
  }

  /** Возвращает количество пользователей. */
  get userCount() {
    return this.#byUser.size;
  }

  /** Освобождает все ресурсы. */
  dispose() {
    this.stopStaleCheck();
    this.removeUser('*'); // Удаляем всех пользователей
  }
}
