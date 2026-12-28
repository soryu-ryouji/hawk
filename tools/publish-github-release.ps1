# GitHub Release 发布脚本：由 .gitea/workflows/build-windows.yml 在构建产物收集后调用。
# - nightly：删除并重建滚动预发布 nightly，body 末尾注入 hawk-nightly-sha 供客户端自动更新比较。
# - stable：按 hawk-app/package.json 版本创建 v<version> 正式 Release；同名 Release 已存在即失败。
# 资产：hawk-windows-x64.zip、hawk-extension-chrome.zip、hawk-extension-firefox.zip 及各自的 .sha256。
# 令牌：-Token 优先；未传时读环境变量 GH_TOKEN（需 Contents 读写权限；不回落 GITHUB_TOKEN，避免误用 Gitea 自动令牌）。
param(
    [Parameter(Mandatory = $true)][ValidateSet('nightly', 'stable')][string]$Channel,
    [Parameter(Mandatory = $true)][string]$Version,
    [Parameter(Mandatory = $true)][string]$Sha,
    [Parameter(Mandatory = $true)][string]$AssetsDir,
    [string]$Token = '',
    [string]$Repo = 'soryu-ryouji/hawk'
)

$ErrorActionPreference = 'Stop'

if (-not $Token) { $Token = $env:GH_TOKEN }
if (-not $Token) {
    throw '未提供 GitHub 令牌：设置 Gitea 仓库 Secret GH_TOKEN 或 runner 环境变量 GH_TOKEN（需 Contents 读写权限）'
}
$Sha = $Sha.Trim().ToLowerInvariant()
if ($Sha -notmatch '^[0-9a-f]{7,40}$') { throw "无效的提交 sha: $Sha" }
$sha7 = $Sha.Substring(0, 7)

$assetNames = @(
    'hawk-windows-x64.zip'
    'hawk-windows-x64.zip.sha256'
    'hawk-extension-chrome.zip'
    'hawk-extension-chrome.zip.sha256'
    'hawk-extension-firefox.zip'
    'hawk-extension-firefox.zip.sha256'
)
$assetFiles = @{}
foreach ($name in $assetNames) {
    $path = Join-Path $AssetsDir $name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "缺少发布资产: $path" }
    $assetFiles[$name] = (Resolve-Path -LiteralPath $path).Path
}

$headers = @{
    Authorization          = "Bearer $Token"
    Accept                 = 'application/vnd.github+json'
    'User-Agent'           = 'hawk-gitea-actions'
    'X-GitHub-Api-Version' = '2022-11-28'
}
$api = "https://api.github.com/repos/$Repo"

function Invoke-GitHubRequest {
    param(
        [string]$Method = 'Get',
        [string]$Uri,
        [int[]]$AllowedStatus = @(200),
        [string]$ContentType,
        [byte[]]$Body
    )
    $request = @{
        Method             = $Method
        Uri                = $Uri
        Headers            = $headers
        SkipHttpErrorCheck = $true
    }
    if ($ContentType) { $request.ContentType = $ContentType }
    if ($null -ne $Body) { $request.Body = $Body }
    $response = Invoke-WebRequest @request
    if ($response.StatusCode -notin $AllowedStatus) {
        throw "GitHub API $Method $Uri 失败：HTTP $($response.StatusCode) $($response.Content)"
    }
    return $response
}

# 发布前确认提交已在 GitHub 上：push mirror 异步同步，刚推到 Gitea 的提交可能还没到 GitHub。
$commitReady = $false
for ($attempt = 0; $attempt -lt 24; $attempt++) {
    $commit = Invoke-GitHubRequest -Uri "$api/commits/$Sha" -AllowedStatus @(200, 404, 422)
    if ($commit.StatusCode -eq 200) {
        $commitReady = $true
        break
    }
    Start-Sleep -Seconds 5
}
if (-not $commitReady) { throw "GitHub 上找不到提交 $Sha：确认 Gitea push mirror 已同步到 GitHub" }

$commitMessage = ((git log -1 --pretty=%B) -join "`n").TrimEnd()

