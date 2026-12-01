/**
 * dsh-kb-bridge —— 给浏览器扩展（dsh-kb）用的本地桥
 *
 * 为什么自己开端口：DSH 的 web 端口每次启动都变，扩展写死不了；
 * 所以这里单开一个固定端口（默认 47100），扩展只认它。
 *
 * 三条能力：
 *   1) 图片采集 → 写进 <assetsDir>/<分类>/
 *   2) 选中文字 → 交给 DSH 模型分析 → 回结果给扩展面板
 *   3) 截图（框选 / 整页）→ 同样分析
 * 分析结果由用户在面板上决定「写 / 不写」；写入按模型判定的分类落到 <分类目录>/<knowledgeDir>/。
 *
 * 落点全部可配（见 README）：默认给的是通用目录名，改成你自己的即可。
 */
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync, readdirSync, statSync } from 'node:fs'

export const name = 'dsh-kb-bridge'

const DEFAULT_PORT = 47100
const VERSION = '1.0.0'

/* 分类：id → { label, dir, hint }
 * dir 相对工作区，指向「这个分类的落点目录」；改这里、或在插件 config 里传 categories，就能对上你自己的目录结构。 */
const DEFAULT_CATEGORIES = {
  general: { label: '通用（归不了类）', dir: 'inbox', hint: '都不属于其它分类时用（资讯一般落这里）' },
  design: { label: '设计 Agent', dir: 'design-agent', hint: '平面 / 图片 / 排版 / 色调 / 生图 / 修图 / 电商详情页' },
  dynamic: { label: '动态 Agent', dir: 'dynamic-agent', hint: '视频 / 动画 / 3D / 建模 / 渲染 / 分镜 / 运镜 / 剪辑' },
  assistant: { label: '助手 Agent', dir: 'assistant-agent', hint: '浏览器 / 采集 / 社交平台 / 网页操作 / 机器人' },
  finance: { label: '金融 Agent', dir: 'finance-agent', hint: '交易 / 投研 / 行情 / 财报 / 量化' },
}
let CATEGORIES = { ...DEFAULT_CATEGORIES }

const agentDir = (id) => (Object.prototype.hasOwnProperty.call(CATEGORIES, id) ? CATEGORIES[id].dir : CATEGORIES.general.dir)
const agentLabel = (id) => (Object.prototype.hasOwnProperty.call(CATEGORIES, id) ? CATEGORIES[id].label : CATEGORIES.general.label)

const jobs = new Map() // id -> { state, kind, result, error, at, pageUrl, pageTitle }
let server = null
let lastError = ''

/* ---------------- 小工具 ---------------- */

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'content-type')
  res.setHeader('Access-Control-Max-Age', '86400')
}

