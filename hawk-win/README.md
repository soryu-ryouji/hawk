# hawk-win

Windows 原生桌面客户端，使用 C#、.NET 10 和 WPF。沿用 [hawk-app](../hawk-app/README.md) 的操作方式，通过 [hawk-daemon](../hawk-daemon/) 读写素材库。

## 启动

将 Windows x64 压缩包中的 `hawk.exe`、`hawk-daemon.exe` 和 `hawk-media.exe` 解压到同一目录，运行 `hawk.exe`。默认包自带运行时。轻量包需要本机安装 [.NET 10 Desktop Runtime x64](https://dotnet.microsoft.com/zh-cn/download/dotnet/10.0)，可用 `dotnet --list-runtimes` 检查是否已有 `Microsoft.WindowsDesktop.App 10.x`。

从源码运行需要 Windows x64、.NET 10 SDK、Node.js 26（含 npm）和 [go.mod](../hawk-daemon/go.mod) 指定的 Go 工具链。编译视频工具还需在 Visual Studio 或 Build Tools 中安装 MSVC x64 和 Windows 10 或 11 SDK。首次构建会使用 `hawk-app` 的锁文件安装前端依赖。网站与插件运行时嵌入 Windows 客户端，发布包用户不必另装 Node.js。以下命令在仓库根目录执行。

```powershell
./tools/install.ps1 --platform win
./tools/install.ps1 --platform win --path "D:\Tools\hawk"
./tools/install.ps1 --platform win --lite --path "D:\Tools\hawk"
```

第一条命令安装到仓库的 `out/`，第二条指定安装目录，第三条在指定目录安装轻量版。安装时只复制上述三个程序，保留目录中的其他文件。省略 `--platform` 或指定 `--platform app` 会安装 Electron 版。两版主程序都叫 `hawk.exe`，要同时保留两版，请用 `--path` 指定不同目录，以免相互覆盖。也可以使用 `-Platform win -Path <目录>` 或 `--platform=win --path=<目录>`。

开发时可直接运行：

```powershell
dotnet run --project hawk-win
dotnet run --project hawk-win -- "D:\素材"
```

- **本地库**　选择「打开资源文件夹」。daemon 会在所选目录中创建或读取 `.hawk`。再次启动时自动打开上次成功连接的本地库。请避免同时用多个 daemon 打开同一目录。
- **局域网库**　选择发现的设备或手动输入地址和目标端签发的访问密钥。地址示例为 `192.168.1.20:27375`，省略端口时使用 27375。直连使用明文 HTTP，请仅在可信局域网中使用。默认勾选「记住此设备并在启动时自动连接」。首次成功后由 Windows 为当前用户加密保存密钥。下次启动直接连接上次选择的设备，无需等待扫描。
- **Tailscale**　对方设备在同一 tailnet 且 Tailscale 已运行时，扫描会枚举节点的 tailnet IPv4 地址并单播探测；没有广播域也能发现 hawk。未安装 Tailscale 时仍只用局域网广播。
- **切库**　点击左上角库名，选择「切换素材库」。本机偏好、身份和缓存保存在 `%LOCALAPPDATA%\hawk-win` 下，独立于 hawk-app 的配置。

没有密钥时，选中发现的设备或输入直连地址，点击「申请配对」，由对方在已打开的窗口中批准。如果目标设备离线，欢迎页保留已保存的设备，可点击「重新连接」。设备换 IP 时会尝试重新发现，核对新地址并确认后才会向它发送密钥；密钥被撤销后需重新配对或手动输入新密钥。点击已保存设备旁的 × 可移除记录。在「设置 → 网络」关闭记住设备也会移除本机记录，当前会话继续使用。

## 局域网素材缓存

连接远程库后打开「设置 → 存储」，可查看本机占用、选择目录、调整容量和分项开关，或清理非常驻文件。默认每个库和授权身份 20 GB，优先清理最久未用的文件。切换目录不会搬迁原有文件。缓存目录包含本机可读的素材副本，请选择私有目录。

浏览器扩展采集和本机导入上传成功后，客户端直接保留上传内容。预览原图、缩略图、另存视频和播放不超过 16 MiB 的短视频也会写入缓存。较大视频未缓存时继续按需串流。右键「始终保留在此设备」可完整保存单个素材，取消常驻后才能自动清理。从缩略图直接拖出图片或视频时会复用缓存，未缓存时请按住鼠标等待原文件下载。

每次从磁盘复用原文件前仍通过 HEAD 检查访问权限，不支持脱机浏览。列表、文件夹、分类、标签和详情缓存仅用于无锁库，最长复用 5 分钟，首次复用时后台校验；收到变更通知或重连时失效。使用解锁票据时跳过磁盘缓存。

## 浏览器图片收集

1. 安装 [hawk 浏览器扩展](../hawk-browser-extension/README.md)，打开本地素材库或连接局域网设备。
2. 在「设置 → 插件」查看「浏览器图片收集」。默认开启，显示当前素材库和本机监听地址。扩展会自动发现服务，无需填写地址或密钥。
3. 点击扩展图标确认目标库。右键保存到根目录，或拖拽到指定文件夹。拖拽面板支持新建文件夹，扩展弹窗支持批量选择。来源网页保存在素材的来源网址中。

收起到托盘后仍可收集图片。切库后请重新打开保存面板。若同时运行 hawk-app 和 hawk-win，建议只在需要接收图片的一端开启收集服务，然后在扩展中点击「重新连接」。

## 后台运行

- 点击「−」最小化到任务栏，点击任务栏按钮恢复。
- 点击「×」默认收起到系统托盘。已打开的素材库、局域网连接及本地 daemon 继续运行。单击通知区域的 hawk 图标或再次启动程序即可恢复原窗口。
- 右键托盘图标可打开、收起或彻底退出应用。完整退出时才会关闭当前会话和由本窗口启动的 daemon。

## 操作

| 操作 | 入口 |
| --- | --- |
| 搜索与筛选 | Ctrl+F 或 Ctrl+K 聚焦搜索，Enter 提交。上下键选文件夹、分类、标签或脚本建议。漏斗按钮筛选评分、短边或宽高范围，点击检查器色块筛选颜色 |
| 浏览历史 | 标题栏前进、后退，或 Alt+方向键 |
| 调整布局 | 拖动左右分隔条，双击恢复默认。左栏顶端按钮同时隐藏或展开两栏，右侧按钮单独切换检查器 |
| 侧栏文件夹 | 点击文件夹左侧箭头逐级展开或收起；未解锁的锁定文件夹不显示展开箭头和子文件夹，重新锁定后已展开的子树隐藏，全局解锁后恢复；筛选时展示命中文件夹及其祖先链，清空后恢复折叠状态 |
| 多选 | Ctrl 或 Shift 单击，方向键移动，Ctrl+A 全选，Esc 取消。空白处拖动框选，靠近上下边缘自动滚动，Shift 追加、Ctrl 切换、Esc 放弃 |
| 拖出原文件 | 选中一张或多张本地或已缓存的远程图片、视频，直接从卡片拖到桌面、文件夹或支持文件拖放的应用。拖到桌面或文件夹会复制原文件。 |
| 拖拽整理 | 从任一选中的卡片起拖。拖到左栏文件夹或「根目录素材」移动文件；拖到分类或标签追加分组，原文件不移动。落点高亮后松手，同名冲突不会覆盖 |
| 图片预览 | 双击、空格或右栏缩略图。左右键或触屏滑动翻页，滚轮、双指缩放，拖动查看细节，Esc 关闭。Ctrl+C 复制图片，右键可另存或复制路径 |
| 视频预览 | 双击、空格或右栏海报。当前项通过短期播放会话渐进播放并自动开始播放，使用播放器按钮或点击画面播放 / 暂停，支持进度定位、音量和全屏；空格统一关闭预览，左右键切页，Esc 先退出全屏再关闭。切页、关闭和后台会停止声音，切页与关闭释放会话。右键可将视频流式另存到本机。网页/Electron 端的视频方向键 seek 不触发进度条键盘高亮 |
| 旋转 | 右键、检查器或预览中选择「编辑」。支持 JPEG、PNG、WebP；保存会重新编码并替换选中的文件位置，其他副本不变 |
| 编辑 | 修改后点击「保存」或 Ctrl+S。标签与分类使用逗号分隔。多选时追加标签和分类，评分统一设置 |
| 导入 | 拖入文件或目录、库名菜单或 Ctrl+I。拖到左栏文件夹保留目录树（含空目录）；拖到网格平铺到当前视图。遇到重复内容时一次选择整批跳过、保留副本或停止 |
| 回收站 | Delete / Backspace 或检查器按钮移入回收站，在回收站中还原。右键回收站可永久清空，包含未显示的项目 |
| 刷新与设置 | F5 刷新，Ctrl+逗号打开设置。本地库可发起重新扫描 |

### 文件夹和分组

- 左栏「＋」新建顶层文件夹、分类或标签。右键现有行可新建子目录、重命名、隐藏、刷新缓存或删除。删除分类或标签只解除关联，删除文件夹则将内容移入回收站。本地库名菜单可修改显示名、打开库目录和重新扫描。
- 多选后右键可移动、追加分组、统一评分。检查器显示共有分类和标签，点击 × 从整组选中项移除。单项如有多个文件位置，可指定只移除其中一个。移动按位置、分组按内容生效。
- 本地管理员右键文件夹、标签或分类，选择「设置密码锁」，也可修改密码或移除锁。所有锁共用同一密码。在任一入口选择「输入密码解锁」或「重新锁定」，都会对本窗口全部锁定位置生效。文件夹子树继承父锁。上次打开的子目录位于锁内时，启动后停在可见的锁入口。
- 「×」或 Alt+F4 关窗、托盘菜单「收起到托盘」、切库和退出都会清除本窗口的全局解锁状态。即使关闭行为设为最小化到任务栏，下次查看也需重新输入密码。单独点击「−」最小化不重新上锁。密码锁不加密原文件。

## 设置

点击标题栏的齿轮或按 `Ctrl+,`。可在左上角按关键词查找分区。Esc 先清空搜索，再关闭面板。点击遮罩也可关闭。

- **外观**　缩略图大小、侧栏和检查器显隐、栏宽、预览关闭按钮与关窗行为即时生效。「关闭行为」可选收起到托盘、最小化到任务栏或直接退出。
- **外观 → 开机自启动**　默认关闭，与 Electron 版独立。移动程序目录后需重新开启。
- **隐藏项**　右键文件夹、分类或标签可从全局列表隐藏，仍能通过搜索找到。在设置中可逐条恢复。需要编辑权限。
- **网络**　直连、局域网网站、连接密钥、设备在线状态、配对二维码和端口设置。网站首次开启且没有密钥时自动生成一把。点击「查看 / 二维码」显示单把密钥，收起时清除。网站、直连端口立即生效，本地 API 端口重新打开库后生效，0 为自动。可扫描设备、申请配对、忘记设备或测试当前连接延时。开启直连后从设置申请配对会互相授权，请只对可信设备使用。
- **插件**　浏览器收集、[外部脚本、AI 整理和 MCP](../docs/frontend/plugins.md)。安装 `.hawk.js` 后需显式启用。整库命令在设置执行，选区和整理命令在网格右键执行，搜索命令在搜索建议中执行。AI 整理使用包含 `/v1` 的服务地址、模型 ID 和可选密钥。运行时会向该服务发送缩略图，整理建议需逐项核对后应用。启用 MCP 后可显示客户端配置，勿分享 Bearer 密钥。插件不继承界面解锁票据。
- **存储**　本地库可迁移缩略图缓存至空目录、重建索引、定期扫描、清理失效索引。扫描重复图片后按位置勾选移入回收站，每组至少保留一个位置。
- **更新**　发布包支持稳定版、nightly 和关闭自动检查。检查开始后显示进度和结果，切换通道时清除上次结果。确认安装后下载相同类型的原生版，校验 SHA-256，重启时更新客户端、daemon 和视频工具。
- **关于**　查看客户端版本与快捷键。

本机偏好自动写入 `%LOCALAPPDATA%\hawk-win\settings.json`。拖动滑杆或分隔条停止约 250 毫秒后保存，面板左下角显示写入状态。各库上次视图、侧栏分区和文件夹的折叠状态也会保留。文件夹、分类、标签可单独记住排序，子目录继承上级排序。库级设置由 daemon 保存，素材信息编辑仍需点击「保存」或按 Ctrl+S。

## 构建和测试

```powershell
dotnet build hawk-win -c Release
dotnet test hawk-win/tests -c Release
./hawk-win/publish.ps1
./hawk-win/publish.ps1 -Lite
```

浏览器联调测试使用 Node.js 26 直接运行扩展的 TypeScript 接口，无需安装浏览器。MSBuild 自动构建 daemon 和 [视频工具](../tools/build-media.mjs)，并将与 hawk-app 同源的多尺寸 [icon.ico](icon.ico) 嵌入 EXE。测试会创建临时素材库，其中 Peer 测试短暂开启真实直连监听器并通过环回地址访问。发布脚本面向 Windows x64，SkiaSharp 调试符号留在构建目录。Release 构建与 hawk-app 使用相同的 Go 符号精简参数。

| 发布方式 | 输出文件 | 适用场景 |
| --- | --- | --- |
| 默认自包含 | `out/hawk-win-x64.zip` | 不确定目标机器是否有 .NET 桌面运行时。启用单文件压缩，启动时需要解压程序集，会增加部分启动开销和内存占用 |
| `-Lite` | `out/hawk-win-x64-lite.zip` | 目标机器已有 .NET 10 桌面运行时，优先缩小安装体积 |

两种方式都保留完整的 WPF 界面和系统托盘功能。[Native AOT](https://learn.microsoft.com/zh-cn/dotnet/core/deploying/native-aot/) 要求启用裁剪，当前 .NET SDK [不支持对 WPF 和 Windows Forms 进行裁剪](https://learn.microsoft.com/zh-cn/dotnet/core/deploying/trimming/incompatibilities)。

原生版不包含 AI 搜索、向量索引或以图搜图；AI 整理仅在主动运行时请求配置的视觉模型。详见[架构与界面设计](../docs/frontend/hawk-win.md)。

## HawkAgent Windows Service

The runtime is implemented in **Core/HawkAgent.cs**. It persists **agent-state.json**, stages signed packages under **staging**, stores verified versions under **versions**, and exposes the selected version through **current**. The updater verifies the package digest, RSA signature, architecture, file hashes, and a single-directory **manifest.Version** before activation. The signed manifest must list **hawk.exe**, **hawk-daemon.exe** and **hawk-media.exe** at the archive root. Version directories are immutable: use a new version identifier for every build, including nightly builds. Absolute paths, parent segments, and nested version paths are rejected.

**Program.Main** dispatches **--service** to **ServiceBase.Run**. **Core/HawkWindowsService.cs** connects SCM start/stop callbacks to **HawkAgent.RunAsync**, polls **http://127.0.0.1:<port>/health**, restarts an unhealthy daemon, and waits for child-process termination during stop. Install and start the service from an elevated Command Prompt:

~~~cmd
sc.exe create HawkAgent binPath= "\"C:\Program Files\Hawk\hawk.exe\" --service --root \"C:\ProgramData\Hawk\" --library \"D:\Media\" --port 27371" start= auto
sc.exe start HawkAgent
sc.exe stop HawkAgent
~~~

**--root** is the installation state directory. **--library** is the media library passed to **current/hawk-daemon.exe local**. The service stores a stable 64-character administrator token in **service-admin-token** under the root instead of exposing it in command-line arguments. The default **sc.exe** configuration starts the service automatically as LocalSystem without a user login; grant that account access to the configured library and state directories.

Install a signed update with the service stopped. A per-root file lock prevents another service or installer from modifying the same installation. The **--update** entry activates the candidate and starts its daemon. The probe requires HTTP 200 and the matching per-launch **X-Hawk-Instance** header on the local **/health** endpoint. Only then does the installer commit the version. An unhealthy upgrade rolls back to the previous version. An unhealthy first install removes **current** and records **failed**; file-lock failures remain **recovery-required** until **Recover** can complete rollback.

~~~cmd
sc.exe stop HawkAgent
"C:\Program Files\Hawk\hawk.exe" --update --root "C:\ProgramData\Hawk" --library "D:\Media" --port 27371 --update-package "D:\Packages\hawk-agent-signed.zip" --update-sha256 "<64-hex-sha256>" --update-public-key "C:\ProgramData\Hawk\update-public.pem"
sc.exe start HawkAgent
~~~

Use a trusted public key provisioned separately from the package. The regular Electron and WPF release ZIPs with checksum sidecars alone are not signed Agent packages. Protect the service root and its token with Windows permissions. A nonzero **--update** exit code means the new version was not committed; inspect **agent-state.json** before restarting the service. Remove the service with **sc.exe delete HawkAgent** after stopping it.
