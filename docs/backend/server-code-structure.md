# hawk-daemon 代码导读（Go）

面向新加入者的代码地图：`hawk-daemon/` 每个包/文件做什么、与谁协作，以及关键流程如何串起来。
设计背景见 [server-go.md](server-go.md)、[storage.md](storage.md)、[server-rest-api-v1.md](server-rest-api-v1.md)、
[access-control.md](access-control.md)、[architecture.md](../architecture.md)。

## 总览

```text
main.go（CLI / 启动 / 信号）
  └─ internal/library（领域核心：库、索引、扫描、监听、缩略图、注册表、锁）
       └─ internal/media（视频工具定位、进程管理、抽帧）
  └─ internal/auth   （AccessKey、Web Session）
  └─ internal/api    （HTTP 路由、鉴权、SSE、局域网 supervisor/发现/配对）
```

依赖方向：`api` → `library` / `auth`；`auth` → `library`（角色/通道类型）；`library` 不依赖 HTTP。

三条硬规则：

1. **索引与元数据的写入由 `Library.writeMu` 串行化**。API、扫描、监听、缩略图 worker 都经同一把写锁应用变更；读取只拿 `Index` 的读锁。
2. **处理幂等**。同一文件事件重复到达不会产生副作用；扫描是最终一致兜底。
3. **锁内投影，锁外排序**：查询在索引读锁内复制轻量快照，排序与 DTO 投影在锁外进行。

## 文件清单与职责

### 启动

| 文件 | 职责 |
| ---- | ---- |
| `main.go` | CLI（`local` / `openapi`）、参数与环境变量、打开库、启动 LAN supervisor、严格绑定本地端口、优雅退出 |
| `internal/library/library.go` | `Library` 组件图、启动/关闭、启动状态、事件发布辅助、路径抑制（API 文件操作防 watcher 抢跑） |
| `internal/library/paths.go` | `.hawk/` 布局、相对/绝对路径换算与安全校验、库标识、缓存目录命名 |
| `internal/library/config.go` | `config.toml` 读取/热更、ignore 匹配器、扩展名白名单 |
| `internal/library/sqlite.go` | `metadata.db` schema v4、`load_all`、原子批量写、事务指标、目录快照 |
| `internal/library/commit.go` | 暂存本批索引变更，按 SQLite 提交、内存索引、事件的顺序应用 |
| `internal/library/types.go` | Role/Channel/Capability、Item、DTO、查询条件 |
| `internal/library/index.go` | 内存索引：hash→item、路径→hash、查询/计数/位置快照 |
| `internal/library/query.go` | 侧栏计数、按 ID 补齐视口详情、列表与骨架的过滤、排序、分页与 DTO 投影 |
| `internal/library/scan.go` | 全库/子树扫描、并行哈希、应用结果、消失对账 |
| `internal/library/watcher.go` | fsnotify 递归监听、防抖、rename 配对、配置/注册表热更 |
| `internal/library/import.go` | 图像格式识别、按流计算哈希、重名处理、排他创建与替换文件 |
| `internal/library/upsert.go` | 单文件入库/移动/删除、元数据应用、回收站、索引体检 |
| `internal/library/thumbnail.go` | WebP 512/1024 生成、缩略图 worker、调色板/宽高回写 |
| `internal/library/video.go` | 视频任务队列、媒体信息回写、海报补图 |
| `internal/media/discovery.go` / `runner.go` / `frame.go` | 定位并运行随包视频助手，校验和解码输出帧。Windows 调用 [Media Foundation](../../tools/media-windows.cpp)，macOS 调用 [AVFoundation](../../tools/media-macos.swift)，Linux 不可用 |
| `internal/library/color.go` | CIELAB、ΔE、median-cut 调色板 |
| `internal/library/taxonomy.go` / `taxonomy_ops.go` | 分类/标签注册表与级联迁移 |
| `internal/library/views.go` | 视图排序偏好（`view.toml`） |
| `internal/library/filter.go` | 全局隐藏项（`global_filter.toml`） |
| `internal/library/locks.go` | 文件夹/分类/标签锁、Argon2id、解锁票据、请求级守卫 |
| `internal/library/events.go` / `event_bus.go` | SSE 事件名常量、进度快照；每订阅有界队列、状态合并、控制事件排空与背压恢复 |
| `internal/library/duplicates.go` | 重复内容分组 |
| `internal/library/fs_util.go` / `hash.go` | 文件名/回收站路径辅助、BLAKE3/格式探测 |

### HTTP

