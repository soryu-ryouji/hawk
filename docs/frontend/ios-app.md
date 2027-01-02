# hawk iOS 客户端设计

> 当前实现为纯局域网直连：客户端通过 daemon 的 peer 端口（默认 27375）用 AccessKey 直接访问 `/api/v1/*`。

iPhone / iPad 原生客户端使用 SwiftUI 与 Swift 6。本文记录当前协议、模块边界、已实现能力与后续路线；接口字段以 [REST API V1](../backend/server-rest-api-v1.md)、`hawk-daemon/openapi.json` 和 daemon DTO 为单一来源。

## 目标与边界

当前目标：

- 在 iPhone / iPad 上原生浏览、搜索和筛选自己的素材库。
- 同一局域网内使用 AccessKey 直连 daemon HTTP，图片、查询与 SSE 走同一通道。
- 支持锁视图、排序偏好、原图保存/系统分享和相册导入。
- 后续再增加本地索引、离线浏览、Spotlight / App Intents 与端上 AI。

当前不替代桌面管理端，不实现素材库设置、扫库、回收站清空和通用编辑写回。Android 独立实现，见 [Android 客户端设计](android-app.md)；不提前抽象跨平台 UI 层。

## 工程约定

| 项 | 决策 |
| -- | -- |
| 部署目标 | iOS / iPadOS 26.0，iPhone + iPad 单 target |
| UI | SwiftUI；预览缩放使用 UIKit `UIScrollView` 桥接 |
| 并发 | Swift 6，`SWIFT_DEFAULT_ACTOR_ISOLATION = MainActor`，网络类型显式 `nonisolated` / `Sendable` |
| 工程 | `hawk-ios.xcodeproj`、共享 scheme、同步文件夹；新增 Swift 文件无需逐个登记 |
| 测试 | `hawk-iosTests` XCTest target，覆盖网格布局、配对、锁、网络契约与相册导入 |
| 原生依赖 | 无第三方原生依赖；纯 `URLSession` HTTP 客户端，AVKit / AVPlayer 播放视频，GRDB 仅在实现离线索引时引入 |
| 格式化 | `xcrun swift-format`，配置为 `hawk-ios/.swift-format` |

## 连接与凭证

### V3 配对载荷

桌面端生成 iOS / Android 共用 JSON：

```json
{
  "v": 3,
  "target_library_id": "library-id",
  "access_key": "hk-...",
  "lan_endpoints": ["http://192.168.1.5:27375"]
}
```

约束：

- `access_key` 与至少一个 `lan_endpoints` 必填；`target_library_id` 可选。
- 地址只接受 `http`；未写 scheme 时按 `http` 补全。AccessKey 是长期凭证，存 Keychain。
- 手动地址未写端口时补默认 Peer 端口 27375；二维码下发的候选地址保留载荷里的实际端口。
- 依次尝试 `lan_endpoints`，首个作为连接的展示地址；连接前用公开的 `app/lan/connection-info` 校验 `protocol=3`。
- 连接以地址 + AccessKey 定位，保存时按地址去重。
- 不支持其他 `v`，不向旧 V1/V2 载荷降级。

### 数据通路

| 形态 | 通路 | 鉴权 |
| -- | -- | -- |
| 局域网直连 | App → daemon peer 端口 `http://<IP>:27375` 的 `/api/v1/*` | `Authorization: Bearer <access_key>` |

连接流程：

1. 对每个候选地址读取 `GET /api/v1/app/lan/connection-info`，要求 `protocol=3`。
2. 用选中地址与 AccessKey 创建 `APIClient`，`GET /api/v1/app/info` 校验 `has_library`。
3. `GET /api/v1/app/startup` 轮询到 `ready`，再进入素材库首屏。

断开连接只做本地清理（取消任务、停止 SSE、清空分享目标），不发起额外的会话请求。

### 请求鉴权

