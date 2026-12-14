# hawk-browser-extension

hawk 浏览器图片收集插件：右键或拖拽网页图片，保存到 hawk 素材库。Chrome / Firefox / Safari 同一套代码，由 [WXT](https://wxt.dev) 做跨浏览器构建。

插件只连接本机 hawk-app，由桌面端将图片保存到当前库。纯远程模式下无需创建本地素材库。

## 功能

- **右键保存**：右键网页图片 →「保存图片到 hawk」
- **拖拽保存（Eagle 式）**：按住图片拖过阈值后，面板在指针处展开；左侧大投放区松手即存根目录，右侧可投到文件夹或「＋ 新建文件夹」
- **零配置本地连接**：在 `127.0.0.1:27401–27410` 段内自动发现本机 hawk，token 自动获取
- **跟随本机 hawk**：本机在看自己的库就存本机库；本机在浏览局域网设备时，素材存进那台设备的库（面板标题与保存通知都会显示目标设备名）

## 工作原理

- **本机接入**。桌面端随启动提供[插件接口](../docs/backend/server-rest-api-v1.md#浏览器插件集成)，与本地 daemon 端口相互独立。插件只获取短期凭证、库标识和名称。
- **目标校验**。目录、建文件夹和导入请求携带库标识。切库后旧面板的操作会被拒绝，断线时等待桌面端恢复后再操作。
- **图片保存**。浏览器负责图片下载与防盗链处理，插件将下载结果作为 `Blob` 通过 `multipart/form-data` 交给 Electron。Electron 校验字段和当前库后，使用自己的凭证经 `item/upload` 上传二进制文件。设备地址和 AccessKey 无需交给插件。
- **面板首屏不走网络**：拖拽面板先用 `storage.local` 里的目录快照（`cacheOnly` 消息）画出来，实时结果回来再替换。MV3 后台空闲 30 秒就被回收，内存缓存活不过一次间隔，落盘快照让每次拖拽都不必再等一轮「探活 → 取 token → 查目标 → 拉目录」
- 图片下载和保存请求从 background 发起（`host_permissions` 覆盖本机地址与 http(s) 图片源，不受页面 CORS 限制）

来源网页随保存请求经 `website` 传入，入库为素材的 `url` 字段（与 Eagle 的 `website` 参数同义）。

桌面端忽略原文件名，服务端从图片内容识别扩展名，以**内容哈希**命名，同一张图永远同名同路径。所以再次收藏同一张图只会命中同一个文件——服务端把它的修改时间刷到最新（网格里浮到最前），不重复落盘。同名不同内容只会出现在路径导入或自定名场景，那时服务端加序号另存 `name 2.ext`，不覆盖已有素材。

## 使用

本机桌面端和插件需同时更新。打开素材库或连接局域网设备后，点击插件图标查看当前目标，无需手填端口或 Token。远端设备沿用原有配对和素材接口。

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
  popup/           # 工具栏弹窗（连接状态）
lib/
  api.ts           # 本机 Electron 插件接口客户端
  notify.ts        # 系统通知
wxt.config.ts      # 跨浏览器清单
```

## 已知限制

- `blob:` 图片需 content script 协助抓取，暂未支持
- 批量收集、Alt 点选、整页/区域截图等后续按需添加
- 拖拽保存暂只处理 `<img>` 元素；CSS 背景图、`<picture>` 多候选等后续按需扩展
- 面板首屏快照可能比实际目录旧一拍（桌面端刚新建文件夹/切库）：实时结果一到就替换，超过 24 小时的快照不再使用
