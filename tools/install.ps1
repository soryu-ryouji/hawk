# 本机安装：构建 hawk 桌面应用，把可运行文件归置到目标目录（默认仓库根目录的 out/）。
# 默认安装 Electron 版（app），可选 Windows 原生版（win）。安装均跳过 zip 压缩。
#
# 用法: ./tools/install.ps1 [-Platform app|win] [-Path <输出目录>] [-Lite]
#   ./tools/install.ps1                                      # → out/hawk.exe
#   ./tools/install.ps1 --platform win                       # → out/hawk.exe（两版并存时用 --path 分开安装）
#   ./tools/install.ps1 --platform win --lite                # 轻量版，需要 .NET 10 Desktop Runtime x64
#   ./tools/install.ps1 --platform win --path D:/Tools/hawk  # → D:/Tools/hawk/hawk.exe
# 前置: Go 工具链，以及 Node.js（app）或 .NET 10 SDK（win）。

$ErrorActionPreference = 'Stop'

$Platform = 'app'
$Lite = $false
$Path = ''
$argsList = @($args)
$i = 0
while ($i -lt $argsList.Count) {
    $a = [string]$argsList[$i]
    if ($a -in @('-Lite', '--lite')) {
        $Lite = $true
        $i++
        continue
    }
    if ($a -notmatch '^--?(platform|path)(?:=(.*))?$') {
        throw "未知参数: $a（用法: ./tools/install.ps1 [--platform app|win] [--path <输出目录>] [--lite]）"
    }
    $name = $Matches[1]
    $value = $Matches[2]
    $i++
    if ($null -eq $value -and $i -lt $argsList.Count -and $argsList[$i] -notmatch '^-') {
        $value = [string]$argsList[$i]
        $i++
    }
    if ([string]::IsNullOrWhiteSpace($value)) { throw "--$name 缺少参数" }
    if ($name -eq 'platform') {
        if ($value -notin @('app', 'win')) { throw "未知 --platform: $value（支持 app|win）" }
        $Platform = $value
    } else {
        $Path = $value
    }
}

$RepoRoot = Split-Path -Parent $PSScriptRoot
$OutDir = if ($Path) { $Path } else { Join-Path $RepoRoot 'out' }

if ($Platform -eq 'win') {
    & (Join-Path $RepoRoot 'hawk-win\publish.ps1') -InstallDir $OutDir -Lite:$Lite
    return
}

if ($Lite) { throw '--lite 仅适用于 --platform win' }

# 编译委托给 build-app.ps1（工具链检查 / 依赖安装 / 镜像配置都在那边）
& (Join-Path $PSScriptRoot 'build-app.ps1') -Unpacked

$unpacked = Join-Path $RepoRoot 'hawk-app\dist\win-unpacked'
if (-not (Test-Path $unpacked)) {
    throw "打包产物不存在: $unpacked（electron-builder 未产出 win-unpacked）"
}

# 复制（仅变化文件，不删除目标目录里已有内容）；robocopy 退出码 0-7 均为成功
robocopy $unpacked $OutDir /E /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -gt 7) {
    throw "复制到 $OutDir 失败（robocopy exit $LASTEXITCODE）"
}

Write-Host ""
Write-Host "完成：应用已归置到 $OutDir（hawk.exe 就地可运行）。" -ForegroundColor Green