- JSON REST、缩略图、原图下载和 SSE 全部使用 `Authorization: Bearer <access_key>`。
- AccessKey 不进入媒体或 SSE URL。
- 401 不做全局自动重认证：凭证失效与解锁密码错误必须保留各自的服务端错误语义。
- 全库只持有一张全局解锁票据，任一锁解锁后所有文件夹、分类和标签一起解锁，重新锁定或收到 `locks.changed` 则清空整张票据。JSON 请求和主 App 图片上传用 `X-Hawk-Unlock`；媒体与 SSE URL 通过 `?unlock=` 传解锁票据。
- 原生视频先以 Bearer 调 `item/playback` 获取短期、单素材播放 URL，再交给 AVPlayer。播放 URL 严格校验同源和 `/api/v1/item/file`，关闭预览时注销会话；AccessKey 不进入 URL，也不使用未公开的 AVURLAsset 请求头选项。

## 首屏与浏览状态

在线首屏不建本地索引：

1. `app/info` 验证角色与库状态，`app/startup` 等待索引就绪。
2. 并发读取 `library/info`、`global_filter/list`、`lock/list` 和 `view/preferences`，完成后立即进入主界面。
3. 首页 `item/list`（48 条）与完整 `item/skeleton` 并发；首页详情先渲染，骨架到达后接管虚拟网格。
4. `folder/list`、`category/list`、`tag/list` 与五个智能视图计数后台补齐。

模块职责：

- `APIClient`：信封、Bearer、解锁票据、媒体与 SSE。
- `ConnectionLauncher`：候选地址、连接信息校验与启动等待。
- `LibraryContext`：会话级库信息、权限、分类、锁、隐藏集、计数、排序偏好和实时事件。
- `GridStore`：单视图的查询、骨架、详情窗口、分页和锁定态。
- `ImageStore`：Bearer 图片请求、降采样、按凭证隔离的内存/磁盘缓存、共享在途下载的订阅计数与取消、暂时性错误重试。

手工下拉刷新与 SSE 重连共用全量对齐：重新读取权限、隐藏集、锁、分类、计数和排序偏好，并推进网格结构版本。

## 查询与界面

- 连接页提供扫码、剪贴板导入和手动填写地址。配对二维码可在桌面端「设置 → 网络 → 局域网访问」的连接密钥列表中查看。向左滑动已保存的连接可编辑或删除。
- 界面采用系统深色背景和原生列表。浏览页以素材库名称为标题，隐藏空分组。连接地址、权限、存储和扫描状态从「设置 → 素材库名称」查看。
- iPhone 使用素材/浏览 Tab；iPad 使用 `NavigationSplitView`，窄窗口退化为 Tab；两种导航切换共享当前视图，默认网格行高按实际宽度调整。
- 网格使用骨架和齐行布局，按视口加载 48 条详情窗口；同内容多位置以 `id + path` 区分。换行时比较加入下一张图前后的行高，选取更接近目标值的排法，避免全景图挤压相邻缩略图。末行不强制拉伸。缩略图下只显示一行文件名，中间截断保留扩展名。转场直接读取缩略图矩形，不包含文字高度。缩略图按卡片点尺寸乘屏幕 scale 选择 512/1024 档，不请求原图。
- 系统搜索按名称和备注匹配。工具栏可直接打开筛选，评分使用菜单，短边范围支持键入像素值或选取预设值，点选色块可选中或取消颜色。已选条件可用「重置」清空，草稿由「应用」提交，也可在网格上方逐项清除。
- 「更多」菜单提供八种排序、刷新、设置和按当前视图显示的返回上层、重新锁定等操作。
- `ScanInfo.interval` 单位是**秒**，不是分钟。
- 只有 editor/admin 可写 `view/preference`；局域网 AccessKey 恒为 editor。
- 图片预览在原始倍率下按拖动主轴区分横向翻页和下拉关闭。下拉时图片以按下点为锚跟随手指缩小，工具栏先淡出，黑色背景逐渐透明，露出网格。短拖松手回弹，下拉达到 160 pt 或快速下甩则收回当前缩略图。双击或双指放大后，单指拖动只平移图片。相邻页只加载 1024 缩略图，仅当前页叠加请求原图，切页或关闭会释放订阅并取消不再需要的下载。
- 预览顶部显示文件名和序号。图片的保存、分享、素材信息按钮在底部，视频的这三项操作收在顶部「更多操作」菜单。按钮带有 VoiceOver 标签。信息面板按 `id + path` 读取详情，展示尺寸、大小、备注、分类、标签、调色板及来源等。原图与详情图加载失败时可手动重试。
- 视频页通过顶部的「上一项」「下一项」切换素材，首尾禁用相应按钮。滑动画面、拖动进度条或滚动信息面板都不会翻页。底部仅保留 AVPlayerViewController 自带的播放控件。当前视频自动播放，相邻页只取海报。切页、关闭和退后台会暂停并释放播放器。卡片显示播放标记和时长，详情显示视频元数据。
- 图片和视频导出通过 `URLSession.download` 写临时文件。保存和分享前检查 HTTP 200、无 `Content-Range`，并核对所选条目的文件大小；验证失败或取消时删除临时文件。相册和系统分享使用文件 URL，不整读 Data。
- 网格、详情和预览仅为图片及未标记派生失败的视频请求缩略图。整图加载拒绝分段响应，视频播放仍由 AVPlayer 独立处理。
- 锁定页的密码输入在键盘与动态字体下可滚动，连接和设置入口去重，主要自定义控件保持至少 44pt 命中区域。
- 未解锁的锁定文件夹不显示可用展开箭头，子树不渲染；全局解锁后恢复原展开状态。

