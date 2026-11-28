import { Observable } from '../core/index.js';
import { GameActionLog } from './GameActionLog.js';
import { GameClientLoader } from './GameClientLoader.js';
import { GameError, GameErrorCode } from './GameError.js';
import { GameErrorMapper } from './GameErrorMapper.js';
import { GameSnapshot } from './GameSnapshot.js';
import { MarketBuyout } from './MarketBuyout.js';
import { TopBuyout } from './TopBuyout.js';

/** Идентификатор приложения игры «Работники 2.0» в ВКонтакте. */
const GAME_APP_ID = 7804694;

/** Максимальная длительность сессии (6 часов). */
const MAX_SESSION_DURATION_MS = 6 * 60 * 60 * 1_000;

/** Максимальное время без успешного снимка перед авто-переподключением (10 минут). */
const STALE_THRESHOLD_MS = 10 * 60 * 1_000;

/**
 * Базовая пауза очереди запросов к игре (мс). Меньше — быстрее скуп и перебор
 * топа, но выше риск ответа «слишком часто». При rate-limit игровой клиент сам
 * увеличивает паузу (адаптивный бэкофф) и плавно снижает её обратно.
 */
const GAME_REQUEST_MIN_DELAY_MS = 400;

/**
 * Игровая сессия одного аккаунта.
 *
 * Авторизуется в игре по VK-токену аккаунта (токен хранится на сервере)
 * и читает снимок состояния игрока. Результаты публикуются через
 * `Observable`, поэтому о транспорте сессия ничего не знает.
 */
export class GameSession {
  #api = null;
  #connectPromise = null;
  #pollTimer = null;
  #isPolling = false;
  #isBusy = false;
  #buyout = null;
  /** Какой движок скупа сейчас создан: `false` — рынок, `true` — топ. */
  #buyoutIsTop = false;
  #durationTimer = null;
  #lastActivityAt = 0;
  /** Причина последней самостоятельной остановки скупа (`null` — нет данных). */
  #lastBuyoutStopReason = null;
  /** Купленные скупом работники (новые первыми). */
  #purchases = [];
  #lastPurchaseId = 0;
  /** Агрегат устаревших покупок: `{ count, cost, income, from, to }`. */
  #purchaseTotals = { count: 0, cost: 0, income: 0, from: 0, to: 0 };

  constructor({
    userId,
    accountId,
    token,
    purchases = [],
    purchaseTotals = null,
    log = () => {},
  }) {
    /** Пользователь мини-приложения — владелец аккаунта. */
    this.userId = userId;
    /** Идентификатор ВК-аккаунта (он же — идентификатор игрока). */
    this.accountId = Number(accountId);
    /** VK-токен доступа аккаунта. */
    this.token = token;
    this.log = log;

    /** Текущий снимок состояния игрока. */
    this.snapshot = null;
    /** Время последнего успешного снимка (мс). */
    this.updatedAt = 0;

    /** Публикует обновлённый снимок: `{ snapshot, updatedAt }`. */
    this.snapshotUpdated = new Observable();
    /** Публикует ошибки игрового слоя (`GameError`). */
    this.failed = new Observable();
    /** Журнал действий по аккаунту (скуп, покупки, ошибки). */
    this.actionLog = new GameActionLog({ accountId: this.accountId });
    /** Публикует завершение скупа (в том числе когда он остановился сам). */
    this.buyoutChanged = new Observable();
    /** Публикует новую покупку работника: `{ purchase, purchases }`. */
    this.purchasesChanged = new Observable();

    // История покупок переживает перезапуск сервера — восстанавливаем её
    // из хранилища и продолжаем нумерацию с последнего id.
    this.#purchases = (Array.isArray(purchases) ? purchases : [])
      .filter((item) => item && Number.isFinite(Number(item.at)))
      .slice(0, GameSession.PURCHASE_LIMIT)
      .map((item) => ({
        id: Number(item.id) || 0,
        at: Number(item.at) || 0,
        name: String(item.name ?? ''),
        cost: Number(item.cost) || 0,
        income: Number(item.income) || 0,
      }));

    this.#lastPurchaseId = this.#purchases.reduce(
      (max, item) => Math.max(max, item.id),
      0,
    );

