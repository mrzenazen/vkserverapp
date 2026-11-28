import { GameErrorCode } from './GameError.js';
import { GameErrorMapper } from './GameErrorMapper.js';
import {
  MAX_BUYS_PER_CYCLE,
  MAX_SCANS_PER_CYCLE,
  PROFILE_PAUSE_MS,
  MIN_CYCLE_MS,
  MAX_CYCLE_MS,
  NOTICE_INTERVAL_MS,
  MAX_CYCLES_PER_RUN,
  MAX_BUYOUT_DURATION_MS,
  MAX_SKIPPED_ENTRIES,
  PLAYER_COOLDOWN_MS,
} from './buyoutConstants.js';

/**
 * Скуп работников у игроков топа рейтинга.
 *
 * Как работает: загружает список топа (`top.members`), оставляет игроков
 * с работниками (кроме себя), затем по одному открывает их профили
 * (`slaves.profile_slaves`) и скупает подходящих работников:
 *
 *  - `mode: 'filter'` — цена работника в диапазоне `[minPrice, maxPrice]`,
 *    скуп идёт от дешёвых к дорогим (как на рынке);
 *  - `mode: 'ratio'` — работники сортируются по соотношению цены-прибыли
 *    (ROI: `salary * 100 / cost`, по убыванию) и покупаются, пока сумма
 *    покупок не достигнет `maxSpend` (`null` — без лимита).
 *
 * Очередь игроков живёт до конца запуска: пройденный игрок не возвращается.
 * Отказ игры на покупку (со-клан, продан и любой другой 4xx) запоминается
 * в `skipped` и не пробуется снова. Паузы между циклами и запросами случайные —
 * игра реже отвечает «слишком часто». Скуп завершается сам, когда топ пройден
 * полностью либо исчерпан лимит суммы.
 *
 * Внешний мир подключается через порт `top` —
 * `{ members(), profileSlaves(vkid), buy(vkid, cost), balance(), refresh(), selfVkid }`.
 */
export class TopBuyout {
  /** Пауза перед перепроверкой, если игра уже уперлась в лимит работников. */
  static RETRY_AFTER_MAX_WORKERS_MS = 10 * 60 * 1000;

  #timer = null;
  #running = false;
  #isBusy = false;
  #lastNoticeAt = 0;
  #durationTimer = null;
  #cycleCount = 0;
  #startedAt = 0;
  /** Момент (мс), когда пора перепроверить возможность докупки. */
  #retryAt = 0;
  /** `vkid` работников, которых игра не продаёт — не пробуем снова. */
  #skipped = new Set();
  /** `vkid` игроков, у которых покупать нельзя целиком (например, цепи). */
  #skippedOwners = new Set();
  /** Время (мс) последнего взаимодействия с игроком топа: `vkid → at`. */
  #lastTouched = new Map();
  /** Очередь игроков топа (ещё не посещённые). */
  #queue = [];
  /** Текущий посещаемый игрок (`null` — топ ещё не загружен). */
  #current = null;
  /** Работники текущего игрока после фильтрации (`null` — ещё не читали). */
  #workers = null;
  /** Сколько потрачено за текущий запуск (для `maxSpend`). */
  #spent = 0;
  /** Сколько работников куплено за текущий запуск (для `maxBuy`). */
  #bought = 0;
  /** vkid исключённых кланов (у этих кланов не покупаем). */
  #excludeGroups = new Set();
  /** vkid игроков, которых скуп не трогает. */
  #excludePlayers = new Set();
  /** vkid игроков в порядке приоритета проверки. */
  #priorityPlayers = [];

