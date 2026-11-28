#!/usr/bin/env pwsh
# MAppObjectSI Server — Автозапуск (PowerShell)
# Положите этот файл в server/build/ и запустите правой кнопкой — «Выполнить с помощью PowerShell»

$ErrorActionPreference = 'Stop'

Write-Host "========================================" -ForegroundColor Cyan
Write-Host " MAppObjectSI — установка и запуск сервера" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

# Проверяем Node.js
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "[ОШИБКА] Node.js не найден в PATH." -ForegroundColor Red
    Write-Host "Установите Node.js с https://nodejs.org/ и повторите запуск." -ForegroundColor Red
    Write-Host ""
    Read-Host "Нажмите Enter для выхода"
    exit 1
}

Write-Host "[OK] Node.js найден:" -ForegroundColor Green -NoNewline
Write-Host " $(node --version)" -ForegroundColor Green

# Переходим в папку сервера (родительская папка build)
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverDir = Join-Path $scriptDir '..'
Push-Location $serverDir

if (-not (Test-Path 'package.json')) {
    Write-Host "[ОШИБКА] Не найден package.json в папке сервера." -ForegroundColor Red
    Write-Host "Убедитесь, что скрипт лежит в server/build/." -ForegroundColor Red
    Write-Host ""
    Read-Host "Нажмите Enter для выхода"
    exit 1
}

Write-Host ""
Write-Host "[1/3] Установка зависимостей..." -ForegroundColor Cyan
npm install
if ($LASTEXITCODE -ne 0) {
    Write-Host "[ОШИБКА] Не удалось установить зависимости." -ForegroundColor Red
    Read-Host "Нажмите Enter для выхода"
    exit 1
}

Write-Host ""
Write-Host "[2/3] Настройка .env..." -ForegroundColor Cyan
if (-not (Test-Path '.env')) {
    Copy-Item '.env.example' '.env'
    Write-Host "[OK] Создан .env из .env.example" -ForegroundColor Green
} else {
    Write-Host "[OK] .env уже существует, не перезаписываю" -ForegroundColor Green
}

Write-Host ""
Write-Host "[3/3] Запуск сервера..." -ForegroundColor Cyan
Write-Host "Сервер будет доступен по http://localhost:8080" -ForegroundColor Yellow
Write-Host "WebSocket: ws://localhost:8080/ws" -ForegroundColor Yellow
Write-Host "Нажмите Ctrl+C для остановки сервера." -ForegroundColor Yellow
Write-Host ""

npm start

Read-Host "Нажмите Enter для выхода"
