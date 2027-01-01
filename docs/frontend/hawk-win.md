# hawk-win 架构与界面设计

[构建、测试与快捷键](../../hawk-win/README.md) · [桌面端交互参考](hawk-app.md) · [API 契约](../../hawk-daemon/openapi.json)

## 分层和生命周期

Windows 原生端以一次素材库连接为生命周期边界。主窗口持有当前 `LibrarySession`，切库时先取消旧会话，再释放 HTTP 客户端和本窗口启动的 daemon。每次连接都新建浏览状态、检查器、选择集和图片缓存。

| 模块 | 职责 |
| --- | --- |
| [MainWindow](../../hawk-win/MainWindow.xaml.cs) | 选择本地目录、恢复最近库、连接设备、展示启动进度和错误 |
| [LibrarySession](../../hawk-win/Core/LibrarySession.cs) | 本地进程、会话凭证、启动轮询、通道和写能力校验 |
| [HawkApi](../../hawk-win/Core/HawkApi.cs) | 发送 Bearer、处理 JSON 信封、文件上传下载和事件流 |
| [LibraryBrowser](../../hawk-win/Core/LibraryBrowser.cs) | 视图历史、查询、侧栏数据、请求取消与结果提交 |
| [Selection](../../hawk-win/Core/Selection.cs) 和 [MetadataEdit](../../hawk-win/Core/MetadataEdit.cs) | 选择范围与路径标识、字段差异、批量追加 |
| [LibraryView](../../hawk-win/LibraryView.xaml) | 组合导航、标题栏、网格、检查器和预览浮层，响应输入与事件刷新 |
| [Preferences](../../hawk-win/Core/Preferences.cs) | 在主窗口中共享本机偏好，通知界面刷新，合并连续更改并原子写盘 |
| [RowLayout](../../hawk-win/Core/RowLayout.cs) 和 [Images](../../hawk-win/Core/Images.cs) | 齐行计算、后台解码、优先级下载与会话内有界图片缓存 |

本地模式在环回地址预选端口，随机生成 32 字节管理员令牌，通过子进程环境变量 `HAWK_ADMIN_TOKEN` 注入。客户端轮询 `app/startup`，索引就绪后读取 `app/info`。外部设备走 [UDP 发现](../../hawk-win/Core/Discovery.cs)（广播加 Tailscale 节点单播）或手动地址，使用 Peer 端口与访问密钥直连；手动地址省略端口时默认 27375。单个广播目标引起的 UDP 连接重置不会打断其他设备的响应。连接中断后先在原地址重建 SSE，已保存设备可重新发现。切库前取消旧会话，不会将旧的拖动、上传或脚本操作投递到新库。

### 启动与连接恢复

「设置 → 外观 → 开机自启动」默认关闭。[LoginItem](../../hawk-win/Core/LoginItem.cs) 直接管理当前 Windows 用户的 `Run` 启动项 `hawk-win`，与 Electron 版各自独立。进入外观页和修改后都会核对当前程序路径及任务管理器的禁用状态。`settings.json` 不保存此开关。用户主动开启时注册带引号的 `hawk.exe` 完整路径，不附加库路径或连接参数。登录后走常规启动流程。

[App](../../hawk-win/App.xaml.cs) 使用当前 Windows 用户和登录会话内的命名事件实现单实例唤醒。再次启动时通知原窗口恢复，避免重复启动 daemon。[托盘与关窗处理](../../hawk-win/MainWindow.Tray.cs) 区分收起到托盘、最小化到任务栏和直接退出。前两者保留主窗口及其连接，但关闭窗口与托盘菜单「收起到托盘」都会清空本窗口的锁票据，作废在途解锁请求。已解锁时先确认是否放弃未保存的编辑，撤下预览、选择和缩略图后再收起；重查当前视图不携带旧票据。普通最小化不触发重新锁定。显式退出仍检查未保存编辑。

