/**
 * 知识库（dsh-knowledge-base）
 *
 * 定位：把规则 / 流程 / 技能 / 阀门 / 路由汇总到一个页面里就地查看和修改。
 * 硬约束：**不复制、不建副本**——库里只存索引、关联、快照、布局；正文永远是磁盘上原来那份文件。
 *
 * 收录口径：
 *   core = 规则 / 流程 / 口径 / 知识 / 经验 / 技能 / 索引 / 阀门 —— 默认可见
 *   ref  = 原始简报 / 学习摘录 / 案例实测 / 报告 / 日志 / 项目交付 / 外部收藏 —— 默认隐藏
 * 归属（领域）：design 平面视觉 / dynamic 动态影像 / finance 金融 / assistant 助手（社交·采集·网页·机器人）/ general 其余
 *   分类表与领域词可被 `~\.dsh\知识库\分类.json` 覆盖（以后新增 Agent 只改配置文件）。
 */

import { readFile, writeFile, mkdir, readdir, stat, copyFile, rename, unlink, rm } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync, writeFileSync, unlinkSync, copyFileSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-knowledge-base'
export const inject = []

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const GUIDE_FILE = path.join(PLUGIN_DIR, 'docs', 'AI-接入指南.md')

const state = { warnings: [] }
const ROUTE = '/plugins/dsh-knowledge-base'
const VERSION = '0.29.1'
const MAX_FILES = 8000
// 文件体量阈值（字符数）：超过 HEAVY_CHARS 标红，提示「AI 读全文容易执行不到位，该精简」
const HEAVY_CHARS = 12000
// 硬上限：AGENTS.md 超过 agent-instructions 的 maxBytes 会被静默截尾（这一类 100% 出问题 → 红圈）
const HARD_AGENTS_BYTES = 65536
// 硬上限：SKILL.md 的 description 超 500 字会被截断（audit-skills-rules.mjs 第 7 类已在判）
const HARD_SKILL_DESC = 500
const SKIP_DIRS = new Set([
  'node_modules', '.venv', '__pycache__', 'backups', '.git', '.runtime',
  'site-packages', 'dist', '.dsh-link', 'venvs', 'cache', 'runs',
])
const SKIP_DIR_PATHS = [
  '05-新电脑配置', '14-技能归档-2026-11-14', '技能归档', '15-外部参考',
  '工具与归档', '历史对话（脱敏）',
]

/* ── 小工具 ───────────────────────────────────────────────── */

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('body-too-large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => { try { resolve(Buffer.concat(chunks).toString('utf8')) } catch (error) { reject(error) } })
    req.on('error', reject)
  })
}

function encodeId(rootKey, relPath) {
  return Buffer.from(`${rootKey}|${relPath}`, 'utf8').toString('base64url')
}

/** 根解析：rootKey 既可以是内置名（dsh/pkg/work），也可以是绝对路径（多项目文件夹） */
function resolveRoot(roots, rootKey) {
  if (!rootKey) return ''
  if (path.isAbsolute(String(rootKey))) return String(rootKey)
  return roots[rootKey] ?? ''
}

