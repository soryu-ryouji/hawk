# hawk Android 客户端设计

> 当前实现：纯局域网直连 daemon 的 peer 端口（默认 27375），`Authorization: Bearer <access_key>` 访问 `/api/v1/*`。配对载荷为 V3：`{v:3, target_library_id?, access_key, lan_endpoints[]}`。不再有 hawk-server、iroh 传输层与隧道代理。权限模型见 [access-control.md](../backend/access-control.md)。

Android 手机 / 平板原生客户端。约束来源：[architecture.md](../architecture.md)（前后端解耦）、[server-rest-api-v1.md](../backend/server-rest-api-v1.md)（素材库接口）、[iOS 客户端设计](ios-app.md)（同一套连接与首屏策略）。

## 目标与非目标

**目标**

- 在 Android 手机 / 平板上原生浏览素材库：同一局域网内直连 daemon
- 与 iOS M1 相同的只读主链路：连接管理、扫码配对、在线首屏、齐行网格、全屏预览、搜索/筛选、侧栏
- 复用同一套 HTTP 契约，不链接 hawk 的 AGPL 代码

**非目标（M4 之前）**

- 写操作（导入、删除、改标签）、素材库管理
- 本地索引 / 离线浏览 / 端上 AI（M2/M3 评估）
- 与 iOS 共享代码的跨平台层（KMP / Flutter）：当前两端都是薄客户端，共享层只会增加构建与调试成本；等两端功能稳定、重复逻辑真的出现再评估

## 为什么原生，为什么不做 WebView 壳

- 移动浏览器已能访问 web 查看器，WebView 壳没有增量价值
- 后续的系统集成（App Actions / 系统搜索索引、端上模型）只有原生 API 可用
- 原生客户端只走协议，不引入 AGPL 代码，许可证独立

## 平台范围

| 项 | 决策 | 说明 |
| -- | ---- | ---- |
| 部署目标 | minSdk 26（Android 8.0）/ targetSdk 37 | 覆盖绝大多数在网设备；API 26 起可直接用 MediaStore 写入相册 |
| 形态 | 单模块 `app`，单 Activity + Compose | 手机与平板同一套代码；手机底部双 Tab，平板竖屏抽屉、横屏常驻侧栏 |
| 方向 | 竖屏 / 横屏自适应 | 不锁方向；按 `smallestScreenWidthDp >= 600` 区分手机/平板，再按当前方向切换侧栏形态 |
| 语言 | Kotlin 2.4 + Jetpack Compose（Material 3） | 不使用 XML 布局、Fragment、Navigation Compose（单 Activity 内的状态机已足够） |
| 工程 | `hawk-android/`，Gradle Kotlin DSL | 版本集中在 `gradle/libs.versions.toml` |
| 网络 | OkHttp 5 + kotlinx.serialization | 信封解包、Bearer、`snake_case` 字段显式映射 |
| 视频 | Media3 / ExoPlayer + PlayerView | 播放会话 URL，当前页激活，系统支持的原文件渐进式播放 |
| 图片 | Coil 3（OkHttp fetcher + CacheControlCacheStrategy） | 缩略图按视图尺寸解码；原图预览限 4096px；内存 + 512MB 磁盘缓存，遵循 HTTP 缓存语义 |
| 二维码 | CameraX + ZXing core | 不依赖 Google Play Services，模拟器/无 GMS 设备可用 |
| 凭证 | 应用私有 SharedPreferences | 见「鉴权与配对」的取舍说明 |
| 不做 | WebView 壳、KMP/Flutter、Jetpack Navigation | 与目标冲突或无收益 |

## 连接形态

| 形态 | 数据通路 | 鉴权 |
| -- | -- | -- |
| 局域网直连 | App → `http://<局域网IP>:<peer_port>` → daemon | 桌面端「设置 → 网络 → 局域网访问」创建的连接密钥（`Authorization: Bearer`） |

约定：

1. 局域网明文 HTTP 通过 `android:usesCleartextTraffic="true"` 放行（Android 9+ 默认禁明文）
2. App 退到后台后连接被挂起，回前台由 `LifecycleResumeEffect` 触发节流刷新；不申请后台服务
3. 模拟器联调用 `adb reverse tcp:<port> tcp:<port>`，App 填 `http://127.0.0.1:<port>`

