# Windows x64 默认自带运行时。-Lite 复用系统安装的 .NET 10 Desktop Runtime。
param(
    [string]$InstallDir,
    [switch]$Lite
)

$ErrorActionPreference = 'Stop'
$package = if ($Lite) { 'hawk-win-x64-lite' } else { 'hawk-win-x64' }
$selfContained = if ($Lite) { 'false' } else { 'true' }
# Go 模块下载默认走国内镜像（用户已设置 GOPROXY 时尊重用户配置）
if (-not $env:GOPROXY) { $env:GOPROXY = 'https://goproxy.cn,direct' }

$stage = Join-Path $PSScriptRoot "bin/publish/$package"
dotnet publish $PSScriptRoot -c Release -r win-x64 --self-contained $selfContained `
    -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true `
    "-p:EnableCompressionInSingleFile=$selfContained" -p:DebugType=None -o $stage
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed ($LASTEXITCODE)." }

$client = Join-Path $stage 'hawk-win.exe'
$daemon = Join-Path $stage 'hawk-daemon.exe'
foreach ($file in @($client, $daemon)) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing executable: $file" }
}
$null = & $daemon openapi | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw "Cannot load the daemon API contract." }

# SkiaSharp 的原生调试符号留在构建目录，发布和安装只复制运行时需要的文件。
$destination = if ($InstallDir) { $InstallDir } else { Join-Path (Split-Path -Parent $PSScriptRoot) "out/$package" }
New-Item -ItemType Directory -Path $destination -Force | Out-Null
Copy-Item -LiteralPath $client, $daemon -Destination $destination -Force
if ($Lite) { Write-Host '轻量版需要目标电脑已安装 .NET 10 Desktop Runtime (x64)。' }
if ($InstallDir) {
    Write-Host "完成：Windows 原生版已安装到 $InstallDir（运行 hawk-win.exe）。" -ForegroundColor Green
    return
}

Compress-Archive -LiteralPath $client, $daemon -DestinationPath "$destination.zip" -Force
Write-Host "$destination.zip"
