# hawk-win

Windows 原生桌面客户端，使用 C#、.NET 10 和 WPF。沿用 [hawk-app](../hawk-app/README.md) 的操作方式，通过 [hawk-daemon](../hawk-daemon/) 读写素材库。

## 启动

已有 Windows x64 压缩包时，解压到同一目录，保留 `hawk-win.exe` 和 `hawk-daemon.exe` 两个文件，运行 `hawk-win.exe`。默认包自带运行时。轻量包需要本机安装 [.NET 10 Desktop Runtime x64](https://dotnet.microsoft.com/zh-cn/download/dotnet/10.0)，可用 `dotnet --list-runtimes` 检查是否已有 `Microsoft.WindowsDesktop.App 10.x`。

从源码运行需要 Windows、.NET 10 SDK 和 [go.mod](../hawk-daemon/go.mod) 指定的 Go 工具链。以下命令在仓库根目录执行。

```powershell
./tools/install.ps1 --platform win
./tools/install.ps1 --platform win --path "D:\Tools\hawk"
./tools/install.ps1 --platform win --lite --path "D:\Tools\hawk"
```

第一条命令安装到仓库的 `out/`，第二条指定安装目录，第三条在指定目录安装轻量版。安装时只复制 `hawk-win.exe` 和 `hawk-daemon.exe`，保留目录中的其他文件。省略 `--platform` 或指定 `--platform app` 会安装 Electron 版。也可以使用 `-Platform win -Path <目录>` 或 `--platform=win --path=<目录>`。

开发时可直接运行：

```powershell
dotnet run --project hawk-win
dotnet run --project hawk-win -- "D:\素材"
```

- **本地库**　选择「打开资源文件夹」。daemon 会在所选目录中创建或读取 `.hawk`。再次启动时自动打开上次成功连接的本地库。请避免同时用多个 daemon 打开同一目录。
- **局域网库**　选择发现的设备或手动输入地址和目标端签发的访问密钥。地址示例为 `192.168.1.20:27375`，省略端口时使用 27375。直连使用明文 HTTP，请仅在可信局域网中使用。默认勾选「记住此设备并在启动时自动连接」。首次成功后由 Windows 为当前用户加密保存密钥。下次启动直接连接上次选择的设备，无需等待扫描。
- **切库**　点击左上角库名，选择「切换素材库」。本机偏好、身份和缓存保存在 `%LOCALAPPDATA%\hawk-win` 下，独立于 hawk-app 的配置。

如果目标设备离线，欢迎页保留已保存的设备，可点击「重新连接」。地址变化或密钥被撤销时，核对设备后手动输入新的地址或密钥。点击已保存设备旁的 × 可移除记录。在「设置 → 网络」关闭记住设备也会移除本机记录，当前会话继续使用。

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
| 搜索与筛选 | Ctrl+F 或 Ctrl+K 聚焦搜索，Enter 提交。漏斗按钮筛选评分和短边尺寸，点击检查器色块筛选颜色 |
| 浏览历史 | 标题栏前进、后退，或 Alt+方向键 |
| 调整布局 | 拖动左右分隔条，双击恢复默认。左栏顶端按钮同时隐藏或展开两栏，右侧按钮单独切换检查器 |
| 侧栏文件夹 | 点击文件夹左侧箭头逐级展开或收起；筛选时展示命中文件夹及其祖先链，清空后恢复折叠状态 |
| 多选 | Ctrl 或 Shift 单击，方向键移动，Ctrl+A 全选，Esc 取消 |
| 预览 | 双击、空格或右栏缩略图。左右键翻页，滚轮缩放，拖动查看细节，Esc 关闭 |
| 编辑 | 修改后点击「保存」或 Ctrl+S。标签与分类使用逗号分隔。多选时追加标签和分类，评分统一设置 |
| 导入 | 拖入文件、库名菜单或 Ctrl+I。按当前文件夹、标签或分类导入，跳过库内已有内容 |
| 回收站 | Delete 或检查器按钮移入回收站，在回收站选中素材后还原 |
| 刷新与设置 | F5 刷新，Ctrl+逗号打开设置。本地库可发起重新扫描 |

## 设置

点击标题栏的齿轮或按 `Ctrl+,`。可在左上角按关键词查找分区。Esc 先清空搜索，再关闭面板。点击遮罩也可关闭。

- **外观**　缩略图大小、侧栏和检查器显隐、栏宽、预览关闭按钮与关窗行为即时生效。「关闭行为」可选收起到托盘、最小化到任务栏或直接退出。
- **隐藏项**　右键文件夹、分类或标签可从全局列表隐藏，仍能通过搜索找到。在设置中可逐条恢复。需要编辑权限。
- **网络**　查看库名、连接地址和权限，管理是否记住当前连接，或切换素材库。本地库可开关局域网设备直连并查看监听端口。
- **插件**　开启或停用浏览器图片收集。停用仅关闭本机收集服务，当前素材库保持连接。
- **存储**　打开本机偏好与缓存目录。本地库可设置周期重扫、发起扫描、检查并清理失效索引。
- **关于**　查看客户端版本与快捷键。

本机偏好自动写入 `%LOCALAPPDATA%\hawk-win\settings.json`。拖动滑杆或分隔条停止约 250 毫秒后保存，面板左下角显示写入状态。排序、侧栏分区和文件夹的折叠状态也会保留。库级设置由 daemon 保存，素材信息编辑仍需点击「保存」或按 Ctrl+S。

## 构建和测试

```powershell
dotnet build hawk-win -c Release
dotnet test hawk-win/tests -c Release
./hawk-win/publish.ps1
./hawk-win/publish.ps1 -Lite
```

浏览器联调测试使用 Node.js 26 直接运行扩展的 TypeScript 接口，无需安装浏览器。MSBuild 自动构建 daemon，并将与 hawk-app 同源的多尺寸 [icon.ico](icon.ico) 嵌入 EXE。测试会创建临时素材库，其中 Peer 测试短暂开启真实直连监听器并通过环回地址访问。发布脚本面向 Windows x64，发布目录与同名压缩包都只包含两份 EXE，SkiaSharp 调试符号留在构建目录。Release 构建与 hawk-app 使用相同的 Go 符号精简参数。

| 发布方式 | 输出文件 | 适用场景 |
| --- | --- | --- |
| 默认自包含 | `out/hawk-win-x64.zip` | 不确定目标机器是否有 .NET 桌面运行时。启用单文件压缩，启动时需要解压程序集，会增加部分启动开销和内存占用 |
| `-Lite` | `out/hawk-win-x64-lite.zip` | 目标机器已有 .NET 10 桌面运行时，优先缩小安装体积 |

两种方式都保留完整的 WPF 界面和系统托盘功能。[Native AOT](https://learn.microsoft.com/zh-cn/dotnet/core/deploying/native-aot/) 要求启用裁剪，当前 .NET SDK [不支持对 WPF 和 Windows Forms 进行裁剪](https://learn.microsoft.com/zh-cn/dotnet/core/deploying/trimming/incompatibilities)。

首版覆盖素材管理主流程。图片编辑器、AI 搜索、外部脚本插件、自动更新、设备配对审批、完整网络设置和锁管理尚未接入。详见[架构与界面设计](../docs/frontend/hawk-win.md)。
