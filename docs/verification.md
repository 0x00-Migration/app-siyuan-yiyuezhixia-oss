# 自检记录（选手侧）

这里记录本仓库 `main` 的实际自检结果，方便对照 README 的“核心功能怎么验”和“新功能”。
**这是选手侧自检，不等于主办方验收。** 官方会在干净 Dopame OS 上重新安装、操作、复核。

## 环境

| 项 | 值 |
|---|---|
| 系统 | Dopame OS，`IMAGE_VERSION=2026.11.22`，内核 `7.3.5-1-ackernel` |
| 虚拟化 | VMware Workstation Pro，2 核 / 4 GB / UEFI / NAT |
| acdev | 1.2.3 |
| Bun | 1.4.5 |
| 上游 | SiYuan `v3.8.12`（`c901a60323f3ad22867145f16ace0cface627b5a`） |

## 一、三套 E2E

```
acdev test e2e/actions.e2e.ts e2e/siyuan.e2e.ts e2e/features.e2e.ts --workers 1 --trace
```

| 文件 | 覆盖 | 耗时 | 结果 |
|---|---|---:|---|
| `e2e/actions.e2e.ts` | 4 个 actions + 刷新后仍在 | 31.0 s | pass |
| `e2e/siyuan.e2e.ts` | 新建笔记本/文档、块编辑、块引用+反链、全文搜索 | 154.8 s | pass |
| `e2e/features.e2e.ts` | 状态页、备份保留、体检、导出/快照 | 87.0 s | pass |

汇总：`3 tests in 3 files: 3 passed, 0 failed`。

这条结果是在**从 GitHub 重新下载 `main`** 之后跑的（不是本地工作目录），
下载包 128,662,708 字节，`runtime/kernel.gz` 与 `runtime/site.tar.gz` 的 SHA-256 与本地一致。

## 二、四条核心功能

| # | 功能 | 怎么验的 | 结果 |
|---|---|---|---|
| 1 | 新建笔记本和文档 | 菜单“更多”→“新建笔记本”→输入名称→确定；悬停笔记本→“新建子文档” | PASS |
| 2 | 块编辑标题/列表/代码块 | `# ` / `- ` / `Ctrl+Shift+K`，断言 `data-type` 为 `NodeHeading`、`NodeList`、`NodeCodeBlock` | PASS |
| 3 | `((` 块引用 + 反链 | 文档甲引用文档乙的块，断言出现 `block-ref`，`list_backlinks` 计数 ≥1 | PASS |
| 4 | 全文搜索 | `Ctrl+P` 输入标记，结果列表出现命中块 | PASS |

## 三、四个 actions

在一个**没有任何笔记本**的空工作空间里直接调用：

```
POST /__siyuan/action/create_page
{"notebook":"会议记录","path":"/周会","markdown":"# 周会\n\n- 事项一"}
→ {"ok":true,"output":{"id":"20261204051058-h9o96fm","path":"/周会","notebook":"20261204051058-9npfv63"}}

POST /__siyuan/action/append_block
{"path":"/周会","markdown":"追加段落 独特标记ABC"}
→ {"ok":true,"output":{"blockId":"20261204051058-1mvp5rj"}}

POST /__siyuan/action/search_notes
{"query":"独特标记ABC","limit":5}
→ {"ok":true,"output":{"count":1,"blocks":[{"content":"追加段落 独特标记ABC","path":"/周会"}]}}

POST /__siyuan/action/list_backlinks
{"path":"/周会"}
→ {"ok":true,"output":{"count":0,"backlinks":[],"mentions":[]}}
```

`create_page` 在没有笔记本时会自动创建（默认“默认笔记本”，指定名字则创建该名字的笔记本）。

## 四、四个新功能

| # | 功能 | 验证 |
|---|---|---|
| 1 | 运行状态与一键备份 | `/__siyuan/status` 含“运行状态与备份”“内核状态”；点“立即备份”后数量 +1 |
| 2 | 自动备份与保留 7 份 | 连续 8 次 `POST /__siyuan/backup`，`/__siyuan/health` 的 `backups` 在 1..7 |
| 3 | 知识库体检 | 新建空文档后 `/__siyuan/report` 出现“空页探针”“空文档” |
| 4 | 整库导出 + 快照 | `/__siyuan/export`、`/__siyuan/snapshot` 返回 gzip 且字节数 >100 |

## 五、空数据冷启动

全新应用数据目录、直接起构建产物：

```
COLD_START_MS=4728
{"ok":true,"phase":"ready","stage":"就绪","backups":0,"version":"3.8.12"}
```

- 解压网页资源 1,562 ms
- 解压内核（约 171 MB）3,444 ms
- 内核就绪 737 ms
- 应用日志里的总计 4,188 ms（外部计时 4,728 ms）

## 六、按名字定位控件（总管能操作）

用与总管相同的 `getByRole(role, { name })` 方式，不依赖 CSS 选择器：

```
YES  button "打开思源工具菜单"
YES  textbox "文档标题"
YES  textbox "笔记正文，可直接输入 Markdown"
YES  textbox "全文搜索输入框"
```

页面上可见的关键控件（节选）：

| 控件 | role | 名字 |
|---|---|---|
| 全局搜索 | button | `全局搜索 Ctrl+P` |
| 新建文档 | button | `新建文档` |
| 文档树“更多” | button | `更多` |
| 正文 | textbox | `笔记正文，可直接输入 Markdown` |
| 文档标题 | textbox | `文档标题` |
| 搜索输入框 | textarea | `全文搜索输入框` |
| 工具菜单 | button | `打开思源工具菜单` |

`笔记正文`、`文档标题`、`全文搜索输入框`、`打开思源工具菜单` 是本适配层补的；
其余是上游自带的 `aria-label`，适配层补了 `role="button"`。

## 七、构建

```
$ acdev check --platform linux
ok: siyuan, app (acde.config.jsonc)
ok: linux (session, desktop, standalone): every required capability is there

$ acdev build
warning: app siyuan: its backend is 125 MB; is backend.files carrying only what it uses?
acdev: built app siyuan into .acde
```

125 MB 警告是预期的：`backend.files: ["runtime"]` 把内核和网页端一起带进后端包。

## 八、已知问题

- 首次启动要解压约 171 MB 内核和约 108 MB 网页资源，冷启动通常 5–20 秒（本机 4.7 秒）。
- 内核会在 `~/.config/siyuan/` 写少量运行时状态（最近工作空间、端口、cookie 密钥、日志）；
  笔记和备份仍在应用数据目录。这是上游内核的固定行为。
- 只提供 Linux x86_64 内核；只提供网页模式，不含 Electron 桌面专有能力。
- 备份和整库导出依赖系统 `tar`。
- 启动日志里的 `pandoc ... unavailable` 只影响 Word/PDF 导出，不影响本题功能。
