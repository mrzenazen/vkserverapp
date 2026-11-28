import { Service } from '../core/index.js';

/**
 * Реестр активных WebSocket-соединений.
 *
 * Хранит соединения по пользователям (`Map<userId, Set<socket>>`) и умеет
 * отправлять сообщения владельцу — во все его вкладки и устройства.
 * Одиночка: `SocketRegistry.getInstance()`.
 */
export class SocketRegistry extends Service {
  static #instance = null;

  #byUser = new Map();

  /** Единственный экземпляр реестра. */
  static getInstance() {
    if (!SocketRegistry.#instance) {
      SocketRegistry.#instance = new SocketRegistry();
    }

    return SocketRegistry.#instance;
  }

  /** Закрепляет соединение за пользователем. */
  register(userId, socket) {
    let sockets = this.#byUser.get(userId);

    if (!sockets) {
      sockets = new Set();
      this.#byUser.set(userId, sockets);
    }

    sockets.add(socket);
  }

  /**
   * Снимает соединение с пользователя.
   *
   * @returns {boolean} `true`, если у пользователя не осталось соединений
   */
  unregister(userId, socket) {
    const sockets = this.#byUser.get(userId);

    if (!sockets) {
      return true;
    }

    sockets.delete(socket);

    if (sockets.size === 0) {
      this.#byUser.delete(userId);
      return true;
    }

    return false;
  }

  /** Все соединения пользователя. */
  socketsOf(userId) {
    return [...(this.#byUser.get(userId) ?? [])];
  }

  /** Отправляет сообщение в конкретное соединение. */
  sendTo(socket, type, payload = {}) {
    if (!socket || socket.readyState !== socket.OPEN) {
      return;
    }

    socket.send(JSON.stringify({ type, payload }));
  }

  /** Отправляет сообщение во все соединения пользователя. */
  sendToUser(userId, type, payload = {}) {
    for (const socket of this.socketsOf(userId)) {
      this.sendTo(socket, type, payload);
    }
  }

  /** Отправляет сообщение всем соединениям пользователя, кроме указанного. */
  sendToOtherSockets(userId, socket, type, payload = {}) {
    for (const other of this.socketsOf(userId)) {
      if (other !== socket) {
        this.sendTo(other, type, payload);
      }
    }
  }
}
