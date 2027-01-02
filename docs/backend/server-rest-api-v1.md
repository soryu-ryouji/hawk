# Server REST API V1

## 通用约定

### 请求与响应

- 所有端点前缀 `/api/v1`
- 请求参数与响应字段均使用 snake_case
- 响应统一信封：

```json
{ "status": "success", "data": {} }
```

- 错误响应（HTTP 状态码同时为 4xx/5xx）：

```json
{
  "status": "error",
  "error": { "code": "ITEM_NOT_FOUND", "message": "item abc123 not found" }
}
```

错误码：`INVALID_PARAM`、`ITEM_NOT_FOUND`、`KEY_NOT_FOUND`（当前库中找不到该密钥，404）、`FOLDER_NOT_FOUND`、`FILE_EXISTS`、`UNSUPPORTED_FORMAT`、`CATEGORY_NOT_FOUND`、`CATEGORY_EXISTS`、`TAG_NOT_FOUND`、`INTERNAL`、`READ_ONLY`（凭证能力不足，403）、`UNAUTHORIZED`（token 缺失或无效，401）、`NOT_READY`（初始索引构建中，503；唯一放行端点为 `app/startup`）、`LOCKED`（未解锁锁覆盖，403）、`THROTTLED`（解锁失败冷却，429）、`PLAYBACK_NOT_FOUND`（播放会话不存在、已过期或不属于当前主体，404）

### ID 规范

- **item id**：文件内容的 BLAKE3 哈希（hex），与存储设计一致
- **library**：不使用合成 id，以素材库根目录路径区分；显示名取 `config.toml` 的 `name`，缺省为库目录名
- **folder**：不使用合成 id，直接以相对素材库根目录的真实目录路径标识（如 `posters/2024`）

### 其他

- 时间戳均为 Unix 毫秒
- 分页参数：`offset`（默认 0）、`limit`（默认 50）
- 客户端携带 `Accept-Encoding: gzip` 时，JSON/文本响应使用 gzip 压缩；图片与 SSE 不压缩
- 桌面版本机 API 默认监听 `27371`，端口冲突时由启动屏引导修改。受保护的接口使用 `Authorization: Bearer <token>`。局域网 Web 也接受 `hawk_session` Cookie。显式提供的无效 Bearer 返回 401，即使同时携带有效 Cookie。
- 图片和 SSE 采用相同的认证方式。桌面端为同源请求注入 Bearer，浏览器自动附带 Cookie。API 不接受 `?token=` 作为登录凭证。
- daemon 的 `/api/` 下未知路径返回 404，方法不匹配返回 405。`HEAD` 使用对应 `GET` 的权限。

## app

| 方法 | 端点               | 说明         |
| ---- | ------------------ | ------------ |
| GET  | `/api/v1/app/info` | 获取应用信息 |
| GET  | `/api/v1/app/startup` | 启动状态与索引构建进度（就绪网关唯一放行端点） |
| GET  | `/api/v1/app/status` | 后台任务积压（缩略图队列 + 索引管道；SSE 的 `task.progress` 事件为同一快照的推送版） |
| POST | `/api/v1/app/session` | 仅 Web 端口，提交 `{"access_key":"…"}` 换取 HttpOnly 会话 Cookie，最长 30 天，daemon 重启失效 |
| DELETE | `/api/v1/app/session` | 仅 Web 端口，携带当前会话 Cookie、同源 Origin 和 `X-Hawk-Client: web`，撤销会话并清除 Cookie |
| GET  | `/api/v1/app/lan` | 读取局域网网站与 hawk-app 直连配置、本机身份及运行状态（admin 限定；无库返回禁用配置与身份） |
| GET  | `/api/v1/app/lan/connection-info` | 目标端公开连接信息：本机身份、设备名、库名与直连端口（仅在 Peer 端口提供，免 Bearer；不含密钥） |
| PUT  | `/api/v1/app/lan` | 保存 `[web]` 配置并立即尝试重新监听（admin 限定，响应包含实际监听状态） |
| GET  | `/api/v1/app/lan/peers` | 探测同网段可配对的 hawk-app（admin 限定） |
| GET  | `/api/v1/app/lan/clients` | 目标端查看当前活跃的 hawk-app 直连设备（admin 限定） |
| POST | /api/v1/app/lan/device-keys | 签发当前素材库的访问密钥（admin） |
| GET | /api/v1/app/lan/device-keys/{key_id} | 按需读取单把密钥（admin） |
| DELETE | /api/v1/app/lan/device-keys/{key_id} | 删除设备密钥并撤销共享（admin） |
| POST | `/api/v1/app/lan/pair-requests` | 源端发起双向配对请求（免 Bearer，仅直连端口） |
| GET  | `/api/v1/app/lan/pair-requests` | 目标端待确认配对请求列表（admin 限定） |
| GET  | `/api/v1/app/lan/pair-requests/{request_id}` | 源端轮询配对结果（免 Bearer，request_id 为随机凭证） |
| POST | `/api/v1/app/lan/pair-requests/{request_id}/decision` | 目标端批准/拒绝并返回反向设备 profile（admin 限定） |

### startup

`GET /api/v1/app/startup`

查询启动状态。server 先监听端口、初始索引后台构建；客户端轮询此端点获取进度（200ms 左右间隔为宜），也是索引完成前唯一可用的 API。

#### 响应

索引构建中：

```json
{
  "status": "success",
  "data": { "status": "starting", "phase": "hash", "processed": 343, "total": 800 }
}
```

就绪：

```json
{ "status": "success", "data": { "status": "ready" } }
```

初始索引失败（进程不退出，修复后需重启）：

```json
{ "status": "success", "data": { "status": "error", "message": "..." } }
```

| 字段 | 类型 | 说明 |
| ---- | ---- | ---- |
| status | string | `starting` / `ready` / `error` |
| phase | string | 仅 starting 时存在：`scan`（遍历清单，total 恒 0）/ `hash`（并行算哈希并逐批入库、派发派生）/ `sync`（元数据对账，初始扫描前，total 恒 0） |
| processed / total | number | 仅 starting 时存在；`total=0` 表示该阶段总量未知（客户端宜显示不定态进度） |
| message | string | 仅 error 时存在：失败原因 |

### status

`GET /api/v1/app/status`

缩略图和文件扫描分别计数。`thumbnail.pending` 是等待生成缩略图或提取元数据的任务数，`thumbnail.active` 是正在处理的任务数。`index.active` 在扫描期间为 1，结束或出错时为 0。`index.pending` 当前为 0，文件处理进度由阶段字段表示。扫描结束后，缩略图队列可以继续工作。

SSE 客户端建议直接订阅 `task.progress` 事件（同一快照的推送版，服务端 500ms 节流）；本端点供轮询型客户端使用。

#### 响应

```json
{
  "status": "success",
  "data": {
    "thumbnail": {
      "pending": 236,
      "active": 4,
      "active_resources": [
        { "id": "9b1f2c...", "name": "photo.png", "path": "旅行/photo.png" }
      ]
    },
    "index": { "pending": 0, "active": 1, "phase": "hash", "processed": 1800, "total": 4200 },
    "last_scan": { "started_unix_ms": 1788874284637, "duration_ms": 133, "files": 0, "dirty_dirs": 0, "applied": 0 },
    "queue_overflow": false,
    "sse_subscribers": 2,
    "sse_queue_capacity": 256,
    "sse_queue_depth": 3,
    "sse_coalesced": 180,
    "sse_dropped": 0,
    "sse_recoveries": 0,
    "sse_lagged": 0
  }
}
```

`index.phase`、`processed` 和 `total` 仅用于扫描。遍历时总量未知，零值字段可省略。空闲时省略这三个字段。

观测字段（均可缺省，不影响客户端）：

| 字段 | 说明 |
| ---- | ---- |
| `last_scan` | 最近一轮全库扫描统计（未跑过为 null）：开始时间、耗时、枚举文件数、深入目录数、实际应用数 |
| `queue_overflow` | 索引队列曾溢出；全库强制哈希扫描完成且期间没有新溢出才复位 |
| `config_error` | `.hawk/config.toml` 解析错误（**保留上次有效配置继续运行**，修复后自动清除）；正常不出现 |
| `sse_subscribers` | 当前活动与排空中的 SSE 订阅数 |
| `sse_queue_capacity` | 每个订阅的待发送队列容量，当前为 256；另有最多一条发送中事件 |
| `sse_queue_depth` | 所有活动与排空订阅的待发送事件总数，不含正在写入网络的一条 |
| `sse_coalesced` | 被同键最新状态替换的事件累计次数 |
| `sse_dropped` | 背压时丢弃的可重建事件累计次数 |
| `sse_recoveries` | 已排入 `stream.reset` 的累计次数 |
| `sse_lagged` | 因背压进入排空关闭的订阅累计数 |

### info

`GET /api/v1/app/info`

获取当前 hawk-daemon 的运行信息，可用于判断客户端环境能力。

#### 响应

```json
{
  "status": "success",
  "data": {
    "version": "1.0.0",
    "platform": "windows",
    "exec_path": "C:/Tools/hawk/hawk-daemon.exe",
    "role": "admin",
    "channel": "loopback",
    "has_library": true,
    "lan": { "active": true, "port": 27372, "peer_active": true, "peer_port": 27375 }
  }
}
```