/** 扫一遍候选知识目录（路由与 auto 接线共用同一套判据） */
function discoveredFor(roots, overrideBases) {
  const bases = []
  if (overrideBases?.length) bases.push(...overrideBases)
  else for (const key of ['work', 'pkg']) if (roots[key]) bases.push(roots[key])
  if (!overrideBases?.length) {
    const home = os.homedir()
    for (const name of ['Documents', 'Desktop', 'Projects', 'workspace', 'code', 'dev']) {
      const guess = path.join(home, name)
      if (existsSync(guess)) bases.push(guess)
    }
  }
  const skip = /^(node_modules|\.git|\.venv|venv|__pycache__|dist|build|out|target|\.next|\.cache|backups|history|logs)$/i
  const found = []
  const seen = new Set()
  const walk = (dir, depth) => {
    if (depth > 3 || found.length > 300) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    let md = 0
    let hasAgents = false
    let skillDirs = 0
    for (const entry of entries) {
      if (entry.isFile() && /\.md$/i.test(entry.name)) {
  md += 1
  if (/^AGENTS\.md$/i.test(entry.name)) hasAgents = true
      }
      if (entry.isDirectory() && /^(skills|技能)$/i.test(entry.name)) skillDirs += 1
    }
    if (md >= 2 || hasAgents || skillDirs) {
      const key = dir.toLowerCase()
      if (!seen.has(key)) {
  seen.add(key)
  found.push({ path: dir, md, hasAgents, hasSkills: Boolean(skillDirs), depth })
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (skip.test(entry.name) || entry.name.startsWith('.')) continue
      // 第三方仓库/工具自带的文档目录不算「你的知识」（没有 AGENTS.md 时跳过）
      if (/^(docs?|文档|references?|参考|examples?|示例|samples?|sites?|wiki)$/i.test(entry.name)) continue
      walk(path.join(dir, entry.name), depth + 1)
    }
  }
  for (const base of bases) if (base && existsSync(base)) walk(base, 0)
  // 被上层目录覆盖的深层候选去掉（父目录已经是一条 source 时，子目录重复没意义）
  const covered = (inner, outer) => inner !== outer && inner.toLowerCase().startsWith(outer.toLowerCase().replace(/[\\/]+$/, '') + path.sep.toLowerCase())
  const pruned = found.filter((item) => !found.some((other) => other !== item && other.md >= item.md && covered(item.path, other.path)))
  pruned.sort((left, right) => right.md - left.md)

  return pruned.map((item) => ({ ...item, cat: inferCat(item.path, path.basename(item.path), 'general').cat }))
}
function decodeId(id) {
  const raw = Buffer.from(String(id), 'base64url').toString('utf8')
  const index = raw.indexOf('|')
  if (index < 0) throw new Error('bad-id')
  return { rootKey: raw.slice(0, index), relPath: raw.slice(index + 1) }
}

function safeJoin(base, rel) {
  const target = path.resolve(base, rel)
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error('path-escape')
  return target
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/* ── 逻辑根：两台电脑盘符不同，按 本机路径.md 解析 ───────── */

function readPathTable(dshRoot) {
  const file = path.join(dshRoot, '本机路径.md')
  const table = {}
  if (!existsSync(file)) return table
  try {
    const text = readFileSync(file, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^[-\s*]*[^\s=]+[^=]*=\s*`?([A-Za-z]:[\\/][^`\n]*)`?/)
      if (!match) continue
      if (/\bPKG\b/.test(line)) table.pkg = match[1].trim()
      else if (/\bIMPORTANT\b/.test(line)) table.important = match[1].trim()
      else if (/\bWORK\b/.test(line)) table.work = match[1].trim()
      else if (/\bDSH\b/.test(line)) table.dsh = match[1].trim()
      else if (/\bMNEMON\b/.test(line)) table.mnemon = match[1].trim()
    }
  } catch { /* 读不出来就退回默认 */ }
  return table
}

/* ── 分类与来源 ───────────────────────────────────────────── */

const DEFAULT_CATEGORIES = [
  { id: 'general', label: '通用' },
  { id: 'design', label: '设计 Agent' },
  { id: 'dynamic', label: '动态 Agent' },
  { id: 'assistant', label: '助手 Agent' },
  { id: 'finance', label: '金融 Agent' },
]

let CATEGORIES = DEFAULT_CATEGORIES.slice()

const DEFAULT_SOURCES = [
  // 这是一份「最小示例」：真正的目录用 ~/.dsh/知识库/知识库.json 配（见 docs/AI-接入指南.md）。
  // 不配也能跑：会扫下面这几处，其余分类为空，界面会提示哪个根没接上。
  { cat: 'general', group: '全局指令', root: 'dsh', path: 'AGENTS.md' },
  { cat: 'general', group: '全局技能', root: 'dsh', path: 'skills', dir: true, only: 'SKILL.md' },
  { cat: 'general', group: '规则', root: 'pkg', path: 'rules', dir: true },
  { cat: 'general', group: '经验', root: 'pkg', path: 'notes', dir: true },

  // 每个 Agent 一类：把它的目录配到对应 cat 上即可（Agent 多了就在 分类.json 里加一条）
  { cat: 'design', group: '根目录规则与流程', root: 'work', path: 'design-agent', dirOnly: true },
  { cat: 'design', group: '技能', root: 'work', path: 'design-agent/skills', dir: true, only: 'SKILL.md' },
  { cat: 'dynamic', group: '根目录规则与流程', root: 'work', path: 'dynamic-agent', dirOnly: true },
  { cat: 'dynamic', group: '技能', root: 'work', path: 'dynamic-agent/skills', dir: true, only: 'SKILL.md' },
  { cat: 'assistant', group: '根目录规则与流程', root: 'work', path: 'assistant-agent', dirOnly: true },
  { cat: 'assistant', group: '技能', root: 'work', path: 'assistant-agent/skills', dir: true, only: 'SKILL.md' },
  { cat: 'finance', group: '根目录规则与流程', root: 'work', path: 'finance-agent', dirOnly: true },
]

/* ── 归属推断：按领域判，不是一个词表 ─────────────────────── */

// 运行时可变：由 ~/.dsh/知识库/知识库.json 覆盖（别人的目录结构和我不一样，换机器只改配置不改代码）
let SOURCES = DEFAULT_SOURCES.slice()

const DEFAULT_DOMAIN_KEYWORDS = [
  // 示例词表：按需要改成你自己的领域词（正则源字符串，顺序即优先级）
  { cat: 'design', pattern: /封面|海报|主视觉|版式|配色|字体|logo|PSD|图片|修图|出图/, reason: '静态视觉交付物 → 平面视觉' },
  { cat: 'design', pattern: /design|poster|layout|cover|palette/i, reason: '命名指向平面视觉领域' },
  { cat: 'dynamic', pattern: /视频|动画|分镜|运镜|剪辑|渲染|建模|三维|\b3D\b|C4D|Blender/, reason: '命名指向动态影像领域' },
  { cat: 'dynamic', pattern: /video|anim|render|motion|timeline/i, reason: '命名指向动态影像领域' },
  { cat: 'finance', pattern: /交易|投研|行情|财报|量化|回测|策略|仓位|K线|股票|基金/, reason: '命名指向金融领域' },
  { cat: 'finance', pattern: /trading|market|quant|portfolio/i, reason: '命名指向金融领域' },
  { cat: 'assistant', pattern: /社交|采集|抓取|网页|浏览器|机器人|搜索|收藏/, reason: '命名指向助手（社交/采集/网页/机器人）领域' },
  { cat: 'assistant', pattern: /scrap|crawl|browser|bot|collect/i, reason: '命名指向助手领域' },
]

const DOMAIN_CONFIG_VERSION = 2
let DOMAIN_KEYWORDS = DEFAULT_DOMAIN_KEYWORDS.slice()

function inferCat(rel, baseName, fallback) {
  const text = baseName + ' ' + rel
  for (const hint of DOMAIN_KEYWORDS) if (hint.pattern.test(text)) return { cat: hint.cat, reason: hint.reason }
  return { cat: fallback, reason: '' }
}

/** 自检用：给定路径与文件名，返回它会被归到哪个领域 */
export function __inferCat(rel, baseName, fallback = 'general') {
  return inferCat(rel, baseName, fallback)
}

/** 自检用：等分类.json 加载完（异步），确保测的是真机同一套词表 */
export async function __loadDomainConfig(libraryDir) {
  await loadDomainConfig(libraryDir ?? path.join(os.homedir(), '.dsh', '知识库'))
}

/** 自检用：当前生效的分类表 */
export function __categories() {
  return CATEGORIES.map((item) => ({ ...item }))
}

/**
 * 读用户配置的分类文件，覆盖分类表与领域词（以后新增 Agent 只改这个 JSON）。
 * keywords 支持数组（推荐，顺序即优先级）或对象；文件不存在时按默认值自动生成一份。
 */
async function loadDomainConfig(libraryDir) {
  const file = path.join(libraryDir, '分类.json')
  try {
    await mkdir(libraryDir, { recursive: true })
    if (!existsSync(file)) {
      const template = {
        _说明: '改这个文件就能新增 Agent 分类或调整领域词；改完在知识库里点「重新扫描」。keywords 顺序即优先级（先匹配到的算）。',
        _defaultsVersion: DOMAIN_CONFIG_VERSION,
        categories: DEFAULT_CATEGORIES,
        keywords: DEFAULT_DOMAIN_KEYWORDS.map((item) => ({ cat: item.cat, pattern: item.pattern.source, reason: item.reason })),
      }
      await writeFile(file, JSON.stringify(template, null, 2) + '\n', 'utf8')
      return
    }
    const data = JSON.parse(await readFile(file, 'utf8'))
    if (Array.isArray(data.categories) && data.categories.length) {
      CATEGORIES = data.categories.map((item) => ({ id: String(item.id), label: String(item.label) }))
    }
    // 词表有升级 → 用代码里的最新默认词（用户自己加的分类保留；用户的领域词自定义会被默认词覆盖，属预期）
    if (data._defaultsVersion !== DOMAIN_CONFIG_VERSION) {
      DOMAIN_KEYWORDS = DEFAULT_DOMAIN_KEYWORDS.slice()
      const next = {
        _说明: data._说明 ?? '改这个文件就能新增 Agent 分类或调整领域词；改完在知识库里点「重新扫描」。',
        _defaultsVersion: DOMAIN_CONFIG_VERSION,
        categories: data.categories ?? DEFAULT_CATEGORIES,
        keywords: DEFAULT_DOMAIN_KEYWORDS.map((item) => ({ cat: item.cat, pattern: item.pattern.source, reason: item.reason })),
      }
      await writeFile(file, JSON.stringify(next, null, 2) + '\n', 'utf8')
      return
    }
    if (Array.isArray(data.keywords) && data.keywords.length) {
      DOMAIN_KEYWORDS = data.keywords.map((entry) => ({
        cat: String(entry.cat),
        pattern: new RegExp(String(entry.pattern), 'i'),
        reason: String(entry.reason ?? '配置文件指定'),
      }))
    } else if (data.keywords && typeof data.keywords === 'object') {
      DOMAIN_KEYWORDS = Object.entries(data.keywords).map(([cat, entry]) => ({
        cat,
        pattern: new RegExp(String(entry.pattern), 'i'),
        reason: String(entry.reason ?? '配置文件指定'),
      }))
    }
  } catch (error) {
    console.log('[knowledge-base] 分类.json 读不了，按默认分类走：', error?.message)
  }
}

/* ── 插件实体：从「插件归属」文档的表格里抽出来 ─────────── */

/* 插件归属：文档表格的最后一列写的是「谁在用 / 归属提示 / 备注」。
   里面点名哪个 Agent，这条插件就归哪个 Agent —— 不按「哪份文档列出它」算
   （2026-11-27 用户纠正：mcp-photon / mcp-photoshop 是设计 Agent 的、
   mcp-wechat 是助手 Agent 的、mcp-c4d 是动态 Agent 的，不能因为列在「通用与全局」里就算通用）。 */
const AGENT_HINT = [
  [/设计\s{0,2}Agent/, 'design'],
  [/动态\s{0,2}Agent/, 'dynamic'],
  [/助手\s{0,2}Agent/, 'assistant'],
  [/金融\s{0,2}Agent/, 'finance'],
]
function ownerHintOf(cell) {
  const text = String(cell ?? '').replace(/`/g, '').replace(/\*\*/g, '')
  for (const [pattern, cat] of AGENT_HINT) if (pattern.test(text)) return cat
  return ''
}

function parsePluginRows(body) {
  const found = []
  let section = ''
  const prose = (cell) => {
    const text = String(cell ?? '').replace(/`/g, '').replace(/\*\*/g, '').trim()
    if (text.length < 6 || text.length > 200) return ''
    if (/^[A-Za-z]:\\/.test(text)) return ''
    if (/\\/.test(text) || /^</.test(text)) return '' // 装在哪 / 路径 那一类不算说明
    if (/:\s/.test(text) || /=\{/.test(text)) return ''
    if (!/\p{Script=Han}/u.test(text)) return ''
    return text
  }
  for (const line of body.split(/\r?\n/)) {
    const heading = line.match(/^##+\s+(.*)$/)
    if (heading) { section = heading[1]; continue }
    if (!/独占的插件|MCP 连接|本地插件文件|全局已装的插件包|靠全局插件/.test(section)) continue
    if (/技能|工具|怎么核|怎么改|不独占/.test(section.replace(/独占的插件|靠全局插件/, ''))) continue
    if (!line.trim().startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    if (cells.length < 2) continue
    if (/^:?-{2,}/.test(cells[0] ?? '')) continue
    const idMatch = cells[0].match(/`([^`]+)`/)
    if (!idMatch) continue
    if (/技能/.test(cells[0])) continue // 第一格写着「技能」的是技能不是插件
    const id = idMatch[1].trim()
    if (id.length < 3 || /\s/.test(id) || /^\d/.test(id)) continue
    // 说明文字：4 列取第 3 列（干什么）；3 列若第 3 列很短（像「谁在用」）就取第 2 列
    const third = prose(cells[2])
    const second = prose(cells[1])
    let desc = cells.length === 3
      ? (third.length > 10 ? third : (second || third))
      : (third || second || cells.slice(3).map(prose).filter(Boolean).sort((left, right) => right.length - left.length)[0] || '')
    if (!desc) desc = cells.slice(1).map(prose).filter(Boolean).sort((left, right) => right.length - left.length)[0] ?? ''
    if (desc.length > 160) desc = desc.slice(0, 160) + '…'
    // 口径：标题写着「独占的插件」的那节算这个 Agent 私有；MCP 连接 / 全局装的包 / 靠全局插件
    // 那几节是它「用得到但不独占」的，界面上要分开写，别让人以为助手 Agent 也私有微信那几个。
    // 注意不能只判「独占」两个字：像「靠全局插件干活（这些不是本 Agent 独占）」也含这两个字。
    // ownerHint：最后一列（谁在用 / 归属提示 / 备注）里点名的 Agent；没点名（只写「全局」）就是空。
    found.push({
      id,
      desc,
      scope: /独占的插件/.test(section) ? 'exclusive' : 'shared',
      ownerHint: ownerHintOf(cells[cells.length - 1]),
    })
  }
  return found
}

/**
 * 读 知识库.json：这份配置管「扫哪些根、扫哪些目录」，让插件在别人机器上也能用。
 * 同步读：根必须在注册路由之前就定下来；文件很小，没有性能问题。
 * 结构：
 *   { "roots": { "dsh": "...", "pkg": "...", "work": "..." },
 *     "sources": [ { "cat": "general", "group": "跨领域铁律", "root": "dsh", "path": "AGENTS.md" }, ... ] }
 * 缺文件时：根按「本机路径.md」解析，来源用默认表。
 */
const LIBRARY_CONFIG_EXAMPLE = {
  _说明: '把这份文件复制成 知识库.json 就能改「从哪扫」：roots 是三个根，sources 是每个目录归到哪类。不复制就用默认来源（内置的那套）。',
  _字段: ["cat：general / design / dynamic / assistant / finance 之一", "root：dsh / pkg / work 之一", "path 或 paths：相对该根的目录或文件", "dir: true 表示按目录递归收 .md；dirOnly: true 只收该目录根部的 .md", "only: 只收这个文件名（例如 SKILL.md）"],
  roots: { dsh: "<本机 ~/.dsh 的绝对路径>", pkg: "<同步盘知识包根>", work: "<工作区根>" },
  sources: [
    { cat: 'general', group: '跨领域铁律', root: 'dsh', path: 'AGENTS.md' },
    { cat: 'general', group: '全局技能', root: 'dsh', path: 'skills', dir: true, only: 'SKILL.md' },
    { cat: 'general', group: '我的文档', root: 'work', path: 'docs', dir: true },
  ],
}

function readLibraryConfigSync(libraryDir) {
  const file = path.join(libraryDir || '', '知识库.json')
  if (!file || !existsSync(file)) {
    // 顺手放一份示例：别人装完照着改，不用读源码
    try {
      const example = path.join(libraryDir || '', '知识库.json.example')
      if (libraryDir && existsSync(path.dirname(example)) && !existsSync(example)) {
        writeFileSync(example, JSON.stringify(LIBRARY_CONFIG_EXAMPLE, null, 2) + "\n", "utf8")
      }
    } catch { /* 写不了就不写，不影响扫描 */ }
    return {}
  }
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const out = {}
    if (data && typeof data.roots === "object" && data.roots) {
      out.roots = {}
      // 任意键都收：多项目文件夹可以写 roots.projectA / roots.projectB……
      // 内置三个（dsh / pkg / work）只是默认名，不是白名单。
      for (const [key, value] of Object.entries(data.roots)) {
        if (typeof value === "string" && value.trim()) out.roots[key] = value.trim()
      }
    }
    if (data && Array.isArray(data.sources) && data.sources.length) {
      out.sources = data.sources
        .filter((row) => row && typeof row === "object" && (typeof row.path === "string" || Array.isArray(row.paths)))
        .map((row) => ({ ...row, cat: String(row.cat ?? 'general'), group: String(row.group ?? '其他') }))
    }
    return out
  } catch (error) {
    console.log('[knowledge-base] 知识库.json 读不了，按默认配置走：', error?.message)
    return {}
  }
}

/* ── 收录判定（core 默认可见 / ref 默认隐藏） ─────────────── */

const REF_PATH_RULES = [
  [/_原始简报|\\raw\\|\/raw\//, '原始简报：外部文章的原文摘录，不是规则'],
  [/_写生|临时|草稿|待复核/, '草稿/待复核，还没成为规则'],
  [/07-对话提炼/, '对话提炼稿：是一段对话的摘要，不是规则'],
  [/16-项目工作/, '项目交付物：某一次活的产物，不是通用规则'],
  [/B站产品动画收藏/, '外部收藏清单：素材来源，不是规则'],
  [/TradingAgents-astock|WeChat-robot|dsh-wechat-robot/, '第三方项目自带文档，不是你的规则'],
  [/\bissues\/|\bTODO\.md|CLAUDE\.md|DEV_LOG|CHANGES_FROM_UPSTREAM/, '第三方开发过程记录'],
  [/aget|\bcodex改说明书\b|DLSS5Tool_Plus|外发/, '素材库/外发目录，不是规则'],
]

// 例外：落在上面这些目录里、但确实是规则的少数文件（按文件名放行）
const CORE_EXCEPTIONS = [
  /判据与规则\.md$/,
  /插件清单\.md$/,
  /插件与工具归属\.md$/,
  /插件归属总表\.md$/,
]

const REF_NAME_RULES = [
  [/^LICENSE|^THIRD_PARTY|^CHANGELOG|^DEV_LOG|^CLAUDE\.md|^TODO\.md|^README_en/, '仓库自带说明/许可文件'],
  [/案例与实测/, '实测证据：判断依据的出处，不是规则'],
  [/^_清单\.md$|入围作品清单|入选笔记清单|已精读清单|收藏夹映射|类目总表|关键词矩阵|插件清单|参考清单模板|读图记录表|待修正清单/, '外部条目清单/索引，不是规则'],
  [/分片\d/, '对话分片：一次对话的记录，不是规则'],
  [/简报|摘录|学习|笔记|素材|灵感/, '学习摘录/素材，不是规则'],
  [/^报告|报告$|可行性报告|分析报告|审计报告|还原报告|对比报告|插件对比|对比表|Vplugins逆向分析|逆向分析报告/, '一次性的报告/记录'],
  [/复盘|记录表|汇总待审|^\d{4}-\d\d-\d\d$/, '一次性的记录/汇总'],
  [/更新日志|版本归档|更新记录|修复说明|交付说明|分镜表|恢复记录|发布说明|CHANGELOG/, '变更记录/交付记录'],
  [/使用说明|安装说明|对外-|_使用|issue正文|豆包任务|任务单|任务书|^账号\.md$/, '说明书/任务单/账号资料，不进规则层'],
]

const CORE_TYPE_RULES = [
  [/插件清单|插件与工具归属|插件归属总表/, '插件'],
  [/^(AGENTS\.md|本机路径\.md)$|^00-总索引|^00-索引|^00-总览|^\d\d?-(总索引|总览)/, '索引'],
  [/SKILL\.md$/, '技能'],
  [/规矩|规则|铁律|口径|规范|标准|判据/, '规则'],
  [/流程|SOP|工作流|做法|手法|配方|步骤|路由/, '流程'],
  [/经验|坑|备忘|实测结论/, '经验'],
  [/清单$|^\d\d-/, '知识'],
]

const REF_TYPE_BY_NAME = [
  [/案例与实测/, '证据'],
  [/简报|摘录|干货|笔记|学习/, '摘录'],
  [/报告|复盘|汇总/, '报告'],
  [/更新日志|版本归档|更新记录|交付说明|分镜表|恢复记录|日志/, '记录'],
  [/清单|映射|类目总表|关键词矩阵/, '清单'],
]

function classify(rel, baseName) {
  // 白名单例外：这些文件在「参考层」目录里也属于规则层，但类型仍按后面的规则判
  const forced = CORE_EXCEPTIONS.some((pattern) => pattern.test(baseName))
  if (!forced) {
    for (const [pattern, reason] of REF_PATH_RULES) {
      if (pattern.test(rel)) return { kind: 'ref', reason, type: refType(baseName) }
    }
    for (const [pattern, reason] of REF_NAME_RULES) {
      if (pattern.test(baseName)) return { kind: 'ref', reason, type: refType(baseName) }
    }
  }
  let type = ''
  for (const [pattern, candidate] of CORE_TYPE_RULES) {
    if (pattern.test(baseName) || pattern.test(rel)) { type = candidate; break }
  }
  if (!type) type = /README|目录说明|总索引|总纲|总览/.test(baseName) ? '索引' : '知识'
  return { kind: 'core', reason: forced ? '规则层（白名单例外）' : '规则/流程/知识层', type }
}

function refType(baseName) {
  for (const [pattern, type] of REF_TYPE_BY_NAME) if (pattern.test(baseName)) return type
  return '参考'
}

/* ── 文件收集 ─────────────────────────────────────────────── */

/* 额外排除（2026-11-24 加）：~/.dsh/知识库/排除.json 的 dirFragments，路径命中片段即跳过。
   用途：① 自动重建的临时产物（07-对话提炼 每轮导出会重写，拆了也会被覆盖）
        ② 原始文章 raw / 日志 / 版本归档这类过程材料。
   注：从 0.28.0 起拆分卷（`*_分卷`）不再排除——它们进索引（volume:true）好让主文件里的
   卷按钮能按 id 打开，但不进左侧列表、不计数。 */
const DEFAULT_EXCLUDE_PARTS = ['07-对话提炼']
let EXCLUDE_PARTS = DEFAULT_EXCLUDE_PARTS.slice()
let EXCLUDE_LOADED = false
let LIB_DIR = ''

let EXCLUDE_STAMP = null

function loadExcludeParts(libraryDir) {
  // 支持热改：排除.json 的 mtime 变了就重读，改完点「重新扫描」即可，不必重启
  const file = path.join(libraryDir || '', '排除.json')
  let stamp = 0
  try { stamp = existsSync(file) ? statSync(file).mtimeMs : 0 } catch { stamp = 0 }
  if (EXCLUDE_LOADED && stamp === EXCLUDE_STAMP) return
  EXCLUDE_STAMP = stamp
  EXCLUDE_LOADED = true
  try {
    if (!existsSync(file)) return
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(raw?.dirFragments)) {
      // 片段统一成"/"分隔、去掉首尾斜杠，写 \更新日志.md / 更新日志.md / /更新日志.md 都能命中
      EXCLUDE_PARTS = raw.dirFragments
        .map((s) => String(s).replace(/[\\/]+/g, '/').replace(/^\/+|\/+$/g, ''))
        .filter(Boolean)
    }
  } catch (error) {
    console.log('[knowledge-base] 排除.json 读不了，用内置默认排除：', error?.message)
  }
}

function skippedDir(name, full) {
  if (!EXCLUDE_LOADED) loadExcludeParts(LIB_DIR)
  const fullNorm = String(full).replace(/\\/g, '/')
  // 拆分卷无条件收录（2026-11-24，0.28.0）：它们不进左侧列表（client 按 volume 过滤），
  // 但必须有 id，主文件页顶部的「卷」按钮和小标题链接才能打开；因此不受排除清单影响。
  // 这样也兼容旧版插件：旧代码不认识 volume，靠 排除.json 里的 `_分卷` 保持列表干净。
  if (/(^|\/)[^/]*_分卷(\/|$)/.test(fullNorm)) return false
  if (EXCLUDE_PARTS.some((fragment) => fragment && fullNorm.includes(fragment))) return true
  if (SKIP_DIRS.has(name)) return true
  return SKIP_DIR_PATHS.some((fragment) => full.includes(fragment))
}

async function listMarkdown(dir, { only, depth = 0 } = {}) {
  const out = []
  if (depth > 8) return out
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.dsh-link') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (skippedDir(entry.name, full)) continue
      out.push(...await listMarkdown(full, { only, depth: depth + 1 }))
      if (out.length > MAX_FILES) return out
      continue
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    if (skippedDir(entry.name, full)) continue
    if (only) {
      const wanted = Array.isArray(only) ? only : [only]
      if (!wanted.includes(entry.name)) continue
    }
    out.push(full)
  }
  return out
}

async function listRootMarkdown(dir) {
  const out = []
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    out.push(path.join(dir, entry.name))
  }
  return out
}

