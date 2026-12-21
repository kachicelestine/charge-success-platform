# make bootstrap (Windows). Installs every tool this project needs, pinned, per-user where possible.
# Official sources only (winget, the npm registry). No admin rights needed except for Docker Desktop,
# which this script never installs silently: it asks you to.
$ErrorActionPreference = 'Stop'
$NodeVersion = (Get-Content .node-version).Trim()
$PnpmVersion = ((Get-Content package.json | ConvertFrom-Json).packageManager -split '@')[1]

function Test-Tool($name) { $null -ne (Get-Command $name -ErrorAction SilentlyContinue) }
function Add-UserPath($dir) {
  $current = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($current -notlike "*$dir*") {
    [Environment]::SetEnvironmentVariable('Path', "$current;$dir", 'User')
    Write-Host "  added to your user PATH: $dir"
  }
  if ($env:Path -notlike "*$dir*") { $env:Path = "$env:Path;$dir" }
}

Write-Host 'Charge Success Platform: bootstrap (Windows)'

# fnm (Node version manager) 1.39.0, then Node from .node-version
if (-not (Test-Tool fnm)) { winget install --id Schniz.fnm --version 1.39.0 --exact --silent --accept-package-agreements --accept-source-agreements }
fnm install $NodeVersion
fnm use $NodeVersion
Add-UserPath (Join-Path $env:APPDATA "fnm\node-versions\v$NodeVersion\installation")

# pnpm: Corepack is not bundled with Node 25+, so pin it through npm (install scripts off)
npm install --global --ignore-scripts "pnpm@$PnpmVersion"

# GNU Make 4.4.1 (winget does not always link it onto PATH)
if (-not (Test-Tool make)) {
  winget install --id ezwinports.make --version 4.4.1 --exact --silent --accept-package-agreements --accept-source-agreements
  $makeBin = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter make.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($makeBin) { Add-UserPath $makeBin.DirectoryName }
}

if (-not (Test-Tool docker)) {
  Write-Warning 'Docker Desktop is not installed. Install it from https://www.docker.com/products/docker-desktop/ (needs admin), then re-run.'
}

pnpm install --frozen-lockfile
node scripts/doctor.mjs