function json(res, status, obj) {
  cors(res)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > 60 * 1024 * 1024) {
        reject(new Error('body-too-large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson(req) {
  const buf = await readBody(req)
  if (!buf.length) return {}
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    throw new Error('bad-json')
  }
}

/** 文件名只留安全字符，中文保留 */
function safeName(s, fallback = 'item') {
  const t = String(s || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!t) return fallback
  return t.length > 80 ? t.slice(0, 80) : t
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const EXT_BY_MEDIA = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/* ---------------- 工作区 / 素材库 ---------------- */

/* 运行配置（插件 config 覆盖）。assetsDir / knowledgeDir 相对工作区。 */
const CONFIG = {
  workspace: '',
  assetsDir: 'assets', // 图片采集的根，下面按分类建子目录
  knowledgeDir: 'knowledge', // 学习结果写入：<分类目录>/<knowledgeDir>/
}

/** 工作区：配置 > DSH 默认目录 > cwd */
function workspaceRoot(ctx) {
  if (CONFIG.workspace && existsSync(CONFIG.workspace)) return CONFIG.workspace

  try {
    const svc = ctx.get?.('workingDirectory')
    if (svc?.defaultDirectory && existsSync(svc.defaultDirectory)) return svc.defaultDirectory
  } catch {}
  return process.cwd()
}

function propsDir(root) {
  return path.join(root, CONFIG.assetsDir)
}

const IMG_RE = /\.(jpe?g|png|webp|gif)$/i

/** 递归数图片。分类目录里可能还有 `<主题>-场景` / `<主题>-白底` 这类子目录，
 *  只数直接子文件会得到 0。 */
function countImages(dir, depth) {
  if (depth > 4) return 0
  let n = 0
  let names = []
  try {
    names = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const d of names) {
    if (d.name.startsWith('.')) continue
    if (d.isDirectory()) n += countImages(path.join(dir, d.name), depth + 1)
    else if (IMG_RE.test(d.name)) n += 1
  }
  return n
}

function listCategories(root) {
  const dir = propsDir(root)
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue
    const full = path.join(dir, name)
    try {
      if (!statSync(full).isDirectory()) continue
    } catch {
      continue
    }
    out.push({ name, count: countImages(full, 0) })
  }
  return out.sort((a, b) => b.count - a.count)
}

/* ---------------- 模型分析 ---------------- */

function buildSystemPrompt() {
  const ids = Object.keys(CATEGORIES)
  const hints = ids.map((id) => `- ${id}：${CATEGORIES[id].hint}`).join('\n')
  return `你在帮我干活：把能复用的东西收进分类知识库，遇到资讯也要能给我讲明白。

用户从网页上框一段内容（文字或截图）交给你。这段内容什么都有可能：可复用的方法、具体数值、踩坑结论，也可能是一条新闻、行业动态、社会热点。**你先看懂它是什么，再按它本身的性质来总结** —— 是方法就给能直接用的结论，是新闻就说清怎么回事、关键在哪、跟我有什么关系。不要硬套模板。

只输出一个 JSON 对象，不要解释文字，不要 markdown 代码围栏。字段：

{
  "summary": "一句话说清这是什么（40 字内）",
  "points": ["3-6 条要点，每条一句话；内容是什么就写什么"],
  "worth": "high | medium | low",
  "why": "一句话：为什么值得留，或者为什么这是重点",
  "agent": "${ids.join(' | ')}",
  "kind": "knowledge | rule",
  "title": "文件名用，20 字内",
  "body": "markdown 正文，要能独立看懂"
}

points 怎么写得看内容：
- 方法/技术/流程 → 写提炼后的结论和步骤，不要复述原文
- 数据/榜单/参数 → 写具体数字和它的含义
- 新闻/热点/事件 → 写关键事实、背景、以及跟我有没有关系

判断 worth：
- high：可复用的方法 / 具体数值口径 / 明确的踩坑结论 / 重要且会影响到我的变化
- medium：有参考价值但要结合自身情况
- low：营销话术、常识、纯广告、跟我这些分类都无关

kind：rule = 能当判据用（数值阈值、必查项、必须顺序、禁止项）；knowledge = 其余全部。

agent 归属（判不出就 ${ids.includes('general') ? 'general' : ids[0]}）：
${hints}`
}

async function analyseWithLlm(ctx, job) {
  const llm = ctx.get('llm')
  if (!llm) throw new Error('LLM 服务不可用')

  const wantImage = job.kind === 'image'
  const parts = []

  if (job.kind === 'text') {
    parts.push({ type: 'text', text: `页面标题：${job.pageTitle || '(无)'}\n页面地址：${job.pageUrl || '(无)'}\n\n内容：\n${job.text}` })
  } else {
    const attachments = ctx.get('attachments')
    if (!attachments) throw new Error('附件服务不可用，图片没法送进模型')
    const buf = Buffer.from(job.imageBase64, 'base64')
    const mediaType = job.mediaType || 'image/png'
    const ref = await attachments.saveImage({ data: new Uint8Array(buf), mediaType, name: 'shot.' + (EXT_BY_MEDIA[mediaType] || 'png') })
    parts.push({ type: 'text', text: `这是一张网页截图。页面标题：${job.pageTitle || '(无)'}\n页面地址：${job.pageUrl || '(无)'}\n${job.note ? '用户补充说明：' + job.note + '\n' : ''}\n请看清图里的文字、结构、数值、版式，总结出能复用的东西。` })
    parts.push({ type: 'image', attachment: ref })
  }

  const target = await pickModel(llm, wantImage)
  if (!target) throw new Error(wantImage ? '没找到支持看图的模型' : '没找到可用模型')

  let text = ''
  const stream = llm.stream({
    provider: target.provider,
    model: target.model,
    system: buildSystemPrompt(),
    messages: [{ role: 'user', content: parts }],
    temperature: 0.2,
    purpose: 'kb-learn',
  })
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'finish') {
      const k = chunk.reason?.kind
      if (k === 'error' || k === 'aborted') throw new Error('模型调用失败：' + (chunk.reason?.failure?.message || k))
    }
  }
  return { target, raw: text }
}

