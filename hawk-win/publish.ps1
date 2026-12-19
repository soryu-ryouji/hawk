# Windows x64 默认自带运行时。-Lite 复用系统安装的 .NET 10 Desktop Runtime。
param(
    [string]$InstallDir,
    [string]$ReleaseVersion = '0.1.0',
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
    "-p:Version=$ReleaseVersion" "-p:HawkPackage=$(if ($Lite) { 'lite' } else { 'full' })" `
    "-p:EnableCompressionInSingleFile=$selfContained" -p:DebugType=None -o $stage
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed ($LASTEXITCODE)." }

$client = Join-Path $stage 'hawk.exe'
$daemon = Join-Path $stage 'hawk-daemon.exe'
$mediaTools = Join-Path $PSScriptRoot '../tools/.tmp/ffmpeg-9.1/ffmpeg-9.1-essentials_build/bin'
foreach ($name in @('ffmpeg.exe', 'ffprobe.exe')) {
    $source = Join-Path $mediaTools $name
    if (!(Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "Missing media tool: $source. Run tools/fetch-ffmpeg.ps1 first."
    }
    Copy-Item -LiteralPath $source -Destination $stage -Force
}
$ffmpeg = Join-Path $stage 'ffmpeg.exe'
$ffprobe = Join-Path $stage 'ffprobe.exe'
$license = Join-Path $stage 'ffmpeg-LICENSE.txt'
$sourceNotice = Join-Path $stage 'ffmpeg-SOURCE.txt'
Copy-Item -LiteralPath (Join-Path $mediaTools '../LICENSE') -Destination $license -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../licenses/FFmpeg-SOURCE.txt') -Destination $sourceNotice -Force
foreach ($file in @($client, $daemon, $ffmpeg, $ffprobe, $license, $sourceNotice)) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing executable: $file" }
}
$encoding = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $null = & $daemon openapi | Out-String | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw "Cannot load the daemon API contract." }
} finally {
    [Console]::OutputEncoding = $encoding
}

# SkiaSharp 的原生调试符号留在构建目录，发布和安装只复制运行时需要的文件。
$destination = if ($InstallDir) { $InstallDir } else { Join-Path (Split-Path -Parent $PSScriptRoot) "out/$package" }
New-Item -ItemType Directory -Path $destination -Force | Out-Null
Copy-Item -LiteralPath $client, $daemon, $ffmpeg, $ffprobe, $license, $sourceNotice -Destination $destination -Force
if ($Lite) { Write-Host '轻量版需要目标电脑已安装 .NET 10 Desktop Runtime (x64)。' }
if ($InstallDir) {
    Write-Host "完成：Windows 原生版已安装到 $InstallDir（运行 hawk.exe）。" -ForegroundColor Green
    return
}

Compress-Archive -LiteralPath $client, $daemon, $ffmpeg, $ffprobe, $license, $sourceNotice -DestinationPath "$destination.zip" -Force
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath "$destination.zip").Hash.ToLowerInvariant()
Set-Content -NoNewline -Encoding ascii -LiteralPath "$destination.zip.sha256" -Value $hash
Write-Host "$destination.zip"
