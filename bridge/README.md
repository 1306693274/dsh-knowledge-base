# dsh-kb-bridge

浏览器扩展和 DSH 之间的本地桥。给 [`extension/`](../extension) 里的扩展用：一个固定端口的本地 HTTP 服务，让扩展能采集图片、把网页上选中的内容交给 DSH 模型分析、并按你点的那一下决定写不写。

**为什么单开端口**：DSH 自己的 web 端口每次启动都变，扩展写死不了。所以这里固定 `127.0.0.1:47100`，只在本机回环地址上监听，不对局域网开放，也不连任何外部服务。

## 装

DSH → 插件 → 添加插件 → 选这个 `bridge/` 目录，然后改它的配置（`cordis.patch.yml` 里的 `config`）：

```yaml
- insert:
    - id: kb-bridge
      name: 'dsh-kb-bridge'
      config:
        port: 47100
        workspace: 'D:\my-work'                 # 工作区绝对路径
        assetsDir: 'assets'                     # 图片采集的根（相对工作区）
        knowledgeDir: 'knowledge'               # 学习结果落点（相对各分类目录）
        categories:
          design: 'agents/design'               # 分类 id → 工作区里的目录名
          dynamic: 'agents/dynamic'
          assistant: 'agents/assistant'
          finance: 'agents/finance'
          general: 'inbox'
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `port` | `47100` | 本地端口。改了要同步改扩展 `background.js` 的 `BRIDGE` |
| `workspace` | 空 | 留空则用 DSH 的默认工作目录，再不行用进程 cwd |
| `assetsDir` | `assets` | 图片采集根；下面的每个子目录就是一个可选分类 |
| `knowledgeDir` | `knowledge` | 学习结果写到 `<分类目录>/<knowledgeDir>/` |
| `categories` | 见上 | `{ id: 目录名 }` 或 `{ id: { label, dir, hint } }`；`hint` 会进给模型的判定提示 |

`categories` 就是「你有哪些知识分区」。想加一类（比如 `writing`、`research`），在这里加一条即可；模型会在分析时把内容判到这几类之一。

**分类来自目录**：`assetsDir` 下建几个文件夹，扩展里就出现几个采集分类，不用再登记。

## 接口

全部只在本机 `127.0.0.1`，没有鉴权（本地回环已经是边界）。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/ping` | 探活；返回版本、工作区、素材库路径、分类表 |
| GET | `/categories` | `assetsDir` 下的分类及各自图片数量 |
| POST | `/collect-image` | `{ base64, mediaType, category, pageTitle, pageUrl, imgUrl, name }` → 存图 |
| POST | `/learn` | `{ kind: text\|image, text \| imageBase64, mediaType, pageUrl, pageTitle }` → 返回 job id |
| GET | `/learn?id=` | 查分析状态与结果 |
| POST | `/commit` | `{ id, kind? }` → 写盘，返回落点路径 |
| GET | `/jobs` | 最近 20 个任务（调试用） |
| GET | `/status` | 运行状态 |

## 它怎么判断写哪儿

分析时用 DSH 当前的默认模型（截图学习需要多模态模型）。模型只回一个 JSON：摘要、要点、值不值得留、属于哪个分类、是知识还是规则、标题、正文。

落点 = `<工作区>/<该分类的目录>/<knowledgeDir>/<前缀><标题>.md`：

- `rule` → 文件名前缀 `规则-`，正文头部标「规则候选」
- `knowledge` → 与 `rule` 之外全部

**不会改动你现有的规则文件**：只落一份候选 md，等你确认后由人或 Agent 归并。

## 出问题时

| 现象 | 原因 |
|---|---|
| 扩展说「连不上 DSH 桥」 | DSH 没开，或端口不一致 |
| 「分类目录不存在」 | `assetsDir/<分类>` 这个文件夹得先存在 |
| 素材库是空的 | `workspace` 配错，指到了 profile 目录而不是你的工作区（`/ping` 里能看到它实际用的是哪个） |
| 截图学习报「没找到支持看图的模型」 | DSH 当前默认模型不支持图片输入，换一个多模态模型 |
| 端口被占 | 改 `port`，并同步改扩展的 `BRIDGE` |

## License

MIT