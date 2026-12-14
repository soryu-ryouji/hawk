# Hawk 桌面插件

打开「设置 → 插件」。点击名称查看说明，右侧开关立即生效。插件启动失败会单独显示原因，其他服务可以继续使用。

## 安装与编写外部插件

点击「导入示例插件」并开启「画幅助手」。展开插件，运行「统计最近图片的画幅」。也可在素材网格中选一张或多张图片，右键选择「画幅助手 · 按画幅加标签」。命令根据图片的实际尺寸决定标签，重复运行会跳过已有标签。

自己编写时，新建 UTF-8 编码的 `.hawk.js` 文件，拖入插件面板或点击「安装本地插件…」。导入后默认停用，开启后无需重启。要覆盖更新，先停用再导入同一 ID 的文件。移除插件会终止命令并删除已安装的副本，已经提交的素材修改会保留。

```js
hawk.define({
  id: 'my.large',
  name: '尺寸检查',
  version: '0.1.0',
  description: '计算选中项中宽度达到 1920 像素的图片数量。',
  commands: [{
    id: 'count',
    title: '统计大图',
    scope: 'selection',
    async run({ ids }) {
      const images = await hawk.search({ ids, limit: 50 })
      return '大图 ' + images.filter(x => x.width >= 1920).length + ' 张'
    }
  }]
})
```

可以直接修改[画幅助手](../../hawk-app/examples/orientation.hawk.js)。同目录的 [hawk.d.ts](../../hawk-app/examples/hawk.d.ts) 提供编辑器补全和参数类型。打包版也在 `resources/examples` 中提供这两个文件。开发和安装都无需 npm、构建步骤或修改 Hawk 源码。

- 每个文件调用一次 `hawk.define`。插件 ID 由 2 到 4 段组成，每段以小写英文字母开头，可以包含数字和短横线，中间用点连接。命令 ID 在插件内唯一。一个插件可注册 1 到 24 个命令。
- `scope: 'selection'` 注册到素材右键菜单。选区按内容 ID 去重，每次 1 到 50 个。使用 `scope: 'library'` 可在插件详情直接运行。命令的 `run({ ids, input })` 可以返回字符串或 JSON，MCP 可通过 `input` 附带文本。
- `hawk.search`、`hawk.thumbnail`、`hawk.organize` 和可选的 `hawk.visual_search` 与下方 MCP 工具共用参数和素材范围。缩略图返回 Base64。方法返回 Promise，异步操作需要 `await`。用 `if (hawk.visual_search)` 检查索引是否就绪。
- 安装包上限 512 KB。安装时在没有素材库方法的 [QuickJS](https://github.com/justjake/quickjs-emscripten) 环境中读取清单。每次调用新建独立环境，脚本不能直接使用 Node、DOM、网络、系统文件或其他插件的变量。每次命令最多调用 64 次 API，总时长上限 45 秒，返回消息最多 65,536 个字符。运行状态不跨命令保留。
- 已安装的脚本与清单存放在 `~/.config/hawk/plugins/`。启用即允许命令读取并整理本地可见素材，MCP 客户端也能执行。请检查来源。插件使用 Hawk 的 JS 接口，不能直接导入 Eagle 插件包。

## 本地 AI 搜索

首次开启需要联网下载约 412 MB 的 [SigLIP 2 量化模型和分词器](https://huggingface.co/onnx-community/siglip2-base-patch16-224-ONNX/tree/dedd1e35000301332db9d8d769b3c0f9d5af72ad)。下载后校验文件大小和 SHA-256，后续启动可离线使用。图片分析、向量索引、文本与参考图查询都在本机完成。索引生成过程中已完成的图片可以先搜。

- 顶栏选择 AI，输入「雨夜的街道」等中英文描述，按回车。
- 右键素材选择「查找相似图片」，或将参考图拖到搜索框。也可从搜索框选择本地图片，单张上限 20 MB。
- 在文件夹、标签或分类中发起查询可以限定范围。按相似度返回最多 200 个内容 ID，排除作为查询源的库内图片。清空搜索退出结果。
- 只为当前本地素材库的可见图片建立索引。使用 512 像素缩略图，内容相同的文件只编码一次。大库初次计算需要时间，新增内容每分钟检查一次。切换至远程库会暂停。
- 关闭开关会停止计算，保留缓存。模型和按库分开的 SQLite 索引保存在 `~/.config/hawk/ai/siglip2-dedd1e35/`。下载失败可关闭后重开，已校验通过的文件会复用。

## Hawk MCP

1. 在「设置 → 插件」启用 Hawk MCP，展开后点击「复制配置」。
2. 把配置中的 `mcpServers.hawk` 加入支持 Streamable HTTP 和请求头的客户端。已有其他服务时只合并这一项。地址为 `http://127.0.0.1:27411/mcp`。
3. 在 AI 客户端中尝试「查找没有标签的图片，查看前三张缩略图并按内容加标签」。启用 AI 搜索且索引就绪后，可让客户端刷新工具列表，再用自然语言找图。

开关开启后全部可用工具直接开放，无需分项授权。客户端可以读写当前本地库的可见素材，切换本地库自动跟随。没有本地库或处于远程会话时暂停。客户端可能把读取的内容发到外部模型。

| 工具 | 用途 |
| --- | --- |
| `hawk_search` | 按关键词、标签、分类、文件夹、格式或 ID 查询。用 `offset` 翻页，每页最多 50 条 |
| `hawk_thumbnail` | 读取指定素材的 512 像素 WebP 缩略图 |
| `hawk_organize` | 为最多 50 个 ID 增删标签和分类、设置星级 |
| `hawk_visual_search` | AI 索引就绪后，传入 `text` 或 `id` 查找相似图片 |
| `hawk_list_commands` | 查看已启用的插件、命令和使用范围 |
| `hawk_run_command` | 传入 `plugin`、`command` 及可选的 `ids`、`input` 执行命令 |

例如 `{"plugin":"studio.orientation","command":"summary"}` 会调用示例的统计命令。

服务使用 [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)。仅监听本机，拒绝浏览器来源。复制的配置含 Bearer 密钥，请勿粘贴到聊天或提交到仓库。关闭开关即停止监听并清除密钥，重新启用需更新客户端配置。

## 连接与采集

- 浏览器图片收集默认打开。浏览器扩展通过本机服务向当前选中的素材库保存图片，支持远程库。
- 局域网网站访问控制浏览器入口。首次开启时如无连接密钥，会自动创建。进入「设置 → 网络」管理密钥、二维码和端口。
- Hawk 远程访问控制其他设备发现和直连本机。关闭它仍可主动连接别的设备。两个局域网开关与「网络」共用同一份即时生效的配置。