| 字段      | 类型   | 说明                          |
| --------- | ------ | ----------------------------- |
| version   | string | 后端版本号                    |
| platform  | string | `windows` / `macos` / `linux` |
| exec_path | string | 后端可执行文件路径            |
| role | string | 当前凭证角色：`importer` / `editor` / `admin`；所有局域网 AccessKey 恒为 `editor` |
| channel | string | 当前请求通道：`loopback` / `lan_web` / `lan_peer` |
| has_library | boolean | 当前 daemon 是否打开本地素材库（Go 版恒为 true） |
| lan       | object | 局域网监听实况：`active`（是否在监听）、`port`（active 时存在）、`error`（绑定失败原因，如端口被占用）。配置读写走 `app/lan`（PUT 内置收敛等待），此字段供状态展示 |

### 远程 AI 搜索

仅在 Hawk 设备直连端口提供。使用与素材查询相同的 Bearer 设备密钥，需要读取能力。网页和本地管理端口不提供这两个入口。设备上的 AI 插件负责推理，独立启动的 daemon 返回未启用状态。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/ai/status` | 返回 `enabled`、`ready`、可选的 `progress`（0 到 1） |
| POST | `/api/v1/ai/search` | 在目标库内搜索，返回 `{ "ids": [...] }`，按相关性排列，最多 200 个内容 ID |

请求只能包含一种查询。可传入 `text`（最多 512 个字符）、`id`（库内参考图）或 `image`（最长边 512 像素的 WebP 字节经 Base64 编码，编码前最多 1 MiB）。可选的 `view` 支持 folders、folders_exact、categories、tags、without_categories 和 without_tags。各维度最多指定一项。示例请求如下。

```json
{ "text": "雨后的城市", "view": { "folders": ["照片"] } }
```

库内参考图本身不会出现在结果里。无匹配时返回空数组。索引未就绪、未启用或繁忙时返回 503，查询格式无效时返回 400。服务器仅把查询转给随当前库启动的本机索引，使用独立凭证，不向模型接口转发局域网密钥。

### 浏览器插件集成

由桌面主进程在 `127.0.0.1:27401–27410` 选择一个可用端口提供，跳过已配置的本地 daemon 端口。桌面端、插件与目标 daemon 需要配套更新。

| 方法 | 路径 | 功能 |
| --- | --- | --- |
| GET | `/integration/v1/status` | 返回 `data.target_id`、`data.label`、`data.token`，未连接或重连期间返回 503 |
| GET | `/integration/v1/folders` | 获取当前库目录树 |
| POST | `/integration/v1/folders` | 传入 `name`，在根目录创建文件夹 |
| POST | `/integration/v1/items` | 用 `multipart/form-data` 提交一个二进制 `file`，可选 `folder_path`、`website` |

状态接口仅限环回 Host，响应禁用缓存，不开放 CORS。服务信任本机进程。有权访问本机服务的扩展可获得插件凭证，凭证在内存中每 30 分钟轮换。其余接口要求 `Authorization: Bearer <token>` 和 `X-Hawk-Target: <target_id>`。目标变化返回 409，插件提示重新选择位置。建目录使用 JSON，上传图片（含 GIF）或 MP4 视频使用 multipart，两者都需要 `Content-Length`，成功只返回 `{"status":"success"}`。

桌面端只接受表中列出的字段，拒绝重复字段。上传文件不设大小上限。文本字段值合计上限为 1 MiB，超限返回 413。文件分块写入临时目录，接收完表单后再次核对目标库。桌面端忽略上传文件名，使用不带扩展名的 `blob` 文件名转交 `item/upload`，请求结束时清理临时文件。插件无法指定上游 URL、凭证或本地文件路径。

### health

`GET /health`

就绪探活，无需 token。内存索引未就绪或启动失败时返回 503，就绪后返回 200 和纯文本 `ok`。后台文件扫描可继续运行。受 HawkAgent 监督的本机监听器还会返回 `X-Hawk-Instance`，标识本次启动，不用于认证。Web 和 Peer 监听器不返回此头。

### 本机整包更新

仅限本机管理员。`POST /api/v1/update/apply` 只接受 `{"channel":"stable"}` 或 `{"channel":"nightly"}`。持久化请求后返回 202 和 `data.operation_id`。若已有任务或本进程已交给安装器，返回 409。用 `GET /api/v1/update/status` 获取最近一次操作的状态，按相同 ID 核对。

Windows Electron 整包下载和校验共用 10 分钟的网络超时。每次操作使用独立临时目录。`started` 只表示 PowerShell 安装器已启动，关闭应用后才替换文件；不表示安装成功。该接口校验 Release 的 SHA-256，与 Windows 服务的签名包安装入口相互独立。

### lan

`GET /api/v1/app/lan`

仅本机 admin 可读取局域网配置与监听状态。Web 与 Peer 共用当前素材库的 `keys` 列表，其中只包含元数据。

#### 响应

```json
{
  "status": "success",
  "data": {
    "enabled": true,
    "port": 27372,
    "peer_enabled": true,
    "peer_port": 27375,
    "peer_id": "9f2c1a7b4e8d0356",
    "target_library_id": "885c7a4601d7a6e0",
    "name": "studio-mac",
    "library_name": "我的素材库",
    "keys": [
      { "id": "k_a1b2", "label": "我的手机", "created_at_ms": 1760000000000 }
    ],
    "active": true,
    "active_port": 27372,
    "peer_active": true,
    "peer_active_port": 27376,
    "peer_error": null
  }
}
```

`port` 和 `peer_port` 是配置的首选端口。`active` 和 `peer_active` 表示服务是否正在监听。监听成功时，`active_port` 和 `peer_active_port` 返回实际端口。首选端口被占用时，服务会尝试后续端口，访问链接、二维码和回连地址应使用实际端口。监听失败时，`error` 和 `peer_error` 给出对应原因。

---

`PUT /api/v1/app/lan`

写回 `[web]` 的 `enabled/port/peer_enabled/peer_port` 并热重绑监听。密钥不再随 `[web]` 表写回，统一走 `device-keys` 端点。仅 admin 可用。

#### 请求

```json
{ "enabled": true, "port": 27372, "peer_enabled": true, "peer_port": 27375 }
```

端口范围为 1–65535，两个端口不能相同。`enabled=true` 前至少存在一把访问密钥。写入成功后返回与 GET 相同的配置和状态，监听失败会保留已写入的配置。

### 局域网互联

`peer_enabled` 是必填布尔值，新库默认为 `true`。关闭后释放直连端口与 UDP 监听，仍可主动扫描和连接其他设备。开启时 daemon 启动 UDP 发现响应器（`0.0.0.0:27374`，广播），Peer 端口就绪即应答，不依赖网站开关或已有密钥。公告只含设备名、库名与端口，**不含任何 token**。

- `GET /api/v1/app/lan/connection-info`：Peer 端口免鉴权公开信息 `{protocol:3,peer_id,name,library_name,peer_port,target_library_id}`。
- `GET /api/v1/app/lan/peers`：admin 发起 UDP probe，返回同网段设备列表。
- `POST /api/v1/app/lan/pair-requests`：源端创建配对请求；可携带 `reverse`（本机 peer_id/name/library_name/urls/peer_key/target_library_id），请求 id 随机，创建 90 秒后统一返回 `expired`，包括已批准和已拒绝的请求。
- `GET /api/v1/app/lan/pair-requests` 供目标端 admin 查看待确认列表，省略回连密钥。
- `GET /api/v1/app/lan/pair-requests/{id}` 供源端轮询结果。批准后返回目标 `access_key`、`peer_id`、`name`、`library_name`（`protocol=3`）。密钥已撤销时返回 `expired`。
- `POST /api/v1/app/lan/pair-requests/{id}/decision`：目标端批准/拒绝（`{allow: bool}`）；批准时创建专用 AccessKey（统一可读写），双向请求返回 `peer`（源端回连 profile），单向请求 `peer=null`。
- `GET /api/v1/app/lan/clients`：admin 查看当前活跃直连设备（key_id/label/last_seen_ms/online/peer_id/library_name/url），30 秒窗口内视为在线。
- 本机 admin 使用 `POST /api/v1/app/lan/device-keys` 创建密钥，请求体为 `{label, access_key?}`。留空由 daemon 随机生成，自定义值至少 12 个字符。
- 本机 admin 使用 `GET /api/v1/app/lan/device-keys/{key_id}` 查看指定密钥。创建和查看都只返回一把密钥的元数据与 `access_key`，响应带 `Cache-Control: no-store`。
- 本机 admin 使用 `DELETE /api/v1/app/lan/device-keys/{key_id}` 撤销访问。查看或删除不存在或属于其他素材库的密钥均返回 404 `KEY_NOT_FOUND`。

网站开关启用时，撤销最后一把密钥会暂停网站监听，手动创建或配对签发新密钥会恢复监听。daemon 更新监听状态后广播 SSE `lan.access.changed`，客户端重新读取 `app/lan`。

## library

hawk-daemon 单实例对应单个素材库。

| 方法 | 端点                      | 说明               |
| ---- | ------------------------- | ------------------ |
| GET  | `/api/v1/library/info`    | 获取当前素材库信息 |
| GET  | `/api/v1/library/counts`  | 一次获取侧栏五个视图的可见位置数 |
| PATCH | `/api/v1/library/info`   | 改库显示名（`{"name": "..."}`，写 `.hawk/config.toml`，广播 `library.updated`） |
| PUT | `/api/v1/library/scan`   | 周期兜底重扫设置（`{"periodic": bool, "interval": 秒}`，写 `.hawk/config.toml` 的 `[scan]`，保存即热生效） |
| POST | `/api/v1/library/reindex` | 全量重建索引       |
| POST | `/api/v1/library/rescan`  | 强制重新遍历文件系统 |
| POST | `/api/v1/library/refresh_cache` | 按范围刷新派生缓存（补缺失 + 消失对账） |
| POST | `/api/v1/library/cleanup_index` | 索引体检：清除隐藏文件/ignore 命中/源文件已删的残留位置 |

### counts

`GET /api/v1/library/counts` 要求读取权限。守护进程在内存中按文件位置统计，重复内容的多个位置分别计数。五个视图都遵守当前解锁票据，除回收站外还应用全局隐藏集。无需为各视图分别请求和排序素材列表。

```json
{
  "status": "success",
  "data": { "all": 120, "root": 6, "uncategorized": 34, "untagged": 25, "trash": 3 }
}
```

### info

`GET /api/v1/library/info`

获取当前打开的素材库信息。文件夹树通过 `folder/list` 获取。

#### 响应

```json
{
  "status": "success",
  "data": {
    "name": "设计素材库",
    "path": "D:/Assets/Design",
    "modification_time": 1592461625783,
    "application_version": "1.0.0",
    "scan": { "periodic": true, "interval": 900 }
  }
}
```

素材元数据固定使用 `.hawk/metadata.db`（SQLite 单一路线），不再有 `storage_mode` 字段或切换端点；详见 [存储设计](storage.md)。

### update

`PATCH /api/v1/library/info`

改库显示名：写库内 `.hawk/config.toml` 的 `name` 键（toml_edit 保注释，保存即热更）；空白名清除自定义名（回退库目录名）。成功后就地广播 `library.updated`（负载为完整库信息），各客户端对齐无需重拉。响应同 `info`。

#### 请求

| 参数 | 类型   | 必填 | 说明         |
| ---- | ------ | ---- | ------------ |
| name | string | 是   | 新显示名     |

### scan

`PUT /api/v1/library/scan`

周期兜底重扫设置：写库内 `.hawk/config.toml` 的 `[scan]` 段（toml_edit 保注释，保存即热生效——消费循环每 30s 检查一次配置）。返回更新后的库信息并广播 `library.updated`。

语义：**实时监听仍是发现新增/删除的主路径**；周期重扫只是监听静默漏事件时的最终一致兜底（强制遍历、按 size/mtime 复用哈希，不读文件内容）。关闭后漏掉的事件需手动 `POST /library/rescan`（可带 `path`）收敛。

#### 请求

| 参数 | 类型 | 必填 | 说明 |
| ---- | ---- | ---- | ---- |
| periodic | bool | 是 | 是否开启周期兜底重扫 |
| interval | number | 否 | 重扫间隔（秒，下限 60）；缺省沿用当前值 |

#### 响应

同 `GET /library/info`（含 `scan` 字段）。

### reindex

`POST /api/v1/library/reindex`

全量重建索引：重新扫描素材目录并对所有文件重算哈希。daemon 在 SQLite 记录请求后返回 `200`，不等待扫描完成。过程中的变更通过 `events` 推送。排队或执行期间退出，下次打开该库时会重新执行全量扫描。用于 hawk 未运行期间直接改动过素材目录、或对索引状态存疑时手动触发。

无法记录请求时返回 `500 INTERNAL`，素材库未就绪或正在关闭时返回 `503 NOT_READY`。

#### 响应

```json
{ "status": "success" }
```

### rescan

`POST /api/v1/library/rescan`

重新扫描会遍历文件，复用大小及修改时间均未变化的位置，仅对新增和变化的文件读取内容计算哈希。请求异步执行，进度经 `task.progress`（`index` 任务）可见，新增和删除通过 SSE 事件通知。

请求体必填，可为 `{}`；带 `path` 时只重扫该子树（含子目录）：**范围内做消失对账**（监听漏掉的删除一并收敛），但不做全局对账与目录快照替换（只看到子树，全局对账会误删其余位置），该子树的目录快照在下一轮全库扫描时自然收敛。范围目录不可读/已删除时跳过消失对账（防误删）。

#### 请求

| 参数 | 类型   | 必填 | 说明 |
| ---- | ------ | ---- | ---- |
| path | string | 否   | 库内相对路径（文件夹）；缺省/空 = 整库。不存在返回 `FOLDER_NOT_FOUND`，非法路径返回 `INVALID_PARAM` |

#### 响应

```json
{ "status": "success" }
```

### refresh_cache

`POST /api/v1/library/refresh_cache`

按范围刷新派生缓存（**补缺失模式**）：对范围内全部 item 派发后台修复任务——补缺失宽高（`0 × 0`）+ 生成缺失尺寸缩略图 + 提炼缺失调色板，**不重建已有文件**。异步执行立即返回，积压经 `task.progress`（`thumbnail` 任务）可见；修复项经 `item.updated` 事件自动刷新。

用户遇到显示异常（卡片 `0 × 0`、缩略图 404 占位不恢复等）时的手动修复入口。范围选项对应前端侧栏的右键菜单：文件夹（含子目录）/ 分类 / 标签 / 整库。宽高与缩略图缺失平时也会被读取端与周期对账自动自愈，此端点用于立即触发。

#### 请求

| 参数  | 类型   | 必填 | 说明                                                                 |
| ----- | ------ | ---- | -------------------------------------------------------------------- |
| type  | string | 是   | `folder` \| `category` \| `tag` \| `library`                          |
| value | string | 否   | folder/category/tag 的名称（folder 为目录相对路径，空串 = 库根）；library 时忽略 |

#### 响应

```json
{
  "status": "success",
  "data": { "dispatched": 42, "removed": 0 }
}
```

`dispatched` 为实际入队的修复任务数（in-flight 去重丢弃或源文件已不在的不计）；`removed` 为消失对账移除的失效位置数（源文件已删但索引残留的卡片，经 SSE 推送收敛）。

### cleanup_index

`POST /api/v1/library/cleanup_index`

索引体检：清除不该在索引里的条目——隐藏文件（路径任一段以 `.` 开头，如 `.DS_Store`）、ignore 规则命中或扩展名不在可见白名单内、源文件已删除的残留。**只摘索引位置不动磁盘文件**，移除经流水线单写者执行并广播事件（UI 自动收敛）；回收站条目不参与。与 `refresh_cache` 的差异：后者只对账源文件消失，本端点还清「文件还在但不该入库」的早期版本残留（增量扫描靠目录快照跳过 clean 目录，不会再触达它们）。多路径素材只摘命中位置，其余位置保留时条目仍在。同步执行后返回统计。

#### 响应

```json
{
  "status": "success",
  "data": { "checked": 120, "removed": 3, "hidden": 1, "ignored": 1, "missing": 1 }
}
```

| 字段 | 说明 |
| ---- | ---- |
| checked | 检查的索引位置数（不含回收站） |
| removed | 清除的条目总数（= hidden + ignored + missing） |
| hidden | 隐藏文件命中数 |
| ignored | ignore 规则命中或扩展名不在可见白名单内（`.hawk/config.toml` 的 `extensions`） |
| missing | 源文件已消失的残留数 |

## folder

folder 即素材库中的真实目录。对 folder 的操作会直接操作文件系统，由文件监听同步到索引。

| 方法 | 端点                     | 说明         |
| ---- | ------------------------ | ------------ |
| GET  | `/api/v1/folder/list`    | 列出文件夹树 |
| POST | `/api/v1/folder/create`  | 创建文件夹   |
| POST | `/api/v1/folder/update`  | 更新文件夹   |
| POST | `/api/v1/folder/delete`  | 删除文件夹   |
| POST | `/api/v1/folder/restore` | 恢复文件夹   |

### list

`GET /api/v1/folder/list`

返回当前可见的文件夹树。节点字段包括 `path`（相对库根目录）、`name`、`children`、`modification_time` 和 `count`。计数按可见的库内文件位置汇总，包含子目录，不含回收站。未解锁的文件夹保留入口，`children` 为空数组，计数和修改时间均为 0。创建和更新接口返回的节点遵循同一规则。

在上锁目录中新建子目录、重命名或删除受锁保护的目录树、恢复上锁目录树以及移动到上锁父目录前需先解锁，否则返回 `403 LOCKED`。目录树保护包含其内部的锁。此限制不影响将可见素材移入锁定文件夹。

### create

`POST /api/v1/folder/create`

#### 请求

| 参数        | 类型   | 必填 | 说明                                         |
| ----------- | ------ | ---- | -------------------------------------------- |
| name        | string | 是   | 文件夹名称                                   |
| parent_path | string | 否   | 父文件夹路径（相对库根目录），缺省为库根目录 |

#### 响应

```json
{
  "status": "success",
  "data": {
    "path": "posters/2024",
    "name": "2024",
    "count": 0,
    "children": [],
    "modification_time": 1592409993367
  }
}
```

### update

`POST /api/v1/folder/update`

#### 请求

| 参数        | 类型   | 必填 | 说明                           |
| ----------- | ------ | ---- | ------------------------------ |
| path        | string | 是   | 文件夹路径                     |
| name        | string | 否   | 新名称（重命名即移动真实目录） |
| parent_path | string | 否   | 新父目录路径（移动真实目录）   |

#### 响应

同 `folder/create`。

### delete

`POST /api/v1/folder/delete`

删除文件夹：将目录（含其中素材）整体移入 `.hawk/trash/`。目录已不存在时按幂等删除处理：清除该路径前缀下的索引位置与目录设置残留（排序偏好/全局隐藏项）并返回成功（外部删除后的陈旧条目可经此入口清理）。

#### 请求

| 参数 | 类型   | 必填 | 说明       |
| ---- | ------ | ---- | ---------- |
| path | string | 是   | 文件夹路径 |

#### 响应

```json
{ "status": "success" }
```

### restore

`POST /api/v1/folder/restore`

从回收站恢复文件夹：按原路径放回。原路径已被占用时返回 `FILE_EXISTS`。

#### 请求

| 参数 | 类型   | 必填 | 说明           |
| ---- | ------ | ---- | -------------- |
| path | string | 是   | 原库内相对路径 |

#### 响应

```json
{ "status": "success" }
```

## item

| 方法 | 端点                             | 说明           |
| ---- | -------------------------------- | -------------- |
| POST | `/api/v1/item/list`              | 查询 item 列表 |
| POST | `/api/v1/item/skeleton`          | 全量布局骨架（dim，不分页，与 list 同序） |
| POST | `/api/v1/item/duplicates`        | 内容重复分组扫描（同一内容 hash 的多个位置，admin） |
| POST | `/api/v1/item/aggregate`          | 选择集共有特性聚合：`{ ids }` → 标签/分类交集（多选面板数据源） |
| GET  | `/api/v1/item/detail`            | 获取单个 item  |
| GET  | `/api/v1/item/count`             | 获取 item 总数 |
| POST | `/api/v1/item/add`               | 按本机路径导入（仅 admin） |
| POST | `/api/v1/item/upload`             | multipart 上传文件和元数据 |
| POST | `/api/v1/item/update`            | 更新 item      |
| POST | `/api/v1/item/batch_update`      | 批量更新(标签/分类并集、评分/文件夹设置) |
| POST | `/api/v1/item/delete`            | 移入回收站     |
| POST | `/api/v1/item/restore`           | 从回收站恢复   |
| GET  | `/api/v1/item/thumbnail`         | 获取缩略图     |
| GET  | `/api/v1/item/file`              | 获取原始素材文件（含 Range） |
| POST | `/api/v1/item/playback`          | 创建单素材原生播放会话 |
| DELETE | `/api/v1/item/playback/{ticket}` | 释放当前主体的播放会话 |
| POST | `/api/v1/item/refresh_thumbnail` | 重新生成缩略图 |
| POST | `/api/v1/item/replace`           | 替换文件内容（客户端编辑后提交存储层） |

### Item 对象

| 字段              | 类型     | 说明                                       |
| ----------------- | -------- | ------------------------------------------ |
| id                | string   | 内容哈希（BLAKE3 hex）                     |
| resource_kind     | string   | 资源类型：`image` / `video` / `audio` / `model` / `document` / `other` |
| name              | string   | 文件名（不含扩展名），取主路径             |
| ext               | string   | 扩展名，小写，不含点                       |
| width / height    | number   | 像素尺寸                                   |
| size              | number   | 文件大小（字节）                           |
| url               | string   | 来源网址，可为空                           |
| tags              | string[] | 标签列表                                   |
| categories        | string[] | 分类列表（虚拟分类维度，扁平可多选）       |
| paths             | string[] | 所有文件位置（库内相对路径），首个为主路径 |
| folders           | string[] | 所在文件夹路径列表（由 paths 派生）        |
| star              | number   | 评分 0–5                                   |
| annotation        | string   | 备注                                       |
| modification_time | number   | 修改时间（Unix 毫秒）                      |
| palette           | object[] | 调色板（按占比降序，最多 10 项；未提炼或不可解码时为空数组） |
| media             | object   | 仅视频：`status`（pending/ready/failed）、`duration_ms`、`mime_type`、`video_codec`、`audio_codec`、`has_audio`；其他资源省略 |

palette 项：`{ "color": "#344441", "percentage": 3.1 }`——color 为 # 前缀小写 hex，percentage 为像素覆盖占比（0–100，1 位小数）。调色板由后台异步提炼（见 [颜色提炼与颜色检索](color-search.md)），新入库素材稍后才就绪；就绪后通过 `item.updated` 事件推送。

> **同内容去重**：内容相同的文件共享一个 item，`paths` 记录所有文件位置。
>
> **id 漂移**：素材文件内容被修改后，内容哈希变化会导致 id 变化。hawk 将素材视为「入库后基本不变」的数据；重建索引时会按「路径 + 文件名」匹配旧元数据，匹配成功则自动将元数据迁移到新 id。该匹配是启发式的，客户端不应假设 id 永久稳定。

### list

`POST /api/v1/item/list`

过滤条件为复杂结构，故使用 POST。所有过滤参数均为可选，组合逻辑为 AND。

#### 请求

| 参数       | 类型     | 说明                                                            |
| ---------- | -------- | --------------------------------------------------------------- |
| ids        | string[] | 按 id 列表匹配                                                  |
| keywords   | string[] | 关键词（匹配名称、备注）                                        |
| tags       | string[] | 按标签过滤（AND）                                                |
| categories | string[] | 按分类过滤（精确匹配），`categories_match`：`any`（默认）/ `all` |
| exclude_categories | string[] | 排除分类（任一命中即剔除）                    |
| exclude_tags | string[] | 排除标签（任一命中即剔除）                                |
| exclude_folders | string[] | 排除文件夹（含子目录，任一命中即剔除；空字符串条目被忽略）      |
| star       | number   | 按评分过滤                                                      |
| folders    | string[] | 按文件夹路径过滤（含子目录）                                    |
| folders_exact | boolean | 为 true 时文件夹只精确匹配直接位于该目录下的 item（不含子目录）；空字符串表示库根目录，默认 false |
| without_categories | boolean | 只返回未分类（没有任何分类）的 item，默认 false      |
| without_tags | boolean | 只返回未标签（没有任何标签）的 item，默认 false      |
| ext        | string   | 按扩展名过滤                                                    |
| annotation | string   | 按备注文本过滤                                                  |
| url        | string   | 按来源网址过滤                                                  |
| min_side_gte | number | 分辨率档位筛选（短边 = min(width, height)，像素）：≥ 阈值，可与 `min_side_lte` 组成区间 |
| min_side_lte | number | 分辨率档位筛选（短边 = min(width, height)，像素）：≤ 阈值，可与 `min_side_gte` 组成区间；宽高未解析（0×0）的 item 两方向均不命中 |
| min_width / max_width | number | 宽度独立区间（像素）：≥ / ≤ 阈值，两者可组合；与高度条件独立，宽未解析（0）时不命中 |
| min_height / max_height | number | 高度独立区间（像素）：≥ / ≤ 阈值，两者可组合；与宽度条件独立，高未解析（0）时不命中 |
| color      | string   | 按颜色检索（`#344441`，`#` 可省略，大小写不敏感）；命中条件为调色板任一颜色 CIE76 ΔE ≤ 25，格式非法返回 `INVALID_PARAM` |
| in_trash   | boolean  | 是否只查回收站中的 item，默认 false                             |
| order_by   | string   | 支持 `modification_time`（默认）、`name`、`size`、`star`。`ids` 按请求中 ID 顺序返回，忽略 `order`，空列表返回空结果，适用于外部排序和骨架分页 |
| order      | string   | 排序方向：`desc`（默认）/ `asc`                                 |
| offset     | number   | 分页偏移，默认 0                                                |
| limit      | number   | 分页大小，默认 50                                               |

