# hawk-daemon（Go 实现）

> 逐文件的代码职责见 [代码导读](server-code-structure.md)。
> API 契约见 [REST API V1](server-rest-api-v1.md)，存储格式见 [storage.md](storage.md)。

hawk 素材管理后端，Go 实现（`hawk-daemon/`）。纯局域网：只提供明文 HTTP，不做 TLS/QUIC 加密。
行为对齐基准 = `openapi.json` + `.hawk/` 存储格式 + SSE 事件契约。

## 状态

- **app 唯一后端**：`hawk-app` 的开发态（`resolveServerCommand`）、打包（`scripts/build-server.mjs`）、
  原 CI（`ci.yml`，Actions 已停用）全部使用本实现
- **已实现**：全部 REST API、SSE、文件监听、扫描、图片/视频缩略图（WebP q80）、调色板（median-cut）、
  视频元数据与播放会话、按内容 hash 的重复位置分组、SQLite 元数据（schema v4）、局域网 Web/Peer 监听、UDP 发现与桌面配对
- **已删除**：Rust 版、hawk-server、hawk-transport、iroh 隧道、TLS 证书、广域网远程访问

## 技术选型

| 职责 | 选型 | 备注 |
| ---- | ---- | ---- |
| HTTP | `net/http` | Go 1.22+ 路由模式，标准库中间件 |
| SQLite | `modernc.org/sqlite` | 纯 Go，无 cgo，单文件 `.hawk/metadata.db` |
| 文件监听 | `fsnotify` | 后台扫描时注册子目录监听、400 ms 防抖、文件与目录改名配对，队列溢出时全量重哈希 |
| 哈希 | `zeebo/blake3` | item id = BLAKE3 hex（存储契约） |
| 图像解码/缩放 | stdlib + `golang.org/x/image` + `disintegration/imaging` | Lanczos |
| WebP 编码 | `gen2brain/webp` | cgo-free，q80 |
| 视频探测/海报 | Windows 使用 Media Foundation，macOS 使用 AVFoundation；Linux 不自动派生 | 独立进程，支持取消，限制执行时间和输出大小 |
| TOML | `pelletier/go-toml/v2` | 配置与小型注册表 |
| 锁密码 | `golang.org/x/crypto/argon2` | Argon2id PHC，兼容旧 Rust 数据 |

## 启动与增量扫描

打开已有库时，daemon 从 SQLite 恢复内存索引。监听器先启动事件接收循环，再同步注册库根、`.hawk` 和 `.hawk/trash` 三个入口，随后便可查询已有素材。这样 Windows 在注册目录时若同时收到文件事件，监听器也能及时接收。

后台首轮遍历在读取各目录前注册监听。普通扫描只保留需要计算哈希的文件，沿用大小和修改时间均未变化的位置，遍历完整且没有并发位置变更时才清理丢失的位置。首轮无变化时不会通知客户端重复拉取目录树。扫描进度分遍历与哈希两个阶段，结束或出错都会清除进度。启用周期维护时，首轮结束后会补做上次退出时未完成的派生任务。

新建文件与连续写入共用按路径防抖的计时器。扫描发现最近一秒写入的文件也会安排复查，覆盖文件先于父目录监听创建的情况。明确收到写入事件时，即便大小和时间未变也会核对内容哈希，确认未变化后跳过数据库写入和更新广播。多个目录补扫请求合并到最近公共父目录。

## 构建与运行

```bash
cd hawk-daemon
go build -o hawk-daemon.exe .     # 产物 hawk-daemon(.exe)
go test ./...                     # 单元/行为/API 测试
```

Windows 本地开发需要在 Visual Studio 或 Build Tools 中安装 MSVC x64 和 Windows SDK；macOS 需要 Xcode 或 Command Line Tools，视频助手目标系统为 macOS 13 或更高版本。在仓库根目录运行 `node tools/build-media.mjs hawk-daemon/hawk-media.exe`（macOS 去掉 `.exe`），将视频助手放到 daemon 旁边。

Windows 和 macOS 只使用 daemon 同目录的 `hawk-media(.exe)`，不搜索 `PATH`，也不读取 FFmpeg 环境变量。Linux 不提供视频派生助手，视频保持待派生状态，不影响原文件播放。

运行协议：

