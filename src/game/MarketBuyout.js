import { GameErrorCode } from './GameError.js';
import { GameErrorMapper } from './GameErrorMapper.js';
import { BuyoutEngine } from './BuyoutEngine.js';

/** Максимум покупок за один цикл (защита от лимитов игры). */
const MAX_BUYS_PER_CYCLE = 3;

/**
 * Скуп работников с рынка в заданном диапазоне цены.
 *
 * Периодически читает рынок, выбирает офферы в диапазоне `[minPrice, maxPrice]`
 * и покупает их, пока хватает денег.
 *
 * Внешний мир подключается через порт `market` —
 * `{ offers(), buy(vkid, cost), balance(), refresh() }`.
 */
export class MarketBuyout extends BuyoutEngine {
  /** vkid исключённых кланов (у этих кланов не покупаем). */
  #excludeGroups = new Set();
  /** Кэш «владелец → vkid клана» на время запуска. */
  #ownerGroupCache = new Map();

  constructor({
    accountId,
    minPrice,
    maxPrice,
    minBalance = null,
    excludeGroups = [],
    market,
    actionLog,
    log = () => {},
    onStopped = () => {},
    onPurchase = () => {},
    workersCount = () => 0,
    onRetry = () => {},
  }) {
    super({ accountId, actionLog, log, onStopped, onPurchase, workersCount, onRetry });
    this.minPrice = Number(minPrice);
    this.maxPrice = Number(maxPrice);
    /** Остаток на балансе, ниже которого скуп останавливается. */
    this.minBalance = MarketBuyout.#toMinBalance(minBalance);
    this.market = market;
    this.#excludeGroups = MarketBuyout.#normalizeGroups(excludeGroups);
  }

  /** Обновляет остаток на балансе (границу остановки). */
  setMinBalance(value) {
    this.minBalance = MarketBuyout.#toMinBalance(value);
  }

  /** Приводит порог остатка к числу (`null` — без ограничения). */
  static #toMinBalance(value) {
    if (value === null || value === undefined || value === '') {
      return null;
    }

    const parsed = Number(value);

    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  /** Сколько ещё можно потратить с учётом порога остатка. */
  #spendable(balance) {
    const limit = this.minBalance === null ? 0 : this.minBalance;

