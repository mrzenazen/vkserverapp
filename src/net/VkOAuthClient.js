/**
 * Клиент VK ID (OAuth 2.1 + PKCE) для сервера.
 *
 * Обменивает код подтверждения на access_token (`/oauth2/auth`) и, при
 * необходимости, читает данные пользователя (`/oauth2/user_info`). Все
 * ключи приложения (`client_id` / `client_secret`) берутся из конфига и
 * наружу не передаются. Запросы идут напрямую с сервера — браузерный
 * фронт секрет не видит.
 *
 * Базовый адрес: `https://id.vk.ru` (актуальные эндпоинты VK ID).
 */

/** Базовый адрес сервиса VK ID. */
const ID_VK_BASE = 'https://id.vk.ru';

/** Таймаут запросов к VK ID (мс). */
const REQUEST_TIMEOUT = 15_000;

/** Версия VK API для запросов от имени пользователя. */
const API_VERSION = '5.199';

/** Публичный адрес VK API. */
const API_BASE = 'https://api.vk.com/method';

/** Мини-приложение, за которым закреплён сервер (для логов). */
export class VkOAuthClient {
  #config;

  constructor({ clientId, clientSecret, scope = '' }) {
    this.#config = { clientId, clientSecret, scope };
  }

  /** OAuth настроен (заданы client_id и client_secret). */
  get isEnabled() {
    return Boolean(this.#config.clientId && this.#config.clientSecret);
  }

  /** Публичная часть конфига для клиента (секрет не отдаётся). */
  getPublicConfig() {
    return {
      enabled: this.isEnabled,
      clientId: this.#config.clientId || null,
      scope: this.#config.scope || null,
    };
  }

  /**
   * Обменивает код подтверждения на токены и возвращает профиль пользователя.
   *
   * @param {{code: string, codeVerifier: string, deviceId: string,
   *   redirectUri: string, state?: string}} params
   * @returns {Promise<{accessToken: string, userId: number,
   *   profile: {id: number, firstName: string, lastName: string, photoUrl: string}}>}
   */
  async exchangeCode({ code, codeVerifier, deviceId, redirectUri, state = '' }) {
    if (!this.isEnabled) {
      throw new Error('VK ID не настроен: задайте VK_CLIENT_ID и VK_CLIENT_SECRET');
    }

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: this.#config.clientId,
      client_secret: this.#config.clientSecret,
      code,
      code_verifier: codeVerifier,
      device_id: deviceId,
      redirect_uri: redirectUri,
      ...(state ? { state } : {}),
    });

    const tokens = await this.#post(`${ID_VK_BASE}/oauth2/auth`, body);

    if (!tokens.access_token || !tokens.user_id) {
      throw new Error(`VK ID не вернул токен: ${tokens.error_description ?? tokens.error ?? 'пустой ответ'}`);
    }

    // Данные пользователя для карточки аккаунта (имя, аватар).
    let user = null;
    try {
      const info = await this.#post(
        `${ID_VK_BASE}/oauth2/user_info`,
        new URLSearchParams({ access_token: tokens.access_token }),
      );
      user = info.user ?? null;
    } catch {
      // user_info — опциональный шаг: аккаунт можно добавить и по user_id.
    }

    return {
      accessToken: tokens.access_token,
      userId: Number(tokens.user_id),
      profile: {
        id: Number(tokens.user_id),
        firstName: String(user?.first_name ?? ''),
        lastName: String(user?.last_name ?? ''),
        photoUrl: String(user?.avatar ?? ''),
      },
    };
  }

  /**
   * Проверяет access_token через `users.get` и возвращает профиль владельца.
   *
   * Запрос идёт с сервера, поэтому токен не мешает CORS и его не видно
   * в браузерной строке запроса.
   *
   * @param {string} token VK access_token пользователя.
   * @returns {Promise<{id: number, firstName: string, lastName: string, photoUrl: string}>}
   */
  async fetchProfile(token) {
    const url = new URL(`${API_BASE}/users.get`);

    url.searchParams.set('fields', 'photo_200,photo_100');
    url.searchParams.set('access_token', token);
    url.searchParams.set('v', API_VERSION);

    let data;

    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
      data = await response.json().catch(() => ({}));

      if (!response.ok) {
        throw new Error(`VK API ответил ${response.status}`);
      }
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new Error('VK API не ответил вовремя');
      }

      throw new Error(
        error instanceof Error && error.message.startsWith('VK API')
          ? error.message
          : 'нет связи с VK API',
      );
    }

    if (data?.error) {
      const message = String(data.error.error_msg ?? 'VK API отклонил токен');

      // Токен выдан под другой IP — частая причина при добавлении аккаунта
      // вне клиента ВК. Подсказываем пользователю, что делать.
      if (/ip address|ip-адрес/i.test(message)) {
        throw new Error(
          'Токен выдан для другого IP-адреса. Откройте приложение внутри ВКонтакте и добавьте аккаунт там.',
        );
      }

      if (/access_token|authorization failed|invalid/i.test(message)) {
        throw new Error('Токен недействителен или истёк');
      }

      throw new Error(message);
    }

    const user = data?.response?.[0];

    if (!user) {
      throw new Error('VK API не вернул профиль');
    }

    return {
      id: Number(user.id) || 0,
      firstName: String(user.first_name ?? ''),
      lastName: String(user.last_name ?? ''),
      photoUrl: String(user.photo_200 ?? user.photo_100 ?? ''),
    };
  }

  /** POST-запрос к VK ID (form-encoded) с разбором JSON-ответа. */
  async #post(url, body) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(
        `VK ID ответил ${response.status}: ${data.error_description ?? data.error ?? 'без описания'}`,
      );
    }

    return data;
  }
}