if ($Channel -eq 'nightly') {
    $tag = 'nightly'
    $name = "Nightly $sha7"
    $body = "$commitMessage`n`n<!-- hawk-nightly-sha: $Sha -->`n"
    $prerelease = $true
    # 先删旧 Release（同时释放资产名占用），再删 tag，随后以当前提交重建。
    $existing = Invoke-GitHubRequest -Uri "$api/releases/tags/nightly" -AllowedStatus @(200, 404)
    if ($existing.StatusCode -eq 200) {
        $releaseId = ($existing.Content | ConvertFrom-Json).id
        Invoke-GitHubRequest -Method Delete -Uri "$api/releases/$releaseId" -AllowedStatus @(204, 404) | Out-Null
        Write-Host "已删除旧 nightly Release（id=$releaseId）"
    }
    # GitHub 查询引用用 /git/ref/，删除用 /git/refs/，仅 204 表示删除成功。
    $tagRef = Invoke-GitHubRequest -Uri "$api/git/ref/tags/nightly" -AllowedStatus @(200, 404)
    if ($tagRef.StatusCode -eq 200) {
        Invoke-GitHubRequest -Method Delete -Uri "$api/git/refs/tags/nightly" -AllowedStatus @(204) | Out-Null
        Write-Host '已删除旧 nightly tag'
    }
} else {
    $tag = "v$Version"
    # tag 可能已由 Gitea push mirror 同步到 GitHub：指向当前提交即可复用，指向其他提交才报错。
    $existingRef = Invoke-GitHubRequest -Uri "$api/git/ref/tags/$([uri]::EscapeDataString($tag))" -AllowedStatus @(200, 404)
    $tagExisted = $existingRef.StatusCode -eq 200
    if ($tagExisted) {
        $ref = $existingRef.Content | ConvertFrom-Json
        $refSha = $ref.object.sha
        if ($ref.object.type -eq 'tag') {
            $tagObject = (Invoke-GitHubRequest -Uri "$api/git/tags/$refSha" -AllowedStatus @(200)).Content | ConvertFrom-Json
            $refSha = $tagObject.object.sha
        }
        $refSha = $refSha.ToLowerInvariant()
        if (-not ($Sha.StartsWith($refSha) -or $refSha.StartsWith($Sha))) {
            throw "tag $tag 已存在于 GitHub 且指向 $refSha，与当前提交 $Sha 不一致"
        }
        Write-Host "tag $tag 已存在于 GitHub 且指向当前提交，复用该 tag"
    }
    $existingRelease = Invoke-GitHubRequest -Uri "$api/releases/tags/$([uri]::EscapeDataString($tag))" -AllowedStatus @(200, 404)
    if ($existingRelease.StatusCode -ne 404) {
        throw "GitHub 已存在 $tag 的 Release：先 bump hawk-app/package.json 的 version 再发版"
    }
    $name = $tag
    # body 取提交信息去掉首行（与旧 GitHub Actions release.yml 一致）。
    $lines = $commitMessage -split "\r?\n"
    $body = (($lines | Select-Object -Skip 1) -join "`n") -replace '^[\r\n]+', ''
    $prerelease = $false
}

$payload = @{
    tag_name         = $tag
    target_commitish = $Sha
    name             = $name
    body             = $body
    draft            = $false
    prerelease       = $prerelease
}
if (-not $prerelease) { $payload.make_latest = 'true' }
$payloadBytes = [Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Depth 5))
$created = Invoke-GitHubRequest -Method Post -Uri "$api/releases" -ContentType 'application/json; charset=utf-8' -Body $payloadBytes -AllowedStatus @(201)
$release = $created.Content | ConvertFrom-Json
Write-Host "已创建 Release $($release.tag_name)：$($release.html_url)"

$uploadBase = $release.upload_url -replace '\{\?name,label\}$', ''
try {
    foreach ($assetName in $assetNames) {
        $uploadUri = "${uploadBase}?name=$([uri]::EscapeDataString($assetName))"
        $response = Invoke-WebRequest -Method Post -Uri $uploadUri -Headers $headers -ContentType 'application/octet-stream' -InFile $assetFiles[$assetName] -SkipHttpErrorCheck
        if ($response.StatusCode -notin @(200, 201)) {
            throw "上传资产 $assetName 失败：HTTP $($response.StatusCode) $($response.Content)"
        }
        Write-Host "已上传 $assetName"
    }
} catch {
    # 正式版上传中断时清理刚创建的 Release；tag 若是本次新建也一并删除（原有 tag 如 push mirror 同步的保留），
    # 下次推 main 会因 Release 不存在且不残留错位 tag 而重新按 stable 发布。
    if ($Channel -eq 'stable') {
        try {
            Invoke-GitHubRequest -Method Delete -Uri "$api/releases/$($release.id)" -AllowedStatus @(204, 404) | Out-Null
            Write-Host "上传失败，已删除未完成的 Release $($release.id)"
        } catch {
            Write-Host "清理未完成的 Release 失败：$($_.Exception.Message)"
        }
        if (-not $tagExisted) {
            try {
                Invoke-GitHubRequest -Method Delete -Uri "$api/git/refs/tags/$([uri]::EscapeDataString($tag))" -AllowedStatus @(204) | Out-Null
                Write-Host "已删除随 Release 新建的 tag $tag"
            } catch {
                Write-Host "清理 tag $tag 失败：$($_.Exception.Message)"
            }
        }
    }
    throw
}
Write-Host "GitHub Release 发布完成（$Channel）：$($release.html_url)"