`ItemListRequest` 与 daemon 共用 snake_case 字段，包括 `categories_match`、尺寸区间和隐藏集排除字段。解码允许新增可选字段，但不保留已删除的 gate/login 等旧 DTO。

## SSE 实时同步

`/api/v1/events` 使用 Bearer 长连接，按 1s→15s 退避重连；后台停止，前台恢复。

| 事件 | 客户端行为 |
| -- | -- |
| `item.updated` | 更新详情与媒体版本；单条变更可能改变路径、成员或排序，因此重查骨架并安排分类/计数刷新 |
| `items.updated` | 批量更新详情与媒体版本；标签/分类删除等通用批量变更也走此事件，因此推进结构版本，由 GridStore 防抖重查并刷新分类/计数 |
| `item.added` / `items.added` / `item.removed` / `item.trashed` / `item.restored` | 推进结构版本并刷新分类与计数 |
| `item.invalidated` | 完整更新不能公开时的安全降级；推进结构版本并刷新分类与计数 |
| `folder.changed` / `locks.changed` / `global_filter.changed` | 应用快照或重查分类，并推进结构版本 |
| `library.updated` | 更新库信息 |
| `task.progress` | 更新后台任务提示 |
| `lan.access.changed` | 刷新 `app/info` 权限快照；局域网 AccessKey 恒为 editor |

每个条目还有媒体版本：对应 `item.updated` 到达后，网格和预览会重新加载相同 URL。媒体版本同时进入内存/in-flight cache key，非零版本绕过旧 URLSession 磁盘缓存，因此强制重建后不会继续显示旧图。缩略图 404 以及两类图片共有的 408、429、网络与 5xx 错误最多自动尝试三次，第二次起绕过 URLCache；原图 404、401/403 与解码错误不盲目重试。手动重试从第一次请求起绕过缓存；每个凭证使用独立的 `URLSession + URLCache` 磁盘目录，内存 key 也带凭证散列命名空间，旧凭证的在途响应不会污染新连接。多个视图共享同一在途下载时按订阅计数，只有最后一个订阅者离开才取消底层 `URLSessionTask`；主动取消不展示错误、不进入重试，退避等待不持有在途下载。