const DOC_LIKE = /\.(md|mjs|cjs|js|ps1|cmd|json)$/i

function isDocToken(token) {
  const text = String(token).trim()
  if (!text) return false
  if (text.startsWith('-') || text.startsWith('.') || text.startsWith('=')) return false
  if (/[()=<>，。！？]/.test(text)) return false
  if (/\s/.test(text)) return false
  if (DOC_LIKE.test(text)) return true
  return /[\\/]/.test(text)
}

/* ── 用户覆盖：一条条改分类 / 改收录层 ───────────────────── */

function overridesFile(libraryDir) { return path.join(libraryDir, '分类覆盖.json') }

async function readOverrides(libraryDir) {
  const file = overridesFile(libraryDir)
  if (!existsSync(file)) return {}
  try { return JSON.parse(await readFile(file, 'utf8')) ?? {} } catch { return {} }
}

async function writeOverrides(libraryDir, overrides) {
  await mkdir(libraryDir, { recursive: true })
  await writeFile(overridesFile(libraryDir), JSON.stringify(overrides, null, 2), 'utf8')
}

/* ── 扫描索引 ─────────────────────────────────────────────── */

const cache = { at: 0, payload: null }

/* 陌生机器兜底（2026-11-25 加，用户要求「别人装了也能正常用」）：
   默认清单 DEFAULT_SOURCES 写的是作者那台机器的目录名；别人装完这些目录一个都不存在，
   列表会是空的。这里对「清单里一条都不存在的根」自动发现候选目录（用 /discover 同一套判据），
   按目录名推断分类。作者自己的机器上清单里的目录都在 → 这段完全不触发。 */
/* 道具库（2026-11-25）：路径与分类合并表都走配置，没配就没有——别人装上不会出错。
   用户在 知识库.json 里写：{ "gallery": { "root": "work", "path": "…/道具库", "map": "（可选）分类合并表" } } */
const IMG_RE = /\.(jpe?g|png|webp|gif|avif)$/i
function countImages(dir, depth = 0) {
  if (depth > 2) return 0
  let total = 0
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const entry of entries) {
    if (entry.isFile() && IMG_RE.test(entry.name)) total += 1
    else if (entry.isDirectory() && !entry.name.startsWith('.')) total += countImages(path.join(dir, entry.name), depth + 1)
  }
  return total
}
function listImages(rootDir, dir, depth = 0) {
  if (depth < 0) return []
  const out = []
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isFile() && IMG_RE.test(entry.name)) {
      let size = 0
      let mtime = 0
      try {
        const st = statSync(full)
        size = st.size
        mtime = st.mtimeMs
      } catch {}
      out.push({ name: entry.name.replace(IMG_RE, ''), rel: path.relative(rootDir, full).split(path.sep).join('/'), size, mtime })
    } else if (entry.isDirectory() && !entry.name.startsWith('.') && depth > 0) {
      out.push(...listImages(rootDir, full, depth - 1))
    }
  }
  return out
}
async function readGalleryConfig(libraryDir, roots) {
  let cfg = {}
  try { cfg = JSON.parse(readFileSync(path.join(libraryDir || '', '知识库.json'), 'utf8')) } catch { return null }
  const g = cfg?.gallery
  if (!g || !g.path) return null
  const base = (g.root && roots?.[g.root]) ? roots[g.root] : (roots?.work ?? '')
  if (!base) return null
  const dir = path.resolve(base, String(g.path))
  let subs = []
  try { subs = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name) } catch { subs = [] }
  return { dir, subs, mapFile: g.map ? path.resolve(base, String(g.map)) : '' }
}

/* 新建文件的落点（2026-11-25）：优先用调用方给的 dir；否则按分类找到一类里最像的目录。
   不覆盖任何已存在的文件；标题里的非法字符换成下划线。 */
const CAT_DEFAULT_DIR = {
  general: { root: 'pkg', path: 'notes' },
  design: { root: 'work', path: 'design-agent' },
  dynamic: { root: 'work', path: 'dynamic-agent' },
  assistant: { root: 'work', path: 'assistant-agent' },
  finance: { root: 'work', path: 'finance-agent' },
}
async function defFor(roots, libraryDir, decoded) {
  const base = roots[decoded.rootKey]
  if (!base) return null
  const abs = path.join(base, decoded.relPath)
  return { abs, rootKey: decoded.rootKey, relPath: decoded.relPath }
}
async function createDoc(roots, libraryDir, { cat, title, content, dir }) {
  const wanted = dir && String(dir).trim()
  let rootKey = CAT_DEFAULT_DIR[cat]?.root ?? 'pkg'
  let relDir = wanted || CAT_DEFAULT_DIR[cat]?.path || ''
  if (wanted) {
    // 给的是绝对路径就按 roots 反推 rootKey
    const abs = path.resolve(wanted)
    for (const [key, base] of Object.entries(roots)) {
      if (base && abs.toLowerCase().startsWith(String(base).toLowerCase())) {
        rootKey = key
        relDir = path.relative(base, abs)
        break
      }
    }
  }
  const base = roots[rootKey]
  if (!base) throw new Error('根不存在：' + rootKey)
  const targetDir = path.resolve(base, relDir)
  if (!targetDir.toLowerCase().startsWith(String(base).toLowerCase())) throw new Error('越界：只能建在扫描根里')
  await mkdir(targetDir, { recursive: true })
  const safe = String(title || '新建').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 60) || '新建'
  let file = path.join(targetDir, safe + '.md')
  let n = 2
  while (existsSync(file)) { file = path.join(targetDir, `${safe}-${n}.md`); n += 1; if (n > 50) throw new Error('同名文件太多') }
  writeFileSync(file, content, 'utf8')
  cache.payload = null
  const rel = path.relative(base, file).split(path.sep).join('/')
  return { id: encodeId(rootKey, rel), path: file, rootKey, rel }
}

/* 多图库（2026-11-25）：知识库.json 支持
   "galleries": [ { "name": "精品道具", "root": "work", "path": "…", "map": "…" }, { "name": "made", … } ]
   同时兼容旧写法 "gallery": { … }（当成只有一库）。 */

/* KB_VIDEO_LIB 2026-12-01 */
/* ── 视频库（2026-12-01）：B站 收藏 → 本地封面 + 点开即播 + 删除同步 ───────── */
const SYNC_CMD = path.resolve(PLUGIN_DIR, '..', 'video-lib', 'bili-sync.cmd')
const BUILD_CMD = path.resolve(PLUGIN_DIR, '..', 'video-lib', 'vbuild.cmd')
let syncRunning = false
let buildRunning = false

