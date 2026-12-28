# 局域网 hawk-app 互联

桌面版 hawk 在同一局域网内直接互看素材库：不经服务器、不做传输加密，目标 daemon 的 Peer 端口直接提供
`/api/v1/*`。配对凭证与授权由目标端签发和执法。

## 目标与非目标

**目标**

- 同一网段的两个 hawk-app 能发现彼此，用户在目标端确认配对请求后直接连接
- 连接后复用现有 HTTP 契约：浏览、搜索、预览、缩略图、SSE 与已授权的写操作
- 不要求用户配置服务器、账号或证书；离线局域网可用
- 配对凭证不进入发现广播；配对成功后双方均可读写，局域网内不存在只读连接

**非目标**

- 公网/跨 NAT 互联：用户可以自行用 Tailscale 等组网工具把设备放进同一虚拟局域网；Tailscale 节点可由发现流程自动枚举
- 共享库给不受信用户：配对请求确认是设备所有者现场授权，不是账号体系
- 其他三层覆盖网络的自动发现：没有广播域时只有 Tailscale 节点会被枚举；其余虚拟网络仍用已保存地址或手动地址

## 总体架构

```text
设备 A（目标库）                          设备 B（浏览方）
┌──────────────────────┐                 ┌──────────────────────┐
│ hawk-app             │                 │ hawk-app             │
│  hawk-daemon :27371  │                 │  hawk-daemon :27371  │
│  peer API  :27375    │◄── HTTP ────────│  连接描述符指向 A 的  │
│  UDP discovery :27374│   直接请求      │  peer 地址 + token    │
└──────────────────────┘                 └──────────────────────┘
             ▲ UDP probe / announce（仅展示信息，不含 token）
             └──────────────────────────────────────────────────
```

源端 app 只是在主进程把「当前连接」从本地库切成 `http://<A-IP>:27375`，前端沿用同一条
`api_base + token` 渲染管线。不需要第三进程、端口转发、会话代理、隧道或服务器。

## 发现协议

- 端口：UDP `27374`
- 广播地址：`255.255.255.255` 与各网卡广播地址
- Tailscale 等三层覆盖网络没有广播域，广播探测到不了对端。发现时同时读取本机 `tailscale status --json`，向同 tailnet 其他节点的 IPv4 地址逐个单播同一个 probe；`Self` 不参与，避免把自己列进结果。未安装 Tailscale、未运行或查询失败时只用广播
- 消息为 JSON，`hawk: 1`，`op` 为 `probe` 或 `announce`
- 目标 daemon 在 Peer 端口就绪时应答；不需要预先存在 peer key，网站访问开关也独立
- 公告字段：稳定 `peer_id`、设备名、库显示名、Peer 端口；**不含任何 token**
- 发现结果里的地址由应答来源 IP 与公告的实际 Peer 端口组成，不依赖默认端口
- daemon 可用时，源端 `GET /api/v1/app/lan/peers` 发起 probe；无本地库或 daemon 尚未 ready 时，Electron 主进程直接发起同一协议的 probe。两者都等待最多 900ms、按 id 去重，且复用同一 IPC 返回形状
- 广播被访客网络隔离时，源端 UI 提供手动地址兜底：输入目标地址后走自动配对审批，或输入预创建密钥直接连接。目标地址的端口可省略，省略时按 HTTP 的默认 Peer 端口 `27375` 补全；写了端口则使用写的端口

UDP 明文可被同网段伪造，因此不能作为授权依据；真正的授权凭证是目标端审批与 AccessKey。

## 配对流程

1. A 在「局域网互联」扫描到 B，点击「申请配对」。
2. A 有本地库时先在本机创建一把与 B 同名的反向设备密钥（可读写），然后把回连 profile 放进请求；无本地库时省略可选 `reverse`，使用单向配对：
   `POST /api/v1/app/lan/pair-requests`

   ```json
   {
     "client_name": "A",
     "reverse": {
       "peer_id": "...",
       "name": "A",
       "library_name": "A 的素材库",
       "urls": ["http://192.168.1.10:27375"],
       "peer_key": "<A 为 B 签发的 peer key>",
       "target_library_id": "..."
     }
   }
   ```

3. B 的主界面弹出全局配对请求，用户选择拒绝或允许。
4. B 调用本机 admin 端点 `POST /api/v1/app/lan/pair-requests/{id}/decision`：
   - 允许时为 A 创建一把专用 peer key；
   - 双向请求除 `status=approved` 外还返回 `peer`（A 的回连 profile），B 主进程据此保存 A；
   - 单向请求 `peer=null`。
5. A 轮询 `GET /api/v1/app/lan/pair-requests/{id}`，校验 `protocol=3`，取得目标 token 后保存 B 并直连。
6. 双方都有本地库时，两端此后都拥有对方的连接 profile，无需再次申请配对。

协议要点：

- 请求 id 为随机高熵值，90 秒过期；待确认请求数量上限 8，重复点击会新增请求，客户端应避免连点。
- 目标端确认后为源设备签发专用 AccessKey，与手动创建的密钥在同一列表管理。配对无需启用网站或预先生成配对码。
- 目标端可随时删除设备撤销共享；密钥创建/删除广播 `lan.access.changed`。
- 预创建连接密钥是目标端主动授权：源端仅需地址和密钥即可建立直连；密钥泄露风险由目标端「连接密钥」列表收敛。
- 移动端仍通过二维码携带 token 授权，不走桌面配对协议。

## 连接与状态管理

