import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Файловое хранилище состояния (JSON).
 *
 * Записи сериализованы в очередь: одновременные сохранения не конкурируют,
 * каждый файл пишется атомарно (tmp → rename).
 */
export class StateStore {
  /** Очередь операций записи. */
  #queue = Promise.resolve();

  constructor(filePath) {
    this.filePath = filePath;
  }

  /** Загружает состояние с диска (или пустую структуру, если файла нет). */
  async load() {
    try {
      const raw = await readFile(this.filePath, 'utf8');

      return JSON.parse(raw);
    } catch {
      return { users: {} };
    }
  }

  /** Сохраняет состояние целиком. */
  async save(state) {
    const task = this.#queue.then(() => this.writeAtomic(state));
    this.#queue = task.catch(() => undefined);

    return task;
  }

  async writeAtomic(state) {
    await mkdir(path.dirname(this.filePath), { recursive: true });

    const tmpFile = `${this.filePath}.tmp`;
    await writeFile(tmpFile, JSON.stringify(state, null, 2), 'utf8');
    await rename(tmpFile, this.filePath);
  }
}