#### 响应

```json
{
  "status": "success",
  "data": {
    "items": [
      {
        "id": "9b1f2c...",
        "name": "sunset-photo",
        "ext": "jpg",
        "width": 1920,
        "height": 1080,
        "size": 245760,
        "url": "https://example.com/photo.jpg",
        "tags": ["nature", "sunset"],
        "paths": ["posters/2024/sunset-photo.jpg"],
        "folders": ["posters/2024"],
        "star": 4,
        "annotation": "Beautiful sunset",
        "modification_time": 1700000000000
      }
    ],
    "total": 1250,
    "total_size": 314572800,
    "offset": 0,
    "limit": 50
  }
}
```

`total` / `total_size` 为过滤后未分页的全量计数与字节数合计（前端检查器「分区状态」用）。

**排序稳定性**：主键同值（如相同 `modification_time`）时按 `id` 字典序打破平局，保证相同查询的次序逐位确定——前端「骨架 + 分页窗口」模型依赖这一点对齐。

### duplicates

`POST /api/v1/item/duplicates`（admin 限定）

按内容 hash 分组同一 item 的多个可见库内位置，供「设置 → 存储 → 重复图片」使用。只返回分组与位置信息，不执行删除。

#### 请求

| 参数 | 类型 | 必填 | 说明 |
| ---- | ---- | ---- | ---- |
| offset | number | 否 | 组偏移，默认 0 |
| limit | number | 否 | 每组页大小，默认 50、最大 100 |

