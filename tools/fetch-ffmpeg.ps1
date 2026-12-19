# 下载并校验 Windows x64 FFmpeg，供桌面打包和本地集成测试使用。
# 产物位于 tools/.tmp（不入库）；升级时同步修改版本与上游 SHA-256。
param(
    [string]$Version = '9.1',
    [string]$Sha256 = '835b9a733445ba7a56a37a26cf7bde84e2f3ce7da2a8ec984276bb2abb1b922c'
)

$ErrorActionPreference = 'Stop'
$workRoot = Join-Path $PSScriptRoot '.tmp'
$archive = Join-Path $workRoot "ffmpeg-$Version-essentials.7z"
$destination = Join-Path $workRoot "ffmpeg-$Version"
$package = "ffmpeg-$Version-essentials_build.7z"
$url = "https://github.com/GyanD/codexffmpeg/releases/download/$Version/$package"

New-Item -ItemType Directory -Path $workRoot -Force | Out-Null
if (!(Test-Path -LiteralPath $archive -PathType Leaf)) {
    Invoke-WebRequest -Uri $url -OutFile $archive
}
$actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash.ToLowerInvariant()
if ($actual -ne $Sha256.ToLowerInvariant()) {
    throw "FFmpeg SHA-256 不匹配：$actual"
}
if (!(Test-Path -LiteralPath $destination -PathType Container)) {
    New-Item -ItemType Directory -Path $destination | Out-Null
    & 7z x $archive "-o$destination" -y
    if ($LASTEXITCODE -ne 0) { throw "FFmpeg 解压失败（exit $LASTEXITCODE）" }
}
$bin = Get-ChildItem -LiteralPath $destination -Filter ffmpeg.exe -Recurse -File |
    Where-Object { $_.DirectoryName -match '[\\/]bin$' } |
    Select-Object -First 1
if (!$bin) { throw "解压包中缺少 ffmpeg.exe" }
$probe = Join-Path $bin.DirectoryName 'ffprobe.exe'
if (!(Test-Path -LiteralPath $probe -PathType Leaf)) { throw "解压包中缺少 ffprobe.exe" }
Write-Host $bin.DirectoryName
