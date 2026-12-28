# 权限与凭证

hawk 是纯局域网产品：所有访问都从局域网明文 HTTP 进入 daemon，权限由目标 daemon 统一执法。
没有 hawk-server、租户、设备签名、iroh 隧道或 TLS 证书。

## 信任边界

| 入口 | 凭证 | 角色上限 | 用途 |
| ---- | ---- | -------- | ---- |
| 本地环回（hawk-app / hawk-win / CLI） | `HAWK_ADMIN_TOKEN` | admin | 本机桌面 UI、管理设置 |
| 桌面端环回（浏览器插件） | 短期插件 token + 当前库标识 | 仅目录查询、根目录建文件夹和图片与 MP4 视频上传 | 桌面端持有真实凭证并请求目标 daemon |
| 局域网 Web 端口 | AccessKey 换 HttpOnly Session Cookie，或直接 Bearer | editor | 手机/平板浏览器 |
| 局域网 Peer 端口 | Bearer AccessKey | editor | hawk-app / hawk-win / iOS / Android |

`admin` 不能通过任何局域网凭证获得；局域网最高为 editor（可读、导入、编辑、删除，不能修改 daemon 配置或密钥）。
局域网 AccessKey 不再区分只读/读写：所有密钥统一为 editor，配对审批只决定允许或拒绝。

## 路由与认证

- `internal/api/routes.go` 对每个方法和路径模板显式指定访问能力。`HEAD` 与 `GET` 共用策略，`GET /api/v1/library/info` 对编辑者开放，`PATCH` 仅限本机管理员。未知 API 和错误方法分别返回 404 和 405。
- `/health`、`/openapi/v1.json` 公开。Web 登录只在 Web 端口注册。连接信息、创建配对请求和轮询结果只在 Peer 端口公开。列表与审批需要本机管理员。
- 受保护的接口只接受 Bearer 或 Web 会话 Cookie。只要请求显式提供 `Authorization`，就必须通过 Bearer 校验。无效或重复的认证头返回 401，URL 中的 `token` 不参与鉴权。

## 角色与能力

| Capability | 语义 |
| ---------- | ---- |
| Read | 浏览、查询、事件、文件、缩略图 |
| Import | 上传文件内容（`item/upload`）、创建导入目标目录 |
| Edit | 修改、替换、删除、恢复、组织素材 |
| Manage | 修改 daemon 服务与访问控制配置、按本机文件路径导入（`item/add`） |

| 角色 | 能力 |
| ---- | ---- |
| editor | Read + Import + Edit（所有局域网 AccessKey） |
| admin | 全部（仅本机环回） |

## AccessKey

- Web 和 Peer 共用目标 daemon 签发的 AccessKey。签发、查询、验证和撤销都限定在当前素材库（`library_id`）。建议每台设备使用独立密钥，方便单独撤销。
- 本机签发的密钥明文保存在应用身份目录的 `keys.json`（Unix 0600），便于再次展示二维码。daemon 在内存中计算 SHA-256 摘要并用于请求校验。设置列表只返回元数据，本机管理员在创建或按 ID 查看单把密钥时才收到明文。
- 连接其他设备所用的密钥由对方签发，保存在桌面端应用配置 `config.toml` 的 `lanPeers` 中。忘记远端连接会清除本机记录，撤销其访问本机的权限需要删除本机签发的对应密钥。
- 所有密钥统一可读写；没有只读密钥。可在「连接密钥」中删除，下一请求立即失效。
- 桌面配对由目标端用户现场确认。源端可同时签发反向密钥，一次审批双向连接。待审批列表不返回回连密钥。轮询获批结果时按密钥 ID 读取当前授权，撤销后或请求创建 90 秒后返回 `expired`。请求过期不会撤销已签发的密钥。
- 手机端通过二维码（`access_key` + `lan_endpoints`）或手动输入「地址 + 密钥」连接。

## Web Session

局域网 Web 用 `POST /api/v1/app/session` 以 AccessKey 换 Session：

```http
Set-Cookie: hawk_session=<opaque>; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000
```

- 无 `Secure`（局域网明文）。
- 浏览器只在登录时提交密钥。页面刷新、普通 API、图片及 SSE 均复用会话，访问密钥不写入 localStorage。
- 使用 Cookie 的非 GET/HEAD 请求须同时带 `X-Hawk-Client: web` 与同源 `Origin`，包括使用 POST 的查询接口。
- `DELETE /api/v1/app/session` 撤销当前会话并清除 Cookie。已建立的 SSE 在发送下一条事件前重新检查会话和设备密钥，失效即断开。会话存放在 daemon 内存，最长有效期 30 天。服务重启、会话到期或关联密钥被撤销后需要重新登录。

## 锁（文件夹/分类/标签）

锁不是传输加密，是 daemon 强制的可见性边界：

- 未解锁锁覆盖的条目在列表/骨架查询中被排除；内容直连（thumbnail/file/detail）返回 403 `LOCKED`。
- 浏览器扩展提交的无原始文件名 Blob 可以按内容哈希命名导入受锁目录，不要求先解锁；自定义文件名、导入已存在且当前不可见的内容（含回收站独存）、替换受锁位置的文件时，仍需在 `X-Hawk-Unlock` 中提交有效票据，避免响应泄露锁内路径或元数据。
- 全库文件夹、分类和标签共用一套密码，以 Argon2id PHC 存储。首次设锁确定密码，新增锁需验证当前密码，修改任意锁密码会同步修改全部锁。
- 任意锁解锁成功都会发放全局内存票据，一张票据解锁全部锁；请求经 `X-Hawk-Unlock` 或 `?unlock=` 附带。设锁、改密或锁结构变化会作废旧票据。
- 连续 5 次失败冷却 60 秒。
- 文件系统层面无保护；拿到 `.hawk/locks.toml` 可离线爆破（慢哈希缓解）。

## 原生播放会话

系统播放器不方便为每个 HEAD / Range 请求附加 Bearer 时，客户端先以正常 Read 权限调用 `POST /api/v1/item/playback`，取得只含一个素材位置的短期播放 URL。该 URL 使用独立 `playback` 票据，不接受长期 AccessKey 作为 URL 登录凭证。

- 会话绑定素材库、内容 ID、位置、原授权主体和监听通道，只允许对应 `item/file` 的 GET / HEAD / Range。
- 票据在 daemon 内存保存并滑动过期，每次请求重新检查原 AccessKey；撤销设备密钥后，既有播放会话在下一次请求失效。
- 位置锁仍在文件处理中单独检查；`unlock` 只表达解锁范围，不替代播放授权。
- 客户端关闭预览时调用 `DELETE /api/v1/item/playback/{ticket}` 主动释放；过期由服务端兜底清理。
- playback 不是 Web Session，不访问列表、编辑或其他 API，也不支持录像、转码任务或实时流。

## 不做的事

- 不做传输加密/TLS/证书指纹；需要跨网段时由用户自行用 Tailscale 等工具组网。
- 不做多租户、账号体系、角色继承、文件夹级分享。
- 本机同权限进程可直接读写素材目录，daemon 的 token 只防浏览器跨源请求，不防本机进程。