#### 响应

```json
{
  "status": "success",
  "data": {
    "groups": [
      {
        "id": "9b1f2c...",
        "entries": [
          { "item": { "id": "9b1f2c...", "path": "posters/a.png", "width": 1920, "height": 1080, "size": 245760 } },
          { "item": { "id": "9b1f2c...", "path": "posters/a-export.png", "width": 1920, "height": 1080, "size": 180120 } }
        ]
      }
    ],
    "total": 1,
    "offset": 0,
    "limit": 50
  }
}
```

- `total` 为分页前总组数，分页顺序稳定（组大小降序、组 id 升序）。
- 只包含当前用户可见、非回收站位置数大于 1 的 item，组内各位置完整展开。
- 锁过滤与其他查询一致；被锁定内容不会进入响应。
- 前端逐项显示文件大小、像素和路径，按 `id + path` 选择并调用 `item/delete` 移入回收站，不进行整 item 删除。

### skeleton

`POST /api/v1/item/skeleton`

筛选和排序与 `item/list` **逐位一致**，忽略 `offset` 和 `limit`，一次返回整个视图所需的布局字段。桌面网格在视口附近按缺失的内容 ID 调用 `item/list`，保留当前筛选条件，使用 `order_by: "ids"`、`offset: 0`，并按 ID 和位置匹配详情。这样滚动无需重复排序全库。

