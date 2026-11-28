#!/usr/bin/env node
/**
 * MAppObjectSI Server — Автоустановка из GIT
 *
 * Скачивает репозиторий по ссылке, устанавливает зависимости и запускает сервер.
 *
 * Использование:
 *   node git-install.cjs <url-репозитория>
 *   node git-install.cjs              (запросит ссылку интерактивно)
 */

const { execSync, spawn } = require('child_process');
const { readFileSync, existsSync, writeFileSync, readdirSync } = require('fs');
const { join } = require('path');
const readline = require('readline');

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function ask(question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

function run(cmd, options = {}) {
  console.log(`$ ${cmd}`);
  execSync(cmd, { stdio: 'inherit', encoding: 'utf8', ...options });
}

/** Ищет папку сервера: папка с package.json и скриптом "start". */
function findServerDir(root) {
  // 1) Корень самого репозитория
  if (existsSync(join(root, 'package.json'))) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (pkg.scripts && pkg.scripts.start) {
        return root;
      }
    } catch { /* ignored */ }
  }

  // 2) Папка server/ внутри репозитория
  const serverDir = join(root, 'server');
  if (existsSync(join(serverDir, 'package.json'))) {
    try {
      const pkg = JSON.parse(readFileSync(join(serverDir, 'package.json'), 'utf8'));
      if (pkg.scripts && pkg.scripts.start) {
        return serverDir;
      }
    } catch { /* ignored */ }
  }

  // 3) Любая вложенная папка с package.json и start-скриптом
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(root, entry.name, 'package.json');
      if (existsSync(candidate)) {
        try {
          const pkg = JSON.parse(readFileSync(candidate, 'utf8'));
          if (pkg.scripts && pkg.scripts.start) {
            return join(root, entry.name);
          }
        } catch { /* ignored */ }
      }
    }
  } catch { /* ignored */ }

  return null;
}

async function main() {
  const args = process.argv.slice(2);
  let repoUrl = args[0];

  if (!repoUrl) {
    console.log('MAppObjectSI — Автоустановка из GIT\n');
    repoUrl = await ask('Введите ссылку на GIT-репозиторий: ');
  }

  repoUrl = repoUrl.trim();
  if (!repoUrl) {
    console.error('Ссылка не указана.');
    process.exit(1);
  }

  const tmpDir = join(__dirname, '..', 'git-clone');

  console.log(`\n[1/4] Клонирование: ${repoUrl}`);
  if (existsSync(tmpDir)) {
    require('child_process').execSync(`rmdir /s /q "${tmpDir}"`, { stdio: 'inherit' });
  }
  run(`git clone "${repoUrl}" "${tmpDir}"`);

  const serverDir = findServerDir(tmpDir);
  if (!serverDir) {
    console.error(`[ОШИБКА] В репозитории не найдена папка сервера с package.json и скриптом start.`);
    process.exit(1);
  }

  console.log(`[OK] Серверная папка: ${serverDir}`);

  console.log('\n[2/4] Установка зависимостей...');
  run('npm install', { cwd: serverDir });

  console.log('\n[3/4] Настройка .env...');
  const envExample = join(serverDir, '.env.example');
  const envFile = join(serverDir, '.env');
  if (existsSync(envExample) && !existsSync(envFile)) {
    const content = readFileSync(envExample, 'utf8');
    writeFileSync(envFile, content, 'utf8');
    console.log('[OK] .env создан из .env.example');
  } else if (existsSync(envFile)) {
    console.log('[OK] .env уже существует');
  } else {
    console.log('[ПРЕДУПРЕЖДЕНИЕ] .env.example не найден — создаём пустой .env');
    writeFileSync(envFile, '# Настройте переменные окружения вручную\n', 'utf8');
  }

  console.log('\n[4/4] Запуск сервера...');
  console.log('Сервер будет доступен по http://localhost:8080');
  console.log('WebSocket: ws://localhost:8080/ws');
  console.log('Нажмите Ctrl+C для остановки.\n');

  const proc = spawn('npm', ['start'], {
    cwd: serverDir,
    stdio: 'inherit',
    env: { ...process.env },
  });

  proc.on('exit', (code) => {
    process.exit(code ?? 0);
  });

  process.on('SIGINT', () => {
    proc.kill('SIGINT');
  });

  process.on('SIGTERM', () => {
    proc.kill('SIGTERM');
  });
}

main().catch((err) => {
  console.error('[ОШИБКА]', err.message);
  process.exit(1);
});
