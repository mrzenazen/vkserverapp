/**
 * Снимок состояния игрока в игре «Работники 2.0».
 *
 * Доменная модель: сервер читает её из игрового API и отдаёт клиенту
 * в сообщении `game:state`.
 */
export class GameSnapshot {
  constructor({
    vkUserId = 0,
    balance = 0,
    slavesCount = 0,
    income = 0,
    groupVkid = 0,
    groupName = '',
  } = {}) {
    /** ВК-идентификатор игрока (он же — идентификатор аккаунта). */
    this.vkUserId = vkUserId;
    /** Баланс монет. */
    this.balance = balance;
    /** Количество работников. */
    this.slavesCount = slavesCount;
    /** Доход в час. */
    this.income = income;
    /** vkid клана игрока (0 — не состоит в клане). */
    this.groupVkid = groupVkid;
    /** Название клана игрока (пусто — игра не вернула или игрок не в клане). */
    this.groupName = groupName;
  }

  /** Создаёт снимок из ответа игрового метода `users.init`. */
  static fromApiData(data, vkUserId) {
    return new GameSnapshot({
      vkUserId: GameSnapshot.#toNumber(vkUserId),
      balance: GameSnapshot.#toNumber(data?.balance),
      slavesCount: GameSnapshot.#toNumber(data?.slaves_count),
      income: GameSnapshot.#toNumber(data?.income),
      groupVkid: GameSnapshot.#toNumber(data?.group?.vkid),
      groupName: String(data?.group?.name ?? ''),
    });
  }

  /** Плоское представление для отправки клиенту. */
  toJSON() {
    return {
      vkUserId: this.vkUserId,
      balance: this.balance,
      slavesCount: this.slavesCount,
      income: this.income,
      groupVkid: this.groupVkid,
      groupName: this.groupName,
    };
  }

  /** Приводит значение игрового API к числу. */
  static #toNumber(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
}