## 鉴权与配对

- 配对载荷（V3，与 iOS 及桌面端 `pairing.ts` 一致）：
  - `{ "v": 3, "target_library_id": "...", "access_key": "hk-...", "lan_endpoints": ["http://192.168.1.5:27375"] }`
  - 字段都可选，但 `access_key` 与至少一个 `lan_endpoints` 必填；多个地址按顺序逐个尝试
- 手动地址未写端口时按 `http` 补默认 Peer 端口 27375；候选地址保留载荷里的实际端口
- `v` 不等于 3 时提示升级，不静默失败
- 扫码（CameraX + ZXing）为主路径，手动输入地址 + 访问密钥兜底
- 凭证存应用私有 SharedPreferences（`ConnectionStore`），`allowBackup=false` 且 `dataExtractionRules` / `fullBackupContent` 排除全部应用数据，凭证不离开设备
  - 与 iOS Keychain 的差异：未做 Keystore 加密。Android 应用沙箱已隔离其他应用，备份通道也已关闭；Root 设备上的读取风险与桌面端密钥文件同级，暂不引入 EncryptedSharedPreferences（库已废弃、增加 Tink 依赖）
- 本机管理员可在桌面端按需查看单把密钥和二维码。Android 断开连接只做本地清理。

## 在线首屏（不依赖本地索引）

与 iOS 相同的三步：

1. `app/info` + `app/startup` 就绪后，只等 `library/info` 与 `global_filter/list`，立即进主界面
2. 后台并发：`item/list` 第一页（48 条）先出真实卡片；`item/skeleton` 建完整虚拟网格；`folder/list` / `category/list` / `tag/list` 填侧栏
3. 完整骨架到达后替换首屏分页；首屏已取到的详情复用；5 个智能条目计数最后加载

## 界面结构

- **连接页**依次提供扫码、剪贴板导入、手动填写地址与密钥。点击已保存的连接可直连，菜单中可编辑或删除。连接过程中显示实时状态和取消按钮。
- **筛选和设置**通过字段名称、单位和当前值说明选项。输入有误时显示校验信息。
- **手机主界面**：底部 `NavigationBar` 两 Tab——「素材」网格、「浏览」完整分类树；素材页顶栏保留标题/更多/排序与筛选，浏览页顶栏可直接打开连接信息
- **平板主界面**：
  - 横屏：常驻 300dp 侧栏 + 内容区，符合 Apple 分栏心智
  - 竖屏：侧栏收起为 300dp 抽屉，通过顶栏菜单展开；不再把平板竖屏强行塞成窄双栏
  - 侧栏：智能条目与计数、文件夹树（可展开）、分类、标签、连接信息入口
- **网格**：`LazyColumn` 按行懒渲染，行内 `Row` 固定宽高（dp），算法与 web `layout.ts` 一致；按卡片实际像素和 DPR 选择 512/1024 缩略图，非图片/视频不发缩略图请求，星标叠在缩略图右上
- **顶栏操作**：排序与筛选合并为一个菜单（排序列表、筛选…、清除筛选），更多菜单含刷新、返回上层、连接信息、切换素材库、断开连接，减少顶栏图标数量
- **图片预览**在原始倍率下可左右翻页或下拉关闭，放大后拖动只平移图片。素材信息面板打开时禁止翻页。相邻页只加载 1024 缩略图，当前页先铺缩略图再请求原图，原图成功后隐藏底图。切页由 Compose/Coil 取消旧原图。横竖屏都全屏显示，顶部浮层提供关闭、保存和信息入口。
- **筛选**：底部弹层，评分、短边区间（含 480p–4320p 档位）、调色板颜色；一次性应用；平板/横屏内容居中限制 560dp
- **连接信息**：Apple `Form` 风格分组卡片——当前连接、连接操作、外观、关于；底部弹层在平板上居中限制 560dp；缩略图尺寸 120–280dp，默认 160dp
- 返回键：预览由 `BackHandler` 关闭；抽屉/弹层由 Material 组件处理；主界面返回退出

## Android 特有实现

