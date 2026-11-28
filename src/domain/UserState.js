/**
 * Состояние одного пользователя мини-приложения.
 *
 * Доменная модель: аккаунты, выбранный аккаунт, настройки, ревизия
 * и баланс. Мутирующие методы возвращают результат операции, чтобы
 * репозиторий мог построить ответ клиенту.
 */
export class UserState {
  constructor({
    accounts = [],
    selectedId = null,
    settings = {},
    revision = 0,
    updatedAt = 0,
    balance = 0,
    balanceUpdatedAt = 0,
    gamePurchases = {},
    gamePurchaseTotals = {},
    gameBuyout = {},
    gameIncomeAutoCollect = {},
    gameIncomeLastCollectedAt = {},
    gameIncomeHistory = {},
    gameBotEnabled = {},
  } = {}) {
    this.accounts = accounts;
    this.selectedId = selectedId;
    this.settings = settings;
    this.revision = revision;
    this.updatedAt = updatedAt;
    this.balance = balance;
    this.balanceUpdatedAt = balanceUpdatedAt;
    /** История покупок скупа по аккаунтам: `{ [accountId]: purchase[] }`. */
    this.gamePurchases = gamePurchases;
    /** «Итого» по устаревшим покупкам: `{ [accountId]: { count, cost, income, from, to } }`. */
    this.gamePurchaseTotals = gamePurchaseTotals;
    /** Активный скуп по аккаунтам: `{ [accountId]: buyoutSettings }`. */
    this.gameBuyout = gameBuyout;
    /** Автосбор дохода по аккаунтам: `{ [accountId]: boolean }`. */
    this.gameIncomeAutoCollect = gameIncomeAutoCollect;
    /** Время последнего сбора дохода по аккаунтам (мс): `{ [accountId]: timestamp }`. */
    this.gameIncomeLastCollectedAt = gameIncomeLastCollectedAt;
    /** История сборов дохода по аккаунтам: `{ [accountId]: [{at, amount, balance}] }` (последние 5). */
    this.gameIncomeHistory = gameIncomeHistory;
    /** Включён ли локальный бот по аккаунтам: `{ [accountId]: boolean }`. */
    this.gameBotEnabled = gameBotEnabled;
  }

  /** Пустое состояние нового пользователя. */
  static create() {
    return new UserState();
  }

  /** Восстанавливает состояние из данных хранилища. */
  static fromJSON(data) {
    if (!data || typeof data !== 'object') {
      return UserState.create();
    }

    return new UserState({
      accounts: Array.isArray(data.accounts) ? data.accounts : [],
      selectedId: data.selectedId ?? null,
      settings: data.settings && typeof data.settings === 'object' ? data.settings : {},
      revision: typeof data.revision === 'number' ? data.revision : 0,
      updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
      balance: typeof data.balance === 'number' ? data.balance : 0,
      balanceUpdatedAt: typeof data.balanceUpdatedAt === 'number' ? data.balanceUpdatedAt : 0,
      gamePurchases:
        data.gamePurchases && typeof data.gamePurchases === 'object' && !Array.isArray(data.gamePurchases)
          ? data.gamePurchases
          : {},
      gamePurchaseTotals:
        data.gamePurchaseTotals &&
        typeof data.gamePurchaseTotals === 'object' &&
        !Array.isArray(data.gamePurchaseTotals)
          ? data.gamePurchaseTotals
          : {},
      gameBuyout:
        data.gameBuyout && typeof data.gameBuyout === 'object' && !Array.isArray(data.gameBuyout)
          ? data.gameBuyout
          : {},
      gameIncomeAutoCollect:
        data.gameIncomeAutoCollect &&
        typeof data.gameIncomeAutoCollect === 'object' &&
        !Array.isArray(data.gameIncomeAutoCollect)
          ? data.gameIncomeAutoCollect
          : {},
      gameIncomeLastCollectedAt:
        data.gameIncomeLastCollectedAt &&
        typeof data.gameIncomeLastCollectedAt === 'object' &&
        !Array.isArray(data.gameIncomeLastCollectedAt)
          ? data.gameIncomeLastCollectedAt
          : {},
      gameIncomeHistory:
        data.gameIncomeHistory &&
        typeof data.gameIncomeHistory === 'object' &&
        !Array.isArray(data.gameIncomeHistory)
          ? data.gameIncomeHistory
          : {},
      gameBotEnabled:
        data.gameBotEnabled &&
        typeof data.gameBotEnabled === 'object' &&
        !Array.isArray(data.gameBotEnabled)
          ? data.gameBotEnabled
          : {},
    });
  }

