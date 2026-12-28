# CI 与发布流程

客户端内置自动更新（见 [hawk-app 设计 → 应用自动更新](frontend/hawk-app.md)），stable 与 nightly 共用 GitHub Releases 更新通道。

## 本地 Gitea Actions（当前）

当前 Windows 构建与发布由 [`.gitea/workflows/build-windows.yml`](../.gitea/workflows/build-windows.yml) 在本地 Gitea 的 host runner（标签 `windows-host`）上执行。源码托管在本地 Gitea，并通过 push mirror 自动同步到 `https://github.com/soryu-ryouji/hawk.git`。

| 触发 | 行为 |
| ---- | ---- |
| `workflow_dispatch`，`publish=none`（默认） | 只构建，不访问 GitHub；产物输出到 runner 宿主 `~/.gitea/workspace/ryouji/hawk/out/` |
| `workflow_dispatch`，`publish=nightly` | 删除并重建 GitHub 滚动 `nightly` 预发布（body 注入 `hawk-nightly-sha`） |
| `workflow_dispatch`，`publish=stable` | 按 `hawk-app/package.json` 版本创建 `v<version>` 正式 Release；同名 Release 已存在则失败 |
| push `main` | 自动发版：`hawk-app/package.json` 版本在 GitHub 尚无 Release 时创建 `v<version>` 正式版；已有同版本 Release 时重建滚动 `nightly` 预发布 |

发布成功后会把 `nightly` 或 `v<version>` tag 同步回 Gitea（`tools/sync-gitea-tag.ps1`）。Gitea push mirror 以 `--mirror` 同步到 GitHub，会删除 GitHub 上 Gitea 不存在的 ref；只存在于 GitHub 的 release tag 会在下一次推送到 Gitea 时被删除，导致 Release 退回草稿、从 Releases 页面消失。

