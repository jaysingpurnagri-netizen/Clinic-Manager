<#
.SYNOPSIS
  Builds and packages the final Clinic Manager Windows NSIS installer (.exe).
.USAGE
  powershell -ExecutionPolicy Bypass -File .\scripts\build-win-installer.ps1
#>

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

function Invoke-Step {
  param(
    [Parameter(Mandatory = $true)][string]$Label,
    [Parameter(Mandatory = $true)][scriptblock]$Command
  )
  & $Command
  if ($LASTEXITCODE -ne 0) {
    throw "$Label failed with exit code $LASTEXITCODE."
  }
}

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "  Clinic Manager - Windows Installer Deployment" -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan

# 1. Verify Node.js & npm
$nodeVersion = & node -v 2>$null
if ($LASTEXITCODE -ne 0 -or -not $nodeVersion) {
  throw "Node.js v18+ is required. Install from https://nodejs.org/"
}
$nodeMajor = [int](($nodeVersion -replace '^v', '').Split('.')[0])
if ($nodeMajor -lt 18) {
  throw "Node.js v18+ is required (detected $nodeVersion). Install from https://nodejs.org/"
}
Write-Host "[1/6] Node.js detected: $nodeVersion" -ForegroundColor Green

# 2. Ensure required build resources exist (generates build\icon.ico if missing)
$iconPath = Join-Path $ProjectRoot "build\icon.ico"
if (-not (Test-Path $iconPath)) {
  Write-Host "Generating missing Windows icon at $iconPath..." -ForegroundColor Yellow
  Invoke-Step "Icon generation" { node scripts/deploy-win.mjs --ensure-icons-only }
}

# 3. Install dependencies cleanly if node_modules is missing
if (-not (Test-Path (Join-Path $ProjectRoot "node_modules"))) {
  Write-Host "[2/6] Installing dependencies..." -ForegroundColor Yellow
  Invoke-Step "npm install" { npm install }
} else {
  Write-Host "[2/6] Dependencies present." -ForegroundColor Green
}

# 4. Clean previous outputs
Write-Host "[3/6] Cleaning previous build artifacts..." -ForegroundColor Yellow
Invoke-Step "Clean build outputs" { npm run clean }

# 5. Typecheck, unit tests & production Vite bundle
Write-Host "[4/6] Running TypeScript lint & unit tests..." -ForegroundColor Yellow
Invoke-Step "TypeScript lint" { npm run lint }
Invoke-Step "Unit tests" { npm test }

Write-Host "[5/6] Building production Vite frontend..." -ForegroundColor Yellow
Invoke-Step "Vite build" { npm run build }

# 6. Package Windows NSIS installer (.exe)
Write-Host "[6/6] Packaging Windows NSIS installer via electron-builder..." -ForegroundColor Yellow
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
Invoke-Step "Windows NSIS installer build" { npx electron-builder --win --x64 --publish never }

$installer = Get-ChildItem -Path "dist-electron" -Filter "*.exe" | Select-Object -First 1
if (-not $installer) {
  throw "Build finished, but no .exe installer was found in dist-electron\"
}

$hash = (Get-FileHash -Path $installer.FullName -Algorithm SHA256).Hash
$sizeMb = [math]::Round($installer.Length / 1MB, 2)

Write-Host ""
Write-Host "SUCCESS: Windows installer generated!" -ForegroundColor Green
Write-Host "  Installer : $($installer.FullName)"
Write-Host "  Size      : $sizeMb MB"
Write-Host "  SHA-256   : $hash"
Write-Host ""