  /** Находит аккаунт пользователя по идентификатору. */
  findAccount(accountId) {
    return this.accounts.find((account) => account.id === accountId) ?? null;
  }

  /**
   * Применяет полную синхронизацию аккаунтов.
   *
   * @returns {number} новая ревизия состояния
   */
  applyAccountsSync({ accounts, selectedId, settings }) {
    this.accounts = accounts;
    this.selectedId = selectedId ?? null;
    this.revision += 1;
    this.updatedAt = Date.now();

    // Настройки — опциональная часть payload: null/undefined сохраняют прежние.
    if (settings !== undefined && settings !== null) {
      this.settings = settings;
    }

    return this.revision;
  }

  /** Устанавливает баланс пользователя. */
  setBalance(balance) {
    this.balance = balance;
    this.balanceUpdatedAt = Date.now();

    return this.balanceUpdatedAt;
  }

  /** История покупок аккаунта (или пустой список). */
  getGamePurchases(accountId) {
    const list = this.gamePurchases?.[String(accountId)];

    return Array.isArray(list) ? list : [];
  }

  /** Запоминает историю покупок аккаунта. */
  setGamePurchases(accountId, purchases) {
    this.gamePurchases = {
      ...this.gamePurchases,
      [String(accountId)]: Array.isArray(purchases) ? purchases : [],
    };
  }

  /** Забывает историю покупок аккаунта (кнопка «Очистить журнал»). */
  clearGamePurchases(accountId) {
    if (!(String(accountId) in this.gamePurchases)) {
      return;
    }

    const next = { ...this.gamePurchases };

    delete next[String(accountId)];
    this.gamePurchases = next;
  }

  /** «Итого» по устаревшим покупкам аккаунта (агрегация вместо роста файла). */
  getGamePurchaseTotals(accountId) {
    const totals = this.gamePurchaseTotals?.[String(accountId)];

    return totals && typeof totals === 'object' ? totals : null;
  }

  /** Запоминает агрегат устаревших покупок аккаунта. */
  setGamePurchaseTotals(accountId, totals) {
    this.gamePurchaseTotals = {
      ...this.gamePurchaseTotals,
      [String(accountId)]: totals && typeof totals === 'object' ? totals : null,
    };
  }

  /** Забывает «итого» по покупкам аккаунта (кнопка «Очистить журнал»). */
  clearGamePurchaseTotals(accountId) {
    if (!(String(accountId) in this.gamePurchaseTotals)) {
      return;
    }

    const next = { ...this.gamePurchaseTotals };

    delete next[String(accountId)];
    this.gamePurchaseTotals = next;
  }

  /** Настройки активного скупа аккаунта (или `null`). */
  getGameBuyout(accountId) {
    const settings = this.gameBuyout?.[String(accountId)];

    return settings && typeof settings === 'object' ? settings : null;
  }

  /** Запоминает активный скуп аккаунта (для восстановления после рестарта). */
  setGameBuyout(accountId, settings) {
    this.gameBuyout = {
      ...this.gameBuyout,
      [String(accountId)]: settings,
    };
  }

  /** Забывает активный скуп аккаунта (скуп остановлен пользователем). */
  clearGameBuyout(accountId) {
    if (!(String(accountId) in this.gameBuyout)) {
      return;
    }

    const next = { ...this.gameBuyout };

    delete next[String(accountId)];
    this.gameBuyout = next;
  }

  /** Флаг автосбора дохода аккаунта (или `null` — не задан, по умолчанию включён). */
  getGameIncomeAutoCollect(accountId) {
    const value = this.gameIncomeAutoCollect?.[String(accountId)];

    if (value === undefined) {
      return null;
    }

    return Boolean(value);
  }

  /** Запоминает флаг автосбора дохода аккаунта. */
  setGameIncomeAutoCollect(accountId, enabled) {
    this.gameIncomeAutoCollect = {
      ...this.gameIncomeAutoCollect,
      [String(accountId)]: Boolean(enabled),
    };
  }