如果上次发布中断，只剩 `nightly` 标签，下一次发布会自动清理旧标签并重建预发布，无需手动删标签。[发布脚本](../tools/publish-github-release.ps1) 按 [GitHub 引用 API](https://docs.github.com/en/rest/git/refs) 用 `GET /git/ref/tags/{tag}` 查询标签，用 `DELETE /git/refs/tags/{tag}` 删除标签。删除成功返回 HTTP 204。正式版上传失败时，仅清理本次发布新建的标签。

每次运行构建并发布以下资产（发布时附各自的 `.sha256` 边车）：

- `hawk-windows-x64.zip` 包含 Electron 桌面端、`hawk-daemon.exe` 和 `hawk-media.exe`。
- `hawk-extension-chrome.zip`：Chrome 插件（MV3）
- `hawk-extension-firefox.zip`：Firefox 插件（MV2）

令牌与缓存：

- **GitHub 令牌**：在 Gitea 仓库 `Settings → Actions → Secrets` 添加 `GH_TOKEN`（fine-grained PAT 需 Contents 读写权限，经典 PAT / OAuth token 需 `repo` scope）；也可在 runner 宿主环境变量设置 `GH_TOKEN`。`publish=none` 不需要令牌。
- **Windows 构建机**需安装 MSVC x64 和 Windows SDK。[构建脚本](../tools/build-media.mjs)调用本机编译器生成 `hawk-media.exe`。npm、Electron 和 Go 依赖使用宿主机用户级缓存。
- **并发**：runner 容量为 1，工作流用 `concurrency` 串行化构建与发布，避免资产冲突与 nightly 互相覆盖。
- **限制**：当前只构建 Windows 桌面端与浏览器插件，不构建 Linux / macOS 与 `hawk-win` 原生包；对应平台仍可用下文的手动构建方式产出。

## 历史：GitHub Actions（已停用）

> **GitHub Actions 已停用**：仓库主托管转向 Gitea，原工作流文件移存 [.github/workflows-disabled/](../.github/workflows-disabled/) 仅作参考，不再随 push / tag 自动运行。以下内容为停用前的 CI 流程，保留备查。

hawk 将日常质量检查与桌面发布拆成两条流水线：

- [ci.yml](../.github/workflows-disabled/ci.yml)：push main、PR 与手动检查，按变更范围运行门禁，不创建安装包 Release。
- [release.yml](../.github/workflows-disabled/release.yml)：手动构建/发布，或由 `v*` tag 触发正式版；包含完整门禁、三平台构建与统一 `publish`。
- [docs.yml](../.github/workflows-disabled/docs.yml)：文档、文档检查脚本及其工作流变更时检查相对链接。

## 日常 CI

| 变更范围 | 执行的检查 |
| ---- | ---- |
| `hawk-daemon/**` | gofmt、go vet、Go 测试、HTTP smoke；同时运行桌面全链 |
| `hawk-app/**` | 文档链接、lint、格式、Web/Electron 单测、Linux 全链 |
| `hawk-browser-extension/**` | TypeScript、Chrome 构建、Firefox 构建 |
| `hawk-daemon/openapi.json` / 嵌入副本 / `tools/sync-openapi.mjs` | daemon、桌面端、浏览器插件全部相关检查 |
| `hawk-ios/**` / `hawk-android/**` | 当前不执行构建或测试 |
| 文档 / `.assets` | 仅文档相对链接检查 |
| 手动运行 `ci` | 不区分路径，运行 daemon、桌面端、浏览器插件全部门禁 |

桌面 Linux 全链包括：daemon 构建、Web/主进程构建、OpenAPI → TypeScript 同步校验、Electron UI E2E、AppImage 打包与内嵌 daemon 检查。它只在 daemon 或桌面相关文件变化时运行，不再让移动端或插件改动白跑一遍桌面流程。

PR 与 push main 使用 `dorny/paths-filter` 判断范围；CI 工作流自身变化时运行相关组件检查。手动运行 `release` 不依赖最近一次提交的路径范围，始终执行完整发布门禁。

## Release 触发条件

| 事件 | 行为 |
| ---- | ---- |
| `workflow_dispatch`，`publish=none`（默认） | 完整门禁 + 三平台构建，上传 Artifacts，不创建或修改 Release |
| `workflow_dispatch`，`publish=nightly` | 完整门禁 + 三平台构建，删除并重建滚动 `nightly` 预发布 |
| `workflow_dispatch`，`publish=stable` | 按 `hawk-app/package.json` 创建 `v<version>` tag 与正式 Release；tag 已存在则失败 |
| push `v*` tag | 校验 tag 与 `hawk-app/package.json` 一致，全部检查与构建成功后为该 tag 创建正式 Release |
| push main 的 `feat` / `fix` / `release` 等提交 | 只按变更范围跑日常 CI，**不自动发布** |

`classify` 只决定本次 Release 工作流的通道（`none` / `nightly` / `stable`）。每次 Release 运行都会构建并上传三平台 Artifacts，便于 `publish=none` 时检查产物。

## 版本号规则

- **唯一来源**：`hawk-app/package.json` 的 `version`。electron-builder 将它打进应用，`app.getVersion()` 读取，stable tag 也必须与它一致。
- **tag 格式**：`v<version>`，例如 package.json 为 `2.5.0` 时只能使用 `v2.5.0`。不一致会在 Windows 构建的 `Resolve release` 守卫处失败，不创建 Release。
- **手动 stable 防重**：同名 tag 已存在即失败，避免无意覆盖正式版。
- **nightly 版本覆写**：通过 `--config.extraMetadata.version=0.0.0-nightly.<sha7>` 只修改打进 asar 的元数据，不改仓库文件。nightly 更新比较 Release body 中的 `<!-- hawk-nightly-sha: <sha> -->` 与本机构建 sha，不比较 semver。
- **daemon 版本**：Go 二进制不单独维护版本号，设置面板与契约使用 app 构建版本。

## 发布正式版

### 方式一：推送版本 tag

```bash
# 1. 修改 package.json 与 package-lock.json 的版本
node tools/bump.mjs 2.5.0

# 2. 提交并推送 main；提交前缀不再具有发布语义
git commit -am "release: v2.5.0

- 新功能 A
- 修复 B"
git push

# 3. 推送匹配 package.json 的 tag，Release 工作流自动接管
git tag v2.5.0
git push origin v2.5.0
```

tag 本身不是空 Release：只有完整门禁与三平台构建全部成功后，`publish` 才创建 Release 并上传资产。失败时在 Actions 修复问题并重跑同一个 run，无需反复删除 tag。

### 方式二：Actions 手动发布

先 bump 版本、提交并推送 main，然后打开 **Actions → release → Run workflow**，选择 `publish=stable`。工作流会从当前提交创建匹配版本的 tag；若远端已有同名 tag，守卫会拒绝发布。

发布说明取当前提交信息去掉首行。发布资产固定为：

- `hawk-windows-x64.zip` + `.sha256`（Electron）
- `hawk-win-x64.zip`、`hawk-win-x64-lite.zip` 及各自的 `.sha256`（WPF 原生版；Windows job 先执行 `dotnet test hawk-win/tests -c Release`，再分别运行 `hawk-win/publish.ps1` 和 `-Lite`）
- `hawk-mac-arm64.zip` + `.sha256`
- `hawk-linux-x64.AppImage` + `.sha256`

`publish` 汇流等待 `go`、`app`、Linux 全链、Windows 与 macOS 构建全部成功，任一失败都不会发布部分平台产物。

## 发布 nightly

打开 **Actions → release → Run workflow**，选择 `publish=nightly`。门禁与三平台构建并行执行，`publish` 汇总成功后：

1. 删除旧 `nightly` Release 与 tag。
2. 以当前提交重建 `nightly`（prerelease，name = `Nightly <sha7>`）。
3. 上传全部桌面产物与 sha256 边车。
4. 在 Release body 末尾写入完整提交 sha，供客户端自动更新比较。

普通功能提交不再自动重建 nightly；只有手动触发才滚动覆盖。正式发布仍保留完整历史，nightly 不保留历史副本。

## 手动构建（不经 CI）

`tools/build-app.sh` / `tools/install.sh`（以及 `npm run pack`）只在本机生成产物，没有 Release sha256 边车，也不上传 Release。`build-info.json` 写入本机 git HEAD，自动更新链路仍只对 GitHub Release 产物生效。

需要 CI 的未发布副本时，运行 `release` 并选择 `publish=none`；本地调试打包配置可用 `npm run pack:dir`。

## 发布后验证

- 五个桌面产物与五个 sha256 边车齐全，缺少边车时存量客户端无法自动更新。
- Windows Electron 包的 `resources/hawk-daemon/` 包含 `hawk-daemon.exe` 和 `hawk-media.exe`，更新脚本为 `resources/update.ps1`。CI 检查压缩包中两个程序齐全且没有 `ffmpeg.exe` 或 `ffprobe.exe`。Electron 自带的 `ffmpeg.dll` 保留。
- Windows 原生包包含 `hawk.exe`、`hawk-daemon.exe` 和 `hawk-media.exe`。
- macOS 包的 `Resources/hawk-daemon/` 包含 `hawk-daemon` 和 AVFoundation 版 `hawk-media`；Linux 包只包含 `hawk-daemon`，不自动生成视频信息和海报。任何平台都不随 daemon 分发独立的 FFmpeg 或 FFprobe 命令行工具。
- stable 客户端在「设置 → 更新」能发现并完成新版本安装。
- nightly 客户端切到 stable 后，可按正式版 semver 获取更新。

## 常见问题

- **tag 与 package.json 不一致**：修正版本或重新打匹配 tag；流水线不会猜测应该使用哪一个版本。
- **手动 stable 提示 tag 已存在**：该版本已经存在，先确认是要重跑原 run，还是 bump 到新版本；不要默认覆盖正式版。
- **推了 `feat` / `fix` 却没有 nightly**：这是当前预期行为，需要手动运行 `release` 并选择 `publish=nightly`。
- **直接用 `gh release create` 创建了空 Release**：删除空 Release 后改用 release 工作流，确保资产来自完整检查与构建。
- **iOS / Android 没有 CI 构建**：当前明确不纳入持续集成和桌面 Release；后续若恢复，应分别新增独立工作流，不混入桌面 `publish`。