async function pickModel(llm, wantImage) {
  // 1) 先用当前默认模型（跟用户在 DSH 里选的一致）
  try {
    const dm = ctxDefaultModel
    if (dm) {
      const sel = dm.currentSelection()
      if (sel?.provider && sel?.model) {
        if (!wantImage) return { provider: sel.provider, model: sel.model }
        const info = await llm.resolveModelInfo(sel.provider, sel.model).catch(() => null)
        const mods = info?.inputModalities || []
        if (mods.includes('image')) return { provider: sel.provider, model: sel.model }
      }
    }
  } catch {}

  // 2) 扫一圈 provider，挑第一个满足模态的
  let providers = []
  try {
    providers = llm.listProviders() || []
  } catch {}
  for (const p of providers) {
    const id = p.id || p.provider || p
    try {
      const models = (await llm.listModels(id)) || []
      for (const m of models) {
        if (!wantImage) return { provider: id, model: m.id }
        const mods = m.inputModalities || []
        if (mods.includes('image')) return { provider: id, model: m.id }
      }
    } catch {}
  }
  return null
}

let ctxDefaultModel = null

/** 从模型回包里抠出 JSON（可能被 ```json 包着，也可能前后有废话） */
function extractJson(text) {
  let s = String(text || '').trim()
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) s = fence[1].trim()
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a >= 0 && b > a) s = s.slice(a, b + 1)
  try {
    return JSON.parse(s)
  } catch {
    // 兜底：把换行当空格再试一次（有些模型会在字符串里留裸换行）
    try {
      return JSON.parse(s.replace(/\r?\n/g, '\\n'))
    } catch {
      return null
    }
  }
}

function normaliseResult(obj, job) {
  if (!obj || typeof obj !== 'object') {
    return {
      summary: '模型没给出结构化结果',
      points: [String(job.raw || '').slice(0, 600)],
      worth: 'low',
      why: '解析失败，请看原文',
      agent: 'general',
      kind: 'knowledge',
      title: '未命名-' + stamp(),
      body: String(job.raw || ''),
    }
  }
  const agent = Object.prototype.hasOwnProperty.call(CATEGORIES, obj.agent) ? obj.agent : Object.keys(CATEGORIES)[0]
  const kind = obj.kind === 'rule' ? 'rule' : 'knowledge'
  return {
    summary: String(obj.summary || '').slice(0, 200),
    points: Array.isArray(obj.points) ? obj.points.slice(0, 8).map((p) => String(p).slice(0, 300)) : [],
    worth: ['high', 'medium', 'low'].includes(obj.worth) ? obj.worth : 'medium',
    why: String(obj.why || '').slice(0, 300),
    agent,
    kind,
    title: safeName(obj.title, '网页学习-' + stamp()),
    body: String(obj.body || ''),
  }
}

/* ---------------- 写入 ---------------- */

