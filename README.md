# SiYuan for Dopame OS

思源笔记（SiYuan）是块级笔记与双链知识库。本仓库把上游 SiYuan 的 Go 内核和网页端
打包成 Dopame OS 应用：只安装本应用，就能在干净系统里新建笔记本和文档、用块编辑
标题/列表/代码块、用 `((` 建立块引用并在反链中看到、用全文搜索找到内容。

## 原项目

- 地址：https://github.com/siyuan-note/siyuan
- 版本：tag `v3.8.12`，提交 `c901a60323f3ad22867145f16ace0cface627b5a`
- 许可证：AGPL-3.0（见 [LICENSE](./LICENSE)，版权归 SiYuan 作者及贡献者）
- 随包第三方组件与许可证：`runtime/THIRD_PARTY_NOTICES.md`

本仓库不是 SiYuan 官方发行版，只做 Dopame OS 的运行适配。

## 改了什么

1. **把 Linux x86_64 内核随包携带**
   - `runtime/kernel.gz` 是上游 `siyuan-kernel`（Linux x86_64）的 gzip，首次启动解压到
     应用数据目录的 `bin/siyuan-kernel`（约 171 MB）。
   - 原因：上游内核是 Go 原生程序，Dopame OS 不能假设系统预装 SiYuan，也不能联网下载。

2. **把网页端随包携带**
   - `runtime/site.tar.gz` 是上游 `stage/`、`appearance/`、`guide/` 的打包，首次启动解压到
     应用数据目录的 `site/`。
   - 原因：只使用 SiYuan 的浏览器/网页模式，不打包 Electron 桌面壳；桌面专有功能不提供。

3. **新增薄后端 `server.ts`**
   - 用 Bun 启动内核：`siyuan-kernel serve --wd <site> --workspace <data>/workspace
     --port <随机回环端口> --lang zh-CN`。
   - 反向代理 HTTP 和 WebSocket 到内核；浏览器只访问应用后端，不直接访问内核端口。
   - 首次启动解压内核和网页资源；内核异常退出时最多自动重启 5 次；启动期返回中文进度页，
     失败时返回可重试的错误页。
   - 数据目录由 `ACDE_APP_DATA` 指定（未设置时用应用目录下的 `data/`），工作空间固定在
     `<data>/workspace`，重启后笔记仍在。

4. **新增可访问性与工具入口**
   - 给原生 `div/span` 控件补 `role="button"`、`aria-label`；给正文和标题补
     `role="textbox"`，让总管 AI 能按名称定位“文档标题”“笔记正文”“全文搜索输入框”。
   - 右下角新增“工具”面板，可打开运行状态、知识库体检、整库导出和快照下载。

5. **新增 4 个功能**（详见下文“新功能”）
   - 运行状态与一键备份
   - 自动备份与 7 份保留
   - 知识库体检（孤页/空文档/断链）
   - 整库 Markdown 导出与工作空间快照下载

6. **新增 4 个总管 actions**
   - `create_page`、`append_block`、`search_notes`、`list_backlinks`，声明在
     `acde.config.jsonc`，由注入页面的 `acde:actions` 注册。

## 服务与通信

本应用没有外部服务依赖，也不需要现场安装数据库。

| 组件 | 位置 | 监听 | 说明 |
|---|---|---|---|
| 薄后端 | `server.ts` → `server.js` | `0.0.0.0:3000`（由平台分配） | 唯一对外入口 |
| SiYuan 内核 | `<data>/bin/siyuan-kernel` | `127.0.0.1:<随机端口>` | Go 内核，SQLite |
| 网页端 | `<data>/site/` | 由内核提供 | 浏览器模式 |

- 后端把 HTTP 请求和 `/ws` WebSocket 原样代理到内核；转发时把 `Host`/`Origin` 改写为
  内核的回环地址，并剥掉 `x-forwarded-*`，避免内核拒绝代理请求。