| 文件 | 职责 |
| ---- | ---- |
| `internal/api/api.go` | `Server`、CORS、鉴权、就绪检查、请求体限制、异常恢复、信封与错误 |
| `internal/api/routes.go` | 按方法与路径声明能力和处理函数，隔离 Web 登录、Peer 配对及静态资源 |
| `internal/api/app.go` | health/startup/status/info/session |
| `internal/api/library.go` | library info/counts/rename/scan/reindex/rescan/refresh_cache/cleanup_index |
| `internal/api/folder.go` | 文件夹树与创建/重命名/删除/恢复 |
| `internal/api/item_query.go` | item list/skeleton/detail/count/aggregate/duplicates |
| `internal/api/file_form.go` | 单文件表单解析、接收时计算哈希、按请求大小选择缓存方式 |
| `internal/api/item_import.go` | 本机路径导入、multipart 上传和编辑保存，校验参数与权限 |
| `internal/api/item_write.go` | item update/batch_update/delete/restore |
| `internal/api/item_file.go` | thumbnail/file/refresh_thumbnail |
| `internal/api/taxonomy.go` | category/tag/view/global_filter |
| `internal/api/locks.go` | 锁列表/设锁/解除/解锁与票据解析 |
| `internal/api/trash.go` | 清空回收站 |
| `internal/api/events.go` | SSE 订阅 |
| `internal/api/static.go` | 局域网 Web 静态托管（SPA 回退） |
| `internal/api/openapi.go` | `go:embed` schema 服务 |
| `internal/api/lan.go` | Web/Peer 双监听 supervisor、UDP 发现、配对请求、设备密钥、在线状态 |
| `internal/api/socket_*.go` | 平台 UDP broadcast 选项 |

### 鉴权

| 文件 | 职责 |
| ---- | ---- |
| `internal/auth/keys.go` | 按素材库管理 AccessKey，负责签发、元数据列表、单把读取、验证和撤销（`keys.json`） |
| `internal/auth/auth.go` | Web Session、角色与通道能力交集、本机身份 |

## 关键流程

### 启动

```text
main: 先绑定 127.0.0.1:<port>，冲突则退出
  → 打开 Library（建 .hawk、读 config、从 SQLite 恢复内存索引）
  → 启动文件监听和周期维护，标记 ready，将首轮扫描交给 index 队列
  → 按配置启动 Web、Peer，再由本机 HTTP 服务处理已绑定端口上的请求
```

### 关闭

收到退出信号或桌面端专用管道关闭后，`Library.StopBackground` 取消后台任务。daemon 同时关闭本机和 LAN 监听器。`Library.Close` 等待调度器、周期循环和同步扫描收尾，再停止文件监听与定时器，最后关闭 SQLite。重复调用 `Start` 不会替换正在工作的监听器，已关闭的库不能重新启动。

### 外部文件变更

```text
fsnotify → 防抖/文件与目录分类 rename 配对 → 有界串行任务队列
  → UpsertPath / DeletePath（精确路径 + 目录前缀）/ MovePath / DirMove
  → 锁外哈希/文件 IO → writeMu 内暂存并提交 SQLite → 原子更新索引 → SSE item.* / folder.changed
  → 锁外删除缩略图缓存
```

目录级 Remove/Rename 立即进入 `folder.changed` 合并窗口：首条广播、200ms 内后续事件合并为一次尾随广播；
索引删除最多等待 300ms 的 rename 配对判定。`folder/list` 每次请求只计算一次全库文件夹计数。
耗时的哈希、递归目录注册不在 fsnotify 接收循环执行。扫描请求在运行期间合并为最多一轮后续扫描；
扫描采集后发生位置变更时跳过旧快照的消失对账，哈希结果应用前重新校验 stat。
扫描作为监听漏事件的兜底；内部队列或 fsnotify 错误路径溢出都会设置 `queue_overflow`，并在已排队任务后用全库强制哈希扫描收敛。

### API 写入

```text
handler 校验参数 → 真实文件操作（写盘/rename，先 SuppressPath 抑制 watcher）
  → Library 写方法（writeMu 内提交 SQLite、更新索引）
  → SSE 事件 → 响应最新 DTO
```

`item/upload` 和 `item/replace` 共用单文件表单解析。daemon 通过 `MaxBytesReader` 限制请求体，`MultipartReader` 按部件读取。接收文件时同步计算 BLAKE3，超过 8 MiB 或长度未知的请求将文件暂存到库外缓存目录，请求结束即清理。替换前按具体位置检查锁和格式，先写同目录临时文件，再重命名到目标路径。

### 缩略图/调色板

```text
入库/维护 → Scheduler derive/media 后台任务 ─┐
读取未命中 → Scheduler derive 前台任务 ─┴→ 前台优先，后台等待任务可提升；视频使用独立 media 队列
  → worker 解码一次 → 生成 512/1024 WebP + median-cut 调色板 + 宽高
  → writeMu 内提交 SQLite、更新索引 → item.updated
```

### 局域网连接

```text
Peer 端口 Bearer AccessKey → auth 解析 → 能力表执法 → 素材 API
Web 端口 AccessKey 换 HttpOnly Cookie → 浏览器静态页 + API
桌面配对：UDP 发现 → POST pair-requests → 目标端 admin 确认 → 签发 AccessKey
```

## 测试

| 层 | 位置 | 说明 |
| ---- | ---- | ---- |
| 单元/行为 | `internal/library/*_test.go` | 路径、ignore、调色板、扫描/移动/删除、锁 |
| HTTP 行为 | `internal/api/api_test.go` | item 生命周期、LAN 密钥/Web Session/Peer、配对 |
| 契约 | `internal/api/openapi_test.go` | 嵌入副本同步、daemon 方法与路径双向核对、认证策略一致性 |
| 访问边界 | `internal/api/routes_test.go` | 监听器隔离、Cookie 登录与撤销、配对过期 |
| 冒烟 | `tools/smoke.sh` | 临时库 + curl 覆盖主要 HTTP 流程 |
