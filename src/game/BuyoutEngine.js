import { GameErrorCode } from './GameError.js';
import { GameErrorMapper } from './GameErrorMapper.js';
import {
  MAX_BUYS_PER_CYCLE,
  MIN_CYCLE_MS,
  MAX_CYCLE_MS,
  NOTICE_INTERVAL_MS,
  MAX_CYCLES_PER_RUN,
  MAX_BUYOUT_DURATION_MS,
  MAX_SKIPPED_ENTRIES,
} from './buyoutConstants.js';

/**
 * Базовый движок скупа: общий жизненный цикл, таймеры, журнал, skipped.
 *
 * Наследники реализуют только `_doCycle()` — чтение предложений и покупку.
 *
 * Жизненный цикл:
 *  1. `start()` — устанавливает running=true, запускает duration-таймер,
 *     вызывает `#cycle()`.
 *  2. `#cycle()` — проверяет лимиты, вызывает `_doCycle()`, планирует следующий.
 *  3. `stop()` / `dispose()` — останавливают всё, вызывают `onStopped`.
 */
export class BuyoutEngine {
  /** Пауза перед перепроверкой, если игра уже уперлась в лимит работников. */
  static RETRY_AFTER_MAX_WORKERS_MS = 10 * 60 * 1000;

  /** Общий объект состояния: доступен базовому классу и наследникам. */
  _state = {
    timer: null,
    running: false,
    isBusy: false,
    lastNoticeAt: 0,
    durationTimer: null,
    cycleCount: 0,
    startedAt: 0,
    skipped: new Set(),
  };

  constructor({
    accountId,
    actionLog,
    log = () => {},
    onStopped = () => {},
    onPurchase = () => {},
    workersCount = () => 0,
    onRetry = () => {},
  }) {
    this.accountId = Number(accountId);
    this.actionLog = actionLog;
    this.log = log;
    /** Вызывается, когда скуп завершается (в том числе сам, без команды клиента). */
    this.onStopped = onStopped;
    /** Вызывается после каждой успешной покупки (для статистики журнала). */
    this.onPurchase = onPurchase;
    /** Сколько работников уже есть у аккаунта (для лимита «до максимума»). */
    this.workersCount = workersCount;
    /** Вызывается, когда запланирована перепроверка докупки (для статуса UI). */
    this.onRetry = onRetry;
    /** Лимит покупок за запуск: `0` — без лимита. */
    this.maxBuy = 0;
    /** Плановый лимит работников на аккаунте: `0` — режим не активен. */
    this.workersLimit = 0;
  }

  /** Сколько работников куплено в текущем запуске. */
  #bought = 0;
  /** Момент (мс), когда пора перепроверить возможность докупки. */
  #retryAt = 0;

  /** Сколько работников куплено в текущем запуске. */
  get bought() {
    return this.#bought;
  }

  /** Момент следующей перепроверки (мс) или `0`. */
  get retryAt() {
    return this.#retryAt;
  }

  /** `true`, если скуп запущен. */
  get isRunning() {
    return this._state.running;
  }

  /** Текущий диапазон цен (переопределяется наследниками). */
  get priceRange() {
    return { minPrice: this.minPrice, maxPrice: this.maxPrice };
  }

  /** Человекочитаемый диапазон цен для журнала: «от X до Y». */
  rangeLabel() {
    return `от ${BuyoutEngine.priceLabel(this.minPrice)} до ${BuyoutEngine.priceLabel(this.maxPrice)}`;
  }

  /** Диапазон цены для журнала; «без ограничения» показываем как ∞. */
  static priceLabel(value) {
    return value >= Number.MAX_SAFE_INTEGER ? '∞' : String(value);
  }

  /** Имя объекта для журнала: «Имя Фамилия (профессия)». */
  static describe(offer) {
    const name =
      [offer.first_name, offer.last_name].filter(Boolean).join(' ') || `ID ${offer.vkid}`;
    return offer.job ? `${name} (${offer.job})` : name;
  }

  /** Ключ пропущенных объектов: сравниваем как строку. */
  static skipKey(vkid) {
    return String(vkid);
  }

  // ------------------------------------------------------------------
  // Управление жизненным циклом
  // ------------------------------------------------------------------

  /** Запускает скуп (повторный вызов только обновляет параметры). */
  start({ minPrice, maxPrice, maxBuy, workersLimit } = {}) {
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

    if (this._state.running) {
      return;
    }

    this._state.running = true;
    this._state.cycleCount = 0;
    this._state.startedAt = Date.now();
    this._state.lastNoticeAt = 0;
    this.#bought = 0;
    this.#retryAt = 0;

    this._state.durationTimer = setTimeout(() => {
      if (this._state.running) {
        this.stop('превышена максимальная длительность скупа (24 часа)');
      }
    }, MAX_BUYOUT_DURATION_MS);

    this.actionLog.info(`Скуп запущен: ${this.rangeLabel()}`);
    void this.#cycle();
  }

  /** Останавливает скуп. */
  stop(reason = null) {
    if (!this._state.running) {
      return;
    }

    this._state.running = false;
    this.#clearTimer();
    this.#clearDurationTimer();
    this.actionLog.info(reason ? `Скуп остановлен: ${reason}` : 'Скуп остановлен');
    // `reason` есть только у самостоятельной остановки (лимит денег, покупок,
    // работников) — по ней сервер понимает, что поднимать скуп заново не надо.
    this.onStopped(reason ?? null);
  }

  /** Освобождает ресурсы. */
  dispose() {
    this._state.running = false;
    this.#clearTimer();
    this.#clearDurationTimer();
    this._state.skipped.clear();
    this.#retryAt = 0;
  }