- 内核只监听回环地址（`networkServe=false`），不会在局域网暴露。
- 没有 Redis、MongoDB、PostgreSQL 等外部依赖；数据全部在应用数据目录。

## 核心功能怎么验

以下步骤在干净数据目录、只安装本应用的 Dopame OS 上执行。首次启动需要解压内核和网页
资源，通常 5–20 秒；页面会自动刷新。

1. **新建笔记本和文档**
   - 左侧“文档”面板右上角“更多”（`aria-label="更多"`）→“新建笔记本”→ 输入名称 →
     确定。
   - 悬停新笔记本 → 点“新建子文档”（`aria-label="新建子文档"`）→ 打开空白文档。
   - 预期：左侧出现新笔记本，文档在新标签页打开，标题可编辑。

2. **用块编辑标题、列表、代码块**
   - 在正文输入 `# 标题` 回车 → 变成一级标题块。
   - 输入 `- 列表项` 回车 → 变成列表块；继续输入第二项。
   - 输入三个反引号并回车 → 变成代码块；输入 `console.log(1)`。
   - 预期：三种块的 `data-type` 分别为 `NodeHeading`、`NodeList`、`NodeCodeBlock`，
     刷新后仍在。

3. **用 `((` 引用另一篇文档的块，反链里出现**
   - 在文档乙输入一段带独特标记的内容，例如“被引用的块内容 独特标记XYZ”。
   - 在文档甲输入 `((`，输入“独特标记”，在提示里选中文档乙的块并回车。
   - 打开文档乙，按 `Alt+7` 打开反向链接面板。
   - 预期：文档甲出现块引用；文档乙的反链面板出现文档甲，计数为 1。

4. **全文搜索找到内容**
   - 按 `Ctrl+P` 打开全局搜索，在“全文搜索输入框”输入“独特标记”。
   - 预期：结果列表出现文档乙中的命中块，预览高亮关键词；点击可跳到对应文档。

## 新功能

每条都可以从右下角“工具”面板进入，也可以直接访问对应地址。

### 1. 运行状态与一键备份（+5）

- 入口：右下角“工具”→“运行状态与备份”，或 `/__siyuan/status`。
- 内容：内核状态、PID、回环端口、运行时长、工作空间大小、备份数量、最近备份、版本。
- 验证：打开页面能看到“内核状态：就绪”；点“立即备份”后备份数量 +1，并出现新的
  `workspace-*.tar.gz`。
- 与上游差异：上游没有这个面向部署的状态页和手动备份按钮。

### 2. 自动备份与 7 份保留（+5）

- 启动 5 分钟后首次自动备份，之后每 6 小时一次；备份放在 `<data>/backups/`，只保留最近
  7 份，超过的自动删除。
- 验证：`GET /__siyuan/health` 的 `backups` 字段会显示当前份数；`/__siyuan/status` 显示
  “备份数量”和“最近备份”。
- 与上游差异：上游的“数据历史”是文档级快照，不提供整工作空间的定时打包与保留策略。

### 3. 知识库体检（+5）

- 入口：右下角“工具”→“知识库体检”，或 `/__siyuan/report`。
- 统计并列出：
  - 孤页：没有任何反链的文档；
  - 空文档：除文档根块外没有非空正文块；
  - 断链：`refs` 表里引用目标已不存在的记录。
- 验证：新建一个没有任何正文和反链的文档，刷新体检页，“孤页”和“空文档”各 +1。
- 与上游差异：上游有反链面板和关系图，但没有把孤页/空文档/断链汇总成体检报告。

### 4. 整库 Markdown 导出与快照下载（+5）

- 入口：右下角“工具”→“整库导出 Markdown”/“下载最新快照”，或
  `/__siyuan/export`、`/__siyuan/snapshot`。
- 整库导出：遍历所有文档，调用内核 `exportMdContent`，按文档路径写成 `.md`，再打包为
  `siyuan-markdown-<时间>.tar.gz`。