- 保存到相册：图片使用 `MediaStore.Images` / `Pictures/hawk`，视频使用 `MediaStore.Video` / `Movies/hawk`；API 29+ 无需权限，API 26–28 申请 `WRITE_EXTERNAL_STORAGE`。OkHttp 将完整 HTTP 200 响应分块写入相册。下载必须与所选位置的文件大小一致，即使没有 `Content-Length` 也逐块计数。下载失败或取消时删除未完成的条目。未知视频 MIME 不伪装成 MP4。
- 视频画面和进度条上的拖动都不会翻页。点按画面可唤出播放器和顶部的「上一项 / 序号 / 下一项」，首尾按钮按可用方向启用。播放时控件自动收起，显隐均不改变视频的显示尺寸。仅 `HorizontalPager` 停稳的当前页会创建 Media3 播放器，邻页只显示 Coil 海报。切页、关闭、退后台暂停或释放播放器。播放 URL 严格校验同源、路径与 playback 票据。
- 图片缓存：Coil 官方 `CacheControlCacheStrategy` 遵循成功响应私有长期缓存和失败响应 `no-store`，不再用 `retry=N` 绕开缓存。内存缓存为应用堆的 25%，磁盘 LRU 上限 512MB；磁盘键以 SHA-256 隔离连接、凭证、URL、缩略图档位和稳定的 `resourceKind/size`，缩略图按实际视图约束降采样，内存键额外包含视图像素与缩放方式，AccessKey 只走 Authorization 头，不进入 URL 或明文缓存键。相同磁盘键的在途请求合并，图片 OkHttp 单主机并发上限为 4。
- 图片重试：Coil 的整图请求拒绝分段响应。网格和视频预览不请求派生失败的视频海报，视频播放仍可独立请求分段。新入库素材的缩略图可能 404，暂时性失败间隔 1.5s 重试最多 3 次，等待期间不持有请求；原图 404、401/403、解码错误与主动取消不自动重试，取消也不显示失败图标。
- 调试预置连接：Debug 构建读取 `/sdcard/Android/data/com.ryouji.hawk/files/hawk_profile.json`（`BuildConfig.DEBUG` 限定，Release 不含），用于模拟器/自动化冒烟

## 实现进度

| 能力 | 状态 | 说明 |
| ---- | ---- | ---- |
| 工程与主题 | ✅ | 深色主题、启动/连接中/主界面状态机 |
| 局域网直连 + 访问密钥验证 | ✅ | 应用私有存储记忆、启动自动连接、失败回连接列表 |
| 扫码 / 手动配对 | ✅ | CameraX + ZXing；V3 配对载荷版本校验 |
| 在线首屏 | ✅ | 库信息+隐藏集后立即进主界面；首页与骨架并发 |
| 齐行网格 + 分页详情 | ✅ | 骨架 + `item/list` 窗口分页 + `LazyColumn`；缩略图尺寸可调 |
| 全屏预览 | ✅ | 图片双指/双击缩放、拖动、左右切换、下拉关闭，视频用上下项按钮切换 |
| 图片/视频保存到相册 | ✅ | MediaStore 流式写入；26–28 权限处理 |
| 视频播放 | ✅ | Media3 当前页播放器、海报、时长与播放会话 |
| 搜索 / 排序 / 筛选 | ✅ | 名称备注搜索、八种排序、评分/短边/颜色 |
| 侧栏导航 | ✅ | 智能条目、文件夹树、分类、标签与计数；手机底部「浏览」Tab、平板竖屏抽屉、平板横屏常驻 |
| 自适应布局 | ✅ | 手机/平板与横竖屏动态切换；连接页与弹层在宽屏居中限宽 |
| 下拉刷新 / 回前台刷新 | ✅ | 无 SSE，节流拉取 |
| 本地索引 / 离线 | ⬜ | M2 |
| 系统集成（App Actions / 搜索索引） | ⬜ | M2 评估 |
| 端上 AI | ⬜ | M3 评估 |
| 锁视图解锁 | ⬜ | 当前展示服务端 403 message |

## 与 iOS 的行为差异