function readVideoIndex(cfg) {
  try {
    const data = JSON.parse(readFileSync(cfg.indexFile, 'utf8'))
    return { items: Array.isArray(data.items) ? data.items : [], meta: data }
  } catch { return { items: [], meta: {} } }
}
function writeVideoIndex(cfg, items, meta) {
  const next = { ...(meta || {}), total: items.length, items }
  writeFileSync(cfg.indexFile, JSON.stringify(next, null, 1), 'utf8')
  return next
}
function readSyncQueue(cfg) {
  try { return JSON.parse(readFileSync(cfg.syncFile, 'utf8')).items || [] } catch { return [] }
}
function writeSyncQueue(cfg, items) {
  writeFileSync(cfg.syncFile, JSON.stringify({ at: new Date().toISOString(), items }, null, 1), 'utf8')
}
function videoTile(it) {
  return {
    rel: it.cover || '', name: it.bv, bv: it.bv, title: it.title || '',
    up: it.up || '', category: it.category || '', folder: it.folder || '',
    group: it.group || '', quality: it.quality || '', use_for: it.use_for || '',
    link: it.link || ('https://www.bilibili.com/video/' + it.bv),
    aid: it.aid ?? null, duration: it.duration ?? null,
    date_added: it.date_added || '', pic: it.pic || '',
  }
}
function videoGallery(res, cfg, list, libAt) {
  const { items } = readVideoIndex(cfg)
  // 分类 = B站 收藏夹，1:1 映射（2026-12-01 用户要求，不再按索引里的 category 细分）
  const cats = {}
  for (const it of items) {
    const k = it.folder || '未分类'
    cats[k] = (cats[k] || 0) + 1
  }
  // 不再自带「全部」—— 两个视图都会自己补，避免出现两个「全部」
  const dirs = Object.entries(cats)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => ({ name: k, path: k, count: v }))
  const queue = readSyncQueue(cfg)
  return json(res, 200, {
    ok: true, configured: true, mode: 'video', dir: cfg.dir, total: items.length,
    groups: [{ name: '视频库', dirs, count: items.length }],
    lib: libAt,
    libraries: list.map((l) => ({ index: list.indexOf(l), name: l.name, mode: l.mode })).filter((l) => l.mode === 'video'),
    pending: queue.filter((q) => q.state === 'pending' || q.state === 'running').length,
    failed: queue.filter((q) => q.state === 'failed').length,
  })
}
function videoItems(res, cfg, sub) {
  const { items } = readVideoIndex(cfg)
  const picked = sub ? items.filter((it) => (it.folder || '未分类') === sub) : items
  /* 2026-12-01 用户要求：按收藏时间倒序，最新收的在最前面 */
  const sorted = picked.slice().sort((a, b) => {
    const da = String(a.date_added || '')
    const db = String(b.date_added || '')
    return db.localeCompare(da)
  })
  return json(res, 200, {
    ok: true, mode: 'video', dir: sub || '',
    items: sorted.map(videoTile), total: sorted.length, truncated: false,
  })
}
function videoDelete(res, body, list) {
  const lib = list[Math.max(0, Math.min(list.length - 1, Number(body.lib ?? 0)))]
  if (!lib) return json(res, 400, { ok: false, error: 'no-lib' })
  if (lib.mode !== 'video') return json(res, 400, { ok: false, error: 'not-video-lib' })
  const bvs = Array.isArray(body.bvs) ? body.bvs.map(String) : []
  if (!bvs.length) return json(res, 400, { ok: false, error: 'empty' })
  // 删之前先备份一份索引，删错了能还原（必须同步完成，否则异步 copy 会和后面的写抢同一文件，Windows 报 EBUSY）
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    copyFileSync(lib.indexFile, lib.indexFile.replace(/\.json$/, '') + '.bak-' + stamp + '.json')
  } catch {}
  const { items, meta } = readVideoIndex(lib)
  const removed = []
  const kept = []
  for (const it of items) (bvs.includes(it.bv) ? removed : kept).push(it)
  for (const it of removed) {
    if (!it.cover) continue
    try {
      const p = path.resolve(lib.dir, it.cover)
      if (p.startsWith(lib.dir) && existsSync(p)) unlinkSync(p)
    } catch {}
  }
  writeVideoIndex(lib, kept, meta)
  const queue = readSyncQueue(lib)
  for (const it of removed) {
    if (queue.some((q) => q.bv === it.bv && q.state === 'pending')) continue
    queue.push({
      bv: it.bv, title: it.title || '', folder: it.folder || '', aid: it.aid ?? null,
      at: new Date().toISOString(), state: 'pending', error: '',
    })
  }
  writeSyncQueue(lib, queue)
  const spawned = runBiliSync()
  return json(res, 200, {
    ok: true, removed: removed.length,
    pending: queue.filter((q) => q.state === 'pending' || q.state === 'running').length,
    syncSpawned: spawned,
  })
}
function runVideoBuild() {
  // 增量：把 B站 收藏索引里新增的条目补进视频库（2026-12-01）
  if (buildRunning) return false
  if (!existsSync(BUILD_CMD)) return false
  buildRunning = true
  try {
    const child = spawn('cmd.exe', ['/c', BUILD_CMD], { windowsHide: true, stdio: 'ignore' })
    const done = () => { buildRunning = false }
    child.on('exit', done)
    child.on('error', done)
    child.unref()
    return true
  } catch (e) {
    buildRunning = false
    return false
  }
}

function runBiliSync() {
  if (syncRunning) return false
  if (!existsSync(SYNC_CMD)) return false
  syncRunning = true
  try {
    const child = spawn('cmd.exe', ['/c', SYNC_CMD], { windowsHide: true, stdio: 'ignore' })
    const done = () => { syncRunning = false }
    child.on('exit', done)
    child.on('error', done)
    child.unref()
    return true
  } catch (e) {
    syncRunning = false
    return false
  }
}

async function readGalleryList(libraryDir, roots) {
  let cfg = {}
  try { cfg = JSON.parse(readFileSync(path.join(libraryDir || '', '知识库.json'), 'utf8')) } catch { return [] }
  const raw = Array.isArray(cfg.galleries) ? cfg.galleries : (cfg.gallery ? [cfg.gallery] : [])
  const out = []
  for (const [at, g] of raw.entries()) {
    if (!g || !g.path) continue
    const base = (g.root && roots?.[g.root]) ? roots[g.root] : (roots?.work ?? '')
    if (!base) continue
    const dir = path.resolve(base, String(g.path))
    let subs = []
    try { subs = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name) } catch { subs = [] }
    out.push({ index: at, name: String(g.name ?? ('图库' + (at + 1))), dir, subs, mapFile: g.map ? path.resolve(base, String(g.map)) : '', mode: String(g.mode || 'image'), indexFile: path.resolve(dir, String(g.index || '_索引.json')), syncFile: path.resolve(dir, String(g.sync || '_待同步删除.json')) })
  }
  return out
}

function effectiveSources(roots) {
  const present = []
  const coveredRoots = new Set()
  for (const source of SOURCES) {
    const base = path.isAbsolute(String(source.root ?? '')) ? source.root : roots[source.root]
    if (!base) continue
    // 判「这条 source 在这台机器上真的存在」要看 根+path（paths 数组任一存在即可），
    // 只看根是不够的 —— 陌生机器上根在、但清单里的目录名一个都没有。
    const targets = source.paths?.length
      ? source.paths.map((p) => path.join(base, String(p)))
      : [source.path ? path.join(base, String(source.path)) : base]
    if (targets.some((t) => existsSync(t))) { present.push(source); coveredRoots.add(source.root) }
  }
  // 某个根在清单里一条 source 都没有（或全都不存在）→ 说明这是别人机器，自动发现
  // KB_DISABLE_AUTODISCOVER=1 只给阀门负例用：模拟「只管本机、没有兜底」的坏版本，必须让测试变红。
  if (process.env.KB_DISABLE_AUTODISCOVER === '1') return present
  for (const key of ['work', 'pkg', 'dsh']) {
    if (coveredRoots.has(key)) continue
    if (key === 'dsh') continue // ~/.dsh 有固定结构（AGENTS.md / skills），走内置清单，不做猜测
    const root = roots[key]
    if (!root || !existsSync(root)) continue
    let candidates = []
    try { candidates = discoveredFor({ [key]: root }, [root]) } catch { candidates = [] }
    for (const cand of candidates.slice(0, 30)) {
      const rel = path.relative(root, cand.path).split(path.sep).join('/')
      present.push({ cat: cand.cat, group: path.basename(cand.path), root: key, path: rel || '.', dir: true })
    }
    if (candidates.length) console.log(`[knowledge-base] 根「${key}」里没有默认清单的目录，自动发现 ${candidates.length} 个候选`)
  }
  return present
}