- 源端 `lanConn` 直接指向 `http://<目标>:<peer_port>`，Bearer 目标 AccessKey。
- 发现、配对、二维码和已保存连接始终携带实际监听端口；省略端口只发生在手动输入，默认值不替代实际端口。
- 主进程连接优先级：`lanConn` > 本地库；`kind` 区分 `local | lan`。
- 浏览器插件仅调用本机 hawk-app 或 hawk-win 的 `/integration/v1`，由桌面端按当前连接转发目录与素材上传请求。纯远程模式无需启动本地 daemon。
- 切换时前端收到 `connection-changed`，执行统一的 abort 请求/SSE → 清 store → `GET /app/info` → 重注水。
- 已配对设备保存在 `~/.config/hawk/config.toml` 的 `lanPeers`（含 URL 与 token，渲染层只拿脱敏 profile）。
- 同一目标换网段/换 IP 后，源端先用已保存 AccessKey 探测 UDP 发现到的同一 `peer_id` 新地址；验证通过就只更新 URL，不重新生成 key、不要求目标端再次确认。用户主动连接时所有候选失败会明确报错，不再伪报成功；key 失效时可通过地址 + 新密钥重新连接。
- 冷启动恢复与本地 daemon 解耦：无本地库也会尝试上次目标，先验证保存地址再重发现，成功后才发送连接事件与更新最近连接时间；无本地库且失败时留在设备选择页并保留目标。
- 主进程每 10 秒执行同样的验证与重发现；失败后保持 `lanConn`/`lanTarget` 并进入恢复等待，继续每 10 秒探测。原地址恢复后自动重新注水，换 IP 恢复后把新连接描述符推给前端，不静默回切本地库。只有用户显式“打开本地素材库”或忘记设备才清目标。
- 目标端 `/api/v1/app/lan/clients` 按 peer key 最近活跃时间显示在线设备（30 秒窗口）。

## UI

- **目标端**：在「网络 → 局域网访问 → 连接密钥」创建密钥，点二维码图标扫码或复制；已配对设备可单独忘记
- **源端**：启动页自动展示在线设备与最近连接，按设备 id 去重；在线已保存设备直接连接，新设备申请配对，历史设备可一键重试。手动连接弹窗中地址 Enter 前进到密钥，密钥 Enter 提交
- **移动端**：目标端生成授权二维码，扫码客户端携带候选地址与 token 直连
- **当前连接**：局域网互联顶部显示当前设备，并从发现列表排除；支持测速与断开
- **桌面端网络设置**：浏览远程素材库时只显示「连接其他设备」，可扫描、手动连接、测速和断开，无需启动本机 daemon。打开本地素材库后才加载本机局域网设置，并显示「高级」端口配置。
- **侧栏库名下拉**：已配对局域网设备与本地历史库分区展示

## 安全边界

| 环节 | 措施 |
| ---- | ---- |
| 发现广播 | 不含 token/密钥；仅局域网可见的展示元数据 |
| 配对准入 | 目标端用户现场确认请求；请求 id 随机、90 秒过期，待确认数量上限 |
| 访问凭证 | 每个授权设备独立 peer key，删除即撤销 |
| 网络边界 | 仅局域网直连，不做传输加密；跨网段由用户自行组网 |
| 本地存储 | 对方签发的重连密钥存入应用级 `config.toml`，本机签发的密钥明文存入身份目录的 `keys.json`。管理列表只返回元数据 |
| 权限隔离 | 局域网凭证统一可读写，但不能修改 daemon 配置或密钥 |

锁（文件夹/分类/标签）仍是 daemon 强制的可见性过滤，与传输无关。

## 实现落点

| 位置 | 内容 |
| ---- | ---- |
| `hawk-daemon/internal/api/lan.go` | 双监听 supervisor、UDP 发现、配对请求、设备密钥、在线状态 |
| `hawk-daemon/internal/auth/keys.go`、`auth.go` | AccessKey / Web Session |
| `hawk-app/electron/src/integration.ts` | 本机插件凭证与目录、素材上传请求转发 |
| `hawk-app/electron/src/connections.ts` | 源端发现编排、双向/单向配对、回连 profile、连接描述符、健康检查 |
| `hawk-app/electron/src/lan.ts` | 本机地址与 daemon 不可用时的 UDP source 探测 |
| `hawk-app/electron/src/app-config.ts` | `lanPeers` / `lanTarget` 持久化 |
| `hawk-app/web/src/domains/lan/` | 源端发现、已配对设备与配对状态 |
| `hawk-app/web/src/domains/settings/components/SettingsLanConnect.vue` | 局域网互联 UI |
| `hawk-app/web/src/domains/settings/components/SettingsLanKeys.vue` | 连接密钥唯一列表：创建、二维码、复制、删除 |
| `hawk-app/web/src/domains/settings/components/SettingsLanDevices.vue` | 已配对设备列表（连接 / 忘记） |

## 验证清单

- 两台 hawk-app 同网段：源端扫描到目标 → 申请配对 → 目标端允许 → 自动连接；无本地库时也能发现并单向配对
- 启动页正确合并在线与历史设备；地址 Enter 只前进到密钥，密钥 Enter 只提交一次；扫描失败不清历史
- 上次目标在线时冷启动自动恢复；保存地址失效后通过发现找回；目标不可达时不伪报成功且保留历史
- 重复确认返回 409；轮询已过期请求返回 `status=expired`；目标端删除设备后源端请求返回 401
- 任意已配对设备都可执行浏览、导入、编辑与删除；局域网凭证不能修改 daemon 配置或密钥
- 目标退出/断网：源端进入恢复等待界面并每 10 秒重试；恢复后自动回到目标库；点“打开本地素材库”才切回本地
- 手机扫码 / 地址+密钥两条路径都能直连目标 peer 端口
