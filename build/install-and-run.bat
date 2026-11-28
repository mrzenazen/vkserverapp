@echo off
chcp 65001 >nul
title MAppObjectSI Server — Автозапуск

echo ========================================
echo  MAppObjectSI — установка и запуск сервера
echo ========================================
echo.

REM Проверяем Node.js
where node >nul 2>&1
if errorlevel 1 (
    echo [ОШИБКА] Node.js не найден в PATH.
    echo Установите Node.js с https://nodejs.org/ и повторите запуск.
    echo.
    pause
    exit /b 1
)

echo [OK] Node.js найден: %cd%
node --version

REM Переходим в папку сервера (родительская папка build)
cd ..
if not exist package.json (
    echo [ОШИБКА] Не найден package.json в папке сервера.
    echo Убедитесь, что скрипт лежит в server/build/.
    echo.
    pause
    exit /b 1
)

echo.
echo [1/3] Установка зависимостей...
npm install
if errorlevel 1 (
    echo [ОШИБКА] Не удалось установить зависимости.
    pause
    exit /b 1
)

echo.
echo [2/3] Настройка .env...
if not exist .env (
    copy .env.example .env >nul
    echo [OK] Создан .env из .env.example
) else (
    echo [OK] .env уже существует, не перезаписываю
)

echo.
echo [3/3] Запуск сервера...
echo Сервер будет доступен по http://localhost:8080
echo WebSocket: ws://localhost:8080/ws
echo.
echo Нажмите Ctrl+C для остановки сервера.
echo.
npm start

pause
