# hawk-app 设计

## 定位

Electron 壳 + Vue 3 前端。前端只吃 HTTP API，不依赖 Electron IPC 做业务数据；主进程只负责窗口、后端进程生命周期、连接描述符与系统能力。

纯局域网版本：

- 本地库：Electron 拉起本机 Go daemon（`127.0.0.1:<apiPort>`，admin token）。
- 局域网库：主进程把前端 API base 直接指向目标 daemon 的 Peer 端口（`http://<ip>:27375`），Bearer 目标 AccessKey。手动输入地址时端口可省略，默认补 27375。
- 没有远程会话代理、hawk-server、iroh 隧道或 TLS。

## 进程与连接模型

```text
Electron 主进程
  ├─ 生成随机 admin token
  ├─ spawn hawk-daemon local <lib> --port <apiPort> --web-dist <dist>
  │     --identity-dir ~/.config/hawk/remote --cache-parent <可选>
  ├─ 轮询 /api/v1/app/startup → ready 后通知渲染进程
  ├─ 本地库连接描述符：{ api_base: http://127.0.0.1:<port>, credential: admin_token, kind: local }
  └─ 局域网连接：{ api_base: http://<target>:<peer_port>, credential: <access_key>, kind: lan, peer_id }
```

渲染进程收到 `connection-changed` 后统一执行：abort 请求/SSE → 清 store → `GET /app/info` → 重注水。
当前连接只有 `local | lan` 两种 `kind`。

局域网网页由 daemon 的 Web 端口托管。浏览器只访问同源 API，登录页将 AccessKey 提交给 `POST /api/v1/app/session`，随后用 HttpOnly Cookie 请求列表、原图和 SSE。刷新页面直接检查已有会话。设置中的“退出登录”通过 `DELETE /api/v1/app/session` 撤销会话，成功后重载页面并清除内存状态。daemon 重启后需要重新登录。

素材移动或改名后，前端按 SSE 中的 `paths` 判断哪些缓存位置仍有效。事件已提供完整详情的主位置直接更新，旧路径交给列表刷新清理，只补取仍存在的其他位置详情。位置集变化同时触发文件夹树与侧栏智能计数（根目录素材等）的防抖刷新，避免移动后计数停在旧值；并发的计数刷新只采纳最后一次请求的结果。

[插件管理、AI 搜索与 MCP](plugins.md)介绍了本地索引、远程库查询、隐藏项搜索和 AI 客户端接入方式。