传入 `include_filter_counts: true` 时，骨架查询在同一轮过滤中按可见位置统计可选数量。同一素材的多个位置分别计数，锁定或被排除的位置不计入。默认省略 `filter_counts`，`item/list` 忽略该选项。

- `filter_counts.stars` 包含从 0 到 5 星的六个数量，0 表示未评分。统计时仅忽略 `star` 条件。
- `filter_counts.extensions` 以不带点的小写扩展名为键，跳过无扩展名的位置。统计时仅忽略 `ext` 条件。

例如筛选 5 星 JPG 时，评分菜单显示每档评分的 JPG 数量，格式菜单显示每种格式的 5 星数量。列表与 `total_size` 仍同时满足全部条件。

#### 响应

```json
{
  "status": "success",
  "data": {
    "items": [
      { "id": "9b1f2c...", "path": "posters/a.jpg", "width": 1920, "height": 1080, "star": 4, "size": 1048576 }
    ],
    "total_size": 314572800
  }
}
```

混合搜索可传 `include_search_text: true`，让每条可见记录额外返回以换行分隔的标签、分类和备注 `search_text`。默认不返回，内容为空时省略。路径仍使用当前可见位置的 `path`，锁定与范围过滤保持不变。

条目数（`items` 长度）即全量计数；`star` 供网格 ★ 角标在未加载详情时显示；`size` 为该位置字节数，供选择集大小聚合（选择集可远超视口窗口，详情缓存承担不起全量聚合）。

### detail

`GET /api/v1/item/detail?id=<hash>&path=<位置路径>`

返回单个 Item 对象。`path` 可选，用于同内容多位置时返回指定位置的详情，缺省取主位置。`id` 不存在或指定 `path` 不属于该内容时返回 `ITEM_NOT_FOUND`。锁可见性按最终返回位置的请求级解锁票据判定。`item/list`、`item/detail` 和 `item/replace` 返回的 `paths` 与 `folders` 只包含当前请求可见的位置。

### count

`GET /api/v1/item/count`

按内容哈希去重，统计至少有一个可见库内位置的素材。回收站位置不计入。

#### 响应

```json
{ "status": "success", "data": 12500 }
```

### add

`POST /api/v1/item/add`

仅允许本机环回端口的管理员用 JSON 提交本机文件绝对路径。首次复制时保留源文件的修改时间。局域网 Web 和 Peer 对该接口返回 `403 READ_ONLY`，请使用 `item/upload` 传输内容。

`item/add` 和 `item/upload` 共用入库逻辑。目标路径非法或含隐藏目录时返回 `INVALID_PARAM`，命中 `ignore` 或扩展名白名单排除规则时返回 `UNSUPPORTED_FORMAT`。浏览器扩展提交的无原始文件名 Blob 无需解锁即可按内容哈希命名写入锁定目录；自定义文件名仍需解锁，避免利用返回路径探测锁内文件名。相同内容已经存在（含回收站独存）且当前不可见时返回 `403 LOCKED`，导入后与并发结果汇合还会再次检查，避免通过响应读取锁内元数据。

#### 请求

| 参数        | 类型     | 必填   | 说明                                   |
| ----------- | -------- | ------ | -------------------------------------- |
| path        | string   | 是     | 本机普通文件的绝对路径，需带扩展名 |
| name        | string   | 否     | 文件名（不含扩展名），缺省取来源文件名 |
| folder_path | string   | 否     | 目标文件夹路径，缺省为库根目录         |
| tags        | string[] | 否     | 标签                                   |
| categories  | string[] | 否     | 分类（扁平名称）   |
| annotation  | string   | 否     | 备注                                   |
| website     | string   | 否     | 来源网页（Eagle `website` 同义），记录为 Item.url |
| skip_existing | boolean | 否     | 内容已存在于库内（不含回收站）时跳过：不写文件、不追加路径，响应 `skipped: true`（默认 false，即始终写入） |

#### 重名与重复

- **目标路径已存在且内容相同**（同一张图又收了一次）：不重复写文件，把该文件的修改时间刷成当前时间（按 `modification_time` 排序即浮到最新），返回该 item，`already_existed: true`
- **目标路径已存在但内容不同**（同名文件被别的图占了）：自动加序号另存为 `name 2.ext`、`name 3.ext`…，不再返回 `FILE_EXISTS`（序号到 9999 仍占满才报错）
- **`skip_existing: true` 且内容已在库内**：直接跳过，既不写文件也不刷新时间

#### 响应

Item 对象，并附带 `already_existed` / `skipped` 标志：

- 内容不存在：写入文件并索引，返回新 item，`already_existed: false`
- 内容已存在（同哈希）且未 skip：仍将文件复制到 `folder_path` 目标位置，已有 item 的 `paths` 追加新路径，返回该 item，`already_existed: true`——客户端可据此提示「内容已存在，已关联到现有条目」
- 内容已在库内且 `skip_existing: true`：不写入，`skipped: true`（前端导入的重复策略弹窗用）；内容仅存在于回收站时不视为重复，正常导入（删掉的内容应可重新导入）

```json
{
  "status": "success",
  "data": {
    "item": {
      "id": "9b1f2c...",
      "paths": ["icons/cat.jpg", "posters/2024/cat.jpg"]
    },
    "already_existed": true,
    "skipped": false
  }
}
```

### upload

`POST /api/v1/item/upload`

Web、连接远程库的桌面端、iOS 分享扩展以及插件使用该接口。支持本机管理员和局域网 AccessKey。重名、去重与 `item/add` 相同，文件时间取入库时刻。

表单仅接受一个非空 `file`。带扩展名的文件按末段文件名的扩展名入库，支持库允许的非图片素材。无扩展名的文件必须是可识别的图像（含 GIF）或含视频轨和媒体数据的 MP4，纯音频和只有初始化信息的 MP4 会被拒绝。服务端从内容推断扩展名，默认用 BLAKE3 哈希命名。插件重复收藏同一份素材时可命中同一路径。

#### 请求（multipart/form-data）

| 字段        | 类型   | 必填 | 说明                                   |
| ----------- | ------ | ---- | -------------------------------------- |
| file        | binary | 是   | 原始文件字节，需提供 multipart 文件名 |
| folder_path | text   | 否   | 目标文件夹路径，缺省为库根目录         |
| name        | text   | 否   | 覆盖默认文件名（不含扩展名） |
| skip_existing | text | 否   | 传 `"true"` 时内容已在库内则跳过（同 item/add） |
| website     | text   | 否   | 来源网页，记录为 `Item.url` |
| annotation  | text   | 否   | 备注 |
| tags        | text   | 否   | 标签：同一字段名重复出现多次（multipart 无数组类型） |
| categories  | text   | 否   | 分类：同上；名称归一化去重（与 `item/add` 同语义） |

#### 响应

与 `item/add` 相同，返回 `item`、`already_existed` 和 `skipped`。`item/upload` 不限制上传文件的大小。`item/replace` 用于替换编辑后的图片，请求体（含边界和元数据）上限为 256 MiB，超限返回 `413 INVALID_PARAM`。每个请求最多 1000 个表单部分，文本字段值合计不超过 1 MiB。仅 `tags` 与 `categories` 可重复，其他字段重复或出现未知字段返回 `400 INVALID_PARAM`。

### update

`POST /api/v1/item/update`

更新元数据（写入 `.hawk/metadata/`）。`name`、`folder_path` 会同步操作真实文件。

#### 请求