  /** Забывает флаг автосбора дохода аккаунта. */
  clearGameIncomeAutoCollect(accountId) {
    if (!(String(accountId) in this.gameIncomeAutoCollect)) {
      return;
    }

    const next = { ...this.gameIncomeAutoCollect };

    delete next[String(accountId)];
    this.gameIncomeAutoCollect = next;
  }

  /** Время последнего сбора дохода аккаунта (мс) или 0. */
  getGameIncomeLastCollectedAt(accountId) {
    const value = this.gameIncomeLastCollectedAt?.[String(accountId)];

    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  /** Запоминает время последнего сбора дохода аккаунта. */
  setGameIncomeLastCollectedAt(accountId, timestamp) {
    this.gameIncomeLastCollectedAt = {
      ...this.gameIncomeLastCollectedAt,
      [String(accountId)]: Number(timestamp) || 0,
    };
  }

  /** Забывает время последнего сбора дохода аккаунта. */
  clearGameIncomeLastCollectedAt(accountId) {
    if (!(String(accountId) in this.gameIncomeLastCollectedAt)) {
      return;
    }

    const next = { ...this.gameIncomeLastCollectedAt };

    delete next[String(accountId)];
    this.gameIncomeLastCollectedAt = next;
  }

  /** История сборов дохода акка운та (последние 5 записей). */
  getGameIncomeHistory(accountId) {
    const list = this.gameIncomeHistory?.[String(accountId)];

    return Array.isArray(list) ? list : [];
  }

  /** Добавляет запись о сборе дохода (оставляет последние 5). */
  addGameIncomeHistoryEntry(accountId, entry) {
    const key = String(accountId);
    const list = Array.isArray(this.gameIncomeHistory?.[key]) ? [...this.gameIncomeHistory[key]] : [];

    list.unshift(entry);
    if (list.length > 5) {
      list.length = 5;
    }

    this.gameIncomeHistory = {
      ...this.gameIncomeHistory,
      [key]: list,
    };
  }

  /** Забывает историю сборов дохода аккаунта. */
  clearGameIncomeHistory(accountId) {
    if (!(String(accountId) in this.gameIncomeHistory)) {
      return;
    }

    const next = { ...this.gameIncomeHistory };

    delete next[String(accountId)];
    this.gameIncomeHistory = next;
  }

  /** Флаг локального бота аккаунта (или `null` — не задан, по умолчанию выключен). */
  getGameBotEnabled(accountId) {
    const value = this.gameBotEnabled?.[String(accountId)];

    if (value === undefined) {
      return null;
    }

    return Boolean(value);
  }

  /** Запоминает флаг локального бота аккаунта. */
  setGameBotEnabled(accountId, enabled) {
    this.gameBotEnabled = {
      ...this.gameBotEnabled,
      [String(accountId)]: Boolean(enabled),
    };
  }

  /** Забывает флаг локального бота аккаунта. */
  clearGameBotEnabled(accountId) {
    if (!(String(accountId) in this.gameBotEnabled)) {
      return;
    }

    const next = { ...this.gameBotEnabled };

    delete next[String(accountId)];
    this.gameBotEnabled = next;
  }

  /** Представление для события `accounts:state`. */
  toClientPayload() {
    return {
      accounts: this.accounts,
      selectedId: this.selectedId,
      settings: this.settings,
      revision: this.revision,
    };
  }

  /** Представление для события `balance:state`. */
  toBalancePayload() {
    return { balance: this.balance ?? 0, updatedAt: this.balanceUpdatedAt ?? 0 };
  }

  /** Представление для записи на диск. */
  toJSON() {
    return {
      accounts: this.accounts,
      selectedId: this.selectedId,
      settings: this.settings,
      revision: this.revision,
      updatedAt: this.updatedAt,
      balance: this.balance,
      balanceUpdatedAt: this.balanceUpdatedAt,
      gamePurchases: this.gamePurchases,
      gamePurchaseTotals: this.gamePurchaseTotals,
      gameBuyout: this.gameBuyout,
      gameIncomeAutoCollect: this.gameIncomeAutoCollect,
      gameIncomeLastCollectedAt: this.gameIncomeLastCollectedAt,
      gameIncomeHistory: this.gameIncomeHistory,
      gameBotEnabled: this.gameBotEnabled,
    };
  }
}