    // Устаревшие записи не держим в файле: они уезжают в «итого».
    this.#purchaseTotals = GameSession.normalizeTotals(purchaseTotals);
    this.#prunePurchases();
  }

  /** `true`, если сессия авторизована в игре. */
  get isConnected() {
    return this.#api !== null;
  }

  /**
   * Обновляет VK-токен аккаунта.
   *
   * Токен меняется при замене токена в мини-приложении. Сессия могла
   * авторизоваться со старым (протухшим) токеном — поэтому сбрасываем
   * подключение, чтобы следующий `connect()` открыл сессию заново.
   *
   * @returns {boolean} `true`, если токен действительно изменился.
   */
  setToken(token) {
    if (this.token === token) {
      return false;
    }

    this.token = token;
    this.#api = null;
    this.#connectPromise = null;

    return true;
  }

  /** Причина последней самостоятельной остановки скупа (для статуса клиента). */
  get lastBuyoutStopReason() {
    return this.#lastBuyoutStopReason;
  }

  /** `true`, если идёт периодический опрос. */
  get isPolling() {
    return this.#isPolling;
  }

  /** `true`, если сессия истекла (длительность или бездействие). */
  get isStale() {
    // Работающий скуп держит сессию живой: клиент вне приложения, опрос
    // приостановлен и `updatedAt` замер бы через 10 минут, из-за чего
    // работающий скуп останавливался вместе с `dispose()`. Скуп сам
    // ограничен (24 ч и 1000 циклов) — после остановки действуют общие
    // правила протухания.
    if (this.#buyout?.isRunning) {
      return false;
    }

    const now = Date.now();
    // Проверяем длительность сессии
    if (this.#lastActivityAt > 0 && now - this.#lastActivityAt > MAX_SESSION_DURATION_MS) {
      return true;
    }
    // Проверяем бездействие (нет обновлений)
    if (this.updatedAt > 0 && now - this.updatedAt > STALE_THRESHOLD_MS) {
      return true;
    }
    return false;
  }

  /** Обновляет метку последней активности. */
  #touch() {
    this.#lastActivityAt = Date.now();
  }

  /**
   * Авторизуется в игре (однократно) и читает первый снимок.
   * Параллельные вызовы объединяются в один запрос.
   */
  async connect() {
    if (this.#api) {
      return this.readSnapshot();
    }

    if (!this.#connectPromise) {
      this.#connectPromise = this.#openSession().finally(() => {
        this.#connectPromise = null;
      });
    }

    this.#touch();
    return this.#connectPromise;
  }

  /** Читает актуальный снимок состояния игрока (без игровых действий). */
  async readSnapshot() {
    if (!this.#api) {
      throw new GameError(GameErrorCode.NOT_AUTHORIZED, 'Сессия игры не авторизована.', {
        accountId: this.accountId,
      });
    }

    // В игровом клиенте GET-ответы кэшируются на 5 минут — сбрасываем кэш,
    // чтобы получать данные в реальном времени.
    this.#api.http.cache.clear();

    const response = await this.#request(() => this.#api.users.init());
    this.snapshot = GameSnapshot.fromApiData(response?.data, this.accountId);
    this.updatedAt = Date.now();
    this.#touch();

    return this.snapshot;
  }

  /**
   * Запускает скуп работников в диапазоне цены.
   * Повторный вызов обновляет диапазон, не перезапуская цикл.
   *
   * Клан игрока всегда попадает в исключения: у своих скупать нельзя
   * (игра отвечает отказом), поэтому не тратим на них попытки покупки.
   */
  startBuyout({
    minPrice,
    maxPrice,
    place = 'market',
    mode = 'filter',
    maxSpend = null,
    minBalance = null,
    maxBuy = null,
    workersLimit = null,
    excludeGroups = [],
    excludePlayers = [],
    priorityPlayers = [],
  } = {}) {
    if (!this.isConnected) {
      throw new GameError(GameErrorCode.NOT_AUTHORIZED, 'Сессия игры не авторизована.', {
        accountId: this.accountId,
      });
    }

    // Плановый лимит работников: 0 — режим «докупать до максимума» выключен.
    const limit =
      Number.isFinite(workersLimit) && workersLimit > 0 ? Math.trunc(Number(workersLimit)) : 0;

    const isTop = place === 'top';
    const groups = GameSession.withOwnGroup(excludeGroups, this.snapshot?.groupVkid);

    // Смена места закупки — старый движок не подходит, создаём новый.
    if (this.#buyout && this.#buyoutIsTop !== isTop) {
      this.#buyout.stop('смена места закупки');
      this.#buyout.dispose();
      this.#buyout = null;
    }

    if (!this.#buyout) {
      this.#buyoutIsTop = isTop;
      this.#buyout = this.#createBuyoutEngine(isTop, {
        minPrice, maxPrice, mode, maxSpend, minBalance, excludeGroups: groups,
        excludePlayers, priorityPlayers,
      });
    }

    this.#buyout.setExcludedGroups?.(groups);
    this.#buyout.setMinBalance?.(minBalance);

    // Новый запуск после остановки: прежняя причина завершения больше не актуальна.
    if (!this.#buyout.isRunning) {
      this.#lastBuyoutStopReason = null;
    }

    this.#buyout.start({
      minPrice,
      maxPrice,
      mode,
      maxSpend,
      maxBuy,
      workersLimit: limit,
      excludePlayers,
      priorityPlayers,
    });
  }

  /**
   * Добавляет клан игрока к списку исключений (если он известен).
   *
   * Публичный статический метод: тот же список формирует клиент, а сервер
   * ещё и подстраховывается — у своего клана покупать нельзя в любом случае.
   */
  static withOwnGroup(excludeGroups, myGroupVkid) {
    const own = Number(myGroupVkid);
    const list = Array.isArray(excludeGroups) ? [...excludeGroups] : [];

    if (Number.isFinite(own) && own > 0 && !list.includes(own)) {
      list.push(own);
    }

    return list;
  }

  /** Создаёт движок скупа: рынок или топ. */
  #createBuyoutEngine(isTop, params) {
    const { minPrice, maxPrice, mode, maxSpend, minBalance, excludeGroups, excludePlayers, priorityPlayers } =
      params;

    const common = {
      accountId: this.accountId,
      actionLog: this.actionLog,
      log: this.log,
      onStopped: (reason) => {
        this.#lastBuyoutStopReason = reason ?? null;
        this.buyoutChanged.publish({ reason: reason ?? null });
      },
      onPurchase: (purchase) => this.addPurchase(purchase),
      /** Сколько работников уже есть — нужно режиму «докупать до максимума». */
      workersCount: () => this.snapshot?.slavesCount ?? 0,
      /** Запланирована перепроверка докупки — сразу обновляем статус у клиента. */
      onRetry: () => this.buyoutChanged.publish({}),
    };

    if (isTop) {
      return new TopBuyout({
        ...common,
        minPrice, maxPrice, mode, maxSpend, minBalance, excludeGroups,
        excludePlayers, priorityPlayers,
        top: {
          members: () => this.readTopMembers(),
          profileSlaves: (vkid) => this.readProfileSlaves(vkid),
          buy: (vkId, cost) => this.buyWorker(vkId, cost),
          balance: () => this.snapshot?.balance ?? 0,
          refresh: () => this.refresh(),
          selfVkid: this.accountId,
          /** vkid нашего клана (0 — не в клане). */
          myGroupVkid: () => this.snapshot?.groupVkid ?? 0,
          /** vkid клана игрока из его карточки (`null` — не в клане/неизвестно). */
          playerGroup: (vkid) => this.readPlayerGroup(vkid),
        },
      });
    }

    return new MarketBuyout({
      ...common,
      minPrice, maxPrice, minBalance, excludeGroups,
      market: {
        offers: () => this.readMarketOffers(),
        buy: (vkId, cost) => this.buyWorker(vkId, cost),
        balance: () => this.snapshot?.balance ?? 0,
        refresh: () => this.refresh(),
        /** Клан владельца работника (`null` — не в клане/неизвестно). */
        ownerGroup: (ownerVkid) => this.readPlayerGroup(ownerVkid),
      },
    });
  }

  /** Сколько последних покупок храним для статистики журнала. */
  static PURCHASE_LIMIT = 500;

  /** Сколько дней держим отдельные записи покупок (остальное — в «итого»). */
  static PURCHASE_MAX_AGE_DAYS = 7;

  static PURCHASE_MAX_AGE_MS = GameSession.PURCHASE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

  /** Приводит сохранённый агрегат к безопасному виду. */
  static normalizeTotals(value) {
    const empty = { count: 0, cost: 0, income: 0, from: 0, to: 0 };

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return empty;
    }

    const number = (raw) => (Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : 0);

    return {
      count: Math.max(0, Math.trunc(number(value.count))),
      cost: number(value.cost),
      income: number(value.income),
      from: number(value.from),
      to: number(value.to),
    };
  }

  /** Складывает набор покупок в агрегат (для устаревших и лишних записей). */
  static accumulateTotals(totals, items) {
    const next = { ...totals };

    for (const item of items) {
      next.count += 1;
      next.cost += item.cost;
      next.income += item.income;

      if (next.from === 0 || item.at < next.from) {
        next.from = item.at;
      }

      if (next.to === 0 || item.at > next.to) {
        next.to = item.at;
      }
    }

    return next;
  }

  /**
   * Оставляет в истории только свежие записи (не старше `PURCHASE_MAX_AGE_DAYS`
   * дней и не больше `PURCHASE_LIMIT`). Выброшенные записи сворачиваются в «итого»,
   * поэтому `data.json` не растёт бесконечно.
   */
  #prunePurchases(now = Date.now()) {
    if (this.#purchases.length === 0) {
      return false;
    }

    const fresh = [];
    const stale = [];

    for (const item of this.#purchases) {
      if (now - item.at > GameSession.PURCHASE_MAX_AGE_MS) {
        stale.push(item);
      } else {
        fresh.push(item);
      }
    }

    const kept = fresh.slice(0, GameSession.PURCHASE_LIMIT);
    const dropped = stale.concat(fresh.slice(kept.length));

    if (dropped.length === 0 && kept.length === this.#purchases.length) {
      return false;
    }

    this.#purchases = kept;

    if (dropped.length > 0) {
      this.#purchaseTotals = GameSession.accumulateTotals(this.#purchaseTotals, dropped);
    }

    return true;
  }

  /** Купленные скупом работники (новые первыми). */
  get purchases() {
    return this.#purchases;
  }

  /** Агрегат покупок, выпавших из истории (старше 7 дней / сверх лимита). */
  get purchaseTotals() {
    return { ...this.#purchaseTotals };
  }

  /**
   * Записывает покупку работника: название, цена и доход в час.
   * Публикует обновление, чтобы клиент сразу пересчитал статистику.
   */
  addPurchase({ name, cost, income = 0, at = Date.now() } = {}) {
    const purchase = {
      id: (this.#lastPurchaseId += 1),
      at,
      name: String(name ?? ''),
      cost: Number(cost) || 0,
      income: Number(income) || 0,
    };

    this.#purchases.unshift(purchase);
    this.#prunePurchases();

    // Игра не отдаёт новый снимок сразу после покупки. Увеличиваем локально
    // работников и доход, чтобы профиль и лимит не отставали от реальности.
    // Следующий `users.init` заменит эти значения фактическими.
    if (this.snapshot) {
      this.snapshot.slavesCount += 1;
      this.snapshot.income += purchase.income;
      this.updatedAt = Date.now();
      this.snapshotUpdated.publish({ snapshot: this.snapshot, updatedAt: this.updatedAt });
    }

    this.purchasesChanged.publish({ purchase, purchases: this.#purchases });

    return purchase;
  }

  /** Очищает историю покупок вместе с журналом (кнопка «Очистить журнал»). */
  clearPurchases() {
    if (this.#purchases.length === 0 && this.#purchaseTotals.count === 0) {
      return;
    }

    this.#purchases = [];
    this.#purchaseTotals = GameSession.normalizeTotals(null);
    this.purchasesChanged.publish({ purchase: null, purchases: this.#purchases });
  }

  /** Останавливает скуп работников. */
  stopBuyout() {
    this.#buyout?.stop();
  }

  /** Состояние скупа для клиента (или `null`, если он не запущен). */
  get buyoutState() {
    if (!this.#buyout?.isRunning) {
      return null;
    }

    return {
      active: true,
      place: this.#buyoutIsTop ? 'top' : 'market',
      mode: this.#buyoutIsTop ? this.#buyout.mode : 'filter',
      maxSpend: this.#buyoutIsTop ? this.#buyout.maxSpend : null,
      minBalance: this.#buyout.minBalance ?? null,
      // Лимит покупок за запуск (`0` — без лимита).
      maxBuy: this.#buyout.maxBuy ?? 0,
      // Режим «докупать до максимума» и момент перепроверки (мс, 0 — нет).
      workersLimit: this.#buyout.workersLimit ?? 0,
      retryAt: this.#buyout.retryAt ?? 0,
      bought: this.#buyout.bought ?? 0,
      slavesCount: this.snapshot?.slavesCount ?? 0,
      excludeGroups: this.#buyout.excludedGroups ?? [],
      excludePlayers: this.#buyout.excludedPlayers ?? [],
      priorityPlayers: this.#buyout.priorityPlayers ?? [],
      ...this.#buyout.priceRange,
    };
  }

  /**
   * Обёртка над одиночным запросом к игре.
   *
   * Игровой модуль строит очередь запросов как цепочку `pending.then(...)`:
   * если запрос упал, `pending` остаётся «отклонённым» и **все** следующие
   * запросы (включая чтение снимка при опросе) падают той же ошибкой —
   * клиент видит бесконечные повторы. Сбрасываем цепочку после любого сбоя.
   */
  async #request(task) {
    try {
      return await task();
    } catch (error) {
      this.#unstickQueue();
      throw error;
    }
  }

  /** Сбрасывает «залипшую» цепочку запросов игрового модуля. */
  #unstickQueue() {
    const queue = this.#api?.http?.queue;

    if (queue && queue.pending) {
      queue.pending = Promise.resolve();
    }
  }

  /** Читает офферы рынка (`market/shop/get`). */
  async readMarketOffers() {
    const response = await this.#request(() =>
      this.#requireApi().market.shop({ filters: { cost: 'asc' } }),
    );

    return Array.isArray(response?.data) ? response.data : [];
  }

  /** Читает список топа игроков (`top/members/get`). */
  async readTopMembers() {
    const response = await this.#request(() => this.#requireApi().top.members());

    return Array.isArray(response?.data) ? response.data : [];
  }

  /**
   * Читает список кланов (`top/groups/get`).
   *
   * Возвращает плоский массив `{ vkid, name, level, photoUrl, members }`
   * (устойчиво к разным именам полей игрового API) — для окна «Не закупать
   * у кланов». `myGroupVkid` — vkid клана текущего игрока; если игра не
   * вернула его в списке, добавляем карточку с названием из снимка.
   */
  async readTopGroups() {
    const response = await this.#request(() => this.#requireApi().top.groups());
    const raw = Array.isArray(response?.data) ? response.data : [];

    const groups = raw
      .map((item) => GameSession.#mapGroup(item))
      .filter((group) => group.vkid > 0);

    const myGroupVkid = Number(this.snapshot?.groupVkid) || 0;

    if (myGroupVkid > 0 && !groups.some((group) => group.vkid === myGroupVkid)) {
      groups.unshift({
        vkid: myGroupVkid,
        name: this.snapshot?.groupName || `Клан ${myGroupVkid}`,
        level: 0,
        photoUrl: '',
        members: 0,
      });
    }

    return { groups, myGroupVkid };
  }

  /** Приводит клан из ответа игрового API к плоскому виду. */
  static #mapGroup(raw) {
    const vkid = Number(raw?.vkid ?? raw?.id ?? raw?.group?.vkid ?? 0);

    return {
      vkid: Number.isFinite(vkid) && vkid > 0 ? vkid : 0,
      name: String(raw?.name ?? raw?.title ?? ''),
      level: Number(raw?.level ?? raw?.lvl ?? 0) || 0,
      photoUrl: String(raw?.photo_url ?? raw?.photo ?? ''),
      members: Number(raw?.members_count ?? raw?.players ?? raw?.count ?? 0) || 0,
    };
  }

  /** Читает карточку игрока из его профиля (`slaves/:id/profile`). */
  async readPlayerProfile(vkid) {
    const response = await this.#request(() => this.#requireApi().slaves.profile(vkid));
    return response?.data ?? null;
  }

  /** Читает работников игрока из его профиля (`slaves/:id/profile_slaves`). */
  async readProfileSlaves(vkid) {
    const response = await this.#request(() => this.#requireApi().slaves.profileSlaves(vkid));
    const data = response?.data;

    if (Array.isArray(data)) {
      return data;
    }

    return data && typeof data === 'object' ? Object.values(data) : [];
  }

  /** Читает vkid клана игрока из его карточки (`slaves/:id/profile`). */
  async readPlayerGroup(vkid) {
    const response = await this.#request(() => this.#requireApi().slaves.profile(vkid));
    const id = Number(response?.data?.group?.vkid);

    return Number.isFinite(id) && id > 0 ? id : null;
  }

  /** Покупает работника на рынке и списывает цену с локального снимка. */
  async buyWorker(vkId, cost = 0) {
    const response = await this.#request(() => this.#requireApi().slaves.buy(vkId, {}));

    // Игра не возвращает новый баланс — списываем локально, чтобы скуп сразу
    // видел остаток; ближайший опрос заменит снимок актуальным значением.
    const price = Number(cost);

    if (this.snapshot && Number.isFinite(price) && price > 0) {
      this.snapshot.balance = Math.max(0, this.snapshot.balance - price);
    }

    return response?.data ?? null;
  }

  /** Собирает накопленный доход с аккаунта (игровой доход в час → баланс). */
  async collectIncome() {
    const response = await this.#request(() => this.#requireApi().users.revenue());

    // Обновляем локальный снимок: доход зачислился на баланс.
    if (this.snapshot && response?.data) {
      const data = response.data;

      if (Number.isFinite(data.balance)) {
        this.snapshot.balance = Number(data.balance);
      }

      if (Number.isFinite(data.income)) {
        this.snapshot.income = Number(data.income);
      }

      this.updatedAt = Date.now();
      this.#touch();
      this.snapshotUpdated.publish({ snapshot: this.snapshot, updatedAt: this.updatedAt });
    }

    return response?.data ?? null;
  }

  /** Активирует промокод через игровой API. */
  async enterPromoCode(code) {
    const response = await this.#request(() => this.#requireApi().promocodes.enter(code));

    // Обновляем локальный снимок: баланс мог измениться после начисления награды.
    if (this.snapshot && response?.data) {
      const data = response.data;

      if (Number.isFinite(data.balance)) {
        this.snapshot.balance = Number(data.balance);
      }

      if (Number.isFinite(data.income)) {
        this.snapshot.income = Number(data.income);
      }

      this.updatedAt = Date.now();
      this.#touch();
      this.snapshotUpdated.publish({ snapshot: this.snapshot, updatedAt: this.updatedAt });
    }

    return response?.data ?? null;
  }
  #requireApi() {
    if (!this.#api) {
      throw new GameError(GameErrorCode.NOT_AUTHORIZED, 'Сессия игры не авторизована.', {
        accountId: this.accountId,
      });
    }

    return this.#api;
  }

  /** Разово обновляет снимок и публикует результат. */
  async refresh() {
    await this.#run(() => this.readSnapshot());
  }

  /** Останавливает таймаут длительности сессии. */
  #stopDurationTimer() {
    if (this.#durationTimer) {
      clearTimeout(this.#durationTimer);
      this.#durationTimer = null;
    }
  }

  /** Включает периодическое обновление снимка. */
  startPolling(intervalMs) {
    this.stopPolling();

    this.#isPolling = true;
    this.#pollTimer = setInterval(() => {
      // Проверяем сессию перед каждым запросом
      if (this.isStale) {
        this.log(`сессия аккаунта ${this.accountId}: истекла — останавливаю опрос`);
        this.stopPolling();
        this.dispose();
        this.failed.publish(
          new GameError(GameErrorCode.SESSION_EXPIRED, 'Сессия истекла', { accountId: this.accountId }),
        );
        return;
      }

      void this.#run(() => this.readSnapshot());
    }, intervalMs);

    this.#touch();
  }

  /** Останавливает периодическое обновление. */
  stopPolling() {
    if (this.#pollTimer) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }

    this.#isPolling = false;
  }

  /** Освобождает ресурсы сессии. */
  dispose() {
    this.stopPolling();
    this.#stopDurationTimer();
    this.#buyout?.dispose();
    this.#buyout = null;
    this.#lastBuyoutStopReason = null;
    this.#api = null;
    this.#connectPromise = null;
    this.snapshot = null;
    this.updatedAt = 0;
    this.#lastActivityAt = 0;
  }

  /** Выполняет чтение, публикуя результат в `snapshotUpdated` или `failed`. */
  async #run(task) {
    if (this.#isBusy) {
      return;
    }

    this.#isBusy = true;

    try {
      await task();
      this.snapshotUpdated.publish({ snapshot: this.snapshot, updatedAt: this.updatedAt });
    } catch (error) {
      const gameError = GameErrorMapper.getInstance().map(error, { accountId: this.accountId });

      this.failed.publish(gameError);
    } finally {
      this.#isBusy = false;
    }
  }

  /** Авторизация: подключение игрового клиента и первый снимок. */
  async #openSession() {
    if (!this.token) {
      throw new GameError(
        GameErrorCode.NO_TOKEN,
        'У аккаунта нет токена доступа — добавьте аккаунт заново.',
        { accountId: this.accountId },
      );
    }

    const { SlavesApi } = await GameClientLoader.getInstance().load();

    // `saveVkToken: false` — токены хранит наш сервер: иначе токены разных
    // аккаунтов перезаписывали бы общий файл игрового модуля.
    this.#api = await SlavesApi.connect({
      vkToken: this.token,
      appId: GAME_APP_ID,
      saveVkToken: false,
      minDelayMs: GAME_REQUEST_MIN_DELAY_MS,
      log: this.log,
    });

    this.log(`аккаунт ${this.accountId}: авторизация в игре прошла`);

    return this.readSnapshot();
  }
}