| 参数        | 类型     | 必填 | 说明                                               |
| ----------- | -------- | ---- | -------------------------------------------------- |
| id          | string   | 是   | item id                                            |
| path        | string   | 否   | 指定操作的文件位置，缺省为首个可见库内位置 |
| name        | string   | 否   | 重命名文件（同步修改真实文件名）                   |
| tags        | string[] | 否   | 标签（整体替换）                                   |
| categories  | string[] | 否   | 分类（整体替换，自动登记注册表）               |
| add_categories | string[] | 否 | 追加分类并去重，与 `categories` 互斥 |
| add_tags | string[] | 否 | 追加标签并去重，与 `tags` 互斥 |
| append_annotation | string | 否 | 另起一行追加备注，与 `annotation` 互斥 |
| folder_path | string   | 否   | 移动到新文件夹（移动真实文件）                     |
| star        | number   | 否   | 评分 0–5                                           |
| annotation  | string   | 否   | 备注                                               |
| url         | string   | 否   | 来源网址                                           |

#### 响应

更新后的 Item 对象。指定未解锁的源位置，或所有库内源位置都不可见时返回 `403 LOCKED`。

`item/update`、`item/add` 和 `item/upload`（包括 `skip_existing`）返回素材时优先使用可见副本，路径列表不包含其他上锁位置。主动移入上锁目录或按哈希命名写入新内容后，如果没有可见副本，只回显本次写入位置。

追加操作在素材库写锁内读取最新值、合并并保存。空白备注和已有的相同完整段落不会重复追加。同一字段同时请求替换和追加会在文件操作前返回 `400 INVALID_PARAM`。

### batch_update

`POST /api/v1/item/batch_update`

对一批 item 应用同一组更新,一次请求完成(多选打标签/评分/移动等批量场景,避免逐条 `item/update` 的 N 次往返)。所有 id 串行经索引流水线应用,响应一次性返回。

批量元数据修改规则

- `add_tags` / `add_categories` 与单条更新一样合并去重，保留已有内容
- `remove_tags` / `remove_categories` 是**并集移除**（多选面板的共有特性摘除）
- `star` / `folder_path` 是**设置**(与 `item/update` 同语义)

#### 请求

| 参数          | 类型     | 必填 | 说明                                             |
| ------------- | -------- | ---- | ------------------------------------------------ |
| ids           | string[] | 是   | item id 列表，元数据按内容去重，移动允许同一 id 的不同位置 |
| paths         | (string 或 null)[] | 否 | 与 ids 等长的平行位置列表，按位置移动；省略或元素为 null 时取主位置 |
| add_tags      | string[] | 否   | 追加标签(并集,自动登记注册表)                  |
| add_categories | string[] | 否  | 追加分类(并集;名称校验同 `item/update`,自动登记注册表) |
| star          | number   | 否   | 评分 0–5(设置)                                 |
| remove_tags   | string[] | 否   | 移除标签(并集)                                |
| remove_categories | string[] | 否 | 移除分类(并集)                                |
| folder_path   | string   | 否   | 将指定位置移动到该文件夹；空字符串为库根目录 |

六个更新字段至少提供一个,否则返回 `INVALID_PARAM`。

#### 部分失败语义

批量操作不整体失败,逐项跳过:

- **内容不存在**的 id:跳过该项(元数据与移动都不应用),记入 `missing_ids`
- **移动冲突**（目标位置已有同名文件）：跳过该项的移动，按文件名记入 `conflicts`（不计入 `missing_ids`）；`add_tags` / `add_categories` / `star` 照常应用
- **回收站中的 item**(无库内位置):移动不适用,跳过;元数据照常应用
- **空操作**（如追加的标签已存在，元数据无变化）：跳过落盘与事件，不计入 `updated`
- 仅移动时 `updated` 统计成功移动的位置数；含元数据变更时按实际更新的内容数统计。

#### 响应

```json
{
  "status": "success",
  "data": { "updated": 498, "missing_ids": ["def..."], "conflicts": ["a.png"] }
}
```

`updated` 为实际变更元数据的 id 数（空操作不计）;`missing_ids` 为内容不存在或其他移动失败的 id(去重)。`conflicts` 为同名冲突而跳过的文件名，客户端据此显示具体文件名与冲突原因，不再笼统提示「未处理」。

事件推送合并为分块的 `items.updated`（每块最多 1000 个 item），不再逐条发 `item.updated`——大批量（数万项）时逐条事件会形成风暴打挂客户端。

### delete

`POST /api/v1/item/delete`

文件移入 `.hawk/trash/`，保留目录结构与元数据。指定 `path` 只回收该位置，省略时回收全部可见库内位置。指定位置已上锁或全部库内位置均不可见时返回 `403 LOCKED`。

#### 请求

| 参数 | 类型   | 必填 | 说明                                         |
| ---- | ------ | ---- | -------------------------------------------- |
| id   | string | 是   | item id                                      |
| path | string | 否   | 指定文件位置，缺省为全部可见库内位置 |

#### 响应

```json
{ "status": "success" }
```

### restore

`POST /api/v1/item/restore`

文件移回原路径。省略 `path` 恢复全部可见回收站位置。按真实回收站路径判锁，指定位置已上锁或全部回收站位置均不可见时返回 `403 LOCKED`。原路径已被占用的位置留在回收站，全部冲突才返回 `FILE_EXISTS`。

#### 请求

| 参数 | 类型   | 必填 | 说明                                         |
| ---- | ------ | ---- | -------------------------------------------- |
| id   | string | 是   | item id                                      |
| path | string | 否   | 指定文件位置，缺省为全部可见回收站位置 |

#### 响应

```json
{ "status": "success" }
```

### thumbnail

`GET /api/v1/item/thumbnail?id=<hash>&size=512`

| 参数 | 类型 | 必填 | 说明 |
| ---- | ---- | ---- | ---- |
| id | string | 是 | item 内容哈希 |
| size | number | 否 | `512`（网格）或 `1024`（检查器/预览），缺省 `1024`；其他值返回 400 |

