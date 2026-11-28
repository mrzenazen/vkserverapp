import { logger } from '../logger.js';

/**
 * Версия схемы файла состояния (`data.json`).
 *
 * Поднимаем её при любом изменении формата сохранённых данных, чтобы старые
 * файлы не «молча игнорировались», а проходили миграцию.
 */
export const DATA_SCHEMA_VERSION = 2;

/**
 * Миграции по целевой версии: `{ [version]: (state, users) => void }`.
 *
 * Функция меняет объекты на месте. `state` — корень файла, `users` —
 * содержимое `state.users` (удобно, чтобы не доставать его каждый раз).
 */
const MIGRATIONS = {
  // v1 → v2: появилась агрегация истории покупок («итого» по устаревшим).
  // Данные совместимы, достаточно создать пустой контейнер.
  2: (_state, users) => {
    for (const data of Object.values(users)) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        continue;
      }

      if (!data.gamePurchaseTotals || typeof data.gamePurchaseTotals !== 'object') {
        data.gamePurchaseTotals = {};
      }
    }
  },
};

/**
 * Приводит прочитанный файл к текущей версии схемы.
 *
 * - файл без `version` считается версией 1;
 * - версии ниже текущей прогоняются через миграции по порядку;
 * - версия выше текущей — предупреждаем, но данные грузим как есть (лучше
 *   потерять новые поля, чем аккаунты пользователя).
 */
export function migrateState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: DATA_SCHEMA_VERSION, users: {} };
  }

  const users =
    raw.users && typeof raw.users === 'object' && !Array.isArray(raw.users) ? raw.users : {};
  const state = { ...raw, users };
  const stored = Number(raw.version);
  const known = Number.isInteger(stored) && stored > 0;
  let version = known ? stored : 1;

  while (version < DATA_SCHEMA_VERSION) {
    const target = version + 1;
    const migration = MIGRATIONS[target];

    if (typeof migration === 'function') {
      migration(state, users);
    }

    version = target;
  }

  if (version > DATA_SCHEMA_VERSION) {
    logger.warn(
      `[хранилище] файл состояния версии ${version} новее поддерживаемой ${DATA_SCHEMA_VERSION} — ` +
        'загружаем как есть, часть данных может игнорироваться',
    );
    return state;
  }

  logger.info(
    `[хранилище] схема состояния приведена к версии ${DATA_SCHEMA_VERSION} ` +
      `(в файле: ${known ? `v${stored}` : 'без версии'})`,
  );

  return { ...state, version: DATA_SCHEMA_VERSION };
}