## 相册导入

### 主 App

- 在网格右上角点「＋」打开系统 `PHPickerViewController`，只选图片，保留选择顺序和当前格式。不申请相册读取权限，导出到相册仍单独走 `.addOnly`。
- `importer`、`editor`、`admin` 可导入。回收站和未解锁的视图不显示入口，目标列表排除未解锁的文件夹子树、分类和标签。
- 从文件夹进入时默认存到该目录，其他视图默认根目录。从分类或标签进入时预选该项。确认页可搜索并更换文件夹、多选分类和标签。
- 每次上传前重新检查权限和锁，取当前会话的地址、AccessKey 与解锁票据。只要有图片保存成功，关闭面板时就主动刷新网格、分类和计数，不依赖 SSE 到达。

### 分享扩展

从「照片 → 分享 → hawk」进入。主 App 通过 App Group `group.com.soryu-ryouji.hawk` 的 `shareTarget.v3` 共享候选地址、AccessKey 和展示名，不共享解锁票据。扩展逐个尝试地址，用 `library/info` 确认目标后读取分类和标签，始终保存到库根目录，不依赖主 App 常驻。

### 共享处理

两个 target 共用 `hawk-ios/PhotoImport/`：

- 每批最多 20 张。逐张从 `NSItemProvider` 复制到独立临时目录，生成缩略图后显示确认页。JPEG/PNG/GIF/WebP 不重编码。HEIC/HEIF 按方向转成 PNG，主 App 保留分辨率，扩展为控制内存将转码长边限制在 4096 像素。
- `POST /api/v1/item/upload` 每次上传一个文件。multipart 分块写入磁盘，非根目录传 `folder_path`，分类与标签分别重复 `categories` / `tags` 字段。`skip_existing=true`，仅响应 `skipped=true` 计入重复跳过，`FILE_EXISTS` 等错误保留服务端提示。
- 按顺序显示保存进度。上传出错时保留已保存和跳过的数量，重试从第一张未确认的图片继续。请求结束清理 multipart 文件，图片随批次完成或关闭释放。

## 本地检查

在 `hawk-ios/` 执行：

```bash
xcrun swift-format format --in-place --recursive hawk-ios PhotoImport hawk-ios-share hawk-iosTests
xcrun swift-format lint --strict --recursive hawk-ios PhotoImport hawk-ios-share hawk-iosTests
xcodebuild -scheme hawk-ios -destination 'generic/platform=iOS Simulator' build
xcodebuild test -scheme hawk-ios -destination 'platform=iOS Simulator,name=iPhone 17'
```

涉及连接/网络时还需真机冒烟：局域网扫码与手填、候选地址回退、主 App 多图导入与重试、分享扩展、锁定视图、删除设备撤销访问、后台恢复各跑通一次。模拟器不能替代本地网络权限与后台恢复验证。

## 后续路线

| 阶段 | 内容 | 状态 |
| -- | -- | -- |
| M0/M1 | 工程、V3 局域网连接、浏览、筛选、图片/视频预览、锁、SSE、原文件保存、相册与分享导入、协议测试 | 已完成核心链路；真机网络与播放矩阵持续验收 |
| M2 | GRDB 本地索引、首屏快照、离线浏览、App Intents / Spotlight | 未开始；SSE 已提前落地 |
| M3 | Foundation Models 自然语言查询、Vision / 图片理解 | 未开始；只生成结构化查询，不直接拼 URL |
| M4 | 按明确安全边界评估标签/备注写回 | 未开始 |

客户端只支持局域网直连；离线索引、AI 和写回不得反向扩大现有 AccessKey 的能力边界。

## 相关文档

- [架构设计](../architecture.md)
- [REST API V1](../backend/server-rest-api-v1.md)
- [权限与访问控制](../backend/access-control.md)
- [Android 客户端设计](android-app.md)
