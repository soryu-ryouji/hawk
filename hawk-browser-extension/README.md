# hawk-browser-extension

hawk 浏览器图片收集插件：右键、拖拽或批量选择网页图片，保存到 hawk 素材库。Chrome / Firefox / Safari 同一套代码，由 [WXT](https://wxt.dev) 做跨浏览器构建。

插件连接本机 hawk-app 或 hawk-win，由桌面端将图片保存到当前库。纯远程模式下无需创建本地素材库。

## 功能

- 右键图片选择「保存图片到 hawk」。也可在扩展弹窗开启 Alt + 右键，直接保存到当前库根目录。
- 拖动图片时，保存面板在指针下方展开，靠近边缘会自动调整位置。拖拽面板和批量选择器的目录列表均放在关闭的 Shadow DOM 中，避免页面样式和选择器干扰。可投到根目录或任意层级的文件夹。拖到「＋ 新建文件夹」后输入名称，按回车即可建文件夹并保存图片。弹窗中的开关可停用拖拽面板。
- 点击「选择本页图片…」查看当前页面已加载的图片。按地址去重，可筛选短边至少 200 px 的图片、全选当前结果、指定目标文件夹。保存时最多同时处理三张，失败项保留选中，可重试。按 Esc 或点击关闭会停止派发新任务，已发出的请求会继续完成。
- **零配置本地连接**：在 `127.0.0.1:27401–27410` 段内自动发现本机 hawk，token 自动获取
- **跟随本机 hawk**：本机在看自己的库就存本机库；本机在浏览局域网设备时，素材存进那台设备的库（面板标题与保存通知都会显示目标设备名）

## 工作原理

- **本机接入**。桌面端默认随启动提供[插件接口](../docs/backend/server-rest-api-v1.md#浏览器插件集成)，与本地 daemon 端口相互独立。插件只获取短期凭证、库标识和名称。
- **目标校验**。目录、建文件夹和导入请求携带库标识。切库后旧面板的操作会被拒绝，断线时等待桌面端恢复后再操作。
- **图片保存**。浏览器负责图片下载与防盗链处理，插件将下载结果作为 `Blob` 通过 `multipart/form-data` 交给本机桌面端。桌面端校验字段和当前库后，使用自己的凭证经 `item/upload` 上传二进制文件。设备地址和 AccessKey 无需交给插件。
- **面板首屏不走网络**：拖拽面板先用 `storage.local` 里的目录快照（`cacheOnly` 消息）画出来，实时结果回来再替换。MV3 后台空闲 30 秒就被回收，内存缓存活不过一次间隔，落盘快照让每次拖拽都不必再等一轮「探活 → 取 token → 查目标 → 拉目录」
- 图片下载和保存请求从 background 发起（`host_permissions` 覆盖本机地址与 http(s) 图片源，不受页面 CORS 限制）

来源网页随保存请求经 `website` 传入，入库为素材的 `url` 字段（与 Eagle 的 `website` 参数同义）。

桌面端忽略原文件名，服务端从图片内容识别扩展名，以**内容哈希**命名，同一张图永远同名同路径。所以再次收藏同一张图只会命中同一个文件——服务端把它的修改时间刷到最新（网格里浮到最前），不重复落盘。同名不同内容只会出现在路径导入或自定名场景，那时服务端加序号另存 `name 2.ext`，不覆盖已有素材。

## 使用

本机桌面端和插件需同时更新。打开素材库或连接局域网设备后，点击插件图标查看当前目标，无需手填端口或 Token。远端设备沿用原有配对和素材接口。若连接失败，可先在桌面端「设置 → 插件」确认图片收集服务已开启，再点击扩展中的「重新连接」。刚安装扩展时，请先刷新已打开的网页。

同时运行 hawk-app 和 hawk-win 时，扩展优先使用上次连接的端口。可在另一端的「设置 → 插件」停用收集服务，然后回到扩展重新连接并确认目标库。

## 开发

```bash
npm install
npm run dev          # Chrome：自动打开浏览器并加载扩展，支持 HMR
npm run dev:firefox  # Firefox
```

首次 `npm install` 会经 `wxt prepare` 生成 `.wxt/`。

## 构建与本地加载

```bash
npm run build          # Chrome（MV3）→ .output/chrome-mv3
npm run build:firefox  # Firefox（MV2）→ .output/firefox-mv2
npm run build:safari   # Safari（MV2）→ .output/safari-mv2
```

- **Chrome**：`chrome://extensions` → 开发者模式 →「加载已解压的扩展程序」→ 选择 `.output/chrome-mv3`
- **Firefox**：`about:debugging` →「此 Firefox」→「临时加载附加组件」→ 选择 `.output/firefox-mv2/manifest.json`

## Safari

Safari 扩展必须在 macOS 上经 Xcode 转换后才能安装分发：

```bash
npm run build:safari
xcrun safari-web-extension-converter .output/safari-mv2
```

## 发布打包

```bash
npm run zip
npm run zip:firefox
npm run zip:safari
```

## 项目结构

```text
entrypoints/
  background.ts    # 后台：右键菜单 + 拖拽保存消息入口
  content.ts       # 拖拽保存：阈值触发 + 锚定指针的保存面板
  popup/           # 工具栏弹窗（连接状态、批量入口和偏好开关）
lib/
  api.ts           # 本机桌面端插件接口客户端
  collect.ts       # 当前页面图片选择、筛选、保存进度和重试
  preferences.ts   # 持久化拖拽和快捷保存偏好
  notify.ts        # 系统通知
wxt.config.ts      # 跨浏览器清单
```

## 已知限制

- `blob:` 图片需 content script 协助抓取，暂未支持
- 批量收集读取顶层网页中已加载的 `<img>`，优先采用浏览器实际选用的 `currentSrc`。不枚举 iframe、CSS 背景、未加载的懒加载图片或其他分辨率候选。
- 受浏览器限制的页面无法使用页面面板。整页与区域截图暂未支持。
- 面板首屏快照可能比实际目录旧一拍（桌面端刚新建文件夹/切库）：实时结果一到就替换，超过 24 小时的快照不再使用