function writeLearning(root, result, src) {
  const catId = Object.prototype.hasOwnProperty.call(CATEGORIES, result.agent) ? result.agent : Object.keys(CATEGORIES)[0]
  const base = path.join(root, agentDir(catId))
  const dir = path.join(base, CONFIG.knowledgeDir)
  mkdirSync(dir, { recursive: true })

  const prefix = result.kind === 'rule' ? '规则-' : ''
  const fname = `${prefix}${result.title}.md`
  const full = path.join(dir, fname)

  const head = [
    `# ${result.title}`,
    '',
    `> 采集自：${src.pageUrl || '(无地址)'}`,
    `> 页面标题：${src.pageTitle || '(无)'}`,
    `> 归类：${agentLabel(catId)} · ${result.kind === 'rule' ? '规则候选' : '知识'}`,
    `> 时间：${new Date().toLocaleString('zh-CN')}`,
    result.kind === 'rule' ? `> 注意：这是规则候选，还没合并进正式规则文件；确认后由你或 Agent 归并。` : '',
    '',
    '---',
    '',
  ]
    .filter((l) => l !== '')
    .join('\n')

  let finalPath = full
  if (existsSync(full)) {
    finalPath = path.join(dir, `${prefix}${result.title}-${stamp()}.md`)
  }
  writeFileSync(finalPath, head + '\n\n' + result.body + '\n', 'utf8')
  return { path: finalPath, agent: catId, agentLabel: agentLabel(catId), kind: result.kind }
}

/* ---------------- HTTP ---------------- */