    return Math.max(0, balance - limit);
  }

  /** Список исключённых кланов (для состояния клиента). */
  get excludedGroups() {
    return [...this.#excludeGroups];
  }

  /** Обновляет список исключённых кланов (применяется на следующем цикле). */
  setExcludedGroups(groups) {
    this.#excludeGroups = MarketBuyout.#normalizeGroups(groups);
  }

  /** Приводит список кланов к множеству строк-ключей. */
  static #normalizeGroups(groups) {
    return new Set(
      (Array.isArray(groups) ? groups : [])
        .map((group) => Number(group?.vkid ?? group))
        .filter((vkid) => Number.isFinite(vkid) && vkid > 0)
        .map((vkid) => String(vkid)),
    );
  }

  /**
   * vkid клана владельца работника (`null` — не в клане или не удалось
   * определить). Результат кэшируется на время запуска: один запрос на
   * владельца, а не на каждого работника.
   */
  async #resolveOwnerGroup(ownerVkid) {
    const key = String(ownerVkid);

    if (this.#ownerGroupCache.has(key)) {
      return this.#ownerGroupCache.get(key);
    }

    let group = null;

    if (typeof this.market.ownerGroup === 'function') {
      try {
        group = await this.market.ownerGroup(Number(ownerVkid));
      } catch {
        // Карточка владельца не прочиталась — не блокируем скуп.
        group = null;
      }
    }

    this.#ownerGroupCache.set(key, group);

    return group;
  }

  /** Оставляет офферы, чей владелец не из исключённого клана. */
  async #dropExcludedByClan(offers) {
    if (this.#excludeGroups.size === 0) {
      return offers;
    }

    const kept = [];

    for (const offer of offers) {
      const ownerVkid = Number(offer?.owner);

      if (!Number.isFinite(ownerVkid) || ownerVkid <= 0) {
        // Нет владельца (игровой работник) — покупать можно.
        kept.push(offer);
        continue;
      }

      // eslint-disable-next-line no-await-in-loop
      const group = await this.#resolveOwnerGroup(ownerVkid);

      if (group && this.#excludeGroups.has(String(group))) {
        const name = MarketBuyout.describe(offer);
        this._markSkipped(offer.vkid, `${name} за ${offer.cost} — клан ${group} в исключениях`);
        continue;
      }

      kept.push(offer);
    }

    return kept;
  }

  /** Офферы в диапазоне цены, отсортированные от дешёвых. */
  #candidates(offers) {
    return offers
      .filter((offer) => Number.isFinite(offer?.cost))
      .filter((offer) => offer.cost >= this.minPrice && offer.cost <= this.maxPrice)
      .sort((a, b) => a.cost - b.cost);
  }

  /** Берёт офферы под доступный бюджет, но не больше лимита за цикл. */
  #takeTargets(candidates, remaining) {
    const targets = [];
    let left = remaining;

    for (const offer of candidates) {
      if (targets.length >= MAX_BUYS_PER_CYCLE || offer.cost > left) {
        break;
      }

      targets.push(offer);
      left -= offer.cost;
    }

    return targets;
  }

  /** Покупает одного работника и пишет результат в журнал. */
  async #buy(offer) {
    const name = MarketBuyout.describe(offer);

    try {
      await this.market.buy(offer.vkid, Number(offer.cost) || 0);

      const left = Math.max(0, this.market.balance());
      this.actionLog.info(
        `Куплен: ${name} | Цена: ${offer.cost} | У нас осталось денег: ${left}`,
      );
      this.onPurchase?.({
        name,
        cost: Number(offer.cost) || 0,
        income: Number(offer.salary) || 0,
      });
      // Лимит покупок за запуск: скуп останавливается сам.
      this._registerPurchase();
    } catch (error) {
      this.#handleBuyError(error, offer, name);
    }
  }

  /** Обработка ошибки покупки с market-specific логикой. */
  #handleBuyError(error, offer, name) {
    const gameError = GameErrorMapper.getInstance().map(error, { accountId: this.accountId });

    if (gameError.code === GameErrorCode.COCLAN_BUY_FORBIDDEN) {
      this._markSkipped(offer.vkid, `${name} за ${offer.cost} — ${gameError.message}`);
      return;
    }

    if (gameError.code === GameErrorCode.MAX_WORKERS_REACHED) {
      // Игра упёрлась в свой лимит работников: скуп не останавливается,
      // а повторяет попытку через 10 минут.
      this.actionLog.error(`${name} за ${offer.cost} — ${gameError.message}`);
      this._handleMaxWorkers();
      return;
    }

    if (gameError.code === GameErrorCode.INSUFFICIENT_FUNDS) {
      this.actionLog.error(`${name} за ${offer.cost} — ${gameError.message}`);
      void this.market.refresh?.();
      this.stop(
        `не хватает денег — игра отклонила покупку: ${name} стоит ${offer.cost}, а на балансе ${this.market.balance()}`,
      );
      return;
    }

    if (gameError.requiresAuth) {
      this.actionLog.error(`${name} за ${offer.cost} — ${gameError.message}`);
      this.stop();
      return;
    }

    // Игровой отказ (4xx, кроме auth и лимита запросов): запоминаем оффер.
    const status = Number(error?.status);
    const isRateLimit = gameError.code === GameErrorCode.RATE_LIMIT;
    const isRefusal =
      !isRateLimit && Number.isInteger(status) && status >= 400 && status < 500 && status !== 401;

    if (isRefusal) {
      this._markSkipped(offer.vkid, `${name} за ${offer.cost} — ${gameError.message}`);
      return;
    }

    this.actionLog.error(`${name} за ${offer.cost} — ${gameError.message}`);
  }

  /** Обрабатывает ошибку чтения предложений (market-specific парсинг URL). */
  _handleError(error) {
    const gameError = GameErrorMapper.getInstance().map(error, { accountId: this.accountId });

    if (gameError.code === GameErrorCode.RATE_LIMIT) {
      this._notice('Игра просит сбавить темп — пауза перед следующим циклом');
      return;
    }

    const raw = String(error?.message ?? '').trim();
    const details =
      raw && raw !== gameError.message ? `${gameError.message} Причина: ${raw}` : gameError.message;

    if (gameError.requiresAuth) {
      this.actionLog.error(details);
      this.stop();
      return;
    }

    // Парсим URL покупки для маркировки конкретного работника как skipped.
    const buyMatch = raw.match(/\/slaves\/(\d+)\/buy → 4\d\d/);

    if (buyMatch) {
      this._markSkipped(Number(buyMatch[1]), details);
      return;
    }

    this._notice(details);
  }

  /** Рынок: читает офферы и покупает подходящих. */
  async _doCycle() {
    const offers = await this.market.offers();

    if (!this.isRunning) {
      return;
    }

    if (offers.length === 0) {
      this.stop('на рынке нет работников для покупки');
      return;
    }

    const inRange = this.#candidates(offers);

    if (inRange.length === 0) {
      this.stop(`нет предложений (${this.rangeLabel()})`);
      return;
    }

    // Отсекаем работников из исключённых кланов (по клану владельца).
    const allowed = await this.#dropExcludedByClan(inRange);

    if (!this.isRunning) {
      return;
    }

    const candidates = allowed.filter(
      (offer) => !this._state.skipped.has(MarketBuyout.skipKey(offer.vkid)),
    );

    if (candidates.length === 0) {
      this.stop('все предложения пропущены — игра запрещает покупать у со-клана');
      return;
    }

    const balance = Math.max(0, this.market.balance());
    const available = this.#spendable(balance);

    // Порог остатка: дальше покупать нельзя — скуп завершаем.
    if (this.minBalance !== null && balance <= this.minBalance) {
      this.stop(
        `достигнут остаток на балансе ${this.minBalance} — на счету ${balance}, скуп остановлен`,
      );
      return;
    }

    if (candidates[0].cost > available) {
      const reason =
        this.minBalance !== null && candidates[0].cost <= balance
          ? `достигнут остаток на балансе ${this.minBalance} — самый дешёвый стоит ${candidates[0].cost}, на счету ${balance}`
          : `не хватает денег — самый дешёвый стоит ${candidates[0].cost}, на балансе ${balance}`;

      this.stop(reason);
      return;
    }

    for (const offer of this.#takeTargets(candidates, available)) {
      // Скуп остановлен или уже ждём перепроверки лимита — дальше не покупаем.
      if (!this.isRunning || this.retryAt > 0) {
        break;
      }

      await this.#buy(offer);
    }
  }
}