  /** Основной цикл: проверяет лимиты, выполняет подцикл, планирует следующий. */
  async #cycle() {
    if (!this._state.running || this._state.isBusy) {
      return this.#scheduleNext();
    }

    if (this._state.cycleCount >= MAX_CYCLES_PER_RUN) {
      this.stop(`достигнут лимит циклов (${MAX_CYCLES_PER_RUN})`);
      return;
    }

    // Плановый лимит работников: не ищем работника, пока он не освободится.
    // Проверка повторяется каждые 10 минут.
    if (this.workersLimit > 0) {
      const current = this.workersCount?.() ?? 0;

      if (current >= this.workersLimit) {
        this.#retryAt = Date.now() + BuyoutEngine.RETRY_AFTER_MAX_WORKERS_MS;
        this.actionLog.info(
          `Лимит работников уже достигнут (${current}/${this.workersLimit}) — ` +
            `повторная проверка через 10 минут`,
        );
        this.onRetry?.();
        return this.#scheduleNext();
      }
    }

    this._state.isBusy = true;
    this._state.cycleCount++;

    try {
      await this._doCycle();
    } catch (error) {
      this._handleError(error);
    } finally {
      this._state.isBusy = false;
      this.#scheduleNext();
    }
  }

  /**
   * Подцикл: чтение предложений и покупка.
   * Переопределяется наследниками.
   */
  async _doCycle() {
    throw new Error('BuyoutEngine._doCycle() must be overridden');
  }
  /** Планирует следующий цикл со случайной паузой. */
  #scheduleNext() {
    if (!this._state.running) {
      return;
    }

    this.#clearTimer();

    // Если игра отказала по лимиту работников — ждём 10 минут до перепроверки.
    const delay =
      this.#retryAt > 0
        ? Math.max(0, this.#retryAt - Date.now())
        : Math.round(MIN_CYCLE_MS + Math.random() * (MAX_CYCLE_MS - MIN_CYCLE_MS));

    this._state.timer = setTimeout(() => {
      this._state.timer = null;
      this.#retryAt = 0;
      void this.#cycle();
    }, delay);
  }

  #clearTimer() {
    if (this._state.timer) {
      clearTimeout(this._state.timer);
      this._state.timer = null;
    }
  }

  #clearDurationTimer() {
    if (this._state.durationTimer) {
      clearTimeout(this._state.durationTimer);
      this._state.durationTimer = null;
    }
  }

  // ------------------------------------------------------------------
  // Журнал и skipped
  // ------------------------------------------------------------------

  /** Пишет «пустое» сообщение не чаще, чем раз в минуту. */
  _notice(message) {
    const now = Date.now();

    if (now - this._state.lastNoticeAt < NOTICE_INTERVAL_MS) {
      return;
    }

    this._state.lastNoticeAt = now;
    this.actionLog.info(message);
  }

  /** Добавляет vkid в skipped и ротует набор при переполнении. */
  _markSkipped(vkid, reason) {
    this._state.skipped.add(BuyoutEngine.skipKey(vkid));
    if (this._state.skipped.size > MAX_SKIPPED_ENTRIES) {
      this.#rotateSkipped();
    }
    this.actionLog.info(`Пропущен: ${reason}`);
  }

  /**
   * Регистрирует успешную покупку.
   * Возвращает `true`, если достигнут лимит покупок/работников и скуп остановлен.
   */
  _registerPurchase() {
    this.#bought += 1;

    if (this.maxBuy > 0 && this.#bought >= this.maxBuy) {
      this.stop(`достигнут лимит покупок (${this.maxBuy})`);
      return true;
    }

    // `workersCount()` уже учитывает купленных в этом запуске: `addPurchase`
    // увеличивает локальный снимок сразу после каждой покупки.
    const total = Math.max(this.workersCount?.() ?? 0, this.#bought);

    if (this.workersLimit > 0 && total >= this.workersLimit) {
      this.#retryAt = Date.now() + BuyoutEngine.RETRY_AFTER_MAX_WORKERS_MS;
      this.actionLog.info(
        `Достигнут лимит работников (${this.workersLimit}) — ` +
          `повторная проверка через 10 минут`,
      );
      this.onRetry?.();
      return true;
    }

    return false;
  }

  /**
   * Игра отказала по лимиту работников.
   *
   * Скуп не останавливается: через 10 минут он пробует снова — работники
   * могли освободиться или лимит мог вырасти.
   */
  _handleMaxWorkers() {
    this.#retryAt = Date.now() + BuyoutEngine.RETRY_AFTER_MAX_WORKERS_MS;
    this.actionLog.info(
      'Игра достигла максимума работников — повторная попытка через 10 минут',
    );
    // Сразу шлём состояние клиенту, чтобы он видел отсчёт до перепроверки.
    this.onRetry?.();
  }

  /** Обрабатывает ошибку чтения предложений (базовая логика). */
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

    this._notice(details);
  }

  /** Удаляет старые записи из skipped, если превышен лимит. */
  #rotateSkipped() {
    const array = [...this._state.skipped];
    const keep = Math.floor(MAX_SKIPPED_ENTRIES / 2);
    this._state.skipped = new Set(array.slice(-keep));
    this.actionLog.info(`Очистка skipped: было ${array.length}, стало ${this._state.skipped.size}`);
  }

  /** Покупает один объект; наследники переопределяют для своей логики. */
  async #buy(offer) {
    throw new Error('BuyoutEngine.#buy() must be overridden');
  }
}
