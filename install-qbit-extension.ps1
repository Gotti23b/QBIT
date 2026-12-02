$ErrorActionPreference = "Stop"
$source = Split-Path -Parent $MyInvocation.MyCommand.Path
$install = Join-Path $env:LOCALAPPDATA "QBIT Extension"
$extensionTarget = Join-Path $install "browser-extension"
New-Item -ItemType Directory -Force -Path $extensionTarget | Out-Null
Copy-Item -Path (Join-Path $source "browser-extension\*") -Destination $extensionTarget -Recurse -Force

Write-Host "QBIT Extension quedó instalada en:" -ForegroundColor Green
Write-Host "  $extensionTarget"
Write-Host "En Chrome, Edge o Brave, activá Modo de desarrollador > Cargar descomprimida y seleccioná esa carpeta." -ForegroundColor Yellow
$browserCandidates = @(
  (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
  (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe"),
  (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe"),
  (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe"),
  (Join-Path $env:LOCALAPPDATA "Microsoft\Edge\Application\msedge.exe")
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
if ($browserCandidates) { Start-Process -FilePath $browserCandidates[0] -ArgumentList "chrome://extensions" }
Start-Process "https://qbit.uno/"
Write-Host ""
Write-Host "Cargá únicamente browser-extension y dejá abierta una pestaña del proveedor de IA." -ForegroundColor Cyan
Read-Host "Presioná Enter para cerrar el instalador"
