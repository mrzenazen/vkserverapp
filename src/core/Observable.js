/**
 * Минималистичная реализация паттерна «Наблюдатель» (Observer).
 *
 * Серверное зеркало клиентского `src/core/Observable.ts`: сервисы публикуют
 * события через `Observable`, а подписчики реагируют на них, не образуя
 * жёстких связей друг с другом.
 *
 * @example
 * const channel = new Observable();
 * const unsubscribe = channel.subscribe((value) => console.log(value));
 */
export class Observable {
  #observers = new Set();

  /** Подписывает наблюдателя. Возвращает функцию отписки. */
  subscribe(observer) {
    this.#observers.add(observer);

    return () => {
      this.#observers.delete(observer);
    };
  }

  /**
   * Уведомляет всех наблюдателей о новом значении.
   *
   * Обход идёт по копии набора: наблюдатели, добавленные во время
   * публикации, текущее событие не получают.
   */
  publish(value) {
    for (const observer of [...this.#observers]) {
      observer(value);
    }
  }
}
