# 在 Windows x64 上运行。安装包只需主程序与独立启动的 Go daemon。
param([string]$InstallDir)

$ErrorActionPreference = 'Stop'
$destination = if ($InstallDir) {
    Join-Path $PSScriptRoot 'bin/publish/win-x64'
} else {
    Join-Path (Split-Path -Parent $PSScriptRoot) 'out/hawk-win-x64'
}
dotnet publish $PSScriptRoot -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -o $destination
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed ($LASTEXITCODE)." }

$client = Join-Path $destination 'hawk-win.exe'
$daemon = Join-Path $destination 'hawk-daemon.exe'
foreach ($file in @($client, $daemon)) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing executable: $file" }
}
$null = & $daemon openapi | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "Cannot load the daemon API contract." }

if ($InstallDir) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    Copy-Item -LiteralPath $client, $daemon -Destination $InstallDir -Force
    Write-Host "完成：Windows 原生版已安装到 $InstallDir（运行 hawk-win.exe）。" -ForegroundColor Green
    return
}

Compress-Archive -LiteralPath $client, $daemon -DestinationPath "$destination.zip" -Force
Write-Host "$destination.zip"