[已保存设备](../../hawk-win/Core/SavedPeer.cs) 按设备 ID 组织，包含显示名、直连地址和 Windows DPAPI 当前用户范围的密钥密文。设备 ID 和地址一起作为加密附加数据。用户允许记住设备且通过认证后才创建记录。启动时优先打开命令行指定的本地路径，其次恢复上次成功选择的本地库或局域网设备。手动切库会清除自动打开的目标，保留可重新选择的设备。

自动重连直接使用保存的地址，先匿名请求 `app/lan/connection-info` 核对协议和设备 ID，再通过 `app/info` 验证密钥与通道。设备标识检查可发现地址被其他设备占用的情况。直连使用明文 HTTP，仅适用于可信局域网。广播结果不会自动接收已保存的密钥。发现相同设备 ID 的新地址后，需用户确认并通过匿名协议与 ID 校验。断网或超时保留记录，密钥失效时提示重新输入。

[设备配对](../../hawk-win/Core/Pairing.cs) 使用既有 v3 协议。欢迎页发起单向申请，已开启直连的本地库可从网络设置发起带回连资料的双向申请。目标端前台轮询待确认请求；同意后密钥按当前 Windows 用户加密保存。网络设置管理网站、直连与 API 端口，二维码使用实际监听的直连地址。网站使用与 hawk-app 同源的 Vite 构建产物，只有 Web 静态资源目录通过 `--web-dist` 交付 daemon。

库的索引、锁、文件操作和 SQLite 持久化均由 daemon 负责。客户端只接入现有 HTTP 契约。导入本机文件走 `item/add`，局域网走 `item/upload`。编辑、删除和恢复同时携带内容 ID 与相对路径。单选只提交修改过的字段。批量操作按内容去重，标签与分类只追加。

### 拖放、分组与可见性

[网格手势](../../hawk-win/Gallery.Gestures.cs) 在系统拖动阈值后才发起 OLE 拖放。在已选卡片上按下鼠标时保留整个选区，未拖动的普通单击才收缩到一项。空白处起拖使用框选，预览选区与正式选择分离。按 Esc 时撤销框选。侧栏命中使用 [DragAt](../../hawk-win/LibraryView.Drop.cs) 同一条校验路径决定高亮与提交。跨进程只接受文件拖入，内部拖动数据只携带临时格式标识，不反序列化外部位置。

[BatchChange](../../hawk-win/Core/Organize.cs) 将目录移动按 `(id,path)` 组成平行数组，跳过已在目标的文件位置，空路径为库根；标签、分类、评分则按内容去重。多选共有属性由 `item/aggregate` 计算。外部目录先由 [ImportPlan](../../hawk-win/Core/ImportPlan.cs) 在后台收集，跳过隐藏项和重解析点；落到侧栏目录时从父到子创建或合并目录，落到网格时平铺。首次重复时询问一次，按整批应用。

全局解锁票据只驻留在界面 API 实例中，通过 `X-Hawk-Unlock` 发送。任一锁解锁后，所有文件夹、分类和标签一起解锁。收到 `LOCKED` 时显示密码入口。锁定文件夹隐藏展开箭头和子树，筛选时也一样。首次解锁时目录保持收起。同一次打开素材库期间，重新锁定会遮住子树，再次解锁会恢复手动展开过的分支。上次浏览位置只记到最外层锁入口。重新锁定或收到锁变更事件时隐藏历史记录中的锁内路径，清空预览、选择及缩略图缓存并重查。

文件夹排序通过 `view/preferences` 沿父链解析。原图预览、复制和编辑都按所选位置请求 `item/file?id=…&path=…`，内存中的原图缓存也按 ID 和路径区分。同一图片有多个副本时，主位置上锁不影响公开副本。图片旋转在本机完成，`item/replace` 指定旧 ID 和位置，保存后跟随返回的新 ID。

### 浏览器图片收集

主窗口持有 [BrowserIntegration](../../hawk-win/Core/BrowserIntegration.cs)，按 `BrowserEnabled` 偏好启停。默认开启，主窗口隐藏到托盘时保持服务。WPF 设置页显示当前库与端口，端口不可用时展示错误。监听器只绑定 IPv4 环回地址，依次尝试 27401 至 27410。使用系统自带的 HttpListener，multipart 解析和临时文件缓冲由 Microsoft.AspNetCore.WebUtilities 提供，轻量版无需额外安装 ASP.NET Core 运行时。