浏览器插件通过本机 Electron 的[集成服务](../backend/server-rest-api-v1.md#浏览器插件集成)保存图片。桌面端「设置 → 插件」显示监听端口、当前库和服务开关。服务默认启用，开关通过 IPC 立即生效，偏好写入 `config.toml` 的 `plugins.browser`，关闭服务不会停止 daemon。主进程从当前连接取目标和凭证。纯远程与本地库共存时，远端断线不会把插件请求改投本地库。保存时校验面板的目标标识，成功通知与最近使用记录使用该次操作的目标。

已配对局域网设备保存在 `~/.config/hawk/config.toml` 的 `lanPeers`（含 URL 与 token）；`lanTarget` 记录上次浏览目标。冷启动无论是否有本地库都会尝试恢复：先验证保存地址，失败后通过 UDP 发现同一 `peer_id` 的新地址并再次验证，成功后才切换连接和更新最近连接时间。无本地库且恢复失败时留在设备选择页，保留目标供下次启动重试；有本地库时回落本地连接。主进程每 10 秒对当前目标执行同样的验证与重发现；运行中断线后保持目标并进入恢复等待界面，恢复或换 IP 成功后自动重新注水，不静默回切本地库。只有显式“打开本地素材库”或忘记设备才清目标；仅地址变化时不需要重新配对或让目标端再次确认。

## 文件传输

桌面端连接本机库时，管理员可通过 `item/add` 提交源文件绝对路径。连接局域网库时，拖拽导入和浏览器上传都使用 `item/upload`，无需获取源文件在本机的路径。图片编辑保存将画布生成的 `Blob` 直接交给 `item/replace`，以 `id` 和 `path` 定位要修改的位置。

插件向 Electron 提交 `FormData`。主进程接收完整表单，校验文件及可选的 `website`、`folder_path`，重新核对当前库后再向 daemon 提交。所有 multipart 请求的边界都由 Fetch 生成。

## 主进程模块

| 文件 | 职责 |
| ---- | ---- |
| `electron/src/main.ts` | 应用入口、单实例、窗口/托盘、启动本地库 |
| `electron/src/integration.ts` | 插件环回服务、短期凭证、目标校验及请求转发 |
| `electron/src/server.ts` | 解析 Go 二进制、严格端口、拉起/回收/重启 daemon、启动进度轮询、换库 |
| `electron/src/connections.ts` | 本地/局域网连接描述符、发现编排、配对、直连、健康检查、回连恢复 |
| `electron/src/lan.ts` | 本机局域网地址；daemon 不可用时的 UDP source 探测 |
| `electron/src/ipc.ts` | 白名单 IPC：窗口、选库/历史、端口、缓存目录、LAN 管理、文件管理器/剪贴板 |
| `electron/src/app-config.ts` | `~/.config/hawk/config.toml`（库路径、历史、apiPort、缓存父目录、lanPeers/lanTarget） |
| `electron/src/resource-auth.ts` | 图片、视频、SSE 等资源直链的凭证 |
| `electron/src/file-download.ts` | 远程素材另存为，响应体分块写文件，不经过 renderer Blob |
| `electron/src/paths.ts` | 应用配置/日志/身份目录路径 |
| `electron/src/updater.ts` | GitHub Releases 自动更新（Windows PowerShell / macOS sh / Linux AppImage 接力安装） |

IPC 契约单一定义在 `electron/src/ipc-contract.ts`，web 端 `shared/types.ts` re-export。

## 前端结构

```text
web/src/
├── app/           启动相位机、App 壳、标题栏、启动/引导/门页/断线恢复
├── domains/
│   ├── library/   网格、检查器、筛选、查询、SSE 应用
│   ├── taxonomy/  文件夹/分类/标签侧栏与库名下拉
│   ├── preview/   图片/视频预览、缩放/编辑
│   ├── import/    拖拽/上传/重复策略
│   ├── lan/       局域网发现、配对、已配对设备
│   └── settings/  外观、隐藏项、网络、存储、更新
├── shared/        API client/endpoints/events、连接展示态、UI 组件
└── styles/
```

连接展示态在 `shared/connection.ts`（`useConnectionLabel`、`initConnectionLabel`、`ipcMessage`）。局域网发现/配对动作在 `domains/lan`，设置面板 UI 在 `domains/settings/components/SettingsLan*.vue`。

## 浏览与编辑交互

- 设置项直接显示名称、当前值和控件。操作说明放在文档里，界面保留进度、错误、权限风险和删除确认。重复图片管理在扫描后显示分组或空结果。
- 桌面宽度达到 960 px 时可显示三栏，粗指针触屏设备在 1200 px 以内使用侧栏抽屉。顶栏可以单独收起检查器，宽屏可以直接调节缩略图尺寸。双击分隔条可恢复该栏默认宽度。应用记住手动调整的缩略图尺寸、检查器显隐和拖动后的栏宽。
- 桌面顶栏的布局按钮切换自适应齐行和等大网格，偏好自动保存。两种布局均完整显示图片。文件名固定一行，悬停查看全名。拖动滑杆或在网格中按住 Alt 滚动可调节尺寸。
- 调整布局、栏宽、窗口、缩略图大小或在前方插入新素材时，网格优先保留可见选中项的位置，其次保留首个可见行。再次点击当前文件夹保留选区和滚动位置。持续收到新增事件时，列表与侧栏计数每隔约一秒刷新一次，最后一批分别等待 200 ms 和 300 ms 合并。
- 网格拿到列表骨架就能显示文件名、尺寸和评分，取图与详情请求并行。详情未到时也能选择、拖拽、预览和打开图片编辑器。详情只覆盖视口及上下各四行，按缺失的内容 ID 合并查询，重叠窗口与预览共用在途请求。详情返回后沿用原卡片和图片节点。
- 网格按虚拟行坐标区分可见行和上下 200 px 的预热区，优先加载可见图片。预热中的图片滚入视口时直接调整优先级。全网格共用设备像素比，按实际显示尺寸选择 512 或 1024 档。离开预热区或卸载时释放订阅，最后一个订阅者离开会取消对应请求。缩略图生成完成时可以提前结束 404 退避等待。
- 连续到达的单条素材更新在 16 ms 内合并，最多每 1000 条交付一次。每批更新共用位置索引，评分或尺寸改变时只复制一次骨架。删除、移位失效等事件会先结清此前的更新，切库或切换解锁票据则丢弃旧连接积压的数据。
- 在网格空白处拖动鼠标可框选，拖到上下边缘自动滚动。按住 Shift 追加，Ctrl 或 ⌘ 切换选中状态。松手提交，Esc 放弃框选。按 Shift 点击或配合方向键可以从固定起点扩展、收缩选区。
- 双击卡片、选中后按空格或单击右栏缩略图进入预览。当前页可借用网格已加载的 512 缩略图，1024 底图或原图就绪后释放小图。相邻页只加载 1024 底图，切页或关闭会取消不再需要的请求。左右键切换图片，滚轮围绕指针缩放，触屏支持滑动切图和双指缩放。右键菜单、预览、网格选择可按 Esc 逐层退出。
- 旋转保存使用编辑器打开时的内容 ID 和文件路径，只替换当前文件，其他目录的相同内容保持原样。新尺寸计算完成后，网格立即按新尺寸展示，只补查尺寸过期的卡片详情。另存为保留原始文件名和扩展名大小写。
- 预览媒体区与底部导航分离：桌面端底部固定预留 56px 导航区，图片和视频只在媒体区内显示，翻页器不再覆盖内容；手机窄屏隐藏翻页器时不预留空白。翻页器始终可见，不随视频控制栏隐藏。
- 视频卡片显示海报、播放标记与时长。预览按 `resource_kind` 分流：图片保留缩放/平移，视频使用禁用浏览器控制条的 `<video playsinline>` 加 Hawk 自定义控制层，打开当前视频即自动播放，支持播放、暂停、seek、音量、循环播放与全屏。控制栏悬浮在媒体区底部，播放中约 2.5 秒无操作自动淡出，鼠标移动、触屏点按、方向键操作或指针停在控制栏上会重新显示并暂停计时；暂停、结束和出错时保持显示。循环按钮位于底部控制栏，开启后以强调色显示并让当前视频播完自动从头重播；偏好保存在本机 `localStorage`，切换视频和重启应用仍保持。音量为控制栏内固定滑杆，所有控件使用统一深色样式且不显示黄色焦点框。只有当前页创建播放器，邻页仅显示海报；切页、关闭、断线时暂停并释放媒体源。浏览器拒绝有声自动播放时降级为静音自动播放，声音可经控件恢复。
- Electron 放大预览覆盖窗口后，顶部 40 px 仍保留窗口拖动区，双击可切换最大化；关闭按钮保持独立可点击。浏览器端不渲染该区域，避免遮挡手势。
- 空格保持 Hawk 的统一语义：打开或关闭预览，视频获得焦点时也一样。播放/暂停使用自定义控制栏按钮或点击画面；焦点在播放器或控制栏上时，左右方向键快进/快退 5 秒、上下方向键调节音量，由播放器组件直接更新媒体状态，不显示键盘焦点框或进度条高亮。
- Web 原文件下载使用同源 `<a download>`，远程 Electron 由主进程弹系统另存为并流式写盘；本地 Electron 继续使用文件管理器定位，不把远程 path 当成本机路径。复制图片、图片编辑仅对 `resource_kind=image` 开放。
- Ctrl/⌘ + F 或 K 聚焦搜索。回车在当前视图按空格拆分关键词检索。方向键或鼠标可选择匹配的文件夹路径、分类、标签，跳转时清除原关键词。Esc 放弃草稿，清除按钮立即移除关键词。中文输入法选词期间不触发提交。
- 左栏记住分区折叠状态，筛选时展开匹配路径。右栏在修改名称、备注或来源时支持 Esc 放弃修改。单选、多选与分类弹窗可通过方向键和回车选择已有标签或分类，也可输入新名称。
- 本地管理员可右键锁定文件夹、分类或标签，所有锁共用一套密码。进入锁定视图时在内容区输入密码，任一锁解锁后全部锁一起解锁，修改密码也全局同步。文件夹子目录继承父锁；未解锁时侧栏与文件夹选择器不能展开锁内子树，也不能从对应菜单直接打开系统文件管理器或删除分组。锁只限制通过 hawk 查看，不加密原文件。

- 无需解锁即可把网格中的素材拖入侧栏的锁定文件夹。移动成功后，当前列表会主动刷新，移入锁内的卡片从网格和选区中移除，解锁后可在目标文件夹查看。其他客户端收到仅含 id 的 `item.invalidated` 后也会重查列表，不依赖发起端的 HTTP 响应，也不会收到锁内路径。同名冲突的文件留在原位，不会覆盖目标文件。
- 检查器底部独立展示持续超过 800 ms 的文件扫描与缩略图任务，结束即撤下。检查器收起时改在右下角显示，可穿透点击。遍历时显示已查看的文件数，计算哈希时显示已处理数量和总数。缩略图任务显示剩余数量、当前可见路径和并发项数，在检查器内悬停可查看全部可见路径。锁内资源名按当前客户端权限过滤，重新锁定会立即清除已显示的资源名。
- 全局解锁票据只保存在当前页面的内存中。任一位置「锁定回去」会清空整张票据。Electron 关闭到托盘时，主进程先通知页面清空票据并作废在途解锁；页面立即撤掉预览、编辑、选择与旧列表，用不带票据的请求重查当前视图。主进程等清理后的画面绘制再隐藏窗口，不等网络返回，也不停止 daemon 和浏览器采集。普通最小化和切换应用不触发重新锁定。
- Ctrl/⌘ + 逗号打开设置。可按功能名或关键词过滤分区，回车进入首项，搜索「端口」可直达网络高级设置。首次访问时挂载各分区，同一次打开期间保留编辑状态。

远程图片统一经过 `shared/lib/imageLoader.ts`：使用 `fetch + AbortController + ObjectURL` 合并同 URL 的在途请求，网络并发上限为 6，当前原图拥有独立保留槽位，预览缩略图优先于普通网格。缩略图暂时 404、网络错误和服务端错误按指数退避重试，等待期间释放并发槽；主动取消不显示错误也不重试。成功响应继续复用 Chromium HTTP 缓存，不另建磁盘仓库，ObjectURL 在最后一个订阅者释放后回收。

## 启动与换库

1. `main.ts` 读 `config.toml`；无有效库 → 引导页（`SetupScreen`），同时独立尝试恢复上次 LAN 目标，不等待本地 daemon。
2. 有库 → `openLibraryAt` 生成 token，spawn daemon，页面立即显示启动屏；daemon ready 后先验证并恢复 LAN 目标，再通知前端。
3. 主进程 200ms 轮询 `/api/v1/app/startup`；starting 阶段推送进度，ready 推送连接，error 推送失败。
4. 渲染进程 `useBoot.runBoot` 并行读取库信息、偏好、分类、锁、隐藏集、侧栏计数和目录树。五个全局计数共用一次 `library/counts`。先订阅 SSE 再请求列表骨架，目录树单独加载，恢复的文件夹若已删除则回到全部素材。
5. 换库/改端口/改缓存目录 → `stopServerAndWait` → 重新 spawn → 同上。
6. 端口占用（daemon 退出码 4 / `PORT_IN_USE`）→ 启动屏提供自动换端口或手输端口。

## 局域网连接

- 发现：daemon 可用时经 `GET /api/v1/app/lan/peers` 发 UDP probe；无本地库或 daemon 尚未 ready 时由 Electron `lan.ts` 直接发同一协议的 probe，IPC 返回形状不变。两条路径都同时向 `tailscale status --json` 里的同 tailnet 节点 IPv4 地址单播，Tailscale 这类三层网络无需手填地址。
- 启动页：`SetupScreen` 自动加载在线设备与最近连接，按 `peer_id` 去重；在线已保存设备直接连接，在线新设备申请配对，未发现的保存设备也可一键重试。扫描失败会清除旧在线结果，但保留历史列表。
- 配对：有本地库时本机创建反向设备密钥；无本地库时省略可选 `reverse`，走单向配对。随后 `POST 目标 /app/lan/pair-requests` → 轮询结果 → 保存目标 profile → 直连。
- 手动：目标地址 + 预创建 AccessKey，读取目标 `connection-info` 与 `app/info` 后保存直连。地址的端口可省略，默认 27375；显式写的端口保留。启动页使用独立弹窗，地址框 Enter 聚焦密钥框，密钥框 Enter 提交，重复按键不会建立多个连接。
- 目标端确认：`LanPairRequestPrompt` 轮询本机 daemon 的待确认请求，只选择允许或拒绝；局域网钥匙统一可读写。
- 本地管理员可在「设置 → 网络」管理本机连接密钥和端口。远程会话只显示设备扫描和连接。网络设置没有统一的保存按钮，网站开关切换后立即应用。请求失败时恢复开关并显示原因，网站成功监听后才显示访问地址。
- 「高级」里的端口在按回车或焦点离开输入框时自动保存，Esc 撤销本次编辑。局域网网站和直连端口立即应用，本地 API 端口重启后生效。无效、重复或写入失败的端口恢复原值并显示原因。三个面板共用一次配置读取，密钥刷新不会覆盖输入中的端口，网页链接、配对二维码和设备回连使用实际监听端口。若首选端口被占用，高级页会同时显示配置值和当前使用的端口。
- `SettingsLanKeys` 展示本机签发的 Web 和 Peer 密钥元数据。密钥留空时由 daemon 随机生成。输入的自定义密钥不足 12 个字符时，弹窗显示错误并禁用确认按钮。创建成功或点击二维码图标时，弹窗展示单把密钥，关闭后清空。首次开启网站且列表为空时会自动签发一把。
- `SettingsLanDevices` 展示已保存的远端连接，可连接或忘记。设备发现按已保存的远端连接去重，仅持有本机授权的设备仍可被发现。

## 应用自动更新

- 检查/下载/校验都在 Electron 主进程完成；stable 比 semver，nightly 比构建 sha。
- Windows：更新包（zip）校验通过后，应用在退出前启动随包分发的 `resources/update.ps1`。脚本等待旧进程与 daemon 退出，解包到 AppDir 同卷 staging 目录，改名替换应用目录并拉起新版本。脚本只依赖系统自带 PowerShell，不需要独立的更新 exe。
- Windows 替换失败时会恢复旧目录并重新启动旧版本；日志在 `%TEMP%\hawk-update\install.log`，同时弹窗提示。
- 更新脚本要求应用目录对当前用户可写；解压到 `Program Files` 等受保护目录时需要以管理员身份运行应用。
- macOS：detached sh 脚本替换 `.app`；Linux：AppImage 原地替换后 `relaunch`。

## 打包与开发

```bash
cd hawk-app
npm ci
npm run dev             # vite + electron + 本地 Go daemon
npm run gen:types       # 先构建 hawk-daemon/hawk-daemon(.exe)
npm run build
npm run pack            # 前端 + Go daemon + electron-builder
```

Go 二进制由 `scripts/build-server.mjs` 按 RID 交叉编译到 `resources/hawk-daemon/`；`pack` 时经 electron-builder `extraResources` 进入安装包。
Windows 先运行 `tools/fetch-ffmpeg.ps1`，其他平台通过 `HAWK_MEDIA_TOOLS_DIR` 提供 ffmpeg、ffprobe 和上游许可证。媒体工具与 daemon 同目录分发，视频播放本身不依赖 Electron 自定义协议或 IPC；只有远程另存为使用主进程流式下载。

## 契约与测试

- 类型从 `hawk-daemon/openapi.json` 生成（`npm run gen:types`）。
- 单测：`npm run test:unit`（Vitest）。
- 类型/构建：`npm run build`。
- 端到端：`node tools/ui-check.mjs`（vite + electron + daemon + CDP）。
- 移动端 Web 冒烟使用 `npm run test:mobile`，网格交互使用 `node tools/grid-test.mjs`，拖拽回归使用 `node tools/dnd-test.mjs`，缩略图进度使用 `node tools/thumbnail-progress-test.mjs`。它们复用 Playwright、系统 Chrome 和真实 daemon Web 登录流程。拖拽回归同时检查移入锁定文件夹后的磁盘位置与网格可见性。进度回归验证检查器能显示当前资源、扫描和缩略图任务能独立结束、断线重连后会清除过期提示。
