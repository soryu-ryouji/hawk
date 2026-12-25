# 把发布 tag 同步回 Gitea 仓库（GitHub Release 发布成功后的收尾步骤）。
# 背景：Gitea push mirror 以 --mirror 同步到 GitHub，会删除 GitHub 上 Gitea 不存在的 ref；
# 只由 GitHub Release API 创建的 tag 会在下一次推送到 Gitea 时被删掉，GitHub 会把对应 Release
# 转成草稿（未发布）并从 Releases 页面隐藏。因此发布后必须在 Gitea 创建/更新同名 tag，
# 且与 GitHub Release tag 指向同一提交。
# 用法: pwsh tools/sync-gitea-tag.ps1 -Tag nightly|v<version> -Sha <commit> [-Token <gitea token>]
param(
    [Parameter(Mandatory = $true)][string]$Tag,
    [Parameter(Mandatory = $true)][string]$Sha,
    [string]$Token = $env:GITEA_TOKEN,
    [string]$ServerUrl = $env:GITHUB_SERVER_URL,
    [string]$Repo = $env:GITHUB_REPOSITORY
)

$ErrorActionPreference = 'Stop'
if (-not $Token) { throw '缺少 Gitea 令牌：使用 Actions 自动令牌 GITEA_TOKEN（需 permissions: contents: write）' }
if (-not $ServerUrl) { throw '缺少 GITHUB_SERVER_URL' }
if (-not $Repo) { throw '缺少 GITHUB_REPOSITORY' }
$Sha = $Sha.Trim().ToLowerInvariant()
if ($Sha -notmatch '^[0-9a-f]{7,40}$') { throw "无效的提交 sha: $Sha" }

$api = "$($ServerUrl.TrimEnd('/'))/api/v1/repos/$Repo"
$headers = @{
    Authorization = "token $Token"
    Accept        = 'application/json'
    'User-Agent'  = 'hawk-gitea-actions'
}

function Invoke-GiteaRequest {
    param(
        [string]$Method = 'Get',
        [string]$Uri,
        [int[]]$AllowedStatus = @(200),
        [byte[]]$Body,
        [string]$ContentType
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
        throw "Gitea API $Method $Uri 失败：HTTP $($response.StatusCode) $($response.Content)"
    }
    return $response
}

$tagUri = "$api/tags/$([uri]::EscapeDataString($Tag))"
$existing = Invoke-GiteaRequest -Method Get -Uri $tagUri -AllowedStatus @(200, 404)
if ($existing.StatusCode -eq 200) {
    $existingSha = ($existing.Content | ConvertFrom-Json).commit.sha
    if ($existingSha -and $existingSha.ToLowerInvariant() -eq $Sha) {
        Write-Host "Gitea tag $Tag 已指向 $Sha，无需更新"
        exit 0
    }
    Write-Host "Gitea tag $Tag 指向 $existingSha，删除后重建"
    Invoke-GiteaRequest -Method Delete -Uri $tagUri -AllowedStatus @(204, 404) | Out-Null
}

$payload = @{ tag_name = $Tag; target = $Sha } | ConvertTo-Json -Depth 3
$body = [Text.Encoding]::UTF8.GetBytes($payload)
Invoke-GiteaRequest -Method Post -Uri "$api/tags" -ContentType 'application/json; charset=utf-8' -Body $body -AllowedStatus @(201) | Out-Null
Write-Host "已在 Gitea 创建/更新 tag $Tag → $Sha"
