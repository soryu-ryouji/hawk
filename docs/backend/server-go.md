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
| 文件监听 | `fsnotify` | 异步递归目录注册 + 400ms 防抖 + 文件/目录 rename 配对；队列溢出全量重哈希 |
| 哈希 | `zeebo/blake3` | item id = BLAKE3 hex（存储契约） |
| 图像解码/缩放 | stdlib + `golang.org/x/image` + `disintegration/imaging` | Lanczos |
| WebP 编码 | `gen2brain/webp` | cgo-free，q80 |
| 视频探测/海报 | 独立 `ffprobe` / `ffmpeg` 进程 | 参数数组执行，超时/取消/输出限制，与 daemon 同目录分发 |
| TOML | `pelletier/go-toml/v2` | 配置与小型注册表 |
| 锁密码 | `golang.org/x/crypto/argon2` | Argon2id PHC，兼容旧 Rust 数据 |

## 构建与运行

```bash
cd hawk-daemon
go build -o hawk-daemon.exe .     # 产物 hawk-daemon(.exe)
go test ./...                     # 单元/行为/API 测试
```

运行协议：

```bash
HAWK_ADMIN_TOKEN=<token> hawk-daemon local <素材库路径> \
  --port 27371 \
  --web-dist <前端 dist> \
  --identity-dir <访问密钥目录> \
  [--cache-parent <缓存父目录>]

hawk-daemon openapi              # 打印 openapi.json
```

`--port` 严格绑定（被占用即以退出码 4 + `PORT_IN_USE <port>` 退出，不自动换端口）；`--port 0`
由系统分配空闲端口（仅供测试/脚本）。

环境变量：`HAWK_ADMIN_TOKEN`、`HAWK_PORT`、`HAWK_WEB_DIST`、`HAWK_CACHE_PARENT`、`HAWK_IDENTITY_DIR`、
`HAWK_FFMPEG`、`HAWK_FFPROBE`、`HAWK_MEDIA_TOOLS_DIR`（打包输入目录）、
`HAWK_MAINTENANCE_INTERVAL`（秒，默认 60）。

## 测试

```bash
go test ./... -count=1
bash tools/smoke.sh               # 端到端 HTTP 冒烟（需先构建二进制；Linux 环境）
node tools/video-smoke.mjs        # 真实视频 probe、海报、Range 和播放会话
```

`tools/bench-*.py` 为性能压测脚本（启动/入库/图像管线/大库全链路），输出带 git SHA 的 `RESULT` 行。

## 在 app 中使用

Electron 主进程的开发态直接运行 `hawk-daemon/hawk-daemon(.exe)`（`HAWK_DAEMON_EXE` 环境变量可覆盖）。
打包与 CI 经 `scripts/build-server.mjs`（`go build`，按 RID 设置 `GOOS/GOARCH`，`CGO_ENABLED=0`）。
Windows 先运行 `tools/fetch-ffmpeg.ps1` 下载并校验固定版本；其他平台以 `HAWK_MEDIA_TOOLS_DIR` 提供同目录的 ffmpeg、ffprobe 与上游许可证。两个工具随 daemon 一起分发。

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