- 默认缩略图目标高度：手机 150dp、平板 240dp（对齐 iOS 的 compact / regular 两档），用户手动调过则沿用个人偏好；范围 120–280
- 手机端用底部「素材 / 浏览」双 Tab 对应 iOS `TabView`；平板横竖屏分别对应常驻侧栏与抽屉，因 Android 没有系统 `NavigationSplitView`
- 没有 iOS 的 `NavigationStack` 返回栈，文件夹层级靠侧栏树与「更多 → 返回上级」；顶栏不显示返回按钮
- 凭证存储为应用私有 SharedPreferences（iOS 为 Keychain），差异与取舍见上
- 预览缩放没有过渡动画（双击/回弹为即时切换），缩放范围 1×–5× 与 iOS 一致
- 旋转方向不重建 Activity（`configChanges` 接管），预览、筛选、设置弹层与输入状态在横竖屏切换时保持

## 路线图

| 阶段 | 交付物 | 验收标准 | 状态 |
| ---- | ------ | -------- | ---- |
| M0 工程就位 | Gradle 工程、Compose 骨架、网络层、连接存储 | 模拟器可运行；局域网连上 daemon 拿到 `app/info` | ✅ |
| M1 只读浏览 | 连接管理、扫码、齐行网格、预览/保存、搜索筛选、侧栏 | 1000+ 素材滚动不卡顿；扫码到出图 ≤ 3s | 🟡 核心完成，1000+ 性能待压测 |
| M2 本地索引 + 系统集成 | Room/SQLite 索引与增量同步、离线浏览、系统搜索索引 | 飞行模式可浏览与搜索 | ⬜ |
| M3 端上 AI | 自然语言检索 / 标签候选（按设备能力降级） | 无 AI 能力的机型功能完整 | ⬜ |
| M4 写回与自动发现 | 写回确认流；局域网 daemon 自动发现 | — | ⬜ |

## 对仓库其他部分的改动

| 位置 | 改动 | 阶段 |
| ---- | ---- | ---- |
| `hawk-android/` | 新增 Android 客户端（本文件的设计对象） | M0/M1 |
| `README.md` / `docs/tech-stack.md` / `docs/architecture.md` | 移动端条目与仓库结构 | 已随本文件更新 |
| `tools/build-android.ps1` / `build-android.sh` | 一键构建 APK 并归置到 `out/`（默认 debug，`--release` 产出未签名包） | M1 已完成 |
| `docs/release.md` / CI | Android 构建暂不进 CI（同 iOS，需 SDK + 签名），本地提交前跑构建/lint/单测 | — |
| `hawk-daemon` | 已提供桌面 hawk-app 的 UDP 局域网发现；移动端自动发现与批量元数据端点（与 iOS 同步收益，M2 评估） | M2 |

## 风险

| 风险 | 影响 | 应对 |
| ---- | ---- | ---- |
| 明文 HTTP + 凭证落盘 | 同网段嗅探 / Root 设备读取 | 仅局域网访问；备份通道关闭；后续可加 Keystore |
| 无统一端上 AI 能力 | M3 功能无法与 iOS 对齐 | 按设备能力检测降级；优先做「查询参数生成」这类可降级能力 |
| 大库性能未压测 | 万级素材首屏/滚动 | 与 iOS 同一套骨架 + 窗口分页；M2 做本地索引 |
| 厂商 ROM 后台限制 | 回前台重连延迟 | 只做前台刷新，不申请保活；错误可重试 |

## 待定项

1. **M2 索引存储**：Room 还是直接 SQLite（端上独立派生缓存，不读写 daemon 的 `metadata.db`），取决于是否需要 FTS
2. **系统集成**：Android 没有 Spotlight 的等价物，App Actions / 系统搜索索引的收益需要先验证
3. **端上 AI**：Gemini Nano 的设备覆盖有限，是否值得为少数机型做能力分支
4. **与 iOS 共享层**：等两端重复逻辑稳定后再评估 KMP

## 相关文档

- [架构设计](../architecture.md)
- [技术栈](../tech-stack.md)
- [iOS 客户端设计](ios-app.md)
- [hawk-app 设计](hawk-app.md)（桌面端与 web 查看器的交互语义）
- [REST API V1](../backend/server-rest-api-v1.md)