async function scanIndex(roots, libraryDir, { force = false } = {}) {
  const now = Date.now()
  if (!force && cache.payload && now - cache.at < 15000) return cache.payload
  LIB_DIR = libraryDir || LIB_DIR
  const overrides = await readOverrides(libraryDir)

  const items = []
  const sourcesToScan = effectiveSources(roots)
  for (const source of sourcesToScan) {
    const base = path.isAbsolute(String(source.root ?? '')) ? source.root : roots[source.root]
    if (!base || !existsSync(base)) continue
    const push = (absPath) => {
      const rel = path.relative(base, absPath).split(path.sep).join('/')
      const baseName = path.basename(absPath)
      const title = /^SKILL\.md$/i.test(baseName) ? path.basename(path.dirname(absPath)) : baseName.replace(/\.md$/i, '')
      const decided = classify(rel, baseName)
      const id = encodeId(source.root, rel)
      const override = overrides[id]
      const inferred = inferCat(rel, baseName, source.cat)
      items.push({
        id,
        rootKey: source.root,
        rel,
        // 2026-11-24：拆分卷（`X_分卷\01.md`）也进索引，这样主文件里的卷链接能按 id 打开；
        // 但它不进列表、不算分类计数（client 用 volume 字段过滤），避免 100+ 卷把列表刷屏。
        volume: /(^|\/)[^/]*_分卷\//.test(rel),
        cat: override?.cat ?? inferred.cat,
        catReason: override?.cat ? '手动指定' : inferred.reason,
        group: /插件与工具归属|插件归属总表|00-通用与全局|^00-插件清单$/.test(baseName) ? '插件归属' : source.group,
        title,
        kind: override?.kind ?? decided.kind,
        type: override?.kind === 'core' && override?.type ? override.type : decided.type,
        reason: decided.reason,
        overridden: Boolean(override),
      })
    }
    if (source.dirOnly) {
      for (const file of await listRootMarkdown(path.join(base, source.path))) push(file)
      continue
    }
    for (const spec of source.paths ?? [source.path]) {
      const abs = path.join(base, spec)
      if (!existsSync(abs)) continue
      let info
      try { info = await stat(abs) } catch { continue }
      if (info.isDirectory()) {
        for (const file of await listMarkdown(abs, { only: source.only, depth: 0 })) push(file)
      } else if (info.isFile()) {
        push(abs)
      }
    }
  }

  // 字数 + 是否被路由：给列表和画布标状态圈用
  const routeDocTexts = []
  for (const doc of items.filter((item) => (item.group ?? '') === '路由（第二跳）')) {
    try { routeDocTexts.push(await readFile(path.join(roots[doc.rootKey], doc.rel), 'utf8')) } catch { /* 读不到就算了 */ }
  }
  const agentsRoutes = await parseRoutes(roots)
  const registry = await readValves(roots)
  const texts = new Map()
  for (const item of items) {
    let chars = 0
    let body = ''
    try {
      body = await readFile(path.join(roots[item.rootKey], item.rel), 'utf8')
      chars = body.length
      texts.set(item.id, body)
    } catch { chars = 0 }
    item.chars = chars
    item.bytes = Buffer.byteLength(body, 'utf8')
    let routed = agentsRoutes.some((route) => route.targets.some((target) => target.replace(/\\/g, '/').includes(item.title)))
    if (!routed) routed = routeDocTexts.some((routeBody) => routeBody.includes(item.title))
    if (!routed) routed = registry.some((valve) => (valve.entries ?? []).some((entry) => String(entry).includes(item.title)))
    item.routed = routed
  }
  // 被别的文件正文点名也算「用得上」（不然一堆经验文档会被误标灰圈）
  for (const item of items) {
    if (item.routed || item.title.length < 4) continue
    for (const [otherId, body] of texts) {
      if (otherId === item.id) continue
      if (body.includes(item.title)) { item.routed = true; break }
    }
  }
  // 硬上限（100% 会出问题 → 红圈）：
  //   AGENTS.md 超 agent-instructions 的 maxBytes → 尾部被截掉；SKILL.md 的 description 超 500 字 → 被截断
  const skillDescOf = (body) => {
    const front = body.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!front) return ''
    const line = front[1].split(/\r?\n/).find((row) => /^description\s*:/.test(row))
    if (!line) return ''
    return line.replace(/^description\s*:\s*/, '').replace(/^['"]|['"]$/g, '').trim()
  }
  for (const item of items) {
    const isAgents = item.title === 'AGENTS'
    const isSkill = (item.rel ?? '').endsWith('SKILL.md')
    let hard = ''
    if (isAgents && item.bytes > HARD_AGENTS_BYTES) {
      hard = 'AGENTS.md ' + item.bytes + ' 字节，超过 agent-instructions 上限 ' + HARD_AGENTS_BYTES + ' 字节，尾部会被截掉（每轮读到的是残缺版）'
    } else if (isSkill) {
      const desc = skillDescOf(texts.get(item.id) ?? '')
      if (desc.length > HARD_SKILL_DESC) {
        hard = 'SKILL.md 的 description ' + desc.length + ' 字，超过 ' + HARD_SKILL_DESC + ' 字，技能列表里会被截断'
      }
    }
    item.hard = hard
    if (item.volume) item.sizeStat = 'ok'          // 卷只在主文件页里打开，不参与四色状态
    else if (hard) item.sizeStat = 'hard'
    else if (item.chars > HEAVY_CHARS) item.sizeStat = 'heavy'
    else if (!item.routed) item.sizeStat = 'unused'
    else item.sizeStat = 'ok'
  }

  // 插件实体：一个插件一条，归属看文档最后一列点名的 Agent（谁在用 / 归属提示 / 备注）。
  // 2026-11-27 用户两轮纠正后的口径：
  //   ① 每个 Agent 要能看到自己下属的插件（不能因为列在「通用与全局」里就全算通用）；
  //   ② 归属不能按「哪份文档列出它」算 —— mcp-photon / mcp-photoshop 是设计 Agent 的、
  //      mcp-wechat 是助手 Agent 的、mcp-c4d 是动态 Agent 的，文档备注里写着「谁在用」。
  // 合并规则：独占声明 > 文档里点名的 Agent > 文档自己的分类；同一插件只出一条。
  const pluginGroups = new Map()
  // 同一个插件在两份文档里可能一个写「插件行 id」（`image-gen`）、一个写「实现文件」（`dsh-image-gen.js`），
  // 归一成一个键，免得出两条（2026-11-27 第二轮：用户要的是「每个插件一条」）。
  const pluginKey = (name) => String(name).toLowerCase().replace(/\.js$/, '').replace(/^dsh-/, '')
  for (const item of items) {
    if ((item.group ?? '') !== '插件归属') continue
    let body = ''
    try { body = await readFile(path.join(roots[item.rootKey], item.rel), 'utf8') } catch { continue }
    for (const plugin of parsePluginRows(body)) {
      const key = pluginKey(plugin.id)
      if (!pluginGroups.has(key)) pluginGroups.set(key, [])
      pluginGroups.get(key).push({ ...plugin, doc: item })
    }
  }
  const pluginEntries = []
  for (const [, entries] of pluginGroups) {
    const exclusive = entries.find((entry) => entry.scope === 'exclusive')
    const hinted = entries.find((entry) => entry.ownerHint)
    const chosen = exclusive ?? hinted ?? entries[0]
    const cat = exclusive ? exclusive.doc.cat : (hinted?.ownerHint || chosen.doc.cat)
    const scope = exclusive ? 'exclusive' : 'shared'
    // 名字优先用「归属那个 Agent 自己文档里的写法」（image-gen 而不是 dsh-image-gen.js）
    const title = (entries.find((entry) => entry.doc.cat === cat) ?? chosen).id
    const desc = entries.map((entry) => entry.desc).filter(Boolean).sort((left, right) => right.length - left.length)[0] ?? ''
    pluginEntries.push({
      id: 'plugin|' + cat + '|' + title,
      title,
      desc,
      scope,
      type: scope === 'exclusive' ? '插件·独占' : '插件·共用',
      group: '插件归属',
      kind: 'plugin',
      cat,
      fromDoc: chosen.doc.id,
      fromTitle: chosen.doc.title,
    })
  }
  pluginEntries.sort((left, right) => left.cat.localeCompare(right.cat) || left.title.localeCompare(right.title))

  const valves = (await readValves(roots)).map((valve) => ({
    id: `valve|${valve.id}`,
    valveId: valve.id,
    title: valve.id,
    script: valve.script,
    entries: valve.entries ?? [],
    coverage: valve.coverage ?? '',
    cat: 'general',
    group: '阀门清单',
    kind: 'core',
    type: '阀门',
    reason: '阀门：能用一条命令判对错的硬检查',
  }))

  const all = [...items, ...valves]
  const counts = {}
  const refCounts = {}
  for (const category of CATEGORIES) {
    counts[category.id] = all.filter((item) => item.cat === category.id && item.kind === 'core' && !item.volume).length
    refCounts[category.id] = all.filter((item) => item.cat === category.id && item.kind === 'ref' && !item.volume).length
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    roots: { ...roots },
    categories: CATEGORIES,
    items,
    valves,
    plugins: pluginEntries,
    heavyChars: HEAVY_CHARS,
    counts,
    refCounts,
  }
  cache.payload = payload
  cache.at = now
  return payload
}

async function readValves(roots) {
  const file = path.join(roots.work || '', 'tools', 'valve-registry.json')
  if (!roots.work || !existsSync(file)) return []
  try {
    const data = JSON.parse(await readFile(file, 'utf8'))
    return Array.isArray(data.valves) ? data.valves : []
  } catch { return [] }
}

/* ── 关联：路由 / 阀门 / 引用 ─────────────────────────────── */

async function parseRoutes(roots) {
  const file = path.join(roots.dsh || '', 'AGENTS.md')
  if (!existsSync(file)) return []
  const text = await readFile(file, 'utf8')
  const routes = []
  let inTable = false
  let lineNo = 0
  for (const line of text.split(/\r?\n/)) {
    lineNo += 1
    if (/^\|/.test(line.trim())) {
      if (/这件事一出现/.test(line)) { inTable = true; continue }
      if (!inTable) continue
      const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
      if (cells.length < 2) continue
      if (/^:?-{2,}/.test(cells[0] ?? '')) continue
      const trigger = cells[0].replace(/\*\*/g, '').replace(/`/g, '').trim()
      const targetCell = cells[1].trim()
      const tokens = [...targetCell.matchAll(/`([^`]+)`/g)].map((match) => match[1].trim())
      routes.push({ trigger, targets: tokens.filter(isDocToken), label: targetCell.replace(/`/g, '').replace(/——.*$/, '').trim(), line: lineNo })
      continue
    }
    if (inTable && line.trim() === '') inTable = false
  }
  return routes
}

function relMatches(route, item) {
  return route.targets.some((target) => {
    const norm = target.replace(/\\/g, '/')
    return norm.includes(item.title) || norm.includes(item.rel) || norm.includes(item.rel.replace(/\.md$/i, ''))
  })
}

async function buildLinks(roots, libraryDir, targetId) {
  const payload = await scanIndex(roots, libraryDir)
  const all = [...payload.items, ...payload.valves]
  const item = all.find((candidate) => candidate.id === targetId)
  const routes = await parseRoutes(roots)
  const valves = await readValves(roots)
  const links = { routesIn: [], valves: [], refs: [] }
  if (!item) return links

  if (!targetId.startsWith('valve|')) {
    for (const route of routes) if (relMatches(route, item)) links.routesIn.push({ trigger: route.trigger, label: route.label, line: route.line })
    for (const valve of valves) {
      const entries = valve.entries ?? []
      if (entries.some((entry) => entry.includes(item.title))) {
        links.valves.push({ id: valve.id, script: valve.script, coverage: valve.coverage, matched: entries.filter((entry) => entry.includes(item.title)) })
      }
    }
    if (item.rel.endsWith('.md')) {
      try {
        const text = await readFile(path.join(roots[item.rootKey], item.rel), 'utf8')
        for (const needle of all) {
          if (needle.id === item.id || needle.title.length < 4) continue
          if (text.includes(needle.title)) links.refs.push({ id: needle.id, title: needle.title, cat: needle.cat, kind: needle.kind })
          if (links.refs.length >= 40) break
        }
      } catch { /* 读不到就当没有引用 */ }
    }
  } else {
    const valveId = targetId.slice('valve|'.length)
    const valve = valves.find((candidate) => candidate.id === valveId)
    if (valve) {
      for (const entry of valve.entries ?? []) {
        const hit = payload.items.find((candidate) => entry.includes(candidate.title))
        if (hit) links.refs.push({ id: hit.id, title: hit.title, cat: hit.cat, kind: hit.kind })
      }
      const routeHits = routes.filter((route) => route.targets.some((target) => /AGENTS|开工索引/.test(target)))
      if (routeHits.length) links.routesIn.push({ trigger: '开工索引（阀门体检）', label: 'AGENTS.md', line: routeHits[0].line })
    }
  }
  return links
}

/* ── 开工索引表（路由行）的结构化编辑 ─────────────────────── */

const AGENTS_REL = 'AGENTS.md'

function locateRouteTable(lines) {
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (/这件事一出现/.test(lines[index])) { start = index; break }
  }
  if (start < 0) return null
  let separator = start + 1
  while (separator < lines.length && !/^\|/.test(lines[separator].trim())) separator += 1
  if (separator >= lines.length) return null
  let end = separator + 1
  while (end < lines.length && /^\|/.test(lines[end].trim())) end += 1
  return { start, separator, end }
}

function parseRouteRows(lines, table) {
  const rows = []
  for (let index = table.separator + 1; index < table.end; index += 1) {
    const cells = lines[index].split('|').slice(1, -1).map((cell) => cell.trim())
    if (cells.length < 2) continue
    const trigger = cells[0].replace(/\*\*/g, '').replace(/`/g, '').trim()
    const cell = cells[1].trim()
    const tokens = [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1].trim())
    const targets = tokens.filter(Boolean)
    const docs = tokens.filter(isDocToken)
    const label = cell.replace(/\*\*/g, '').replace(/`/g, '').replace(/——.*$/, '').trim()
    rows.push({ index: index - table.separator - 1, line: index + 1, trigger, cell, targets, docs, label })
  }
  return rows
}

function formatRouteRow(trigger, cellText) {
  return `| **${trigger.replace(/\|/g, '')}** | ${cellText.replace(/\|/g, '')} |`
}

async function readRouteTable(roots) {
  const file = path.join(roots.dsh || '', AGENTS_REL)
  if (!existsSync(file)) return { ok: false, error: 'agents-not-found' }
  const text = await readFile(file, 'utf8')
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const table = locateRouteTable(lines)
  if (!table) return { ok: false, error: 'table-not-found' }
  return { ok: true, file, text, eol, lines, table, rows: parseRouteRows(lines, table) }
}

function applyRouteOp(source, body) {
  const table = source.table
  const rows = source.rows.slice()
  const op = String(body.op ?? '')
  const trigger = String(body.trigger ?? '').trim()
  const cellText = typeof body.cell === 'string' && body.cell.trim()
    ? body.cell.trim()
    : (Array.isArray(body.targets) ? body.targets.map((target) => '`' + String(target).trim() + '`').join('、') : '')
  if (op !== 'delete') {
    if (!trigger) throw new Error('触发语句不能为空')
    if (!cellText) throw new Error('目标文件不能为空')
  }
  if (op === 'add') rows.push({ trigger, cell: cellText, targets: [], docs: [], label: trigger })
  else if (op === 'update') {
    const index = Number(body.index)
    if (!(index >= 0 && index < rows.length)) throw new Error('要改的行不存在')
    rows[index] = { ...rows[index], trigger, cell: cellText }
  } else if (op === 'delete') {
    const index = Number(body.index)
    if (!(index >= 0 && index < rows.length)) throw new Error('要删的行不存在')
    rows.splice(index, 1)
  } else if (op === 'move') {
    const from = Number(body.index)
    const to = Number(body.to)
    if (!(from >= 0 && from < rows.length)) throw new Error('要移的行不存在')
    if (!(to >= 0 && to <= rows.length)) throw new Error('目标位置不对')
    const [row] = rows.splice(from, 1)
    rows.splice(to > from ? to - 1 : to, 0, row)
  } else throw new Error('不认识的操作：' + op)

  const nextLines = [
    ...source.lines.slice(0, table.separator + 1),
    ...rows.map((row) => formatRouteRow(row.trigger, row.cell)),
    ...source.lines.slice(table.end),
  ]
  return { nextText: nextLines.join(source.eol), rows }
}

function tableDiff(before, after) {
  const max = Math.max(before.length, after.length)
  const out = []
  for (let index = 0; index < max; index += 1) {
    if (before[index] !== after[index]) {
      out.push({ kind: 'before', no: index + 1, text: before[index] ?? '' })
      out.push({ kind: 'after', no: index + 1, text: after[index] ?? '' })
    }
  }
  return out
}

/* ── 画布：节点 + 连线 + 布局 ─────────────────────────────── */

function layoutFile(libraryDir) { return path.join(libraryDir, '画布布局.json') }

async function readLayout(libraryDir) {
  const file = layoutFile(libraryDir)
  if (!existsSync(file)) return {}
  try { return JSON.parse(await readFile(file, 'utf8')) ?? {} } catch { return {} }
}

function targetBasename(target) {
  const norm = String(target).replace(/\$PKG[\\/]/i, '').replace(/\$WORK[\\/]/i, '').replace(/\\/g, '/')
  const parts = norm.split('/').filter(Boolean)
  const last = parts[parts.length - 1] ?? norm
  return last.replace(/\.(md|mjs|cjs|js|ps1|cmd|json)$/i, '')
}

function matchTarget(items, target) {
  const base = targetBasename(target)
  const norm = String(target).replace(/\\/g, '/')
  const exact = items.find((item) => item.title === base)
  if (exact) return exact
  const byRel = items.find((item) => norm.includes(item.rel.replace(/\\/g, '/')) || norm.includes(item.title))
  return byRel ?? null
}

async function buildCanvas(roots, libraryDir) {
  const table = await readRouteTable(roots)
  const payload = await scanIndex(roots, libraryDir)
  const nodes = new Map()
  const edges = []
  const rootId = encodeId('dsh', AGENTS_REL)

  const addNode = (node) => {
    if (!nodes.has(node.id)) nodes.set(node.id, { x: 0, y: 0, ...node })
    return nodes.get(node.id)
  }

  // 中心：AGENTS.md
  addNode({ id: rootId, label: 'AGENTS.md', sub: '开工索引', kind: 'root', cat: 'general' })

  // 全部入库文件都做节点——文件列表里点哪条，画布都能以它为中心
  for (const item of payload.items) {
    addNode({ id: item.id, label: item.title, sub: item.type, kind: 'file', cat: item.cat, rel: item.rel, itemKind: item.kind, chars: item.chars, sizeStat: item.sizeStat, routed: item.routed, hard: item.hard, bytes: item.bytes })
  }

  // 路由线：AGENTS.md → 目标（库里没有这条就画成虚线「未入库」节点）
  ;(table.ok ? table.rows : []).forEach((row, rowIndex) => {
    row.docs.forEach((target, targetIndex) => {
      const hit = matchTarget(payload.items, target)
      const node = hit
        ? addNode({ id: hit.id, label: hit.title, sub: hit.type, kind: 'file', cat: hit.cat, rel: hit.rel, itemKind: hit.kind })
        : addNode({ id: 'target|' + targetBasename(target), label: targetBasename(target), sub: '未入库', kind: 'ghost', cat: 'general' })
      edges.push({ id: 'route|' + rowIndex + '|' + targetIndex, from: rootId, to: node.id, kind: 'route', label: row.trigger, rowIndex, target })
    })
  })

  // 分类节点：AGENTS.md → 五类 → 文件
  for (const category of CATEGORIES) {
    const catNode = addNode({ id: 'cat|' + category.id, label: category.label, sub: '分类', kind: 'cat', cat: category.id })
    edges.push({ id: 'cat|root|' + category.id, from: rootId, to: catNode.id, kind: 'cat' })
    for (const item of payload.items) {
      if (item.cat !== category.id) continue
      if (item.id === rootId) continue
      edges.push({ id: 'cat|' + category.id + '|' + item.id, from: catNode.id, to: item.id, kind: 'cat' })
    }
  }

  // 阀门节点 + 阀门线
  for (const valve of payload.valves) {
    addNode({ id: valve.id, label: valve.valveId, sub: '阀门', kind: 'valve', cat: 'general' })
    for (const entry of valve.entries ?? []) {
      const hit = payload.items.find((item) => entry.includes(item.title))
      if (hit) {
        edges.push({ id: 'valve|' + valve.valveId + '|' + hit.id, from: hit.id, to: valve.id, kind: 'valve', label: valve.valveId })
        continue
      }
      const token = (String(entry).match(/[A-Za-z0-9_\-.\\/]+\.(mjs|js|cjs|ps1|cmd|md|json)/) ?? [String(entry).slice(0, 18)])[0]
      const ghost = addNode({ id: 'valve-target|' + valve.valveId + '|' + token, label: token, sub: '阀门入口·未入库', kind: 'ghost', cat: 'general' })
      edges.push({ id: 'valve|' + valve.valveId + '|' + token, from: ghost.id, to: valve.id, kind: 'valve', label: valve.valveId })
    }
  }

  // 插件节点：插件归属文档 → 它列出的插件（kind=plugin），点开能看到这个插件干什么。
  // 同一个插件名在不同 Agent 的文档里是各自的一条（id 里带出处文档），所以画布上
  // 设计 / 动态 / 助手 / 金融 各自的插件挂在各自的文档下面，不会被合并掉。
  for (const plugin of payload.plugins ?? []) {
    addNode({
      id: plugin.id, label: plugin.title, sub: plugin.scope === 'exclusive' ? '插件·独占' : '插件·共用',
      kind: 'plugin', cat: plugin.cat, desc: plugin.desc, scope: plugin.scope,
      fromDoc: plugin.fromDoc, fromTitle: plugin.fromTitle,
    })
    edges.push({ id: 'plugin|' + plugin.id, from: plugin.fromDoc, to: plugin.id, kind: 'plugin', label: plugin.title })
  }

  // 引用线（规则层文件正文里点名了另一份文件；只给规则层算）
  const coreItems = payload.items.filter((item) => item.kind === 'core')
  for (const source of coreItems) {
    let body = ''
    try { body = await readFile(path.join(roots[source.rootKey], source.rel), 'utf8') } catch { continue }
    let count = 0
    for (const target of coreItems) {
      if (target.id === source.id || target.title.length < 4) continue
      if (!body.includes(target.title)) continue
      edges.push({ id: 'ref|' + source.id + '|' + target.id, from: source.id, to: target.id, kind: 'ref', label: target.title })
      count += 1
      if (count >= 12) break
    }
  }

  return {
    ok: true,
    nodes: [...nodes.values()],
    edges,
    rows: table.ok ? table.rows : [],
    warning: table.ok ? '' : 'AGENTS.md 里没找到「开工索引」表（表头应为「| 这件事一出现，就去读 |」），所以画布上没有路由线；文件与分类照常显示',
    total: payload.items.length,
    generatedAt: new Date().toISOString(),
  }
}

/* ── 备份与历史 ───────────────────────────────────────────── */

let backupSeq = 0

async function backupFile(libraryDir, rootKey, relPath, absPath) {
  backupSeq += 1
  const dir = path.join(libraryDir, 'history', `${stamp()}-${String(backupSeq).padStart(3, '0')}`)
  await mkdir(dir, { recursive: true })
  const target = path.join(dir, `${rootKey}__${relPath.split('/').join('__')}`)
  await copyFile(absPath, target)
  return target
}

async function listHistory(libraryDir, rootKey, relPath) {
  const root = path.join(libraryDir, 'history')
  if (!existsSync(root)) return []
  let dirs = []
  try { dirs = await readdir(root) } catch { return [] }
  dirs.sort().reverse()
  const out = []
  for (const dir of dirs) {
    const candidate = path.join(root, dir, `${rootKey}__${relPath.split('/').join('__')}`)
    if (existsSync(candidate)) out.push({ at: dir, file: candidate })
    if (out.length >= 8) break
  }
  return out
}

/* ── 插件主体 ─────────────────────────────────────────────── */

export function apply(ctx, config = {}) {
  const dshRoot = path.join(os.homedir(), '.dsh')
  const libraryDir = config.libraryDir || path.join(dshRoot, '知识库')
  const pathTable = readPathTable(dshRoot)
  const custom = readLibraryConfigSync(libraryDir)

  // 优先：调用方 config → 知识库.json → 本机路径.md → 内置默认
  const roots = {
    dsh: config.dshRoot || custom.roots?.dsh || pathTable.dsh || dshRoot,
    pkg: config.pkgRoot || custom.roots?.pkg || pathTable.pkg || (pathTable.important ? path.join(pathTable.important, 'deepseek') : ''),
    work: config.workspaceRoot || custom.roots?.work || pathTable.work || '',
    // 配置里额外的项目根（多项目文件夹）
    ...Object.fromEntries(Object.entries(custom.roots ?? {}).filter(([key]) => !['dsh', 'pkg', 'work'].includes(key))),
  }
  if (custom.sources?.length) SOURCES = custom.sources

  // 装到别人机器上最常见的情况：根解析不到 → 说明清楚，别让人对着空列表
  const warnings = []
  if (!roots.pkg) warnings.push('没有解析到「同步盘知识包」（pkg 根为空）：PKG 下的规则/经验/路由都扫不到，可在 知识库.json 里配 roots.pkg')
  if (!roots.work) warnings.push('没有解析到「工作区」（work 根为空）：各 Agent 目录扫不到，可在 知识库.json 里配 roots.work')
  if (roots.work && !existsSync(roots.work)) warnings.push('工作区路径不存在：' + roots.work)
  if (roots.pkg && !existsSync(roots.pkg)) warnings.push('同步盘知识包路径不存在：' + roots.pkg)
  state.warnings = warnings

  loadDomainConfig(libraryDir).catch(() => {})

  ctx.inject(['webServer'], (webCtx) => {
    const register = (route) => webCtx.webServer.register(route)

    register({
      kind: 'exact',
      path: `${ROUTE}/status`,
      handler: (req, res) => json(res, 200, {
        ok: true, name, version: VERSION, roots, libraryDir,
        configFile: path.join(libraryDir, '知识库.json'),
        categoryFile: path.join(libraryDir, '分类.json'),
        sources: SOURCES.length,
        guideFile: GUIDE_FILE,
        guideRoute: ROUTE + '/guide',
        warnings: state.warnings ?? [],
      }),
    })

    // 给 AI 读的接入指南：别的 AI 用 curl -f 取全文，照着改自己那台机器的配置
    register({
      kind: 'exact',
      path: `${ROUTE}/guide`,
      handler: async (req, res) => {
        try {
          if (!existsSync(GUIDE_FILE)) return json(res, 404, { ok: false, error: 'guide-missing', path: GUIDE_FILE })
          const text = await readFile(GUIDE_FILE, 'utf8')
          const url = new URL(req.url, 'http://127.0.0.1')
          if (url.searchParams.get('format') === 'json') {
            return json(res, 200, {
              ok: true, version: VERSION, path: GUIDE_FILE, chars: text.length,
              sectionCount: (text.match(/^## /gm) ?? []).length,
              status: { roots, libraryDir, configFile: path.join(libraryDir, '知识库.json'), warnings: state.warnings ?? [] },
              guide: text,
            })
          }
          res.writeHead?.(200, { 'content-type': 'text/markdown; charset=utf-8' })
          res.end(text)
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    // 自动发现知识目录：多项目文件夹的人不用一条条手写 sources
    // 自动发现知识目录：多项目文件夹的人不用一条条手写 sources
    register({
      kind: 'exact',
      path: `${ROUTE}/discover`,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const asked = url.searchParams.get('base')
          const bases = asked ? [asked] : ['work', 'pkg'].map((key) => roots[key]).filter(Boolean).concat(['Documents', 'Desktop', 'Projects', 'workspace', 'code', 'dev'].map((name) => path.join(os.homedir(), name)).filter((dir) => existsSync(dir)))
          const candidates = discoveredFor(roots, asked ? [asked] : undefined)
          json(res, 200, { ok: true, bases, candidates })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })
    // 把发现的目录并入 知识库.json 的 sources（去重；写前备份）
    register({
      kind: 'exact',
      path: `${ROUTE}/sources`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = JSON.parse(await readBody(req))
          let incoming = Array.isArray(body.sources) ? body.sources : []
          const configFile = path.join(libraryDir, '知识库.json')
          let current = { roots: { ...roots }, sources: SOURCES.map((row) => ({ ...row })) }
          if (existsSync(configFile)) {
            try { current = { ...current, ...JSON.parse(readFileSync(configFile, 'utf8')) } } catch { /* 坏文件就按内存里的写 */ }
          }
          const before = Array.isArray(current.sources) ? current.sources : []
          const keyOf = (row) => [row.cat, row.root, row.path ?? '', Array.isArray(row.paths) ? row.paths.join('|') : ''].join('::')
          const have = new Set(before.map(keyOf))
          let added = 0
          for (const row of incoming) {
            if (!row || typeof row !== 'object' || typeof row.path !== 'string') continue
            if (have.has(keyOf(row))) continue
            before.push({ cat: String(row.cat ?? 'general'), group: String(row.group ?? '其他'), root: String(row.root ?? 'work'), path: row.path, dir: row.dir !== false })
            have.add(keyOf(row))
            added += 1
          }
          current.roots = current.roots ?? { ...roots }
          current.sources = before
          await mkdir(libraryDir, { recursive: true })
          if (existsSync(configFile)) await copyFile(configFile, configFile + '.bak-' + Date.now())
          await writeFile(configFile, JSON.stringify(current, null, 2) + '\n', 'utf8')
          SOURCES = before.map((row) => ({ ...row, cat: String(row.cat ?? 'general'), group: String(row.group ?? '其他') }))
          cache.payload = null
          json(res, 200, { ok: true, added, total: before.length, file: configFile })
        } catch (error) { json(res, 400, { ok: false, error: String(error?.message ?? error) }) }
      },
    })
    register({
      kind: 'exact',
      path: `${ROUTE}/index`,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const payload = await scanIndex(roots, libraryDir, { force: url.searchParams.get('force') === '1' })
          json(res, 200, { ...payload, warnings: state.warnings ?? [] })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/doc`,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const id = url.searchParams.get('id') ?? ''
          if (id.startsWith('valve|')) {
            const valve = (await readValves(roots)).find((candidate) => candidate.id === id.slice('valve|'.length))
            if (!valve) return json(res, 404, { ok: false, error: 'valve-not-found' })
            return json(res, 200, { ok: true, id, kind: 'valve', content: JSON.stringify(valve, null, 2), readonly: true, path: path.join(roots.work, 'tools', 'valve-registry.json') })
          }
          const { rootKey, relPath } = decodeId(id)
          const abs = safeJoin(resolveRoot(roots, rootKey), relPath)
          if (!existsSync(abs)) return json(res, 404, { ok: false, error: 'not-found', path: abs })
          json(res, 200, { ok: true, id, kind: 'file', content: await readFile(abs, 'utf8'), path: abs, relPath, rootKey, readonly: false })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/save`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = JSON.parse(await readBody(req))
          if (String(body.id ?? '').startsWith('valve|')) return json(res, 400, { ok: false, error: 'valve-readonly' })
          const { rootKey, relPath } = decodeId(body.id)
          const abs = safeJoin(resolveRoot(roots, rootKey), relPath)
          if (!existsSync(abs)) return json(res, 404, { ok: false, error: 'not-found' })
          const backup = await backupFile(libraryDir, rootKey, relPath, abs)
          await writeFile(abs, String(body.content ?? ''), 'utf8')
          cache.payload = null
          json(res, 200, { ok: true, id: body.id, path: abs, backup })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/override`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = JSON.parse(await readBody(req))
          const id = String(body.id ?? '')
          if (!id) return json(res, 400, { ok: false, error: 'bad-id' })
          const overrides = await readOverrides(libraryDir)
          const CAT_IDS = new Set(CATEGORIES.map((item) => item.id))
          if (body.kind === 'reset' && !body.cat) delete overrides[id]
          else {
            const current = { ...(overrides[id] ?? {}) }
            if (body.kind === 'reset') delete current.kind
            else if (body.kind !== undefined) {
              current.kind = body.kind === 'core' ? 'core' : 'ref'
              if (body.type) current.type = String(body.type)
              else delete current.type
            }
            if (body.cat !== undefined) {
              if (body.cat === 'auto') delete current.cat
              else if (CAT_IDS.has(String(body.cat))) current.cat = String(body.cat)
              else return json(res, 400, { ok: false, error: 'bad-cat' })
            }
            if (Object.keys(current).length) overrides[id] = current
            else delete overrides[id]
          }
          await writeOverrides(libraryDir, overrides)
          cache.payload = null
          json(res, 200, { ok: true, id, kind: overrides[id]?.kind ?? 'auto', cat: overrides[id]?.cat ?? 'auto' })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/canvas`,
      handler: async (req, res) => {
        try { json(res, 200, await buildCanvas(roots, libraryDir)) } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/canvas/layout`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = JSON.parse(await readBody(req))
          const positions = body.positions ?? {}
          if (body.reset === true) {
            await mkdir(libraryDir, { recursive: true })
            await writeFile(layoutFile(libraryDir), '{}', 'utf8')
            return json(res, 200, { ok: true, reset: true, changed: 0 })
          }
          const layout = await readLayout(libraryDir)
          let changed = 0
          for (const [id, position] of Object.entries(positions)) {
            if (!position || typeof position.x !== 'number' || typeof position.y !== 'number') continue
            layout[id] = { x: Math.round(position.x), y: Math.round(position.y) }
            changed += 1
          }
          await mkdir(libraryDir, { recursive: true })
          await writeFile(layoutFile(libraryDir), JSON.stringify(layout, null, 2), 'utf8')
          json(res, 200, { ok: true, changed })
        } catch (error) { json(res, 400, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/routes`,
      handler: async (req, res) => {
        try {
          const table = await readRouteTable(roots)
          if (!table.ok) {
            return json(res, 200, {
              ok: true, file: path.join(roots.dsh || '', AGENTS_REL), rows: [], count: 0,
              warning: 'AGENTS.md 里没找到「开工索引」表（表头应为「| 这件事一出现，就去读 |」）；这台机器上还没有两跳路由，或用了别的格式',
            })
          }
          json(res, 200, { ok: true, file: table.file, rows: table.rows, count: table.rows.length })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/routes/preview`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = JSON.parse(await readBody(req))
          const table = await readRouteTable(roots)
          if (!table.ok) return json(res, 404, { ok: false, error: table.error })
          const result = applyRouteOp(table, body)
          const beforeLines = table.lines.slice(table.table.separator + 1, table.table.end)
          const afterLines = result.nextText.split(table.eol).slice(table.table.separator + 1).filter((line) => /^\|/.test(line.trim()))
          json(res, 200, {
            ok: true,
            diff: tableDiff(beforeLines, afterLines),
            rows: result.rows,
            changed: result.nextText !== table.text,
          })
        } catch (error) { json(res, 400, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/routes/publish`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = JSON.parse(await readBody(req))
          const table = await readRouteTable(roots)
          if (!table.ok) return json(res, 404, { ok: false, error: table.error })
          const result = applyRouteOp(table, body)
          if (result.nextText === table.text) return json(res, 200, { ok: true, changed: false, rows: result.rows })
          const backup = await backupFile(libraryDir, 'dsh', AGENTS_REL, table.file)
          await writeFile(table.file, result.nextText, 'utf8')
          // 写完立刻回读校验：表能重新解析、行数一致、表外的正文一个字节都没变
          const verified = await readRouteTable(roots)
          const before = { head: table.lines.slice(0, table.table.separator + 1), tail: table.lines.slice(table.table.end) }
          const after = verified.ok ? { head: verified.lines.slice(0, verified.table.separator + 1), tail: verified.lines.slice(verified.table.end) } : null
          const okCount = verified.ok && verified.rows.length === result.rows.length
          const keptBody = Boolean(after) && JSON.stringify(before) === JSON.stringify(after)
          if (!okCount || !keptBody) {
            await copyFile(backup, table.file)
            cache.payload = null
            return json(res, 500, { ok: false, error: '写完校验不过，已自动退回', rows: table.rows, okCount, keptBody })
          }
          cache.payload = null
          json(res, 200, { ok: true, changed: true, backup, rows: verified.rows, count: verified.rows.length })
        } catch (error) { json(res, 400, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/links`,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const id = url.searchParams.get('id') ?? ''
          json(res, 200, { ok: true, id, ...(await buildLinks(roots, libraryDir, id)) })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/history`,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1')
          const id = url.searchParams.get('id') ?? ''
          if (id.startsWith('valve|')) return json(res, 200, { ok: true, items: [] })
          const { rootKey, relPath } = decodeId(id)
          json(res, 200, { ok: true, id, items: await listHistory(libraryDir, rootKey, relPath) })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/restore`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method-not-allowed' })
        try {
          const body = JSON.parse(await readBody(req))
          const { rootKey, relPath } = decodeId(body.id)
          const abs = safeJoin(resolveRoot(roots, rootKey), relPath)
          if (!existsSync(abs)) return json(res, 404, { ok: false, error: 'not-found' })
          const wanted = String(body.backup ?? '')
          if (!wanted || wanted.includes('..') || wanted.includes('/') || wanted.includes('\\')) return json(res, 400, { ok: false, error: 'bad-backup' })
          const source = path.join(libraryDir, 'history', wanted, `${rootKey}__${relPath.split('/').join('__')}`)
          if (!existsSync(source)) return json(res, 404, { ok: false, error: 'backup-not-found' })
          const keep = await backupFile(libraryDir, rootKey, relPath, abs)
          await copyFile(source, abs)
          cache.payload = null
          json(res, 200, { ok: true, id: body.id, from: source, alsoBackedUp: keep })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/graph`,
      handler: async (req, res) => {
        try {
          const payload = await scanIndex(roots, libraryDir)
          const routes = await parseRoutes(roots)
          const nodes = payload.items.filter((item) => !item.volume).map((item) => ({ id: item.id, label: item.title, cat: item.cat, type: item.type, group: item.group, kind: item.kind }))
          for (const valve of payload.valves) nodes.push({ id: valve.id, label: valve.title, cat: 'general', type: '阀门', group: '阀门清单', kind: 'core' })
          const edges = []
          for (const route of routes) {
            for (const item of payload.items) {
              if (relMatches(route, item)) edges.push({ from: encodeId('dsh', AGENTS_REL), to: item.id, kind: 'route', label: route.trigger })
            }
          }
          for (const valve of payload.valves) {
            for (const item of payload.items) {
              if ((valve.entries ?? []).some((entry) => entry.includes(item.title))) edges.push({ from: valve.id, to: item.id, kind: 'valve', label: valve.valveId })
            }
          }
          json(res, 200, { ok: true, nodes, edges })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery`,
      handler: async (req, res) => {
        try {
          /* __twoLevel__ 2026-11-25 用户要求多层分类：大类下还有小类，本地目录也是两层 */
          const list = await readGalleryList(libraryDir, roots)
          if (!list.length) return json(res, 200, { ok: true, configured: false, libraries: [] })
          const which = new URL(req.url, 'http://x').searchParams.get('which')
          const found = which ? list.findIndex((l) => l.mode === which) : Number(new URL(req.url, 'http://x').searchParams.get('lib') ?? 0)
          const libAt = found < 0 ? 0 : found
          if (which && found < 0) return json(res, 200, { ok: true, configured: false, error: 'no-such-lib', mode: which })
          const cfg = list[Math.max(0, Math.min(list.length - 1, libAt))]
          if (!cfg) return json(res, 200, { ok: true, configured: false })
          if (!existsSync(cfg.dir)) return json(res, 200, { ok: true, configured: true, missing: true, dir: cfg.dir })
          if (cfg.mode === 'video') return videoGallery(res, cfg, list, libAt)
          const readDirs = (dirPath) => {
            try {
              return readdirSync(dirPath, { withFileTypes: true })
                .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
                .map((entry) => entry.name)
            } catch { return [] }
          }
          const mapOrder = []
          if (cfg.mapFile && existsSync(cfg.mapFile)) {
            try {
              const map = JSON.parse(readFileSync(cfg.mapFile, 'utf8'))
              for (const key of Object.keys(map?.groups ?? {})) mapOrder.push(key)
            } catch (error) { console.log('[knowledge-base] 分类合并表读不了：', error?.message) }
          }
          let groups = []
          let total = 0
          for (const big of cfg.subs) {
            const bigDir = path.join(cfg.dir, big)
            const subDirs = readDirs(bigDir)
            const dirs = subDirs
              .map((sub) => ({ name: sub, path: `${big}/${sub}`, count: countImages(path.join(bigDir, sub), 0) }))
              .filter((item) => item.count > 0)
            if (dirs.length) {
              const sum = dirs.reduce((acc, item) => acc + item.count, 0)
              groups.push({ name: big, dirs, count: sum })
              total += sum
            } else {
              const flat = countImages(bigDir, 0)
              if (flat) {
                groups.push({ name: big, dirs: [{ name: big, path: big, count: flat }], count: flat })
                total += flat
              }
            }
          }
          if (mapOrder.length) {
            const rank = (name) => { const at = mapOrder.indexOf(name); return at < 0 ? 999 : at }
            groups = groups.sort((left, right) => rank(left.name) - rank(right.name) || right.count - left.count)
          }
          json(res, 200, { ok: true, configured: true, dir: cfg.dir, total, groups, mapped: mapOrder.length > 0, lib: cfg.index, libraries: list.map((it) => ({ index: it.index, name: it.name, mode: it.mode })).filter((it) => it.mode !== 'video') })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/items`,
      handler: async (req, res) => {
        try {
          const list = await readGalleryList(libraryDir, roots)
          if (!list.length) return json(res, 200, { ok: true, configured: false, libraries: [] })
          const libAt = Number(new URL(req.url, 'http://x').searchParams.get('lib') ?? 0)
          const cfg = list[Math.max(0, Math.min(list.length - 1, libAt))]
          if (!cfg) return json(res, 200, { ok: true, items: [] })
          if (cfg.mode === 'video') {
            const sub = String(new URL(req.url, 'http://x').searchParams.get('dir') ?? '')
            return videoItems(res, cfg, sub)
          }
          const sp = new URL(req.url, 'http://x').searchParams
          const sub = String(sp.get('dir') ?? '')
          const offset = Math.max(0, Number(sp.get('offset') ?? 0) || 0)
          const limit = Math.max(1, Math.min(5000, Number(sp.get('limit') ?? 600) || 600))
          const target = path.resolve(cfg.dir, sub)
          if (target !== cfg.dir && !target.startsWith(cfg.dir + path.sep)) return json(res, 400, { ok: false, error: 'bad-dir' })
          /* 2026-12-01 用户要求：按时间倒序（新采集的排最前）。
             原来按文件名排，新图淹没在 1800 张里根本翻不到。 */
          const all = listImages(cfg.dir, target, 3).sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
          const page = all.slice(offset, offset + limit)
          json(res, 200, {
            ok: true,
            dir: sub,
            items: page,
            total: all.length,
            offset,
            limit,
            hasMore: offset + page.length < all.length,
          })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/img`,
      handler: async (req, res) => {
        try {
          const list = await readGalleryList(libraryDir, roots)
          if (!list.length) return json(res, 200, { ok: true, configured: false, libraries: [] })
          const libAt = Number(new URL(req.url, 'http://x').searchParams.get('lib') ?? 0)
          const cfg = list[Math.max(0, Math.min(list.length - 1, libAt))]
          if (!cfg) return json(res, 404, { ok: false, error: 'no-gallery' })
          const rel = String(new URL(req.url, 'http://x').searchParams.get('rel') ?? '')
          const target = path.resolve(cfg.dir, rel)
          if (target !== cfg.dir && !target.startsWith(cfg.dir + path.sep)) return json(res, 403, { ok: false, error: 'forbidden' })
          if (!existsSync(target)) return json(res, 404, { ok: false, error: 'not-found' })
          const ext = path.extname(target).toLowerCase()
          const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : ext === '.avif' ? 'image/avif' : 'image/jpeg'
          res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=86400' })
          res.end(readFileSync(target))
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    /* 新建 / 草稿 / 采用（2026-11-25 用户提的「右键新建 + AI 优化，点采用才落盘」）
       安全约定：只写「草稿目录」和「按分类算出来的目录」；已存在的文件一律不覆盖；
       采用草稿时若给了 targetId 就覆盖那份（先备份），否则新建一份。 */
    register({
      kind: 'exact',
      path: `${ROUTE}/draft`,
      handler: async (req, res) => {
        try {
          const body = JSON.parse(await readBody(req))
          const title = String(body.title ?? '').trim() || '未命名'
          const content = String(body.content ?? '')
          if (!content.trim()) return json(res, 400, { ok: false, error: '内容是空的' })
          const dir = path.join(libraryDir, '_草稿')
          await mkdir(dir, { recursive: true })
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
          const safe = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)
          const file = path.join(dir, `${stamp}-${safe}.md`)
          writeFileSync(file, content, 'utf8')
          json(res, 200, { ok: true, path: file, rel: path.relative(libraryDir, file).split(path.sep).join('/'), title })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/draft/adopt`,
      handler: async (req, res) => {
        try {
          const body = JSON.parse(await readBody(req))
          const draftPath = String(body.path ?? '')
          const draftDir = path.join(libraryDir, '_草稿')
          const resolved = path.resolve(draftPath)
          if (!resolved.startsWith(draftDir + path.sep)) return json(res, 403, { ok: false, error: '只能采用 _草稿 目录里的文件' })
          if (!existsSync(resolved)) return json(res, 404, { ok: false, error: '草稿不在了' })
          const content = readFileSync(resolved, 'utf8')
          if (body.targetId) {
            const target = decodeId(String(body.targetId))
            const def = await defFor(roots, libraryDir, target)
            if (!def) return json(res, 400, { ok: false, error: '目标文件不在扫描范围里' })
            const keep = await backupFile(libraryDir, target.rootKey, target.relPath, def.abs)
            await writeFile(def.abs, content, 'utf8')
            cache.payload = null
            json(res, 200, { ok: true, id: encodeId(target.rootKey, target.relPath), replaced: true, backup: keep })
            return
          }
          const created = await createDoc(roots, libraryDir, {
            cat: body.cat ?? 'general',
            title: body.title ?? path.basename(resolved, '.md'),
            content,
            dir: body.dir,
          })
          json(res, 200, { ok: true, ...created })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/create`,
      handler: async (req, res) => {
        try {
          const body = JSON.parse(await readBody(req))
          const content = String(body.content ?? '')
          if (!content.trim()) return json(res, 400, { ok: false, error: '内容是空的' })
          const created = await createDoc(roots, libraryDir, {
            cat: body.cat ?? 'general',
            title: body.title ?? '新建',
            content,
            dir: body.dir,
          })
          json(res, 200, { ok: true, ...created })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/vrefresh`,
      handler: async (req, res) => {
        try {
          const list = await readGalleryList(libraryDir, roots)
          const lib = list[Math.max(0, Math.min(list.length - 1, Number(new URL(req.url, 'http://x').searchParams.get('lib') ?? 0)))]
          if (!lib) return json(res, 404, { ok: false, error: 'no-lib' })
          if (lib.mode !== 'video') return json(res, 400, { ok: false, error: 'not-video-lib' })
          if (!existsSync(BUILD_CMD)) return json(res, 400, { ok: false, error: 'no-build-cmd', cmd: BUILD_CMD })
          const spawned = runVideoBuild()
          return json(res, 200, { ok: true, spawned, running: buildRunning })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/vopen`,
      handler: async (req, res) => {
        // 用系统默认浏览器打开 B站 视频页：B站 官方嵌入播放器最高只有 360P，
        // 要 1080P 只能在 bilibili.com 页面里看（2026-12-01 实测）。
        try {
          const bv = String(new URL(req.url, 'http://x').searchParams.get('bv') ?? '')
          if (!/^BV[0-9A-Za-z]+$/.test(bv)) return json(res, 400, { ok: false, error: 'bad-bv' })
          const url = 'https://www.bilibili.com/video/' + bv + '/'
          spawn('cmd.exe', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref()
          return json(res, 200, { ok: true, opened: url })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/vstatus`,
      handler: async (req, res) => {
        try {
          const list = await readGalleryList(libraryDir, roots)
          const lib = list[Math.max(0, Math.min(list.length - 1, Number(new URL(req.url, 'http://x').searchParams.get('lib') ?? 0)))]
          if (!lib) return json(res, 404, { ok: false, error: 'no-lib' })
          if (lib.mode !== 'video') return json(res, 400, { ok: false, error: 'not-video-lib' })
          const queue = readSyncQueue(lib)
          const { items } = readVideoIndex(lib)
          return json(res, 200, {
            ok: true, total: items.length,
            pending: queue.filter((q) => q.state === 'pending' || q.state === 'running').length,
            failed: queue.filter((q) => q.state === 'failed').length,
            synced: queue.filter((q) => q.state === 'synced').length,
            busy: syncRunning,
            building: buildRunning,
            last: queue.slice(-5).reverse(),
          })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/delete`,
      handler: async (req, res) => {
        try {
          const body = JSON.parse(await readBody(req))
          if (String(body.mode || '') === 'video') return videoDelete(res, body, await readGalleryList(libraryDir, roots))
          const list = await readGalleryList(libraryDir, roots)
          const lib = list[Math.max(0, Math.min(list.length - 1, Number(body.lib ?? 0)))]
          if (!lib) return json(res, 400, { ok: false, error: '没有这个图库' })
          const rels = Array.isArray(body.rels) ? body.rels.map(String) : []
          if (!rels.length) return json(res, 400, { ok: false, error: '没选图片' })
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
          const bin = path.join(libraryDir, '_删除的图', stamp)
          let moved = 0
          for (const rel of rels) {
            const src = path.resolve(lib.dir, rel)
            if (src === lib.dir || !src.startsWith(lib.dir + path.sep)) continue   // 越界不删
            if (!existsSync(src)) continue
            const dst = path.join(bin, rel.split(/[\\/]+/).join('_'))
            await mkdir(path.dirname(dst), { recursive: true })
            await rename(src, dst).catch(async () => { await copyFile(src, dst); await unlink(src) })
            moved += 1
          }
          cache.payload = null
          json(res, 200, { ok: true, moved, bin })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    /* 拖拽整理 + 分类重命名（2026-11-25 用户要求）
       两个口子都只动图库目录内的东西，越界一律拒。 */
    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/move`,
      handler: async (req, res) => {
        try {
          const body = JSON.parse(await readBody(req))
          const list = await readGalleryList(libraryDir, roots)
          const lib = list[Math.max(0, Math.min(list.length - 1, Number(body.lib ?? 0)))]
          if (!lib) return json(res, 400, { ok: false, error: '没有这个图库' })
          const rels = Array.isArray(body.rels) ? body.rels.map(String) : []
          const fromList = await readGalleryList(libraryDir, roots)
          const fromLib = body.fromLib != null ? fromList[Math.max(0, Math.min(fromList.length - 1, Number(body.fromLib)))] : lib
          if (!fromLib) return json(res, 400, { ok: false, error: '源图库不存在' })
          const target = String(body.target ?? '')
          if (!rels.length || !target) return json(res, 400, { ok: false, error: '缺少参数' })
          const targetDir = path.resolve(lib.dir, target)
          if (targetDir === lib.dir || !targetDir.startsWith(lib.dir + path.sep)) return json(res, 403, { ok: false, error: '目标越界' })
          if (!existsSync(targetDir)) return json(res, 404, { ok: false, error: '目标分类不存在：' + target })
          let moved = 0
          const failed = []
          for (const rel of rels) {
            const src = path.resolve(fromLib.dir, rel)
            if (src === fromLib.dir || !src.startsWith(fromLib.dir + path.sep)) { failed.push(rel); continue }
            if (!existsSync(src)) { failed.push(rel); continue }
            const dst = path.join(targetDir, path.basename(src))
            if (existsSync(dst)) { failed.push(rel); continue }
            await rename(src, dst).catch(async () => { await copyFile(src, dst); await unlink(src) })
            moved += 1
          }
          cache.payload = null
          json(res, 200, { ok: true, moved, failed, target })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/rename`,
      handler: async (req, res) => {
        try {
          const body = JSON.parse(await readBody(req))
          const list = await readGalleryList(libraryDir, roots)
          const lib = list[Math.max(0, Math.min(list.length - 1, Number(body.lib ?? 0)))]
          if (!lib) return json(res, 400, { ok: false, error: '没有这个图库' })
          const rel = String(body.dir ?? '').replace(/^[\\/]+|[\\/]+$/g, '')
          const name = String(body.name ?? '').trim()
          if (!rel || !name) return json(res, 400, { ok: false, error: '缺少参数' })
          if (/[\\/:*?"<>|]/.test(name)) return json(res, 400, { ok: false, error: '名字里不能有 \\ / : * ? " < > |' })
          const oldDir = path.resolve(lib.dir, rel)
          if (oldDir === lib.dir || !oldDir.startsWith(lib.dir + path.sep)) return json(res, 403, { ok: false, error: '越界' })
          if (!existsSync(oldDir)) return json(res, 404, { ok: false, error: '分类不存在' })
          const newDir = path.join(path.dirname(oldDir), name)
          if (existsSync(newDir)) return json(res, 409, { ok: false, error: '同名分类已存在' })
          await rename(oldDir, newDir)
          cache.payload = null
          json(res, 200, { ok: true, from: rel, to: path.relative(lib.dir, newDir).split(path.sep).join('/') })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/targets`,
      handler: async (req, res) => {
        try {
          const list = await readGalleryList(libraryDir, roots)
          const out = []
          for (const [i, lib] of list.entries()) {
            const groups = []
            for (const big of lib.subs) {
              const bigDir = path.join(lib.dir, big)
              let subs = []
              try { subs = readdirSync(bigDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name) } catch {}
              if (subs.length) {
                groups.push({ name: big, dirs: subs.map((s) => ({ name: s, path: big + '/' + s, count: countImages(path.join(bigDir, s), 0) })) })
              } else {
                const c = countImages(bigDir, 0)
                if (c) groups.push({ name: big, dirs: [{ name: big, path: big, count: c }] })
              }
            }
            out.push({ lib: i, name: lib.name, groups })
          }
          json(res, 200, { ok: true, libraries: out })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

    register({
      kind: 'exact',
      path: `${ROUTE}/gallery/rmdir`,
      handler: async (req, res) => {
        try {
          const body = JSON.parse(await readBody(req))
          const list = await readGalleryList(libraryDir, roots)
          const lib = list[Math.max(0, Math.min(list.length - 1, Number(body.lib ?? 0)))]
          if (!lib) return json(res, 400, { ok: false, error: '没有这个图库' })
          const rel = String(body.dir ?? '').replace(/^[\\/]+|[\\/]+$/g, '')
          if (!rel) return json(res, 400, { ok: false, error: '缺少参数' })
          const dir = path.resolve(lib.dir, rel)
          if (dir === lib.dir || !dir.startsWith(lib.dir + path.sep)) return json(res, 403, { ok: false, error: '越界' })
          if (!existsSync(dir)) return json(res, 404, { ok: false, error: '分类不存在' })
          const count = countImages(dir, 3)
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
          const binDir = path.join(libraryDir, '_删除的图', stamp)
          await mkdir(binDir, { recursive: true })
          const dst = path.join(binDir, rel.split(/[\\/]+/).join('_'))
          await rename(dir, dst).catch(async () => {
            for (const f of readdirSync(dir, { recursive: true })) {
              const from = path.join(dir, String(f))
              const to = path.join(dst, String(f))
              await mkdir(path.dirname(to), { recursive: true })
              await rename(from, to).catch(() => {})
            }
            await rm(dir, { recursive: true, force: true }).catch(() => {})
          })
          cache.payload = null
          json(res, 200, { ok: true, moved: count, to: dst })
        } catch (error) { json(res, 500, { ok: false, error: String(error?.message ?? error) }) }
      },
    })

  })
}
