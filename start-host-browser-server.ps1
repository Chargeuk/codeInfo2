$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error 'Node.js is required. Install Node.js and the repository dependencies first.'
    exit 1
}
if (-not (Test-Path 'node_modules/playwright/package.json')) {
    Write-Error 'Playwright is missing. Install the repository dependencies first.'
    exit 1
}
& node browser/host-browser-server.mjs
exit $LASTEXITCODE