图片缩略图和视频海报共用 512/1024 两档 WebP 缓存，按比例缩小，不放大。视频海报按显示方向生成，素材宽高记录原视频的显示尺寸。仅缺少 512 档时可从 1024 档预览补图。详见[派生数据与维护](storage.md#派生数据与维护)。

- **命中请求尺寸** → 200，返回对应 `image/webp`，带 `Cache-Control: private, max-age=31536000, immutable` 和 `Vary: Authorization, Cookie, X-Hawk-Unlock`
- **支持的素材未命中** → 进入前台高优先级队列生成全部缺失档并返回 404；已排队的后台任务会被提升，完成后经 `item.updated` 通知客户端重建 `<img>` 重试
- **不支持的类型** → 模型、文档、其他文件及当前不可解码扩展稳定返回 404，不入队、不发布更新事件；视频探测失败也避免无意义重试
- **错误不缓存**：403、404 等错误响应带 `Cache-Control: no-store`，避免缩略图生成完成后仍读到旧失败响应
- **不回源原图**：缩略图端点只返回 WebP，避免低带宽下按卡片下载整份原图，也避免 immutable 缓存永久钉住原图回退响应

### file

`GET /api/v1/item/file?id=<hash>&path=<位置>`

返回原始素材文件二进制。`path` 可选，缺省为主位置；指定时必须属于该内容。文件选择和锁判定使用同一位置，无法识别 MIME 时为 `application/octet-stream`，常见视频使用固定映射，避免操作系统差异。文件已缺失或位置不存在时返回 404。

- 支持 HEAD 和 Range：完整响应为 200，合法分段为 206，非法范围为 416；响应含 `Accept-Ranges: bytes`，分段含 `Content-Range`。
- 成功响应与缩略图同理带私有 `Cache-Control: immutable` 和 `Vary: Authorization, Cookie, X-Hawk-Unlock`，长期缓存只在当前客户端及对应凭证变体内复用；403、404、416 等错误响应带 `Cache-Control: no-store`。
- Bearer、Web Session Cookie 和下文的 playback 会话均可授权；锁票据使用 `?unlock=`。长期 AccessKey 不允许放在 URL 中。

### playback

`POST /api/v1/item/playback`

为系统播放器创建短期、单素材、单位置的播放会话。请求和文件位置锁均使用正常 Read 鉴权；响应 `url` 是相对 `/api/v1/` 的 `item/file?...` 地址，包含高熵 `playback` 票据和必要的 `unlock` 参数。`expires_at` 为 Unix 毫秒，后续每个 Range 请求都会复查授权并滑动续期。

```json
{
  "status": "success",
  "data": {
    "url": "item/file?id=9b1f2c...&path=videos%2Fa.mp4&playback=opaque...",
    "expires_at": 1780000000000
  }
}
```

播放 URL 仅允许对应 `item/file` 的 GET / HEAD / Range，不授权其他 API。会话绑定素材库、内容 ID、位置、原授权主体和监听通道；撤销 AccessKey 后下一次请求失效。客户端解析时必须校验同源和精确路径，不把长期 AccessKey 放进 URL。

`DELETE /api/v1/item/playback/{ticket}` 释放当前主体拥有的会话；不存在、过期或不属于当前主体时返回 404 `PLAYBACK_NOT_FOUND`。成功响应为 `{ "status": "success" }`。

### refresh_thumbnail

`POST /api/v1/item/refresh_thumbnail`

手动强制重建缩略图：对指定 item 的全部尺寸强制重新生成（不走「已存在跳过」）。派发后台任务异步执行，立即返回；完成后经 `item.updated` 事件通知前端重建 `<img>`。任务同时补全缺失宽高与调色板（与 `library/refresh_cache` 的修复逻辑一致，区别在于强制重建已有文件）。

#### 请求

| 参数 | 类型   | 必填 | 说明    |
| ---- | ------ | ---- | ------- |
| id   | string | 是   | item id |

#### 响应

```json
{ "status": "success" }
```

### replace

`POST /api/v1/item/replace`

替换已有素材的文件内容。面向**客户端编辑**场景（旋转、裁切等）：编辑计算（解码/变换/重编码）在客户端完成，本端点只做存储层的校验、哈希与写盘。

内容哈希几乎必然变化 → **id 漂移**：素材参数（标签/评分/备注/分类/来源）按路径继承迁移，事件（`item.removed` 旧 id + `item.added` 新 id）与缩略图/调色板重建由索引流水线闭环（见「Item 对象」的 id 漂移说明）。响应即新 Item 对象（新 id），客户端应切换到新 id 继续引用。

#### 请求（multipart/form-data）

| 参数       | 类型   | 必填 | 说明                                                       |
| ---------- | ------ | ---- | ---------------------------------------------------------- |
| id         | string | 是   | item id                                                    |
| path       | string | 否   | 指定操作的文件位置（同内容多路径时），缺省为主路径         |
| file       | binary | 是   | 单个非空文件，直接提交编辑结果的原始字节，忽略上传文件名 |

约束：

- 目标位置必须在库内且已解锁。锁定时返回 `403 LOCKED`。回收站中的 item 先恢复再替换，否则 `INVALID_PARAM`
- 内容必须是可识别的图像，且**格式与文件扩展名一致**（如 `.png` 文件只接受 PNG 内容），否则 `UNSUPPORTED_FORMAT`
- 内容哈希与当前 id 相同时为幂等 no-op，直接返回当前 Item，不触发漂移
- 先写同目录临时文件，写入成功后再替换，**保留原文件的修改时间**：旋转等修正性编辑不改变素材的时序位置（`modification_time` 排序不受编辑影响）

#### 响应

响应中的 Item 对应实际替换的文件位置。即使内容未变，或编辑结果与库内另一份素材相同，返回的路径、文件名和修改时间仍属于本次指定的目标文件。

## category

分类是虚拟分类维度：**扁平名字**（无层级），一个 item 可同时挂多个分类。注册表（`.hawk/categories.toml`）支持空分类预创建；item 赋值时自动登记。见 [category.md](category.md)。

| 方法 | 端点 | 说明 |
| ---- | ---- | ---- |
| GET  | `/api/v1/category/list` | `[{ name, count }]`（注册表 ∪ 全部 item 赋值并集），count 为可见库内位置数，不含回收站 |
| POST | `/api/v1/category/create` | `{ "name": "海报" }`；已存在返回 `CATEGORY_EXISTS` |
| POST | `/api/v1/category/update` | `{ "name", "new_name" }` 重命名；目标已存在时合并 |
| POST | `/api/v1/category/delete` | `{ "name" }`，全部 item 的相关赋值清除 |

分类和标签列表均返回 `{ name, count }` 数组。名称取注册表与素材赋值的并集，可能包含计数为零的名称。重命名、合并的任一端或删除目标尚未解锁时，返回 `403 LOCKED`。

## tag

标签注册表（`.hawk/tags.toml`）支持空标签预创建；item 赋值时自动登记。

| 方法 | 端点 | 说明 |
| ---- | ---- | ---- |
| GET  | `/api/v1/tag/list` | `[{ "name", "count" }]`，count 为可见库内位置数，不含回收站 |
| POST | `/api/v1/tag/create` | `{ "name" }` |
| POST | `/api/v1/tag/update` | `{ "name", "new_name" }`，重命名，全部 item 跟随；目标已存在时合并 |
| POST | `/api/v1/tag/delete` | `{ "name" }`，全部 item 的该标签清除 |

## view

视图偏好（`.hawk/view.toml`，参与同步）：记住文件夹/分类/标签视图各自的排序方式。
条目为扁平 map，scope 键三种形态：

- `folder:<库内路径>`（路径 `""` 为库根）——**继承由客户端解析**：沿父链向上查找，子文件夹自己的设置优先于父级
- `category:<名称>` / `tag:<名称>`——无层级，无条目时回落全局默认（修改时间↓）

服务端只存取原始条目，不理解继承语义。文件夹移动/重命名时 `folder:` 键自动跟随，删除时自动清除。排序值与 `item/list` 的普通字段相同，临时的 `ids` 排序不写入偏好。

| 方法 | 端点 | 说明 |
| ---- | ---- | ---- |
| GET | `/api/v1/view/preferences` | 省略未解锁文件夹的后代路径。`{ "folder:photos": { "order_by", "order" }, ... }` |
| PUT | `/api/v1/view/preference` | `{ "scope", "order_by", "order" }`，覆盖写；非法 scope/排序值返回 `INVALID_PARAM` |
| DELETE | `/api/v1/view/preference?scope=<scope>` | 删除条目，回到继承/默认 |

## global_filter

全局列表隐藏项（`.hawk/global_filter.toml`，参与同步）：被标记的文件夹/分类/标签，其下素材由客户端在「全部素材/根目录/未分类/未标签」等全局视图查询时附带 `exclude_*` 参数排除（OR 语义：命中任一隐藏维度即剔除）；维度自身视图与回收站不排除。文件夹条目为库内相对路径，子树整体隐藏。桌面和 Web 的关键词查询、AI、插件和 MCP 搜索不附带这些浏览排除项。隐藏项仍可被搜索，密码锁定继续由服务端独立校验。

级联跟随与排序偏好同款：文件夹移动/重命名（含移入回收站，恢复时回归）自动迁移，删除/清空回收站自动清除；分类/标签重命名跟随（目标已隐藏时合并）、删除清除。变更广播 `global_filter.changed`（含外部同步写入的重载），按连接票据省略未解锁目录的后代路径。

| 方法 | 端点 | 说明 |
| ---- | ---- | ---- |
| GET | `/api/v1/global_filter/list` | 省略未解锁文件夹的后代路径。`{ "folders": [...], "categories": [...], "tags": [...] }` |
| PUT | `/api/v1/global_filter` | `{ "kind": "folder" \| "category" \| "tag", "name", "hidden" }`，幂等；路径/名称非法返回 `INVALID_PARAM` |

## lock

文件夹/分类/标签锁（`.hawk/locks.toml`，参与同步）：被锁维度的内容需要密码解锁后才可见，由**服务端强制**（与 global_filter 的客户端约定式排除不同）：

- 主动筛选（`item/list`、`item/skeleton` 的 `folders`/`categories`/`tags` 参数）命中未解锁的锁 → `403 LOCKED`
- 全局视图：未解锁锁覆盖的条目由服务端直接排除（同查询同排序，skeleton 与 list 一致）
- 内容直连（`item/thumbnail`、`item/file`、`item/detail`、`item/aggregate`）命中未解锁的锁 → `403 LOCKED`（防止拿到 hash 直接拼 URL 绕过）

判定语义（OR 剔除）：条目命中任一未解锁的锁即不可见；同内容多路径时，存在任一「无锁或已解锁」位置即位置维度放行，分类/标签锁与位置无关（item 属性）。锁定文件夹移入回收站后保持锁定（条目随路径迁移）。**锁不是加密**：文件系统层面无保护，仅防止「通过 hawk 查看」；密码哈希（Argon2id）参与同步，拿到 `.hawk/` 的人可离线爆破（慢哈希缓解）。

**全局密码与解锁票据**：所有文件夹、分类和标签共用一套密码。首次设锁确定密码；新增锁的 `password` 必须是当前全局密码；修改任意已锁条目的密码时，`old_password` 为当前密码、`password` 为新的全局密码，成功后全部锁一起改密。旧库若存在不同密码，首次成功解锁会以该次使用的密码统一全部锁。`lock/unlock` 发放随机全局票据（daemon 内存态，重启失效），一张票据解锁全部锁，由各客户端独立持有——解锁状态不随分享的链接扩散。后续请求经 `X-Hawk-Unlock: <ticket>` 请求头附带；`<img>` 直链与 SSE 无法设头，改用查询参数 `?unlock=<ticket>`（仅用于解锁，不代替登录凭证）。**不要把带 unlock 参数的图片 URL 分享给他人**（等同分享全部锁定内容的解锁能力）。前端执行「重新锁定」时丢弃当前窗口的票据。设锁、改密和锁结构变化会作废旧票据。

级联跟随与 global_filter 同款：文件夹移动/重命名（含移入回收站，恢复时回归）自动迁移，删除/清空回收站自动清除；分类/标签重命名跟随（目标已锁时合并，保留目标锁条目）、删除清除。变更广播 `locks.changed`（含外部同步写入的重载）。验证失败全局节流：连续 5 次失败冷却 60s（`429 THROTTLED`）。

| 方法 | 端点 | 说明 |
| ---- | ---- | ---- |
| GET | `/api/v1/lock/list` | `{ "folders": [...], "categories": [...], "tags": [...], "unlocked": false }`。仅有效的请求票据使 `unlocked` 为真，未解锁时省略父锁内的子锁路径 |
| POST | `/api/v1/lock/set` | `{ "dimension": "folder" \| "category" \| "tag", "name", "password", "old_password"? }`；新增锁需当前全局密码，已锁条目改密必须带正确 `old_password`（否则 `403 OLD_PASSWORD_REQUIRED`）。admin 限定 |
| POST | `/api/v1/lock/remove` | `{ "dimension", "name", "password" }`，解除锁需密码。admin 限定 |
| POST | `/api/v1/lock/unlock` | `{ "dimension", "name", "password" }` → `{ "unlock_token": "..." }`；任何有效 token（含局域网 AccessKey）可解锁；一张票据解锁全部锁。锁不存在 `404 LOCK_NOT_FOUND`、密码错误 `401` |

## trash

回收站内容通过 `item/list`（`in_trash: true`）查询。

| 方法 | 端点                  | 说明       |
| ---- | --------------------- | ---------- |
| POST | `/api/v1/trash/clear` | 清空回收站 |

### clear

`POST /api/v1/trash/clear`

彻底删除回收站中的全部文件，并清理对应的元数据与缩略图。不可恢复。若有未解锁的素材或受保护的目录（包括空目录），返回 `403 LOCKED`，整批取消。

#### 响应

```json
{ "status": "success" }
```

## events

`GET /api/v1/events`

Server-Sent Events 订阅素材库变更，前端据此增量刷新界面。浏览器使用会话 Cookie，桌面与原生客户端使用 Bearer。

### 事件一览

| 事件              | data | 说明 |
| ----------------- | ---- | ---- |
| `item.added`      | Item 对象 | 新文件入库（单条路径：监听/API 增量） |
| `items.added`     | `{ "ids": ["..."] }` | 扫描导入的批量合并事件（300ms 窗口/2000 条上限合成一条）；客户端按「有新增」信号重载列表即可 |
| `item.updated`    | Item 对象 | 元数据、文件位置或调色板变更(缩略图生成完成也补发一次,前端据此重建 404 占位) |
| `item.invalidated` | `{ "id": "..." }` | 完整更新/恢复负载不能向当前连接公开时的降级信号；客户端使该素材详情缓存失效并重查当前列表 |
| `items.updated`   | `{ "items": [Item...], "invalidated_ids"?: [...] }` | `item.updated` 的批量变体（调色板批量回写、`batch_update`、分类/标签重命名与删除的级联迁移），攒满 1000 条发一帧，客户端逐个就地替换缓存 |
| `item.trashed`    | `{ "id": "..." }` | 最后一个库内位置移入回收站 |
| `item.restored`   | Item 对象 | 首个回收站位置回归库内 |
| `item.removed`    | `{ "id": "..." }` | 彻底删除(无剩余位置) |
| `folder.changed`  | `{ "reason": "external" }` | 目录结构可能变化,客户端应重拉 `folder/list`;reason 恒为 `external`,客户端必须忽略取值(结构为将来预留) |
| `library.updated` | LibraryInfo 对象 | 库显示名变更（`PATCH library/info`）；负载为完整库信息，客户端就地替换 |
| `global_filter.changed` | `{ "folders": [...], "categories": [...], "tags": [...] }` | 全局列表隐藏集变更（标记/取消、级联跟随、外部同步重载）；负载按连接票据过滤目录后代，客户端就地替换并重查列表 |
| `locks.changed` | `{ "folders": [...], "categories": [...], "tags": [...] }` | 锁集变更（设锁/解除/改密、级联跟随、外部同步重载）；负载仅含公开入口名称，省略嵌套锁和 `unlocked`。客户端丢弃旧票据并重查，重连时通过 `lock/list` 校验当前票据 |
| `lan.access.changed` | `{ "changed": true }` | 局域网访问密钥创建/删除 |
| `stream.reset` | `{ "reason": "queue_full" }` | 背压丢弃可重建事件后的恢复信号；保留事件排空后关闭流，客户端重连并全量对齐 |
| `task.progress`   | `{ "task": "thumbnail", "pending": 236, "active": 4, "active_resources": [...] }` | 后台任务积压变化(缩略图/调色板队列与索引管道;按任务以 500ms leading+trailing 合并,最后一次状态与清零帧必定补发) |

`item.added`、`item.updated`、`item.restored` 和 `items.updated` 的完整 Item 负载按每条 SSE 连接携带的解锁票据过滤；批量更新只在 `items` 中保留可见项。不能公开完整详情的项（包括混合公开和锁内位置的副本）以 `invalidated_ids` 列出，即使整批不可见也能撤回旧卡片。`item.updated` / `item.restored` 不可公开时降级为仅含 id 的 `item.invalidated`，让其他客户端也能清除移入锁内的旧位置；锁内新增不产生失效信号。仅含 id 的结构信号不携带路径或元数据。事件名与负载即持久契约；后端以常量集中定义（`internal/library/events.go`），客户端不许凭代码反推。

### 负载契约

**Item 对象**:与 `item/list` 响应中的 Item 结构完全相同(见「Item 对象」节)。`item.updated` / `item.added` / `item.restored` / `items.updated` 带完整对象,客户端可就地替换缓存;`trashView` 由服务端按「是否只剩回收站位置」投影(回收站视图的 `paths` 为原库内路径)。

**id 负载**(`item.trashed` / `item.removed` / `item.invalidated`):

```json
{ "id": "9b1f2c..." }
```

**folder.changed 负载**:

```json
{ "reason": "external" }
```

触发来源:本端文件夹增删改移(API)、外部进程目录操作(文件监听)、周期对账扫描兜底。文件夹树无增量语义(前端经 `folder/list` 拉全量树;服务端按目录结构缓存建树、计数实时合并,缓存失效与本事件同线),事件只表达「需要重拉」。

**task.progress 负载**:

```json
{
  "task": "thumbnail",
  "pending": 236,
  "active": 4,
  "active_resources": [
    { "id": "9b1f2c...", "name": "photo.png", "path": "旅行/photo.png" }
  ]
}
```

`task` 为 `thumbnail`（缩略图与元数据队列）或 `index`（文件扫描）。`pending` 和 `active` 与 `app/status` 的对应任务一致。`active_resources` 包含正在处理的素材 ID、文件名与库内相对路径，按每条 SSE 连接或 `app/status` 请求的解锁票据过滤，其长度可以小于全局 `active`。`task=index` 时该字段为空数组。

```json
{ "task": "index", "pending": 0, "active": 1, "active_resources": [], "phase": "hash", "processed": 1800, "total": 4200 }
```

`phase` 为 `scan`（遍历，总量未知）或 `hash`（计算文件哈希）。结束帧省略阶段和进度，计数归零。SSE 首次连接与断线、票据重连后，客户端通过 `GET /api/v1/app/status` 对齐计数与当前资源。若等待期间有更新的 SSE 帧到达，仅丢弃该任务的旧快照。

### 时序与可靠性语义

- **序列号**：每帧包含 `id: <uint64>`，在 daemon 进程内全局单调递增，重启后从 1 重新开始。权限过滤、同键状态合并和背压丢弃都可能造成可见序号间隔；客户端不得把每个间隔都解释为特定素材丢失。
- **节流与合并**：`task.progress` 先按任务以 500ms leading+trailing 合并；每个订阅的待发送队列再按任务键保留最新帧。`item.updated` / `item.restored` 按素材 ID 合并，`folder.changed`、`library.updated`、`global_filter.changed` 按事件名合并。合并只在连续的同类事件内进行，保留原位置和序列号，不跨越删除、恢复、锁定或其他类型的事件。
- **有界背压**：每个订阅最多保留 256 条待发送事件，另有一条正在写入网络的事件。队列满时丢弃可重建的素材、目录和状态事件，记录 `sse_dropped`，并追加 `stream.reset`；已接受的控制事件与恢复信号排空后关闭该流。
- **控制事件边界**：`locks.changed`、`lan.access.changed` 和未登记的新事件不参与可重建丢弃。若队列已被控制事件填满，订阅立即进入排空关闭，后续事件不再入队；这种情况可以没有 `stream.reset`，EOF 同样触发全量恢复。网络中断或客户端主动取消无法保证已接受事件实际送达，仍以重连后的全量状态为准。
- **恢复**：`stream.reset` 或 EOF 后，客户端必须以 `item/skeleton` + `folder/list` 及当前访问、锁、隐藏集和任务状态全量对齐。服务端不根据 `Last-Event-ID` 重放历史事件；该请求头只用于浏览器原生重连协商，不能替代全量对齐。
- **初始索引期间**：就绪网关拦截期内不推事件（订阅端点同样 503），主界面加载完成后订阅即可。
- **顺序**：同一 item 的事件按流水线处理顺序发出；不同 item 之间无全局顺序保证。状态合并只替换尚未发送的同键快照。
- **重连**：EventSource 断线自动重连，`onopen` 再次触发即对齐时机（参考前端 `events.ts` 的 `onReconnect` 约定）。
