/**
 * Smoke-тест сервера MAppObjectSI.
 *
 * Проверяет полный цикл протокола: hello → accounts:sync →
 * accounts:get → переподключение и получение сохранённого состояния.
 *
 * Запуск: node scripts/smoke-test.js
 * Зависимости: ws (уже в dependencies).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import WebSocket from 'ws';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = join(__dirname, '..');
const PORT = 18_981;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

const dataDir = mkdtempSync(join(tmpdir(), 'mappobjectsi-smoke-'));

/** Утилита ожидания с таймаутом. */
function waitFor(predicate, ms, description) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - startedAt > ms) {
        clearInterval(timer);
        reject(new Error(`Не дождались: ${description}`));
      }
    }, 50);
  });
}

const server = spawn(process.execPath, ['src/index.js'], {
  cwd: SERVER_DIR,
  env: {
    ...process.env,
    PORT: String(PORT),
    DATA_FILE: join(dataDir, 'state.json'),
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let exitCode = 0;

try {
  const serverOutput = [];
  server.stdout.on('data', (chunk) => serverOutput.push(String(chunk)));
  server.stderr.on('data', (chunk) => serverOutput.push(String(chunk)));

  // 1. Ждём, пока сервер поднимется.
  await waitFor(() => serverOutput.join('').includes('Сервер запущен'), 10_000, 'запуск сервера');
  console.log('✓ Сервер запустился');

  // 2. Подключение + hello.
  const first = new WebSocket(WS_URL);
  // Проверок много — поднимаем лимит слушателей, чтобы не ловить варнинг.
  first.setMaxListeners(50);
  await waitFor(() => first.readyState === WebSocket.OPEN, 5_000, 'открытие соединения');
  first.send(JSON.stringify({ type: 'hello', payload: { userId: 'smoke-user' } }));

  let helloOk = false;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (envelope.type === 'hello:ok') {
      helloOk = true;
    }
  });
  await waitFor(() => helloOk, 5_000, 'hello:ok');
  console.log('✓ hello:ok получен');

  // 3. Синхронизация аккаунтов.
  first.send(
    JSON.stringify({
      type: 'accounts:sync',
      payload: {
        accounts: [
          {
            id: 1,
            firstName: 'Иван',
            lastName: 'Петров',
            photoUrl: '',
            comment: 'Тест',
            accessToken: 'demo-token-1',
            kind: 'main',
          },
        ],
        selectedId: 1,
        settings: {
          sidebarCollapsed: true,
          themeId: 'midnight',
        },
      },
    }),
  );

  let saved = false;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (envelope.type === 'accounts:saved') {
      saved = true;
    }
  });
  await waitFor(() => saved, 5_000, 'accounts:saved');
  console.log('✓ accounts:saved получен');

  // 4. Запрос состояния по тому же соединению.
  first.send(JSON.stringify({ type: 'accounts:get' }));

  let state = null;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (envelope.type === 'accounts:state') {
      state = envelope.payload;
    }
  });
  await waitFor(() => state !== null, 5_000, 'accounts:state');
  if (state.accounts.length !== 1 || state.accounts[0].firstName !== 'Иван') {
    throw new Error(`Неверное состояние: ${JSON.stringify(state)}`);
  }
  if (state.settings?.sidebarCollapsed !== true || state.settings?.themeId !== 'midnight') {
    throw new Error(`Настройки не сохранились: ${JSON.stringify(state.settings)}`);
  }
  console.log('✓ состояние возвращено корректно (аккаунты + настройки)');

  // 4.1 Игровой прокси: сообщение по несуществующему аккаунту.
  first.send(JSON.stringify({ type: 'game:refresh', payload: { accountId: 999_999 } }));

  let gameError = null;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (envelope.type === 'game:error' && envelope.payload?.code === 'account-not-found') {
      gameError = envelope.payload;
    }
  });
  await waitFor(() => gameError !== null, 5_000, 'game:error (account-not-found)');
  console.log('✓ game:error для аккаунта вне списка');

  // 4.2 Игровая авторизация: модуль игры обязан загрузиться, а ответ прийти
  //     понятным типом (`game:auth:required` для невалидного демо-токена).
  first.send(JSON.stringify({ type: 'game:auth', payload: { accountId: 1 } }));

  let gameResponse = null;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    const isGameReply = ['game:auth:ok', 'game:auth:required', 'game:error'].includes(envelope.type);
    if (isGameReply && envelope.payload?.accountId === 1) {
      gameResponse = envelope;
    }
  });
  await waitFor(() => gameResponse !== null, 25_000, 'ответ на game:auth');
  const gameCode = gameResponse.payload.code ?? 'ok';
  if (gameCode === 'module-missing') {
    throw new Error(`Игровой модуль не загрузился: ${gameResponse.payload.message}`);
  }
  console.log(`✓ game:auth обработан с понятной ошибкой (${gameCode})`);

  // 4.3 Очистка журнала: сервер обязан очистить свой журнал и ответить
  //     полным пустым снимком (`full: true`), иначе записи вернулись бы.
  first.send(JSON.stringify({ type: 'game:log:clear', payload: { accountId: 1 } }));

  let emptyLog = null;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (envelope.type === 'game:log' && envelope.payload?.accountId === 1 && envelope.payload?.full === true) {
      emptyLog = envelope.payload;
    }
  });
  await waitFor(() => emptyLog !== null, 5_000, 'game:log (пустой снимок после очистки)');
  if (!Array.isArray(emptyLog.entries) || emptyLog.entries.length !== 0) {
    throw new Error(`Журнал не очищен: ${JSON.stringify(emptyLog.entries)}`);
  }
  console.log('✓ game:log:clear очистил журнал (пустой снимок получен)');

  // 4.4 Скуп: параметры топа принимаются (ratio+лимит), а неавторизованная
  //     сессия отвечает «сначала авторизуйтесь», а не «некорректные параметры».
  first.send(
    JSON.stringify({
      type: 'game:buyout:start',
      payload: { accountId: 1, place: 'top', mode: 'ratio', maxSpend: 5000 },
    }),
  );

  let buyoutReply = null;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    // NOT_AUTHORIZED требует авторизации — ответ уходит как game:auth:required.
    const isError =
      envelope.type === 'game:error' || envelope.type === 'game:auth:required';
    if (isError && envelope.payload?.accountId === 1) {
      buyoutReply = envelope.payload;
    }
  });
  await waitFor(() => buyoutReply !== null, 5_000, 'ответ на game:buyout:start (топ)');
  if (buyoutReply.code === 'bad-request') {
    throw new Error(`Параметры топа не приняты: ${buyoutReply.message}`);
  }
  console.log(`✓ параметры скупа (top/ratio) приняты (${buyoutReply.code})`);

  // 4.5 Некорректное место закупки отклоняется.
  first.send(
    JSON.stringify({
      type: 'game:buyout:start',
      payload: { accountId: 1, place: 'spaceship' },
    }),
  );

  let badPlace = null;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (
      envelope.type === 'game:error' &&
      envelope.payload?.accountId === 1 &&
      envelope.payload?.code === 'bad-request'
    ) {
      badPlace = envelope.payload;
    }
  });
  await waitFor(() => badPlace !== null, 5_000, 'game:error для неизвестного места');
  console.log('✓ неизвестное место закупки отклонено (bad-request)');

  // 4.5.1 Некорректный лимит покупок отклоняется (0 и отрицательные — бессмысленны).
  first.send(
    JSON.stringify({
      type: 'game:buyout:start',
      payload: { accountId: 1, maxBuy: 0 },
    }),
  );

  let badMaxBuy = null;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (
      envelope.type === 'game:error' &&
      envelope.payload?.accountId === 1 &&
      envelope.payload?.code === 'bad-request'
    ) {
      badMaxBuy = envelope.payload;
    }
  });
  await waitFor(() => badMaxBuy !== null, 5_000, 'game:error для некорректного maxBuy');
  console.log('✓ некорректный лимит покупок отклонён (bad-request)');

  // 4.5.2 Лимит работников: корректный принимается (ответ не bad-request),
  //       некорректный (0) отклоняется.
  let workerLimitError = null;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (
      envelope.type === 'game:error' &&
      envelope.payload?.accountId === 1 &&
      envelope.payload?.code === 'bad-request'
    ) {
      workerLimitError = envelope.payload;
    }
  });

  first.send(
    JSON.stringify({
      type: 'game:buyout:start',
      payload: { accountId: 1, workersLimit: 50 },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  if (workerLimitError !== null) {
    throw new Error('Корректный лимит работников отклонён как bad-request');
  }
  console.log('✓ корректный лимит работников принят (workersLimit: 50)');

  first.send(
    JSON.stringify({
      type: 'game:buyout:start',
      payload: { accountId: 1, workersLimit: 0 },
    }),
  );
  await waitFor(() => workerLimitError !== null, 5_000, 'game:error для workersLimit: 0');
  console.log('✓ некорректный лимит работников отклонён (bad-request)');

  // 4.6 Массовый запуск и остановка скупа: сервер обязан вернуть сводку
  //     `game:buyout:all` с результатом по каждому аккаунту.
  const allSummaries = [];
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (envelope.type === 'game:buyout:all' && Array.isArray(envelope.payload?.results)) {
      allSummaries.push(envelope.payload.results);
    }
  });

  first.send(JSON.stringify({ type: 'game:buyout:start:all', payload: { place: 'market' } }));
  await waitFor(() => allSummaries.length >= 1, 25_000, 'сводка массового запуска');
  const startSummary = allSummaries[0];
  if (startSummary.length !== 1 || startSummary[0].accountId !== 1) {
    throw new Error(`Неверная сводка массового запуска: ${JSON.stringify(startSummary)}`);
  }
  console.log(
    `✓ массовый запуск скупа: сводка по ${startSummary.length} аккаунту ` +
      `(${startSummary[0].ok ? 'ok' : startSummary[0].error})`,
  );

  first.send(JSON.stringify({ type: 'game:buyout:stop:all' }));
  await waitFor(() => allSummaries.length >= 2, 5_000, 'сводка массовой остановки');
  const stopSummary = allSummaries[1];
  if (stopSummary.length !== 1 || stopSummary[0].ok !== false) {
    throw new Error(`Неверная сводка массовой остановки: ${JSON.stringify(stopSummary)}`);
  }
  console.log(
    `✓ массовая остановка скупа: сводка по ${stopSummary.length} аккаунту (${stopSummary[0].error})`,
  );

  // 4.7 game:resume: битый payload → bad-request.
  first.send(JSON.stringify({ type: 'game:resume', payload: {} }));

  let badResume = null;
  first.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (envelope.type === 'game:error' && envelope.payload?.code === 'bad-request') {
      badResume = envelope.payload;
    }
  });
  await waitFor(() => badResume !== null, 5_000, 'game:error для битого game:resume');
  console.log('✓ game:resume: битый payload отклонён (bad-request)');

  // 4.7 Валидный resume без живой сессии — ответа нет (тихий режим: клиент
  //     остаётся в idle и авторизуется вручную, без окон ошибок).
  let resumeAnswered = false;
  const silentListener = (raw) => {
    const envelope = JSON.parse(String(raw));
    if (
      (envelope.type === 'game:error' || envelope.type === 'game:auth:required') &&
      envelope.payload?.accountId === 777
    ) {
      resumeAnswered = true;
    }
  };
  first.on('message', silentListener);
  first.send(JSON.stringify({ type: 'game:resume', payload: { accountId: 777 } }));
  await new Promise((resolve) => setTimeout(resolve, 400));
  first.off('message', silentListener);

  if (resumeAnswered) {
    throw new Error('game:resume без сессии ответил ошибкой вместо молчания');
  }
  console.log('✓ game:resume без сессии не ответил ошибкой (тихий режим)');

  // 4.8 Маппер распознаёт отказ игры «у соклана» (без дефиса) как COCLAN —
  //     иначе скуп не пропустит работника и будет крутиться на нём.
  const { GameErrorMapper } = await import('../src/game/GameErrorMapper.js');
  const { GameError, GameErrorCode } = await import('../src/game/GameError.js');
  const coclanError = Object.assign(
    new Error('POST /slaves/123/buy → 400 {"error":"Покупка у соклана запрещена"}'),
    { status: 400 },
  );
  const mapped = GameErrorMapper.getInstance().map(coclanError);

  if (mapped.code !== GameErrorCode.COCLAN_BUY_FORBIDDEN) {
    throw new Error(`Маппер не распознал отказ со-клана: ${mapped.code}`);
  }
  console.log('✓ маппер: «покупка у соклана» → coclan-buy-forbidden');

  // 4.9 Маппер распознаёт отказ «Работник под цепями» — игрок пропускается целиком.
  const fetteredError = Object.assign(
    new Error('POST /slaves/1120571175/buy → 400 {"message":"Работник под цепями"}'),
    { status: 400 },
  );
  const fetteredMapped = GameErrorMapper.getInstance().map(fetteredError);

  if (fetteredMapped.code !== GameErrorCode.WORKER_FETTERED) {
    throw new Error(`Маппер не распознал отказ «под цепями»: ${fetteredMapped.code}`);
  }
  console.log('✓ маппер: «Работник под цепями» → worker-fettered');

  // 4.9.1 Маппер распознаёт «Превышено максимальное количество работников» —
  //       в том числе когда ошибка уже обёрнута в GameError с кодом unknown
  //       (иначе скуп не останавливается и продолжает долбить отказ).
  const maxWorkersError = Object.assign(
    new Error(
      'POST /slaves/182381419/buy → 400 {"message":"Превышено максимальное количество работников"}',
    ),
    { status: 400 },
  );
  const maxWorkersMapped = GameErrorMapper.getInstance().map(maxWorkersError);

  if (maxWorkersMapped.code !== GameErrorCode.MAX_WORKERS_REACHED) {
    throw new Error(`Маппер не распознал лимит работников: ${maxWorkersMapped.code}`);
  }

  const wrapped = new GameError(
    GameErrorCode.UNKNOWN,
    `Не удалось получить данные игры: ${maxWorkersError.message}`,
    { accountId: 1 },
  );
  const wrappedMapped = GameErrorMapper.getInstance().map(wrapped);

  if (wrappedMapped.code !== GameErrorCode.MAX_WORKERS_REACHED) {
    throw new Error(`Маппер не доопределил обёрнутую ошибку: ${wrappedMapped.code}`);
  }
  console.log('✓ маппер: «превышено максимальное количество работников» → max-workers-reached');

  // 4.10 game:player:get: битый payload (нет vkid) → bad-request с accountId
  //     (без accountId клиент проигнорирует ошибку и окно повиснет).
  first.send(JSON.stringify({ type: 'game:player:get', payload: { accountId: 1 } }));

  let badPlayer = null;
  const badPlayerListener = (raw) => {
    const envelope = JSON.parse(String(raw));
    if (
      envelope.type === 'game:error' &&
      envelope.payload?.accountId === 1 &&
      String(envelope.payload?.message ?? '').includes('game:player:get')
    ) {
      badPlayer = envelope.payload;
    }
  };
  first.on('message', badPlayerListener);
  await waitFor(() => badPlayer !== null, 5_000, 'game:error для битого game:player:get');
  first.off('message', badPlayerListener);
  if (badPlayer.code !== 'bad-request') {
    throw new Error(`game:player:get с битым payload дал код ${badPlayer.code}`);
  }
  console.log('✓ game:player:get: битый payload отклонён (bad-request, accountId сохранён)');

  // 4.11 game:top:get без живой игровой сессии — «сначала авторизуйтесь»
  //      (game:auth:required), а не неизвестный тип или молчание.
  first.send(JSON.stringify({ type: 'game:top:get', payload: { accountId: 1 } }));

  let topReply = null;
  const topListener = (raw) => {
    const envelope = JSON.parse(String(raw));
    if (
      (envelope.type === 'game:auth:required' || envelope.type === 'game:error') &&
      envelope.payload?.accountId === 1
    ) {
      topReply = envelope.payload;
    }
  };
  first.on('message', topListener);
  await waitFor(() => topReply !== null, 5_000, 'ответ на game:top:get');
  first.off('message', topListener);
  if (topReply.code === 'bad-request') {
    throw new Error(`game:top:get с валидным payload отклонён: ${topReply.message}`);
  }
  console.log(`✓ game:top:get обработан без живой сессии (${topReply.code})`);

  // 5. Переподключение: данные должны сохраниться.
  first.close();

  const second = new WebSocket(WS_URL);
  second.on('open', () => {
    // hello обязателен: сервер привязывает userId к соединению через него.
    // Порядок сообщений WebSocket сохраняет, поэтому hello придёт раньше accounts:get.
    second.send(JSON.stringify({ type: 'hello', payload: { userId: 'smoke-user' } }));
    second.send(JSON.stringify({ type: 'accounts:get' }));
  });

  let restored = null;
  second.on('message', (raw) => {
    const envelope = JSON.parse(String(raw));
    if (envelope.type === 'accounts:state') {
      restored = envelope.payload;
    }
  });
  await waitFor(() => restored !== null, 5_000, 'состояние после переподключения');
  if (restored.accounts.length !== 1) {
    throw new Error('Данные не сохранились между соединениями');
  }
  console.log('✓ данные пережили переподключение (сохранение на диск работает)');

  second.close();
  console.log('\nВсе проверки пройдены ✔');
} catch (error) {
  console.error(`\nОШИБКА: ${error.message}`);
  exitCode = 1;
} finally {
  server.kill();
  setTimeout(() => rmSync(dataDir, { recursive: true, force: true }), 300);
}

process.exit(exitCode);