  constructor({
    accountId,
    minPrice,
    maxPrice,
    mode = 'filter',
    maxSpend = null,
    minBalance = null,
    excludeGroups = [],
    excludePlayers = [],
    priorityPlayers = [],
    top,
    actionLog,
    log = () => {},
    onStopped = () => {},
    onPurchase = () => {},
    workersCount = () => 0,
    onRetry = () => {},
  }) {
    this.accountId = Number(accountId);
    this.minPrice = Number(minPrice);
    this.maxPrice = Number(maxPrice);
    /** Режим отбора: `filter` — по диапазону цены, `ratio` — по ROI. */
    this.mode = mode === 'ratio' ? 'ratio' : 'filter';
    /** Лимит суммы покупок для режима `ratio` (`null` — без лимита). */
    this.maxSpend = maxSpend === null || maxSpend === undefined ? null : Number(maxSpend);
    /** Лимит покупок за запуск: `0` — без лимита. */
    this.maxBuy = 0;
    /** Плановый лимит работников на аккаунте: `0` — режим не активен. */
    this.workersLimit = 0;
    /** Сколько работников уже есть у аккаунта (для лимита «до максимума»). */
    this.workersCount = workersCount;
    /** Вызывается, когда запланирована перепроверка докупки (для статуса UI). */
    this.onRetry = onRetry;
    /** Остаток на балансе, ниже которого скуп останавливается. */
    this.minBalance = TopBuyout.#toMinBalance(minBalance);
    this.top = top;
    this.actionLog = actionLog;
    this.log = log;
    /** Вызывается, когда скуп завершается (в том числе сам). */
    this.onStopped = onStopped;
    /** Вызывается после каждой успешной покупки (для статистики журнала). */
    this.onPurchase = onPurchase;
    this.#excludeGroups = TopBuyout.#normalizeGroups(excludeGroups);
    this.#excludePlayers = TopBuyout.#normalizePlayers(excludePlayers);
    this.#priorityPlayers = [...TopBuyout.#normalizePlayers(priorityPlayers)].filter(
      (vkid) => !this.#excludePlayers.has(vkid),
    );
  }

  /** Обновляет остаток на балансе (границу остановки). */
  setMinBalance(value) {
    this.minBalance = TopBuyout.#toMinBalance(value);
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
    this.#excludeGroups = TopBuyout.#normalizeGroups(groups);
  }

  /** Список игроков, которых скуп не трогает. */
  get excludedPlayers() {
    return [...this.#excludePlayers];
  }

  /** Порядок игроков для проверки (для состояния клиента). */
  get priorityPlayers() {
    return [...this.#priorityPlayers];
  }

  /** Приводит список игроков к множеству vkid. */
  static #normalizePlayers(players) {
    return new Set(
      (Array.isArray(players) ? players : [])
        .map((player) => Number(player?.vkid ?? player))
        .filter((vkid) => Number.isFinite(vkid) && vkid > 0),
    );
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

  /** `true`, если скуп запущен. */
  get isRunning() {
    return this.#running;
  }

  /** Текущие параметры скупа (для состояния клиента). */
  get priceRange() {
    return { minPrice: this.minPrice, maxPrice: this.maxPrice };
  }

  /** Описание режима для журнала. */
  modeLabel() {
    const from = TopBuyout.priceLabel(this.minPrice);
    const to = TopBuyout.priceLabel(this.maxPrice);

    if (this.mode === 'ratio') {
      const limit = this.maxSpend === null ? 'без лимита' : `лимит ${this.maxSpend}`;
      return `по окупаемости (ROI), от ${from} до ${to}, ${limit}`;
    }

    return `по фильтру цены от ${from} до ${to}`;
  }

  /**
   * Запускает скуп (повторный вызов обновляет параметры, не сбрасывая
   * очередь игроков и прогресс).
   */
  /** Момент следующей перепроверки (мс) или `0`. */
  get retryAt() {
    return this.#retryAt;
  }

  /**
   * Игра отказала по лимиту работников.
   *
   * Скуп не останавливается: через 10 минут он пробует снова — работники
   * могли освободиться или лимит мог вырасти.
   */
  #handleMaxWorkers() {
    this.#retryAt = Date.now() + TopBuyout.RETRY_AFTER_MAX_WORKERS_MS;
    this.actionLog.info(
      `Игра достигла максимума работников — повторная попытка через 10 минут`,
    );
    // Сразу шлём состояние клиенту, чтобы он видел отсчёт до перепроверки.
    this.onRetry?.();
  }

  start({
    minPrice,
    maxPrice,
    mode,
    maxSpend,
    maxBuy,
    workersLimit,
    excludePlayers,
    priorityPlayers,
  } = {}) {
    if (Number.isFinite(minPrice)) {
      this.minPrice = Number(minPrice);
    }

    if (Number.isFinite(maxPrice)) {
      this.maxPrice = Number(maxPrice);
    }

    // Лимит покупок: `null`/`0` — без лимита.
    if (Number.isFinite(maxBuy)) {
      this.maxBuy = Math.max(0, Math.trunc(Number(maxBuy)));
    }

    // Режим «докупать до максимума»: `null`/`0` — обычный скуп.
    if (Number.isFinite(workersLimit)) {
      this.workersLimit = Math.max(0, Math.trunc(Number(workersLimit)));
    }

    if (mode === 'filter' || mode === 'ratio') {
      this.mode = mode;
    }

    if (maxSpend !== undefined) {
      this.maxSpend = maxSpend === null || maxSpend === undefined ? null : Number(maxSpend);
    }

    if (Array.isArray(excludePlayers)) {
      this.#excludePlayers = TopBuyout.#normalizePlayers(excludePlayers);
    }

    if (Array.isArray(priorityPlayers)) {
      this.#priorityPlayers = [...TopBuyout.#normalizePlayers(priorityPlayers)];
    }

    // Исключённый игрок не может оставаться в приоритете.
    this.#priorityPlayers = this.#priorityPlayers.filter(
      (vkid) => !this.#excludePlayers.has(vkid),
    );

    if (this.#running) {
      return;
    }

    this.#running = true;
    this.#cycleCount = 0;
    this.#startedAt = Date.now();
    this.#lastNoticeAt = 0;
    this.#queue = [];
    this.#current = null;
    this.#workers = null;
    this.#spent = 0;
    this.#bought = 0;
    this.#retryAt = 0;
    // Коoldown игроков действует в рамках одного запуска: при перезапуске
    // обход начинается свежий, без ожидания недавно посещённых.
    this.#lastTouched.clear();
    // ⚠️ Не очищаем #skipped и #skippedOwners — пропущенные работники
    // и игроки (со-клан, цепи) не пробуются снова до dispose сессии.

    this.#durationTimer = setTimeout(() => {
      if (this.#running) {
        this.stop('превышена максимальная длительность скупа (24 часа)');
      }
    }, MAX_BUYOUT_DURATION_MS);

    this.actionLog.info(`Скуп топа запущен: ${this.modeLabel()}`);
    void this.#cycle();
  }

  /**
   * Останавливает скуп.
   * @param {string|null} [reason] Причина завершения для журнала.
   */
  stop(reason = null) {
    if (!this.#running) {
      return;
    }

    this.#running = false;
    this.#clearTimer();
    this.#clearDurationTimer();
    this.actionLog.info(reason ? `Скуп остановлен: ${reason}` : 'Скуп остановлен');
    // `reason` — самостоятельная остановка (лимит, деньги, работники):
    // сервер не должен поднимать такой скуп заново.
    this.onStopped(reason ?? null);
  }

  /** Освобождает ресурсы. */
  dispose() {
    this.#running = false;
    this.#clearTimer();
    this.#clearDurationTimer();
    this.#skipped.clear();
    this.#skippedOwners.clear();
    this.#lastTouched.clear();
    this.#queue = [];
    this.#current = null;
    this.#workers = null;
    this.#retryAt = 0;
  }

  /** Один цикл: загружает топ при необходимости и скупает у очередного игрока. */
  async #cycle() {
    if (!this.#running || this.#isBusy) {
      return this.#scheduleNext();
    }

    if (this.#cycleCount >= MAX_CYCLES_PER_RUN) {
      this.stop(`достигнут лимит циклов (${MAX_CYCLES_PER_RUN})`);
      return;
    }

    // Плановый лимит работников: не ищем работника, пока он не освободится.
    // Проверка повторяется каждые 10 минут.
    if (this.workersLimit > 0) {
      const current = this.workersCount?.() ?? 0;

      if (current >= this.workersLimit) {
        this.#retryAt = Date.now() + TopBuyout.RETRY_AFTER_MAX_WORKERS_MS;
        this.actionLog.info(
          `Лимит работников уже достигнут (${current}/${this.workersLimit}) — ` +
            `повторная проверка через 10 минут`,
        );
        this.onRetry?.();
        return this.#scheduleNext();
      }
    }

    this.#isBusy = true;
    this.#cycleCount += 1;

    try {
      // Топ загружается один раз на запуск: дальше обходим очередь.
      if (this.#current === null && this.#queue.length === 0) {
        await this.#loadTop();
      }

      if (!this.#running) {
        return;
      }

      if (this.#current === null && this.#queue.length === 0) {
        this.stop('топ пройден полностью');
        return;
      }

      await this.#visitScanned();

      if (!this.#running) {
        return;
      }

      await this.#buyFromCurrent();

      if (!this.#running) {
        return;
      }

      // Все работники текущего игрока разобраны — берём следующего.
      if (this.#workers !== null && this.#workers.length === 0) {
        this.#finishCurrent();
      }
    } catch (error) {
      this.#handleError(error);
    } finally {
      this.#isBusy = false;
      this.#scheduleNext();
    }
  }

  /** Загружает список топа и оставляет игроков с работниками (кроме себя). */
  async #loadTop() {
    const members = await this.top.members();

    if (!this.#running) {
      return;
    }

    const list = Array.isArray(members) ? members : [];
    const priority = new Map(
      this.#priorityPlayers.map((vkid, index) => [vkid, index]),
    );

    this.#queue = list
      .filter((member) => {
        const vkid = Number(member?.vkid);
        return (
          vkid > 0 &&
          vkid !== this.top.selfVkid &&
          Number(member?.slaves_count ?? 0) > 0 &&
          !this.#skippedOwners.has(vkid) &&
          !this.#excludePlayers.has(vkid)
        );
      })
      .sort((a, b) => {
        const aPriority = priority.get(Number(a?.vkid));
        const bPriority = priority.get(Number(b?.vkid));

        if (aPriority !== undefined && bPriority !== undefined) {
          return aPriority - bPriority;
        }

        if (aPriority !== undefined) {
          return -1;
        }

        if (bPriority !== undefined) {
          return 1;
        }

        return 0;
      });

    this.actionLog.info(`Топ загружен: игроков с работниками ${this.#queue.length}`);
  }

  /**
   * Просматривает игроков очереди, пока не найдёт работников под фильтр
   * или не исчерпает лимит просмотров за цикл.
   *
   * Игрок, с которым было взаимодействие менее `PLAYER_COOLDOWN_MS` назад,
   * откладывается в хвост очереди и не посещается повторно до паузы.
   */
  async #visitScanned() {
    let profiles = 0;
    let checks = 0;
    const maxChecks = this.#queue.length;

    while (profiles < MAX_SCANS_PER_CYCLE && checks < maxChecks) {
      if (!this.#running) {
        return;
      }

      // Страховка от зависания сервера: если игрок остался с пустым списком
      // работников (например, после пропуска из-за цепей), завершаем его здесь.
      // Иначе тело while ничего не меняет, `checks` не растёт и цикл без await
      // блокирует event loop (сервер перестаёт отвечать на HTTP/WS).
      if (this.#current !== null && this.#workers !== null && this.#workers.length === 0) {
        this.#finishCurrent();
      }

      if (this.#current === null) {
        if (this.#queue.length === 0) {
          return;
        }

        const next = this.#queue.shift();
        checks += 1;

        if (this.#isCoolingDown(next)) {
          // С игроком недавно взаимодействовали — откладываем в хвост очереди.
          this.#queue.push(next);
          continue;
        }

        this.#current = next;
        this.#workers = null;

        // Игрок из нашего клана либо из исключённого клана — покупать у него
        // нельзя, пропускаем без попыток покупки и переходим к следующему.
        // eslint-disable-next-line no-await-in-loop
        if (await this.#shouldSkipByClan(this.#current.vkid)) {
          this.#finishCurrent();
          // eslint-disable-next-line no-await-in-loop
          await TopBuyout.pause(PROFILE_PAUSE_MS);
          continue;
        }
      }

      if (this.#workers === null) {
        // eslint-disable-next-line no-await-in-loop
        const raw = await this.top.profileSlaves(this.#current.vkid);
        this.#touch(this.#current.vkid);
        profiles += 1;

        if (!this.#running) {
          return;
        }

        this.#workers = this.#filterWorkers(raw);

        if (this.#workers.length > 0) {
          // Нашли игрока с подходящими работниками — выходим из просмотра.
          return;
        }

        // У игрока нет работников под фильтр — переходим к следующему.
        this.#finishCurrent();
        // eslint-disable-next-line no-await-in-loop
        await TopBuyout.pause(PROFILE_PAUSE_MS);
      } else if (this.#workers.length > 0) {
        // Работники уже прочитаны в прошлом цикле — разбираем их.
        return;
      }
    }

    // Вся очередь проверена и все игроки на паузе — ждём окончания взаимодействий.
    // (При обычном лимите просмотров за цикл сообщение не показывается.)
    if (this.#current === null && checks >= maxChecks && this.#queue.length > 0) {
      this.#notice(
        `Игроки на паузе: взаимодействие менее ${Math.round(PLAYER_COOLDOWN_MS / 60_000)} мин назад — ждём`,
      );
    }
  }

  /** Покупает подходящих работников текущего игрока (до лимита за цикл). */
  async #buyFromCurrent() {
    if (!this.#running || this.#workers === null || this.#workers.length === 0) {
      return;
    }

    let balance = Math.max(0, this.top.balance());

    // Порог остатка: дальше покупать нельзя — скуп завершаем.
    if (this.minBalance !== null && balance <= this.minBalance) {
      this.stop(
        `достигнут остаток на балансе ${this.minBalance} — на счету ${balance}, скуп остановлен`,
      );
      return;
    }

    let bought = 0;

    while (bought < MAX_BUYS_PER_CYCLE && this.#workers.length > 0) {
      // Скуп остановлен или уже ждём перепроверки лимита — дальше не покупаем.
      if (!this.#running || this.#retryAt > 0) {
        return;
      }

      const remainingSpend = this.#remainingSpend();
      const available = this.#spendable(balance);
      const offer = this.#workers.find(
        (worker) =>
          !this.#skipped.has(TopBuyout.skipKey(worker.vkid)) &&
          worker.cost <= available &&
          worker.cost <= remainingSpend,
      );

      if (!offer) {
        // Ни один не подходит по деньгам/лимиту — отбрасываем оставшихся,
        // чтобы не проверять их снова до конца посещения игрока.
        if (this.maxSpend !== null && remainingSpend <= 0) {
          this.stop(`достигнут лимит суммы (${this.maxSpend})`);
          return;
        }

        if (this.minBalance !== null) {
          // Порог остатка: если даже самый дешёвый работник в него не влезает,
          // дальше скупать нечего — завершаем с понятной причиной.
          const cheapest = this.#workers
            .filter((worker) => !this.#skipped.has(TopBuyout.skipKey(worker.vkid)))
            .reduce((min, worker) => Math.min(min, Number(worker.cost) || 0), Number.POSITIVE_INFINITY);

          if (Number.isFinite(cheapest) && cheapest > available) {
            this.stop(
              `достигнут остаток на балансе ${this.minBalance} — самый дешёвый работник стоит ${cheapest}, доступно ${available}`,
            );
            return;
          }

          if (available <= 0) {
            this.stop(
              `достигнут остаток на балансе ${this.minBalance} — на счету ${balance}, скуп остановлен`,
            );
            return;
          }
        }

        this.#workers = [];
        return;
      }

      // Покупки идут строго по очереди — пауза между ними не нужна.
      // eslint-disable-next-line no-await-in-loop
      const ok = await this.#buy(offer);
      this.#workers = this.#workers.filter((worker) => worker !== offer);

      if (ok) {
        bought += 1;
        balance = Math.max(0, this.top.balance());

        if (this.minBalance !== null && balance <= this.minBalance) {
          this.stop(
            `достигнут остаток на балансе ${this.minBalance} — на счету ${balance}, скуп остановлен`,
          );
          return;
        }

        if (this.maxSpend !== null && this.#remainingSpend() <= 0) {
          this.stop(`достигнут лимит суммы (${this.maxSpend})`);
          return;
        }
      }
    }
  }

  /** Остаток лимита суммы (`Infinity`, если лимит не задан). */
  #remainingSpend() {
    if (this.maxSpend === null) {
      return Number.POSITIVE_INFINITY;
    }

    return Math.max(0, this.maxSpend - this.#spent);
  }

  /** Покупает работника; `true` — покупка прошла. */
  async #buy(offer) {
    const name = TopBuyout.describe(offer);

    // Попытка покупки — взаимодействие с игроком-владельцем.
    this.#touch(this.#current?.vkid);

    try {
      await this.top.buy(offer.vkid, Number(offer.cost) || 0);
      this.#spent += Number(offer.cost) || 0;

      const left = Math.max(0, this.top.balance());
      this.actionLog.info(
        `Куплен: ${name} | Цена: ${offer.cost} | У нас осталось денег: ${left}`,
      );
      this.onPurchase?.({
        name,
        cost: Number(offer.cost) || 0,
        income: Number(offer.salary) || 0,
      });
      // Лимит покупок за запуск: скуп останавливается сам.
      this.#bought += 1;

      if (this.maxBuy > 0 && this.#bought >= this.maxBuy) {
        this.stop(`достигнут лимит покупок (${this.maxBuy})`);
        return true;
      }

      // `workersCount()` уже учитывает купленных в этом запуске: `addPurchase`
      // увеличивает локальный снимок сразу после каждой покупки.
      const total = Math.max(this.workersCount?.() ?? 0, this.#bought);

      if (this.workersLimit > 0 && total >= this.workersLimit) {
        this.#retryAt = Date.now() + TopBuyout.RETRY_AFTER_MAX_WORKERS_MS;
        this.actionLog.info(
          `Достигнут лимит работников (${this.workersLimit}) — ` +
            `повторная проверка через 10 минут`,
        );
        this.onRetry?.();
      }

      return true;
    } catch (error) {
      const gameError = GameErrorMapper.getInstance().map(error, { accountId: this.accountId });

      if (gameError.code === GameErrorCode.COCLAN_BUY_FORBIDDEN) {
        // Игрок из со-клана: запоминаем работника до перезапуска скупа
        // и берём следующего работника этого же игрока.
        this.#markSkipped(offer.vkid, `${name} за ${offer.cost} — ${gameError.message}`);
        return false;
      }

      if (gameError.code === GameErrorCode.WORKER_FETTERED) {
        // Работник под цепями: у такого игрока закованы, как правило, все —
        // пропускаем его целиком и переходим к следующему игроку.
        this.#markSkipped(offer.vkid, `${name} за ${offer.cost} — ${gameError.message}`);
        this.#skipCurrent(
          `Игрок ID ${this.#current?.vkid} пропущен — работники под цепями`,
        );
        return false;
      }

      if (gameError.code === GameErrorCode.MAX_WORKERS_REACHED) {
        // Лимит работников в игре: скуп не останавливается, а повторяет
        // попытку через 10 минут.
        this.actionLog.error(`${name} за ${offer.cost} — ${gameError.message}`);
        this.#handleMaxWorkers();
        return false;
      }

      if (gameError.code === GameErrorCode.INSUFFICIENT_FUNDS) {
        // Локальный снимок устарел — сверяем баланс с сервером и останавливаемся,
        // иначе скуп будет бесконечно повторять отказную покупку.
        this.actionLog.error(`${name} за ${offer.cost} — ${gameError.message}`);
        await this.top.refresh?.();
        this.stop(
          `не хватает денег — игра отклонила покупку: ${name} стоит ${offer.cost}, а на балансе ${this.top.balance()}`,
        );
        return false;
      }

      if (gameError.requiresAuth) {
        this.actionLog.error(`${name} за ${offer.cost} — ${gameError.message}`);
        this.stop();
        return false;
      }

      const status = Number(error?.status);
      const isRateLimit = gameError.code === GameErrorCode.RATE_LIMIT;
      const isRefusal =
        !isRateLimit && Number.isInteger(status) && status >= 400 && status < 500 && status !== 401;

      if (isRefusal) {
        this.#markSkipped(offer.vkid, `${name} за ${offer.cost} — ${gameError.message}`);
        return false;
      }

      this.actionLog.error(`${name} за ${offer.cost} — ${gameError.message}`);
      return false;
    }
  }

  /** Фильтрует и сортирует работников игрока по текущему режиму. */
  #filterWorkers(raw) {
    const data = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : [];
    const valid = data
      .filter((worker) => Number.isFinite(Number(worker?.cost)))
      .filter((worker) => !this.#skipped.has(TopBuyout.skipKey(worker.vkid)))
      // Диапазон цены «от и до» работает в обоих режимах — и в фильтре, и в ROI.
      .filter((worker) => worker.cost >= this.minPrice && worker.cost <= this.maxPrice);

    if (this.mode === 'ratio') {
      // ROI: доход на единицу цены, по убыванию (чем выше — тем выгоднее).
      return valid
        .filter((worker) => Number(worker.salary) > 0 && Number(worker.cost) > 0)
        .sort((a, b) => TopBuyout.roi(b) - TopBuyout.roi(a));
    }

    return valid.sort((a, b) => a.cost - b.cost);
  }

  /** Завершает посещение текущего игрока. */
  #finishCurrent() {
    this.#current = null;
    this.#workers = null;
  }

  /** Добавляет vkid в #skipped и ротует набор при переполнении. */
  #markSkipped(vkid, reason) {
    this.#skipped.add(TopBuyout.skipKey(vkid));

    if (this.#skipped.size > MAX_SKIPPED_ENTRIES) {
      this.#rotateSkipped();
    }

    this.actionLog.info(`Пропущен: ${reason}`);
  }

  /** Запоминает время последнего взаимодействия с игроком топа. */
  #touch(vkid) {
    const id = Number(vkid);

    if (Number.isFinite(id) && id > 0) {
      this.#lastTouched.set(id, Date.now());
    }
  }

  /** `true`, если с игроком взаимодействовали менее `PLAYER_COOLDOWN_MS` назад. */
  #isCoolingDown(player) {
    const last = this.#lastTouched.get(Number(player?.vkid));
    return last !== undefined && Date.now() - last < PLAYER_COOLDOWN_MS;
  }

  /**
   * Пропускает текущего игрока целиком: у него покупать нельзя (например,
   * все работники под цепями) — переходим к следующему игроку очереди.
   */
  #skipCurrent(reason) {
    const vkid = Number(this.#current?.vkid);

    if (Number.isFinite(vkid) && vkid > 0) {
      this.#skippedOwners.add(vkid);
    }

    // Оставшихся работников этого игрока не разбираем.
    this.#workers = [];
    this.actionLog.info(reason);
  }

  /**
   * `true`, если игрока нужно пропустить по клану:
   *  - он состоит в нашем клане (игра запрещает покупать у соклановцев);
   *  - его клан попал в список исключений пользователя.
   *
   * Клан игрока читается один раз из его карточки — тем же запросом
   * проверяются оба условия.
   */
  async #shouldSkipByClan(vkid) {
    const playerVkid = Number(vkid);

    if (this.#excludePlayers.has(playerVkid)) {
      this.actionLog.info(`Пропущен: игрок ${playerVkid} — в исключениях пользователя`);
      return true;
    }

    const myGroup = Number(this.top.myGroupVkid?.());
    const hasMyGroup = Number.isFinite(myGroup) && myGroup > 0;
    const hasExclusions = this.#excludeGroups.size > 0;

    // Ни своего клана, ни исключений — проверять нечего.
    if (!hasMyGroup && !hasExclusions) {
      return false;
    }

    this.#touch(vkid);

    let group = null;

    try {
      group = await this.top.playerGroup?.(vkid);
    } catch {
      // Карточка не прочиталась — не мешаем скупу: запасной путь через
      // отказ игры при покупке (со-клан пропускается там).
      return false;
    }

    const groupId = Number(group);

    if (!Number.isFinite(groupId) || groupId <= 0) {
      return false;
    }

    if (hasMyGroup && groupId === myGroup) {
      this.actionLog.info(`Пропущен: игрок ${vkid} — состоит в нашем клане`);
      return true;
    }

    if (hasExclusions && this.#excludeGroups.has(String(groupId))) {
      this.actionLog.info(`Пропущен: игрок ${vkid} — клан ${groupId} в исключениях`);
      return true;
    }

    return false;
  }

  /** Обрабатывает ошибку чтения топа/профиля. */
  #handleError(error) {
    const gameError = GameErrorMapper.getInstance().map(error, { accountId: this.accountId });

    if (gameError.code === GameErrorCode.RATE_LIMIT) {
      this.#notice('Игра просит сбавить темп — пауза перед следующим циклом');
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

    // Ошибка покупки, дошедшая до цикла: работник не куплен — пропускаем
    // именно его и переходим к следующему работнику.
    const buyMatch = raw.match(/\/slaves\/(\d+)\/buy → 4\d\d/);

    if (buyMatch) {
      const vkid = Number(buyMatch[1]);
      this.#markSkipped(vkid, details);

      if (this.#workers !== null) {
        this.#workers = this.#workers.filter((worker) => Number(worker?.vkid) !== vkid);
      }

      // Работник под цепями — у такого игрока закованы все, пропускаем целиком.
      if (gameError.code === GameErrorCode.WORKER_FETTERED) {
        this.#skipCurrent(
          `Игрок ID ${this.#current?.vkid} пропущен — работники под цепями`,
        );
      }

      return;
    }

    // Игрок, чей профиль не прочитался, остаётся в `#current` — повтор в
    // следующем цикле; пишем в журнал не чаще раза в минуту.
    this.#notice(details);
  }

  /** Пишет «пустое» сообщение не чаще, чем раз в минуту. */
  #notice(message) {
    const now = Date.now();

    if (now - this.#lastNoticeAt < NOTICE_INTERVAL_MS) {
      return;
    }

    this.#lastNoticeAt = now;
    this.actionLog.info(message);
  }

  /** Планирует следующий цикл со случайной паузой. */
  #scheduleNext() {
    if (!this.#running) {
      return;
    }

    this.#clearTimer();

    // Если игра отказала по лимиту работников — ждём 10 минут до перепроверки.
    const delay =
      this.#retryAt > 0
        ? Math.max(0, this.#retryAt - Date.now())
        : Math.round(MIN_CYCLE_MS + Math.random() * (MAX_CYCLE_MS - MIN_CYCLE_MS));

    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#retryAt = 0;
      void this.#cycle();
    }, delay);
  }

  #clearTimer() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #clearDurationTimer() {
    if (this.#durationTimer) {
      clearTimeout(this.#durationTimer);
      this.#durationTimer = null;
    }
  }

  /** Удаляет старые записи из skipped, если превышен лимит. */
  #rotateSkipped() {
    const array = [...this.#skipped];
    const keep = Math.floor(MAX_SKIPPED_ENTRIES / 2);
    this.#skipped = new Set(array.slice(-keep));
    this.actionLog.info(`Очистка skipped: было ${array.length}, стало ${this.#skipped.size}`);
  }

  /** Пауза между запросами профилей. */
  static pause(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** ROI работника: доход на единицу цены (×100). */
  static roi(offer) {
    const cost = Number(offer.cost);
    const salary = Number(offer.salary);

    return cost > 0 ? (salary * 100) / cost : 0;
  }

  /** Диапазон цены для журнала; «без ограничения» показываем как ∞. */
  static priceLabel(value) {
    return value >= Number.MAX_SAFE_INTEGER ? '∞' : String(value);
  }

  /** Имя работника для журнала: «Имя Фамилия (профессия)». */
  static describe(offer) {
    const name =
      [offer.first_name, offer.last_name].filter(Boolean).join(' ') || `ID ${offer.vkid}`;

    return offer.job ? `${name} (${offer.job})` : name;
  }

  /** Ключ пропущенных работников: сравниваем как строку. */
  static skipKey(vkid) {
    return String(vkid);
  }
}
