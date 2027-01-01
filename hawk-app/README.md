# hawk-app

桌面应用（Electron 壳 + Vue 3 前端），设计文档见 [../docs/frontend/hawk-app.md](../docs/frontend/hawk-app.md)。

[插件开发、AI 搜索和 Hawk MCP](../docs/frontend/plugins.md) · [示例源码](examples/orientation.hawk.js) · [接口类型](examples/hawk.d.ts)

## 拖出原文件

打开本地库，直接将图片或视频卡片拖到桌面、文件夹或支持文件拖放的应用。多选后从任一选中卡片拖出整组。拖到 Hawk 侧栏仍可移动到文件夹、追加分类或标签。拖动时显示当前卡片的缩略图，多选时标注数量。局域网库直接从缩略图拖出时会优先复用缓存，未缓存时请按住鼠标等待原文件下载，再松开鼠标。

## 远程素材库缓存

连接局域网库后，打开「设置 → 存储 → 远程素材库缓存」，可以查看本机占用、更改目录和空间上限，或清理缓存。缓存不是备份，清理不会删除远程原件。

单选素材，右键选择「始终保留在此设备」，将原文件留在本机，避免空间不足时自动清理。选择「取消始终保留」后，该文件可再次参与清理。使用缓存仍需有权访问远程素材库。

浏览器扩展和桌面上传成功后复用本机原文件。视频仅在完整接收时自动缓存，跳播片段不会合并。命中后仍请求远端校验权限，不重复下载正文。无锁库的列表与详情最多复用 30 秒，收到变更通知后失效。缓存目录包含可读原件，请选择私有目录。更换目录不会迁移旧文件。

## 开发

```bash
npm install            # 首次（electron 二进制镜像已配在 .npmrc）
(cd ../hawk-daemon && go build -o hawk-daemon.exe .)   # 后端二进制（Electron 开发态直接运行它）
npm run gen:types      # 从 hawk-daemon 的 OpenAPI schema 生成 TS 类型（web/src/shared/api/schema.d.ts）
npm run dev            # vite + electron 一键起（server 由 electron 拉起）
npm run dev:web        # 浏览器调试，启动前将环境变量 VITE_HAWK_API 指向 daemon 的 Web 端口
npm run build          # vue-tsc --noEmit（web）+ tsc --noEmit（electron）+ vite build
npm run test:unit      # Vitest 单测（web/src/**/*.spec.ts：纯函数/决策逻辑 + 组件渲染）
npm run hooks:install  # 手动启用版本化 Git hooks（npm install / npm ci 已自动执行）
```

## 提交前格式门禁

仓库使用版本化 `.githooks/pre-commit`：`npm install` / `npm ci` 的 `prepare` 会自动把 `core.hooksPath` 指向 `.githooks`；也可手动执行 `npm run hooks:install`。

提交时按暂存文件类型检查：

- 暂存 `web/src` 或 `electron/src` 下的 TS/Vue/CSS：执行 `npm run format:check`
- 暂存 `hawk-daemon` 下的 `.go`：执行 `gofmt -l .`（CI 同款）

检查失败会阻止提交。紧急情况下可用 `git commit --no-verify` 跳过本地 hook，但 CI 门禁仍会执行相同检查。

开发态后端二进制取 `hawk-daemon/hawk-daemon(.exe)`；
`HAWK_DAEMON_EXE` 环境变量可指向任意二进制覆盖。

## 测试

浏览器测试需要系统 Chrome 和已编译的 daemon。这些测试都创建独立临时库，通过真实 Web 端口登录，结束后关闭服务并清理测试库。浏览器开发时可将 `VITE_HAWK_API` 设为 `http://127.0.0.1:27372`，由 Vite 代理同源 `/api/` 请求。先在桌面端启用局域网网站，再用该库的访问密钥登录。

```bash
npm run test:unit     # Vitest 单测：viewLogic（SSE 决策/排序继承/选择）/importBatch（导入状态机）/layout（齐行布局）/format（显示格式化）+ itemCard/sidebarRows 组件渲染
npm run test:mobile   # 移动端网页冒烟：Playwright 触屏模拟，验证会话、预览、上传、删除和 SSE
npm run test:resources  # extraResources 平台隔离回归：各平台包含 examples 和 hawk-daemon，update.ps1 只进 Windows 产物
node tools/ui-check.mjs   # UI 端到端自检：真实启动 electron，CDP 断言 DOM/交互/SSE 并截图
node tools/preview-test.mjs  # 先构建前端和 build:server，验证触屏视频手势、进度条和全屏切换
node tools/grid-test.mjs  # 先 npm run build，验证框选、预览、栏宽调整、偏好恢复和搜索建议
node tools/dnd-test.mjs   # 先 npm run build，验证 Chrome 浏览器拖拽（多选素材拖入侧栏文件夹，断言移动与行高亮）
```

## 打包

```bash
npm run pack      # 一条命令：build 前端 + go build 当前平台 hawk-daemon + electron-builder 出包（dist/，Windows 为免安装 zip）
npm run pack:dir  # 同上但 --dir：只出未打包目录（win-unpacked / hawk.app），跳过 zip 压缩（install 脚本与本地快速验证用）
```

交叉编译其他平台的 server：`node scripts/build-server.mjs <RID>`（win-x64 / osx-arm64 / osx-x64 / linux-x64，内部映射 GOOS/GOARCH），再单独执行 `node scripts/pack.mjs`。（macOS 只发布 Apple Silicon，不做 Intel 包。）

国内网络首次 npm install（electron 包二进制）与 pack（electron-builder 下载）需镜像；install.sh/install.ps1 已内置默认，手动构建时自行设置（下载过的会进缓存，之后不再需要）：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

压缩级别权衡（ELECTRON_BUILDER_COMPRESSION_LEVEL，默认 5）：9=2分钟/最小体积，5=约1分钟/+11MB，3=约20秒/+27MB。

## CI 发版

GitHub Actions 已停用（仓库主托管转向 Gitea），原工作流移存 `.github/workflows-disabled/`，不再自动触发；本地打包用 `npm run pack` / `tools/build-app.sh`。停用前的流程规则保留备查：

- `.github/workflows-disabled/ci.yml`：push main / PR 按变更范围运行 daemon、桌面端或浏览器插件门禁；普通提交不自动发布。
- `.github/workflows-disabled/release.yml`：桌面专用发布流水线，完整门禁与三平台构建并行，`publish` 全部成功后统一发布。
- Actions 手动运行 `release`：`publish=none` 只传 Artifacts，`nightly` 重建滚动预发布，`stable` 按 package.json 创建版本 tag 与正式 Release。
- 推送 `v*` tag：校验与 package.json 一致后构建正式 Release。提交首行的 `feat` / `fix` / `release` 前缀不再触发发布。

详细规则见 [../docs/release.md](../docs/release.md)。
