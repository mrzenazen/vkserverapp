/** Максимум покупок за один цикл скупа (защита от лимитов игры). */
export const MAX_BUYS_PER_CYCLE = 5;

/** Пауза между циклами скупа: случайная в диапазоне (мс). */
export const MIN_CYCLE_MS = 1_000;
export const MAX_CYCLE_MS = 2_500;

/** Как часто повторять «пустые» сообщения журнала (мс). */
export const NOTICE_INTERVAL_MS = 60_000;

/** Максимум циклов за один запуск скупа (защита от вечного цикла). */
export const MAX_CYCLES_PER_RUN = 1_000;

/** Максимальная длительность скупа (24 часа). */
export const MAX_BUYOUT_DURATION_MS = 24 * 60 * 60 * 1_000;

/** Максимум записей в skipped — старшие удаляются при переполнении. */
export const MAX_SKIPPED_ENTRIES = 500;

/** Максимум игроков/офферов, просматриваемых за один цикл. */
export const MAX_SCANS_PER_CYCLE = 30;

/** Пауза между запросами профилей (мс). */
export const PROFILE_PAUSE_MS = 150;

/** Пауза перед повторным взаимодействием с одним игроком топа (5 минут). */
export const PLAYER_COOLDOWN_MS = 5 * 60 * 1_000;