function startServer(ctx, port) {
  if (server) return
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const p = url.pathname.replace(/\/+$/, '') || '/'

    if (req.method === 'OPTIONS') {
      cors(res)
      res.writeHead(204)
      res.end()
      return
    }

    try {
      // 探活
      if (p === '/' || p === '/ping') {
        return json(res, 200, {
          ok: true,
          name,
          version: VERSION,
          port,
          workspace: workspaceRoot(ctx),
          propsDir: propsDir(workspaceRoot(ctx)),
          agents: Object.fromEntries(Object.keys(CATEGORIES).map((id) => [id, agentLabel(id)])),
        })
      }

      // 素材库分类
      if (p === '/categories') {
        const root = workspaceRoot(ctx)
        return json(res, 200, { ok: true, categories: listCategories(root) })
      }

      // 采集图片
      if (p === '/collect-image' && req.method === 'POST') {
        const body = await readJson(req)
        const root = workspaceRoot(ctx)
        const cat = safeName(body.category, '')
        if (!cat) return json(res, 400, { ok: false, error: '没给分类' })
        const base = propsDir(root)
        const dir = path.join(base, cat)
        if (!existsSync(dir)) return json(res, 400, { ok: false, error: '分类目录不存在：' + cat })

        const mediaType = body.mediaType || 'image/jpeg'
        const ext = EXT_BY_MEDIA[mediaType] || 'jpg'
        const buf = Buffer.from(String(body.base64 || ''), 'base64')
        if (!buf.length) return json(res, 400, { ok: false, error: '图片是空的' })

        let stem = safeName(body.name, '')
        if (!stem) {
          const t = safeName(body.pageTitle || '', '')
          stem = (t ? t.slice(0, 30) + '-' : '采集-') + stamp()
        }
        let full = path.join(dir, `${stem}.${ext}`)
        let n = 2
        while (existsSync(full)) full = path.join(dir, `${stem}-${n++}.${ext}`)
        writeFileSync(full, buf)
        return json(res, 200, {
          ok: true,
          path: full,
          rel: path.relative(base, full).replace(/\\/g, '/'),
          bytes: buf.length,
          category: cat,
        })
      }

      // 开始学习（异步）
      if (p === '/learn' && req.method === 'POST') {
        const body = await readJson(req)
        const kind = body.kind === 'image' ? 'image' : 'text'
        const text = String(body.text || '').trim()
        if (kind === 'text' && text.length < 4) return json(res, 400, { ok: false, error: '选中的内容太短' })
        if (kind === 'image' && !body.imageBase64) return json(res, 400, { ok: false, error: '没有图片数据' })

        const id = crypto.randomBytes(8).toString('hex')
        const job = {
          id,
          state: 'running',
          kind,
          text: text.slice(0, 20000),
          imageBase64: body.imageBase64,
          mediaType: body.mediaType || 'image/png',
          note: String(body.note || '').slice(0, 500),
          pageUrl: String(body.pageUrl || '').slice(0, 2000),
          pageTitle: String(body.pageTitle || '').slice(0, 300),
          at: Date.now(),
        }
        jobs.set(id, job)

        analyseWithLlm(ctx, job)
          .then(({ target, raw }) => {
            const result = normaliseResult(extractJson(raw), { raw })
            job.state = 'done'
            job.result = result
            job.model = target
          })
          .catch((err) => {
            job.state = 'error'
            job.error = String(err?.message || err).slice(0, 500)
          })

        return json(res, 200, { ok: true, id })
      }

      // 查学习结果
      if (p === '/learn' && req.method === 'GET') {
        const id = url.searchParams.get('id') || ''
        const job = jobs.get(id)
        if (!job) return json(res, 404, { ok: false, error: '没有这个任务' })
        return json(res, 200, {
          ok: true,
          id,
          state: job.state,
          kind: job.kind,
          result: job.result || null,
          error: job.error || '',
          model: job.model || null,
          agentLabel: job.result ? agentLabel(job.result.agent) : '',
        })
      }

      // 写入
      if (p === '/commit' && req.method === 'POST') {
        const body = await readJson(req)
        const job = jobs.get(String(body.id || ''))
        if (!job) return json(res, 404, { ok: false, error: '没有这个任务' })
        if (job.state !== 'done' || !job.result) return json(res, 400, { ok: false, error: '还没分析完' })
        const root = workspaceRoot(ctx)
        // 面板上「写进知识」/「写进规则」两个按钮 → 用 kind 覆盖模型判断
        const forced = body.kind === 'rule' ? 'rule' : body.kind === 'knowledge' ? 'knowledge' : ''
        const result = forced ? { ...job.result, kind: forced } : job.result
        const written = writeLearning(root, result, job)
        return json(res, 200, { ok: true, ...written })
      }

      // 最近任务（调试）
      if (p === '/jobs') {
        const list = [...jobs.values()]
          .sort((a, b) => b.at - a.at)
          .slice(0, 20)
          .map((j) => ({ id: j.id, state: j.state, kind: j.kind, title: j.pageTitle, at: j.at, agent: j.result?.agent }))
        return json(res, 200, { ok: true, jobs: list })
      }

      // 状态
      if (p === '/status') {
        return json(res, 200, {
          ok: true,
          version: VERSION,
          port,
          running: true,
          lastError,
          jobs: jobs.size,
          workspace: workspaceRoot(ctx),
        })
      }

      return json(res, 404, { ok: false, error: 'no-route: ' + p })
    } catch (err) {
      lastError = String(err?.message || err)
      return json(res, 500, { ok: false, error: lastError })
    }
  })

  server.on('error', (err) => {
    lastError = `端口 ${port} 起不来：${err?.message || err}`
    try {
      ctx.logger?.('dsh-kb-bridge', lastError)
    } catch {}
  })

  server.listen(port, '127.0.0.1', () => {
    try {
      ctx.logger?.('dsh-kb-bridge', `列表在 http://127.0.0.1:${port}`)
    } catch {}
  })

  return () => {
    try {
      server?.close()
    } catch {}
    server = null
  }
}

export function apply(ctx, config = {}) {
  const port = Number(config.port || DEFAULT_PORT)
  CONFIG.workspace = String(config.workspace || '')
  if (config.assetsDir) CONFIG.assetsDir = String(config.assetsDir)
  if (config.knowledgeDir) CONFIG.knowledgeDir = String(config.knowledgeDir)

  // categories：{ id: 目录名 } 或 { id: { label, dir, hint } }，覆盖默认
  if (config.categories && typeof config.categories === 'object') {
    for (const [id, value] of Object.entries(config.categories)) {
      const base = CATEGORIES[id] || {}
      CATEGORIES[id] = typeof value === 'string' ? { ...base, dir: value, label: base.label || id } : { ...base, ...value }
    }
  }

  try {
    ctxDefaultModel = ctx.get('agentDefaultModel') || null
  } catch {
    ctxDefaultModel = null
  }

  const dispose = startServer(ctx, port)
  ctx.on?.('dispose', dispose)
}