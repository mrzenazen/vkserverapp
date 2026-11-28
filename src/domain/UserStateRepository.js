import { config } from '../config.js';
import { Service } from '../core/index.js';
import { StateStore } from '../store.js';
import { UserState } from './UserState.js';
import { DATA_SCHEMA_VERSION, migrateState } from './schema.js';

/**
 * Репозиторий состояний пользователей.
 *
 * Держит модели в памяти, восстанавливает их из файла при старте и
 * сохраняет на диск атомарно (через `StateStore`).
 * Одиночка: `UserStateRepository.getInstance()`.
 */
export class UserStateRepository extends Service {
  static #instance = null;

  #users = new Map();
  #store = new StateStore(config.dataFile);

  /** Единственный экземпляр репозитория. */
  static getInstance() {
    if (!UserStateRepository.#instance) {
      UserStateRepository.#instance = new UserStateRepository();
    }

    return UserStateRepository.#instance;
  }

  /** Загружает состояние с диска. */
  async load() {
    const raw = await this.#store.load();
    // Файл старого формата прогоняется через миграции до текущей версии схемы.
    const state = migrateState(raw);
    const users = state.users ?? {};

    this.#users = new Map(
      Object.entries(users).map(([userId, data]) => [userId, UserState.fromJSON(data)]),
    );
  }

  /** Состояние пользователя (создаётся при первом обращении). */
  get(userId) {
    let state = this.#users.get(userId);

    if (!state) {
      state = UserState.create();
      this.#users.set(userId, state);
    }

    return state;
  }

  /** Аккаунт пользователя по идентификатору (или `null`). */
  findAccount(userId, accountId) {
    return this.get(userId).findAccount(accountId);
  }

  /** Количество известных пользователей. */
  count() {
    return this.#users.size;
  }

  /** История покупок аккаунта (для восстановления сессии). */
  getGamePurchases(userId, accountId) {
    return this.get(userId).getGamePurchases(accountId);
  }

  /** Запоминает историю покупок аккаунта. */
  setGamePurchases(userId, accountId, purchases) {
    this.get(userId).setGamePurchases(accountId, purchases);
  }

  /** Забывает историю покупок аккаунта. */
  clearGamePurchases(userId, accountId) {
    this.get(userId).clearGamePurchases(accountId);
  }

  /** «Итого» по устаревшим покупкам аккаунта. */
  getGamePurchaseTotals(userId, accountId) {
    return this.get(userId).getGamePurchaseTotals(accountId);
  }

  /** Запоминает агрегат устаревших покупок аккаунта. */
  setGamePurchaseTotals(userId, accountId, totals) {
    this.get(userId).setGamePurchaseTotals(accountId, totals);
  }

  /** Забывает агрегат устаревших покупок аккаунта. */
  clearGamePurchaseTotals(userId, accountId) {
    this.get(userId).clearGamePurchaseTotals(accountId);
  }

  /** Настройки активного скупа аккаунта (или `null`). */
  getGameBuyout(userId, accountId) {
    return this.get(userId).getGameBuyout(accountId);
  }

  /** Запоминает активный скуп аккаунта (для восстановления после рестарта). */
  setGameBuyout(userId, accountId, settings) {
    this.get(userId).setGameBuyout(accountId, settings);
  }

  /** Забывает активный скуп аккаунта (скуп остановлен пользователем). */
  clearGameBuyout(userId, accountId) {
    this.get(userId).clearGameBuyout(accountId);
  }

  /** Флаг автосбора дохода аккаунта (или `null` — не задан, по умолчанию включён). */
  getGameIncomeAutoCollect(userId, accountId) {
    return this.get(userId).getGameIncomeAutoCollect(accountId);
  }

  /** Запоминает флаг автосбора дохода аккаунта. */
  setGameIncomeAutoCollect(userId, accountId, enabled) {
    this.get(userId).setGameIncomeAutoCollect(accountId, enabled);
  }

  /** Забывает флаг автосбора дохода аккаунта. */
  clearGameIncomeAutoCollect(userId, accountId) {
    this.get(userId).clearGameIncomeAutoCollect(accountId);
  }

  /** Флаг локального бота аккаунта (или `null` — не задан, по умолчанию выключен). */
  getGameBotEnabled(userId, accountId) {
    return this.get(userId).getGameBotEnabled(accountId);
  }

  /** Запоминает флаг локального бота аккаунта. */
  setGameBotEnabled(userId, accountId, enabled) {
    this.get(userId).setGameBotEnabled(accountId, enabled);
  }

  /** Забывает флаг локального бота аккаунта. */
  clearGameBotEnabled(userId, accountId) {
    this.get(userId).clearGameBotEnabled(accountId);
  }

  /** Все идентификаторы известных пользователей. */
  userIds() {
    return [...this.#users.keys()];
  }

  /** Находит userId по accountId (ищет среди всех пользователей). */
  findUserIdByAccountId(accountId) {
    for (const userId of this.#users.keys()) {
      if (this.get(userId).findAccount(accountId)) {
        return userId;
      }
    }
    return null;
  }

  /** Время последнего сбора дохода аккаунта (мс) или 0. */
  getGameIncomeLastCollectedAt(userId, accountId) {
    return this.get(userId).getGameIncomeLastCollectedAt(accountId);
  }

  /** Запоминает время последнего сбора дохода аккаунта. */
  setGameIncomeLastCollectedAt(userId, accountId, timestamp) {
    this.get(userId).setGameIncomeLastCollectedAt(accountId, timestamp);
  }

  /** История сборов дохода аккаунта (последние 5 записей). */
  getGameIncomeHistory(userId, accountId) {
    return this.get(userId).getGameIncomeHistory(accountId);
  }

  /** Добавляет запись о сборе дохода аккаунта. */
  addGameIncomeHistoryEntry(userId, accountId, entry) {
    this.get(userId).addGameIncomeHistoryEntry(accountId, entry);
  }

  /** Забывает историю сборов дохода аккаунта. */
  clearGameIncomeHistory(userId, accountId) {
    this.get(userId).clearGameIncomeHistory(accountId);
  }

  /** Сохраняет всё состояние на диск. */
  save() {
    return this.#store.save(this.toJSON());
  }

  /** Плоское представление всего состояния. */
  toJSON() {
    const users = {};

    for (const [userId, state] of this.#users) {
      users[userId] = state.toJSON();
    }

    return { version: DATA_SCHEMA_VERSION, users };
  }
}
