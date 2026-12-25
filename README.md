<p align="center">
  <img src=".assets/icon.png" width="128" alt="hawk logo">
</p>

<h1 align="center">hawk</h1>

<p align="center">对标 Eagle 的开源素材管理工具</p>

<p align="center">
  <a href="https://github.com/soryu-ryouji/hawk/releases/latest"><img src="https://img.shields.io/github/v/release/soryu-ryouji/hawk" alt="release version"></a>
  <a href="https://github.com/soryu-ryouji/hawk/releases/tag/nightly"><img src="https://img.shields.io/badge/nightly-滚动预发布-orange" alt="nightly"></a>
  <a href="https://github.com/soryu-ryouji/hawk/releases"><img src="https://img.shields.io/github/downloads/soryu-ryouji/hawk/total" alt="downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="license"></a>
</p>

- 非侵入式资源管理：资源以文件夹的形式进行管理，非侵入式
- 自由开放：开放的 REST API，方便生态接入
- 免费

> [!Warning]
> GitHub Actions 因欠费停用，自动发版改由本地 Gitea Actions 的 Windows 构建流水线承担（`publish=none` 可只构建不发版，见 [发布流程](docs/release.md)）
>
> 也可以本地运行 `tools/build.ps1` 构建最新版

## 截图

![screenshot](./.assets/screenshot_windows_01.png)

## 核心特性

### 非侵入式资源管理

hawk 不会将你的素材"导入"到某个专有仓库中。你的文件始终保存在原来的文件夹里，素材目录中也不会出现任何 hawk 的文件——所有数据都收敛在一个 `.hawk/` 隐藏文件夹中。

- 卸载 hawk 后，你的素材文件纹丝不动
- 原有的文件夹组织习惯完全保留
- 与网盘（Dropbox、iCloud、Syncthing、OneDrive）天然兼容

### 文件夹、标签和分类密码锁

在桌面端打开本地库，右键左栏的文件夹、标签或分类，选择「设置密码锁」或「锁定…」。所有锁定位置共用一套密码，解锁一次即可查看全部锁定内容，修改密码也会全局同步。文件夹锁覆盖子目录，未解锁时不能展开其子文件夹；标签和分类锁保护关联素材。未解锁的素材不会出现在全部素材或搜索结果里；点击锁定的分组可输入密码查看。

关闭主窗口（包括关闭到托盘或任务栏）后，本窗口的全局解锁状态都会清除。普通最小化不重新上锁，也可以右键选择「锁定回去」一次性锁定全部。浏览器扩展可以向锁定文件夹添加全新图片，无需先解锁；锁内已有图片的重复采集仍受保护。密码锁仅限制通过 hawk 查看，不加密磁盘上的文件。

### SQLite 元数据与内容重复扫描

素材参数（标签、评分、备注等）统一存放在 `.hawk/metadata.db`，单文件 SQLite 提供事务写入与快速启动，不再有 TOML/数据库双模式。SQLite 仅本机使用，不参与网盘同步。

支持按内容 hash 识别重复文件：设置中的「存储 → 重复图片」会打开独立管理弹窗，扫描同一内容对应的多个文件位置，展示文件大小、像素和路径；删除入口固定在弹窗顶部，用户逐位置确认后移入回收站。

### 前后端解耦

后端是独立的 Go 服务，前端通过 REST API 和 SSE 通信。跨平台桌面端 hawk-app 和 Windows 原生端 hawk-win 都可拉起本地服务，也可像手机端一样直连局域网素材库。[浏览器插件](hawk-browser-extension/README.md) 可通过本机 hawk-app 或 hawk-win 保存图片到当前库。

### 视频查看

视频与图片共用文件夹、标签、分类、评分、锁和内容去重。Web/Electron 使用自定义控制层包裹原生 `<video>`，iOS 和 Android 使用系统播放器，支持播放、暂停、拖动、音量和全屏；网格展示视频海报与时长，原文件和导出均使用流式传输。MP4 / H.264 / AAC 是跨端共同基线，其他容器与编码按设备能力处理，不承诺全格式直接播放。

daemon 使用独立的 FFmpeg / FFprobe 进程提取视频元数据并生成海报，不修改原始素材。`resource_kind` 同时区分图片、视频、音频、模型、文档和其他文件，为后续派生预览保留统一边界。

### 局域网优先

hawk 只面向局域网：桌面端之间、手机与桌面端之间都直接走明文 HTTP + 访问密钥，不需要服务器、账号或证书。需要跨网段时，用户可以自行用 Tailscale 等组网工具把设备放进同一虚拟局域网；Tailscale 节点的扫描发现已支持，其他三层网络用手动地址（端口可省略，默认 27375）。

## 文档

**总体**

- [架构设计](docs/architecture.md)：进程模型、桌面/服务器部署形态、仓库结构
- [技术栈](docs/tech-stack.md)：语言与框架选型
- [发布流程](docs/release.md)：stable/nightly 双通道、版本号规则、发版步骤与 CI 行为

**前端**（[hawk-app](hawk-app/README.md)）

- [hawk-app 设计](docs/frontend/hawk-app.md)：Electron 壳 + Vue 前端的界面与接入设计
- [Windows 原生客户端](hawk-win/README.md)：C# + WPF，支持本地素材库和局域网直连，见[架构与界面设计](docs/frontend/hawk-win.md)
- [iOS 客户端设计](docs/frontend/ios-app.md)：iPhone / iPad 原生端的连接形态、本地索引、AI 分层与路线图
- [Android 客户端设计](docs/frontend/android-app.md)：Android 手机 / 平板的连接形态、首屏策略、实现进度与路线图

**后端（hawk-daemon/）**

- [hawk-daemon](docs/backend/server-go.md)：Go 实现、调试与压测方法
- [hawk-daemon 代码导读](docs/backend/server-code-structure.md)：逐文件职责与关键流程串联
- [REST API V1](docs/backend/server-rest-api-v1.md)：接口定义
- [权限与凭证设计](docs/backend/access-control.md)：Capability 与局域网访问密钥
- [Category 虚拟分类维度](docs/backend/category.md)：三维组织模型、注册表与批量迁移
- [颜色检索](docs/backend/color-search.md)：调色板提炼与 ΔE 颜色匹配
- [内容重复扫描](docs/backend/duplicates.md)：按内容 hash 聚合同一文件的多个位置
- [存储设计](docs/backend/storage.md)：`.hawk/` 目录结构、SQLite、同步边界、索引与缓存
- [局域网 hawk-app 互联](docs/backend/lan-interconnect.md)：UDP 发现、双向配对、在线状态与连接模型

## 许可证

Copyright (c) 2026 soryu-ryouji. 本项目基于 [AGPL-3.0](LICENSE) 授权发布。
