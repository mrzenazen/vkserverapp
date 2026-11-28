#!/usr/bin/env node
// ============================================
// MAppObjectSI — Автоустановка из GIT
// Скопируйте этот файл и запустите:
//   node auto-setup.cjs <ссылка-на-репозиторий>
// ============================================

const { execSync, spawn } = require('child_process');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const { existsSync, readFileSync, writeFileSync, readdirSync } = require('fs');
const { join } = require('path');
const readline = require('readline');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function ask(q) { return new Promise((res) => rl.question(q, res)); }
function run(cmd, cwd) {
  console.log(`$ ${cmd}`);
  execSync(cmd, { stdio: 'inherit', encoding: 'utf8', cwd });
}

/** Ищет папку сервера (package.json со скриптом start) */
function findServerDir(root) {
  for (const dir of [root, join(root, 'server')]) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.scripts && pkg.scripts.start) return dir;
    } catch { /* ignored */ }
  }
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cand = join(root, entry.name, 'package.json');
      if (existsSync(cand)) {
        try {
          const pkg = JSON.parse(readFileSync(cand, 'utf8'));
          if (pkg.scripts && pkg.scripts.start) return join(root, entry.name);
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
  if (!repoUrl) { console.error('Ссылка не указана.'); process.exit(1); }

  const tmpDir = join(__dirname, '..', 'git-clone');

  console.log(`\n[1/4] Клонирование: ${repoUrl}`);
  if (existsSync(tmpDir)) execSync(`rmdir /s /q "${tmpDir}"`, { stdio: 'inherit' });
  run(`git clone "${repoUrl}" "${tmpDir}"`);

  const serverDir = findServerDir(tmpDir);
  if (!serverDir) {
    console.error('[ОШИБКА] Не найдена папка сервера с package.json и скриптом start.');
    process.exit(1);
  }
  console.log(`[OK] Серверная папка: ${serverDir}`);

  console.log('\n[2/4] Установка зависимостей...');
  run('npm install', serverDir);

  console.log('\n[3/4] Настройка .env...');
  const envExample = join(serverDir, '.env.example');
  const envFile = join(serverDir, '.env');
  if (existsSync(envExample) && !existsSync(envFile)) {
    writeFileSync(envFile, readFileSync(envExample, 'utf8'), 'utf8');
    console.log('[OK] .env создан из .env.example');
  } else if (existsSync(envFile)) {
    console.log('[OK] .env уже существует');
  } else {
    writeFileSync(envFile, '# Настройте переменные окружения вручную\n', 'utf8');
    console.log('[ПРЕДУПРЕЖДЕНИЕ] .env.example не найден — создан пустой .env');
  }

  console.log('\n[4/4] Запуск сервера...');
  console.log('Сервер: http://localhost:8080   WebSocket: ws://localhost:8080/ws');
  console.log('Нажмите Ctrl+C для остановки.\n');

  const startCmd = process.platform === 'win32' ? 'cmd' : npmCmd;
  const startArgs = process.platform === 'win32' ? ['/c', 'npm', 'start'] : ['start'];

  const proc = spawn(startCmd, startArgs, { cwd: serverDir, stdio: 'inherit', env: { ...process.env } });
  proc.on('exit', (code) => process.exit(code ?? 0));
  process.on('SIGINT', () => proc.kill('SIGINT'));
  process.on('SIGTERM', () => proc.kill('SIGTERM'));
}

main().catch((err) => { console.error('[ОШИБКА]', err.message); process.exit(1); });
