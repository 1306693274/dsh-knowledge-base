# dsh-knowledge-base

> **For people who keep their AI rules in Markdown files and lose track of them.**
> A panel for **DeepSeek Harness (DSH)** that indexes the rules, knowledge, skills and plugin lists you already have on disk — across several agents — shows them as a list and as a focusable canvas, and edits those **original files in place**. No copies, no import step.

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![release](https://img.shields.io/badge/release-v0.29.1-brightgreen.svg)](https://github.com/1306693274/dsh-knowledge-base/releases)
[![no deps](https://img.shields.io/badge/dependencies-0-informational.svg)](package.json)

**Keywords**: knowledge base · rules management · prompt / context management · markdown docs · multiple agents · DSH plugin · browser extension · local-first

**Three pieces, one repository:**

| | What | Where |
|---|---|---|
| **Knowledge base panel** | The DSH plugin — index your rules / skills / routes as a list and a canvas, edit the real files in place | this folder |
| **Browser extension** | Collect an image, a text selection or a screenshot from any page and hand it to DSH | [`extension/`](extension/README.md) |
| **Local bridge** | Local HTTP service on `127.0.0.1:47100` that the extension talks to | [`bridge/`](bridge/README.md) |

The panel works on its own. The extension + bridge are optional add-ons: they only let you *feed* the knowledge base while you browse — analyse, then write only when you click write.

**Install** — either way works:

- **Desktop app**: DSH → Plugins → Add plugin → pick this folder (or the cloned repo).
- **CLI profile**: `dsh plugin --profile web add github:1306693274/dsh-knowledge-base` — swap `web` for your own CLI profile name.

Then open **知识库 / Knowledge base** in the left sidebar. Configuration is one JSON file — see [Configuration](#configuration-the-only-thing-you-must-do).

[中文说明见下方](#中文).

---

![List view](docs/images/list.png)

<sub>Screenshot rendered with **demo data** — invented file names, not anyone's real rules.</sub>

![Canvas view](docs/images/canvas.png)

<sub>The canvas focuses on one item: upstream on the left, downstream on the right, downstream-of-downstream included.</sub>

---

### The browser extension, in two moves

![Collect an image on any page](docs/images/ext-collect.png)

<sub>Hover any image → **采** → pick a category → it lands in your asset folder. Downloaded through the browser's own session, so hotlink-protected sites work too.</sub>

![Learn from a text selection](docs/images/ext-learn.png)

<sub>Select text → **学这段** → your own DSH model reads it and summarises → you decide whether to write it. Nothing touches your files until you click a button.</sub>

Screenshots come from demo pages (`docs/images/demo-ext-*.html`) with invented content — no real site, no real knowledge base.

---

## Who this is for

- You keep rules as Markdown (`AGENTS.md`, per-agent rule folders, skills, checklists) and **have stopped keeping track** of what exists.
- You run **more than one agent** and need to know which document belongs to which one.
- You have documents that are **too long to be read reliably** and want the ones to trim surfaced, not guessed.
- You want edits to change the **real files**, not a copy that drifts.

If your knowledge lives in a database or a SaaS wiki, this plugin is not that — it is deliberately file-first.

## Why this exists

If you run more than one agent on a machine (say a writing agent, a research agent and a data agent), your real knowledge base ends up scattered: one global instruction file, per-agent rule folders, skill folders, plugin lists, and a routing table pointing at all of them.

You can no longer answer three questions by looking at the filesystem:

1. **What do I actually have?** Which of these 400 markdown files are rules, which are evidence, which are dead?
2. **Which agent does this belong to?** And who is *above* it, what is *below* it?
3. **Which of them is too big to be read reliably?** (Long-context models degrade on very long inputs, and some limits are hard truncation.)

This plugin answers all three inside DSH, without copying anything.

## Features

| | |
|---|---|
| **Real files, no copies** | The panel reads the files on disk and writes back to the same paths. Library folder only holds index cache, edit history, canvas layout, per-file overrides. |
| **Configurable categories** | Ships five example categories and assigns every document by **name-based domain inference** (not a keyword dump). Rename them, or add your own agents as more categories, in one config file. |
| **Canvas with focus** | Every file is a node. Selecting one shows **upstream → this → downstream** (and downstream of downstream). Lines are typed: route / valve / category / reference / plugin. |
| **Size & status rings** | 🔴 will be truncated (hard limit) · 🟠 long, worth trimming · 🟢 fine · ⚪ never referenced. Thresholds and rationale below. |
| **Plugin ownership** | A "which plugin belongs to which agent" document is parsed into plugin nodes you can click to read what the plugin does. |
| **Right-click → reference into a chat** | Right-click any item to drop `@"<absolute path>"` into the composer of a conversation, then type your request. |
| **Two-hop routing** | A `rules` table in `AGENTS.md` decides the domain; each domain file points at the actual document. Rendered as lines on the canvas. |
| **In-place editing** | Edit in the side panel, save, and every write is snapshotted first (restorable). Route-table edits are verified by read-back and rolled back on mismatch. |

## Install

Desktop app: **DSH → Plugins → Add plugin → pick this folder** (or the cloned repository). CLI profile:

```bash
dsh plugin --profile web add github:1306693274/dsh-knowledge-base
```

Replace `web` with your own CLI profile name; profiles owned by the desktop app (`desktop`) refuse CLI installs — use the Plugins page there.

**Optional add-ons** — the browser extension (feed the base while you browse):

1. Install the bridge the same way, picking the [`bridge/`](bridge/README.md) folder, then set `workspace` / `assetsDir` / `categories` in its config.
2. Load [`extension/`](extension/README.md) as an unpacked extension in any Chromium browser (developer mode → Load unpacked).
3. Click the extension icon — it should say it reached the bridge on port 47100.

Nothing leaves your machine: the extension talks only to `127.0.0.1`, and analysis runs through your own DSH model.

After installing, open **知识库 / Knowledge base** in the left sidebar. If the list is empty, read the next section — it is a configuration problem, never a crash.

## Configuration (the only thing you must do)

The plugin scans what you tell it to scan. Put a `知识库.json` in `~/.dsh/知识库/`:

```json
{
  "roots": { "dsh": "C:\\Users\\you\\.dsh", "pkg": "E:\\notes", "work": "E:\\workspace" },
  "sources": [
    { "cat": "general", "group": "全局指令", "root": "dsh", "path": "AGENTS.md" },
    { "cat": "general", "group": "全局技能", "root": "dsh", "path": "skills", "dir": true, "only": "SKILL.md" },
    { "cat": "design",  "group": "规则", "root": "work", "path": "design-agent", "dirOnly": true },
    { "cat": "design",  "group": "技能", "root": "work", "path": "design-agent/skills", "dir": true, "only": "SKILL.md" }
  ]
}
```

Field reference: `cat` · `root` (`dsh` / `pkg` / `work`) · `path` or `paths` · `dir` (recurse) · `dirOnly` (top level only) · `only` (single filename, e.g. `SKILL.md`).

Resolution order for the roots: plugin config → `知识库.json` → an optional path table in `~/.dsh/` → built-in default.

**Nothing configured still works.** On a fresh machine the built-in sources point at folder names that do not exist, so the plugin falls back to **auto-discovery**: it walks the workspace, keeps directories that look like an agent home (`AGENTS.md`, a `skills/` folder, or at least two markdown files), and files them under the category inferred from the folder name. You get a populated list on first launch instead of an empty one; `/discover` shows the same candidates if you want to pin them explicitly.

**For AI agents**: [`docs/AI-接入指南.md`](docs/AI-接入指南.md) is written *for an agent to execute* — field semantics, the exact table header a route table must contain, the section titles a plugin-ownership document must use, a failure lookup table, and a completion checklist. It is also served live at `GET /plugins/dsh-knowledge-base/guide`.

### Several project folders?

Most people do not keep all rules in one place — each project has its own `AGENTS.md` / `rules/` / `skills/`.
Ask the panel what is on the machine, then add the projects you want:

```bash
B=http://127.0.0.1:<port>/plugins/dsh-knowledge-base
curl -fsS "$B/discover"   # candidate folders, each with md count + whether it has AGENTS.md / skills/
curl -fsS -X POST "$B/sources" -H "content-type: application/json" \
  -d '{"sources":[{"cat":"general","group":"alpha","root":"D:/work/alpha","path":".","dir":true}]}'
```

`sources[].root` accepts an **absolute path**, so projects can live anywhere on any drive; `roots` may also carry your own keys.
The write goes to `~/.dsh/知识库/知识库.json` with a timestamped `.bak`, and duplicates are skipped.
Add projects one by one — adding a whole drive root pulls in dependencies and logs and buries the useful documents.
## Status rings and the numbers behind them

| Ring | Condition | Why |
|---|---|---|
| 🔴 hard | `AGENTS.md` > 65,536 bytes · or a `SKILL.md` `description` > 500 chars | Hard truncation: the overflow is silently cut, so the model never sees it. 100% broken, not a matter of attention. |
| 🟠 heavy | > 12,000 characters | Soft degradation: accuracy drops as input grows, and mid-context material is used less ("lost in the middle", "context rot"). A reminder line, not a law. |
| ⚪ unused | not reachable from any route, valve, or other document | Nothing reads it today. |
| 🟢 ok | everything else | |

The 12,000 threshold is an **opinionated default**, not a technical limit; the 65,536 / 500 ones come from DSH itself and are real truncation points.

## Requirements

- DeepSeek Harness desktop with plugin support (`webServer` service available).
- Node.js 20+ (no runtime dependencies — the package ships plain ESM and an ESM client bundle).

## Self-checks

```bash
node tools/check-bundle.mjs     # manifest / BOM / patch row / icon / syntax / version sync
node tools/test-portable.mjs    # a foreign machine: config-driven roots, no route table, missing path → warnings
```

Both use temporary directories and touch no user data.

## What this plugin deliberately does not do

- **Copy content.** It indexes and edits; the library folder holds no knowledge.
- **Own your sync.** Whatever syncs your files keeps doing it.
- **Install or remove plugins.** It only records which agent *owns* which plugin; management still belongs to DSH.

## Images

`docs/images/*.png` are rendered from the demo pages next to them (`docs/images/demo-*.html`) with **invented content**, so the screenshots show the layout without exposing anyone's real knowledge base. Any Chromium build works:

```bash
# panel views: 1240×720 at 1.5x
msedge --headless=new --window-size=1240,720 --force-device-scale-factor=1.5 \
  --screenshot=docs/images/canvas.png docs/images/demo-canvas.html

# extension views: fixed 1600×1000 canvas, crop to 1600×900 afterwards
msedge --headless=new --window-size=1600,1000 \
  --screenshot=docs/images/ext-collect.png docs/images/demo-ext-collect.html
```

## License

MIT — see [LICENSE](LICENSE).

---

<a id="中文"></a>
## 中文

**适合谁**：规则/知识就以 Markdown 存在本机、并且已经理不清有哪些、哪条属于哪个 Agent、哪些长得读不全的人。

**这是什么**：一个挂在 DSH 左栏的「知识库」面板。把你机器上**已经存在**的规则、知识、技能、插件清单、路由表汇总成一个列表 + 一张无限画布，并且**就地改原文件**——不复制、不导入。

**界面长这样**（示例数据，不是任何人的真实规则）：

![列表](docs/images/list.png)

![画布](docs/images/canvas.png)

**浏览器扩展长这样**（同样是示例内容，不是任何人的真实网页）：

![采集图片](docs/images/ext-collect.png)

鼠标停在网页图片上半秒 → 出现「采」→ 选分类 → 存进素材库；图片是带浏览器登录态抓的，防盗链的站也能存。

![选中文字学习](docs/images/ext-learn.png)

选中一段文字 → 出现「学这段」→ 交给 DSH 分析 → 面板里出摘要、要点、值不值得留；**点「写进知识」才会落盘**，不点就什么都不写。

**为什么需要它**：一台机器上跑好几个 Agent 时，真正的知识库散在好几十个目录里：全局指令、每个 Agent 的规则目录、技能目录、插件清单、路由表。光看文件系统已经回答不了三个问题——我到底有哪些？这条属于哪个 Agent、它的上级和下级是谁？哪几份已经大到模型读不全？

**能干什么**：

- 五类归属（通用 / 设计 / 动态 / 助手 / 金融），分类可配置，加新 Agent 只改配置
- 画布聚焦：选中一条，看得到 **上级 → 它 → 下级**（下级还有下级也会展开）
- 四色状态圈：🔴 必被截断 / 🟠 偏长该精简 / 🟢 合适 / ⚪ 没被引用
- 插件归属：从「哪个 Agent 独占哪些插件」的文档里解析出插件条目，**一个插件一条**——归属看表格最后一列（谁在用 / 归属提示）点名的 Agent，列表里标 `插件·独占` / `插件·共用`，画布上挂在该 Agent 的归属文档下面，点开看它干什么、写在哪份文档
- 右键引用：把 `@"绝对路径"` 直接放进对话输入框，接着写要求
- 两跳路由：`AGENTS.md` 里先判领域，再跳到该领域的路由文件，画布上画成线
- 就地编辑 + 历史快照：改坏了能退；改路由表会回读校验，不一致自动回滚

**怎么装**：桌面版走「DSH → 插件 → 添加插件 → 选这个文件夹（或 clone 下来的仓库）」；命令行 profile 用 `dsh plugin --profile web add github:1306693274/dsh-knowledge-base`（`web` 换成你自己的 profile 名，桌面版管的 `desktop` 不允许命令行装）。

**装完要做的唯一一件事**：在 `~/.dsh/知识库/知识库.json` 里告诉它扫哪些目录（字段见上面的英文节）。没配也能跑，会用一份最小默认并在界面顶部提示哪个根没接上，不会白屏。

**可选的另一半（上网时往里收东西）**：仓库里还带两份东西——[`extension/`](extension/README.md)（Chromium 浏览器扩展：在网页上采集图片、选中文字或截图交给 DSH 分析）和 [`bridge/`](bridge/README.md)（本地桥，固定端口 47100，是扩展唯一连的东西）。用法是先装桥、再在浏览器「开发者模式 → 加载已解压的扩展程序」里选 `extension/`。分析结果不会自动落盘，**你点「写进知识 / 写进规则」才写**。数据只走本机回环，分析用你自己的 DSH 模型。

**给 AI 的一张说明**：[`docs/AI-接入指南.md`](docs/AI-接入指南.md) 是写给 AI 照着做的（字段语义、路由表表头必须含哪几个字、插件归属文档的小节标题要求、失败对照表、完工清单），也可以直接 `GET /plugins/dsh-knowledge-base/guide` 取。