- 快照下载：没有备份时先创建一份，再下载最新的 `workspace-*.tar.gz`。
- 验证：下载导出包，解压后能看到与文档树同名的 `.md` 文件，内容与正文一致；下载快照
  解压后包含 `workspace/`。
- 与上游差异：上游可以单篇导出，但没有“一条命令导出整库 Markdown”和“下载工作空间快照”
  的 HTTP 入口。

## 给总管 AI 的 actions

`acde.config.jsonc` 声明了 4 个 action，页面加载时通过 `acde:actions` 注册。参数和返回：

| action | 参数 | 返回 | 覆盖核心功能 |
|---|---|---|---|
| `create_page` | `path`（如 `/项目计划`）、`markdown`、可选 `notebook`（笔记本名称，不存在时自动创建） | `id`、`path`、`notebook` | 1 新建文档 |
| `append_block` | `path`、`markdown` | `id`、`blockId` | 2 块编辑 |
| `search_notes` | `query`、`limit` | `count`、`blocks[]` | 4 全文搜索 |
| `list_backlinks` | `path` | `count`、`backlinks[]`、`mentions[]` | 3 块引用/反链 |

示例（应用内同源调用）：

```js
await fetch('/__siyuan/action/create_page', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ path: '/会议记录', markdown: '# 周会\n\n- 事项一' }),
})
```

## 构建与自测

```sh
acdev check
acdev build
acdev test e2e/actions.e2e.ts e2e/siyuan.e2e.ts e2e/features.e2e.ts --workers 1
```

- `acdev check`：校验 `acde.config.jsonc`、入口、actions 和平台能力。
- `acdev build`：产出 `.acde/` 安装包（含 `runtime/kernel.gz`、`runtime/site.tar.gz`）。
- `acdev test`：在隔离数据目录启动应用，分别验证四条核心功能、4 个 actions 和 4 个新功能。

本仓库当前 `main` 的自检结果见 [`docs/verification.md`](./docs/verification.md)。
这是选手侧自检，不等于主办方验收；官方会在干净 Dopame OS 上重新安装、操作和复核。

## 已知问题与限制

- 只提供 Linux x86_64 内核；Windows/macOS 需要换成对应平台的内核，当前包不支持。
- 只提供网页模式；Electron 桌面专有能力（如本地字体扫描、部分系统集成、桌面端 PDF 导出）
  不在本次范围内。
- 首次启动要解压约 171 MB 内核和网页资源，冷启动通常 5–20 秒；之后重启通常几秒。
- 备份和导出使用系统 `tar`；Dopame OS 自带 `tar`，其他精简系统需自行确认。
- 整库导出按文档路径生成文件名；同名文档会追加块 id 以避免覆盖。
- 体检报告最多展示前 100 条，避免大工作空间页面过长。
- 内核还会在用户配置目录 `~/.config/siyuan/` 写少量运行时状态（最近工作空间
  `workspace.json`、`port.json`、`cookie.key`、`kernel.log`）。这是上游内核的固定
  行为；笔记、备份和导出的数据仍在应用数据目录。
- 未实现云端同步、账号体系、多人协同；这些是上游付费/桌面能力，本题不要求。

## AI 工具说明

- 使用 OpenAI Codex（GPT-5 系列）完成代码阅读、适配层实现、接口排查和文档撰写。
- 使用 Playwright（Microsoft Edge headless）在 VMware 中的 Dopame OS 上做真实界面验证。
- 没有把密钥、账号或远程网页嵌入应用；运行时不依赖任何 AI 服务或外网。

## 许可证

本仓库的适配层代码按 AGPL-3.0 发布；上游 SiYuan 代码、内核、网页资源、字体和第三方组件
仍归各自作者所有，许可证见 `LICENSE` 与 `runtime/THIRD_PARTY_NOTICES.md`。