```bash
HAWK_ADMIN_TOKEN=<token> hawk-daemon local <素材库路径> \
  --port 27371 \
  --web-dist <前端 dist> \
  --identity-dir <访问密钥目录> \
  [--cache-parent <缓存父目录>] [--exit-on-stdin-close]

hawk-daemon openapi              # 打印 openapi.json
```

`--port` 严格绑定（被占用即以退出码 4 + `PORT_IN_USE <port>` 退出，不自动换端口）；`--port 0`
由系统分配空闲端口（仅供测试/脚本）。daemon 在打开素材库、初始化缓存和身份目录、启动扫描及局域网监听前绑定本机端口。端口冲突时不写入这些目录。

`--exit-on-stdin-close` 只用于持有专用管道的父进程。Electron 关闭管道或异常退出时，daemon 使用与退出信号相同的清理流程。默认不读取标准输入，独立运行或 Windows Service 启动不依赖桌面会话。

退出时先取消后台任务，随后并行关闭本机与 LAN 监听器。扫描在目录遍历、分块读取和提交前检查取消状态。若全量重建尚未完成，下次打开库会重新计算全部哈希。每个监听器持有独立的请求上下文。本机监听器通知 SSE 结束并最多等待 5 秒，随后关闭未退出的连接。Web 和 Peer 共享 3 秒的关闭期限。

其他环境变量包括 `HAWK_ADMIN_TOKEN`、`HAWK_PORT`、`HAWK_WEB_DIST`、`HAWK_CACHE_PARENT`、`HAWK_IDENTITY_DIR` 和
`HAWK_MAINTENANCE_INTERVAL`（秒，默认 60）。

## 测试

以下命令在仓库根目录执行。视频测试需先在 `hawk-app` 目录执行 `npm ci` 安装依赖，默认使用 `hawk-daemon/` 中的服务程序，也可通过 `HAWK_DAEMON_EXE` 指定。

视频测试只用 FFmpeg 生成样本，它不是产品构建或运行时依赖。Windows 可运行 [tools/fetch-ffmpeg.ps1](../../tools/fetch-ffmpeg.ps1)，其他平台可将 `HAWK_MEDIA_TOOLS_DIR` 指向已有的 FFmpeg 目录。Windows 和 macOS 在隔离的 `PATH` 中验证 daemon 仅靠同目录的 `hawk-media(.exe)` 生成海报；Linux 验证不运行派生工具且原视频播放正常。

```bash
go -C hawk-daemon test ./... -count=1
bash tools/smoke.sh               # 端到端 HTTP 冒烟（需先构建二进制；Linux 环境）
node tools/video-smoke.mjs        # 视频信息、旋转方向、两档海报、Range 和播放会话
```

`tools/bench-*.py` 为性能压测脚本（启动/入库/图像管线/大库全链路），输出带 git SHA 的 `RESULT` 行。

## 在 app 中使用

Electron 主进程的开发态直接运行 `hawk-daemon/hawk-daemon(.exe)`（`HAWK_DAEMON_EXE` 环境变量可覆盖）。
打包与 CI 经 `scripts/build-server.mjs`（`go build`，按 RID 设置 `GOOS/GOARCH`，`CGO_ENABLED=0`）。
Windows 打包时自动编译 `hawk-media.exe`，macOS 自动编译 `hawk-media`，均无需 FFmpeg。Linux 只分发 daemon。

## OpenAPI

`/openapi/v1.json` 返回 `go:embed` 的 `internal/api/openapi.json`。契约单一来源是
`hawk-daemon/openapi.json`；修改后执行：

```bash
node tools/sync-openapi.mjs
(cd hawk-daemon && go test ./... && go build -o hawk-daemon .)
(cd hawk-app && npm run gen:types)
```

Windows 构建命令使用 `go build -o hawk-daemon.exe .`。生成器启动刚构建的 daemon，读取在线契约并将 `type: string, format: binary` 映射为 TypeScript 的 `Blob`。提交时一并包含嵌入副本和 `hawk-app/web/src/shared/api/schema.d.ts`。

`TestOpenAPIDaemonRoutes` 核对契约与各监听器注册的 HTTP 方法、路径模板和认证要求。`/integration/v1/` 由 Electron 实现，单独使用短期插件凭证。修改 daemon 路由时同步更新 `internal/api/routes.go` 及契约中的 `security` 声明。