[BrowserListener](../../hawk-win/Core/BrowserListener.cs) 实现已有的[四个插件接口](../backend/server-rest-api-v1.md#浏览器插件集成)。路径、设备地址和实际凭证留在客户端。服务用当前会话和库标识确定写入目标。切库或 SSE 断线时清空目标，重连后恢复。旧面板提交到已变更的目标会收到 409。后台同时运行两个客户端时，扩展优先使用上次探测到的端口。

[BrowserUpload](../../hawk-win/Core/BrowserUpload.cs) 只接收图片（含 GIF）或 MP4 视频、来源网址和目标目录。分段超过 128 KiB 时缓冲到临时文件，表单校验后再次核对当前库，通过同一会话的 `item/upload` 发送。使用无扩展名的 `blob` 让 daemon 识别格式、按哈希命名。导入和建目录复用常规 SSE 刷新流程。

### 网站、插件与更新

[构建脚本](../../hawk-win/tools/build-assets.mjs) 复用 hawk-app 的前端依赖、QuickJS worker、Extensions、PluginHost、MCP 服务与视觉整理实现，不加载 Electron 壳或 AI 搜索服务。Web 与插件分别压缩并作为程序集资源嵌入，按摘要解压到本机数据目录。插件包包含 Node.js 和 sharp，插件启用或进入设置时才按需解压启动。[PluginService](../../hawk-win/Core/PluginService.cs) 经标准输入输出传递 JSON 消息，子进程与当前会话同生命周期。密钥不出现在命令行或用户脚本中，MCP 与视觉模型密钥用 DPAPI 保存。

[更新](../../hawk-win/Core/Updates.cs) 读取 GitHub Releases，稳定版比较版本号，nightly 比较提交 SHA。安装只接受同类型 Windows 原生压缩包和对应的 SHA-256 边车文件。包根只包含 `hawk.exe`、`hawk-daemon.exe` 和 `hawk-media.exe`。更新包暂存在安装目录所在卷，PowerShell 等待关窗退出后逐个替换或新增这三个程序。失败时恢复备份并清理本次新增的程序，保留用户的其他文件。

## 与 hawk-app 对齐

| hawk-app 参考 | Windows 实现 |
| --- | --- |
| [全局样式](../../hawk-app/web/src/app/styles.css)、[描边图标](../../hawk-app/web/src/shared/ui/Icon.vue) | [Theme.xaml](../../hawk-win/Theme.xaml) 集中定义深色画刷、控件模板和 24 × 24 矢量路径；纵向与横向滚动条统一 8 DIP 轨道和 16 DIP 最短滑块，显式覆盖 WPF 主题的 16.8 DIP 最小宽高，并通过 Track 的资源键避免系统默认把最短滑块压到 8 DIP 后裁切 Thumb |
| [窗口按钮](../../hawk-app/web/src/app/chrome/WindowControls.vue)、[标题栏](../../hawk-app/web/src/app/chrome/TitleBar.vue) | [WindowControls](../../hawk-win/WindowControls.xaml) 自绘三个 42 × 40 按钮。WindowChrome 负责拖动与边缘缩放，标题栏中的控件独立接收输入 |
| [面板伸缩](../../hawk-app/web/src/app/panelResize.ts) | [面板控制](../../hawk-win/LibraryView.Panels.cs) 默认左栏 220、右栏 280，中栏至少 500。两侧通高，收起检查器时为窗口按钮预留位置 |
| [网格布局](../../hawk-app/web/src/domains/library/logic/layout.ts)、[素材卡片](../../hawk-app/web/src/domains/library/components/ItemCard.vue) | [Gallery](../../hawk-win/Gallery.xaml) 按比例贪心装行，末行限制在目标高度以内。卡片元数据高 54，间距 10，选中不改变布局 |
| [检查器](../../hawk-app/web/src/domains/library/components/inspector/Inspector.vue)、[预览](../../hawk-app/web/src/domains/preview/components/PreviewOverlay.vue) | [Inspector](../../hawk-win/Inspector.xaml) 按选择数切换视图概览、单项资料和批量操作。[PreviewOverlay](../../hawk-win/PreviewOverlay.xaml) 在主窗口内覆盖图片/视频预览 |
| [设置弹窗](../../hawk-app/web/src/domains/settings/components/SettingsDialog.vue) 和 [分区样式](../../hawk-app/web/src/domains/settings/components/settings-shared.css) | [DialogHost](../../hawk-win/DialogHost.xaml) 提供遮罩、标题、关闭与键盘操作。[设置](../../hawk-win/SettingsDialog.xaml) 采用 720 × 570 上限、86% 窗高、158 宽导航及独立滚动区，[样式](../../hawk-win/SettingsStyles.xaml) 实现开关与选中态 |

## 素材筛选

顶栏漏斗或 Ctrl+Shift+F 展开、收起筛选栏，本机记住展开状态。收起时保留条件、选区和滚动位置。角标按评分、格式、尺寸、颜色分别计数，未评分算一项，宽高和短边范围合计一项。

[筛选栏](../../hawk-win/LibraryView.Filters.cs) 支持逐项清除。切换位置时默认清空条件，点击图钉后可在当前素材库跨目录保留条件。右侧重置按钮或 Ctrl+Shift+Alt+F 清除筛选并取消固定，保留搜索和排序。检查器色板与筛选栏使用同一组条件，重复应用相同条件时保留当前列表。

评分和格式菜单按可见位置计数，各自忽略本组条件。两组都未启用时，首次打开菜单才从当前骨架统计。启用任一组后，客户端在同一次骨架请求中附带 `include_filter_counts` 获取候选数量。重新上锁时关闭菜单并清空候选计数。

## 滚动条

[ScrollFade](../../hawk-win/ScrollFade.cs) 通过全局滚动条样式响应滚动位置变化。横向、纵向各自计时，滚动后显示，停止 800 毫秒后用 180 毫秒淡出。鼠标移入轨道、拖动滑块或键盘焦点在滚动条内时保持显示。隐藏只改变透明度，保留 8 DIP 的操作区域和原有布局。系统关闭动画时到时直接隐藏，高对比度模式下始终显示。

## 预览

图片和视频在整个窗口内居中显示。图片底部的浮动工具条提供翻页、复制、编辑和缩放复位。视频的翻页按钮与序号位于顶部，播放、进度、音量和全屏控件在底部排列成一行。播放时空闲 2.5 秒自动隐藏控件，移动指针、触摸画面、按键或暂停时恢复。悬停、拖动或用键盘操作控件时保持显示。滑杆获得焦点后，左右键调节进度或音量，其他时候左右键翻页。

视频通过短期播放会话和 WPF MediaElement 播放。窗口失焦时暂停，切页和关闭时释放会话。视频卡片与详情复用 daemon 提供的海报和时长。本地库通过 `hawk-media.exe` 调用 Windows Media Foundation 提取视频信息和画面，支持的格式取决于系统解码器。远程库由所在设备处理视频。所有素材另存为时，HawkApi 按所选位置流式写入目标目录的临时文件。客户端检查完整响应和文件大小，关闭临时文件后才替换目标。下载失败、取消或文件大小变化时保留原有目标文件。远程另存和拖出分别按「原图」「视频」开关写入磁盘缓存，其他素材不自动缓存。

## 设置与弹窗

设置、新建、移入回收站和局域网上传确认共用窗口内浮层。浮层打开时暂停工作区快捷键、文件拖入与普通刷新。应用程序、窗口和托盘使用同一份 [多尺寸图标](../../hawk-win/icon.ico)。图标源自仓库标志，构建时由 `ApplicationIcon` 写进 Windows 可执行文件的资源表。

主窗口持有一份偏好，设置页和标题栏双向绑定缩略图高度。面板显隐和宽度修改直接触发布局。连续更改由 UI 线程的 250 毫秒计时器合并，写入同目录临时文件后替换 `settings.json`。关闭面板、切库和退出时立即提交待写内容。写入失败保留待写状态并提示用户。偏好文件中只保存直连密钥的密文。侧栏分区折叠状态保存在 `Collapsed`。每个库展开的公开目录分别保存在 `ExpandedFolders`，包括跳转时展开的祖先。目录改名时同步更新子路径，删除或上锁后清理对应记录。锁入口和锁内目录的展开状态只保存在内存中。

隐藏项走 `global_filter`，仅有编辑权限时可修改。直连开关、周期扫描、重复图片扫描及索引清理使用本地管理员接口，写入失败时回显错误并恢复原开关值。缓存搬迁先停用当前库，复制匹配 daemon 命名规则的缩略图，保存成功后移除已复制的源文件，再重新打开。局域网会话展示连接信息与权限，隐藏本机管理控件。

## 加载策略与验证

首次加载和刷新读取全局隐藏项、侧栏计数与目录。切换视图、排序和搜索复用这些信息，调用 `item/skeleton`。全局视图在没有关键词时排除隐藏项，搜索和具体目录遵循各自范围。新查询取消前一个请求。SSE 合并一段时间内的变化，编辑草稿、批量写入和预览期间推迟普通刷新。

侧栏文件夹默认收起。点击左侧箭头只切换当前目录，不改变浏览位置。按住 Ctrl 点击箭头可同时切换同一父目录下的兄弟目录，Alt 切换当前目录及其直属子目录，Ctrl+Alt 切换整棵树。批量操作只处理可访问且有子目录的节点。主动跳转、前进和后退只展开通往目标的祖先。重新打开库恢复上次视图、刷新或重锁退回锁入口时，已经收起的父目录保持收起。底部筛选沿用完整路径匹配，命中子文件夹时临时展示祖先链，筛选期间不显示折叠箭头，清空筛选后恢复原来的展开状态。

网格按行虚拟化，滚出视口后取消图片请求。并发加载上限为 6；当前原图优先，缩略图按后进先出调度，让新进入视口的卡片先于旧排队任务。等待队列可取消，首次生成 WebP 时的短暂 404 会重试，退避期间释放下载槽位。网格、检查器和预览不请求非图片、非视频素材的缩略图，也不请求已标记为 `failed` 的视频海报。缩略图解码失败时清理对应的远程缩略图缓存；若损坏的数据来自磁盘缓存，再请求一次。收到更新后列表字段未变时，网格只重试尚未卸载的失败卡片，不重置选择。

缩略图与少量原图共用 LRU 内存缓存，最多 96 项、总计 128 MiB，按解码后的像素字节数计量，单张超过 64 MiB 的原图只使用不缓存。清缓存会使在途旧结果失效，避免重新锁定或编辑后回写旧图。单选再请求详情，原图在进入预览时加载。素材信息由用户显式保存。

[测试](../../hawk-win/tests/) 包括浏览状态、齐行布局、离线 WPF 组件尺寸、临时真实素材库、Peer 直连、Windows 密钥加密、窗口重建后的自动重连与后台关窗行为；界面测试同时校验纵向与横向滚动条轨道为 8 DIP，以及文件夹逐级折叠、筛选祖先链和折叠状态持久化。[浏览器联调](../../hawk-win/tests/BrowserIntegrationTests.cs) 使用扩展实际的接口代码，覆盖本地与远程入库、重复收藏、来源网址、并发上传和凭证检查。[拖放冒烟](../../hawk-win/tests/DragSmoke.cs) 使用已排版的 WPF 侧栏进行命中测试，验证高亮和多位置移动、分类、标签写入；不驱动系统鼠标。[整理测试](../../hawk-win/tests/OrganizeTests.cs) 包括真实网站、Peer 配对、锁、旋转、缓存、目录导入、更新包和脚本沙箱。布局改动需同时核对 1440 与 960 宽度下的窗口控件避让、空选区、单选、多选和预览。离线尺寸断言无法覆盖字体栅格化、不同 DPI 和系统窗口拖动。
