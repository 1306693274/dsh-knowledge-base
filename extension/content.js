/**
 * DSH 知识库助手 · content script
 *
 * 三件事：
 *  1) 鼠标停在图片上 → 出现「采」→ 选分类 → 存进道具库
 *  2) 选中文字 → 出现「学」→ DSH 分析 → 右下角面板显示 → 你决定写不写
 *  3) 框选截图 / 整页截图 → 同样走学习
 *
 * 所有 UI 放在 shadow DOM 里，避免和页面样式打架。
 */
;(function () {
  if (window.__dshKbInjected) return
  window.__dshKbInjected = true

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, "Microsoft YaHei", system-ui, sans-serif; }
    .dot {
      position: fixed; z-index: 2147483600; padding: 3px 9px; border-radius: 6px;
      background: #1f6feb; color: #fff; font-size: 12px; line-height: 18px; cursor: pointer;
      box-shadow: 0 2px 10px rgba(0,0,0,.35); user-select: none; white-space: nowrap;
    }
    .dot:hover { background: #388bfd; }
    .bar { position: fixed; z-index: 2147483600; display: flex; gap: 4px; }
    .bar .dot { position: static; }

    .panel {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483601;
      width: 560px; min-width: 340px; min-height: 200px;
      max-width: 94vw; max-height: 88vh;
      overflow: auto; resize: both;
      background: #16181d; color: #e6edf3; border: 1px solid #30363d; border-radius: 10px;
      box-shadow: 0 12px 40px rgba(0,0,0,.55); font-size: 14px; line-height: 1.7;
    }
    .panel .hd {
      display: flex; align-items: center; gap: 8px; padding: 10px 14px;
      border-bottom: 1px solid #30363d; position: sticky; top: 0; background: #16181d;
    }
    .panel .hd b { font-size: 14px; font-weight: 600; }
    .panel .hd .x { margin-left: auto; cursor: pointer; opacity: .6; font-size: 18px; line-height: 1; }
    .panel .hd .x:hover { opacity: 1; }
    .panel .bd { padding: 12px 14px 16px; }
    .panel .sum { font-weight: 600; font-size: 15px; margin-bottom: 8px; line-height: 1.55; }
    .panel ul { margin: 8px 0 10px; padding-left: 20px; }
    .panel li { margin: 6px 0; }
    .tag { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; margin-right: 6px; }
    .t-high { background: #1a7f37; color: #fff; }
    .t-medium { background: #9e6a03; color: #fff; }
    .t-low { background: #6e7681; color: #fff; }
    .t-agent { background: #1f6feb; color: #fff; }
    .meta { font-size: 12px; color: #8b949e; margin: 8px 0 12px; line-height: 1.6; }
    .body { font-size: 13px; color: #c9d1d9; border-top: 1px dashed #30363d; padding-top: 10px; margin-top: 4px; white-space: pre-wrap; }
    .acts { display: flex; gap: 6px; flex-wrap: wrap; }
    .btn {
      padding: 6px 12px; border-radius: 7px; border: 1px solid #30363d; background: #21262d;
      color: #e6edf3; cursor: pointer; font-size: 12px;
    }
    .btn:hover { background: #30363d; }
    .btn.primary { background: #1f6feb; border-color: #1f6feb; color: #fff; }
    .btn.primary:hover { background: #388bfd; }
    .btn.ghost { background: transparent; }
    .btn:disabled { opacity: .5; cursor: default; }
    .spin { display: inline-block; width: 11px; height: 11px; border: 2px solid #30363d; border-top-color: #1f6feb; border-radius: 50%; animation: sp .8s linear infinite; vertical-align: -1px; margin-right: 6px; }
    @keyframes sp { to { transform: rotate(360deg); } }
    .err { color: #ff7b72; }
    .ok { color: #3fb950; }
    .cats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px; margin-top: 8px; }
    .cat { padding: 5px 6px; border-radius: 6px; border: 1px solid #30363d; background: #21262d; color: #e6edf3; cursor: pointer; font-size: 11px; text-align: center; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .cat:hover { background: #30363d; border-color: #1f6feb; }
    .mask { position: fixed; inset: 0; z-index: 2147483602; background: rgba(0,0,0,.35); cursor: crosshair; }
    .sel { position: fixed; border: 2px solid #1f6feb; background: rgba(31,111,235,.15); pointer-events: none; }
    .hint { position: fixed; top: 16px; left: 50%; transform: translateX(-50%); z-index: 2147483603; background: #16181d; color: #e6edf3; padding: 7px 14px; border-radius: 8px; font-size: 12px; border: 1px solid #30363d; }
    .toast { position: fixed; left: 50%; bottom: 40px; transform: translateX(-50%); z-index: 2147483603; background: #1f6feb; color: #fff; padding: 8px 16px; border-radius: 8px; font-size: 12px; box-shadow: 0 6px 24px rgba(0,0,0,.4); }
  `

  const host = document.createElement('div')
  host.id = '__dsh_kb_host'
  host.style.cssText = 'all:initial;position:static;'
  const root = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = CSS
  root.appendChild(style)
  const layer = document.createElement('div')
  root.appendChild(layer)
  ;(document.body || document.documentElement).appendChild(host)

  /** 一把清掉某类节点 */
  function clear(cls) {
    layer.querySelectorAll(cls).forEach((n) => n.remove())
  }
  function mk(tag, cls, text) {
    const el = document.createElement(tag)
    if (cls) el.className = cls
    if (text != null) el.textContent = text
    return el
  }

  let toastTimer = 0
  function toast(msg, ms = 2200) {
    clear('.toast')
    const t = mk('div', 'toast', msg)
    layer.appendChild(t)
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => t.remove(), ms)
  }

  function send(type, payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(Object.assign({ type }, payload || {}), (res) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message })
        else resolve(res || { ok: false, error: '没有回包' })
      })
    })
  }

  /* ================= 一、图片采集 ================= */

  let hoverTimer = 0
  let imgDot = null
  let imgBusy = false

  /** 鼠标是否落在我们自己的 UI 里（shadow DOM 要用 composedPath 判断） */
  function inOurUi(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : []
    return path.includes(host)
  }

  document.addEventListener(
    'mouseover',
    (e) => {
      if (inOurUi(e)) return
      const t = e.target
      if (!(t instanceof HTMLImageElement)) return
      if (!t.src || t.src.startsWith('data:')) return
      const r = t.getBoundingClientRect()
      if (r.width < 80 || r.height < 60) return
      clearTimeout(hoverTimer)
      hoverTimer = setTimeout(() => {
        // 按钮常驻：出现后不会因为鼠标移开而消失，直到你点它 / 点页面别处 / 按 Esc
        clear('.dot')
        const d = mk('div', 'dot', '采')
        d.title = '采集这张图进道具库（点页面空白处取消）'
        d.style.left = Math.round(r.left + r.width - 34) + 'px'
        d.style.top = Math.round(r.top + 6) + 'px'
        // 记死这张图，别用闭包外可变的 t.src —— 灯箱打开后 DOM 可能换掉
        const capturedSrc = t.currentSrc || t.src
        const capturedAlt = t.alt || ''
        const stop = (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
        }
        d.addEventListener('mousedown', stop)
        d.addEventListener('mouseup', stop)
        d.addEventListener('click', (ev) => {
          stop(ev)
          d.remove()
          imgDot = null
          openCategoryPicker(capturedSrc, capturedAlt)
        })
        layer.appendChild(d)
        imgDot = d
      }, 400)
    },
    true,
  )

  // 点页面空白处 → 收掉「采」；点按钮本身不触发（inOurUi 挡住）
  // 点图片本身不取消 —— 那是要放大看，按钮要留着
  document.addEventListener(
    'mousedown',
    (e) => {
      if (inOurUi(e)) return
      clearTimeout(hoverTimer)
      if (e.target instanceof HTMLImageElement) return
      const panel = layer.querySelector('.panel')
      if (panel) {
        panel.remove()
        imgBusy = false
      }
      if (imgDot && !imgBusy) {
        imgDot.remove()
        imgDot = null
      }
    },
    true,
  )

  // Esc 也收掉
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && imgDot && !imgBusy) {
        imgDot.remove()
        imgDot = null
      }
    },
    true,
  )

  let catsCache = null
  async function getCats() {
    if (catsCache) return catsCache
    const r = await send('categories')
    if (!r.ok) throw new Error(r.error)
    // 保留「_大场景」（用户最重要的一个分类），只藏掉「_废图」这种垃圾桶
    catsCache = (r.data.categories || []).filter((c) => !c.name.startsWith('_废'))
    return catsCache
  }

  async function openCategoryPicker(url, alt) {
    clear('.panel')
    clear('.dot')
    imgBusy = true

    const panel = mk('div', 'panel')
    const hd = mk('div', 'hd')
    hd.appendChild(mk('b', null, '采集到道具库'))
    const x = mk('div', 'x', '×')
    x.addEventListener('click', () => {
      panel.remove()
      imgBusy = false
    })
    hd.appendChild(x)
    panel.appendChild(hd)

    const bd = mk('div', 'bd')
    bd.appendChild(mk('div', 'meta', '选一个分类：'))
    panel.appendChild(bd)
    layer.appendChild(panel)

    let cats = []
    try {
      cats = await getCats()
    } catch (err) {
      bd.appendChild(mk('div', 'err', '读分类失败：' + err.message + '（DSH 开着吗？）'))
      imgBusy = false
      return
    }

    const grid = mk('div', 'cats')
    cats.forEach((c) => {
      const b = mk('button', 'cat', c.name + (c.count ? ' ' + c.count : ''))
      if (!c.count) b.style.opacity = '0.55'
      b.title = c.name
      b.addEventListener('click', async () => {
        grid.querySelectorAll('button').forEach((n) => (n.disabled = true))
        b.textContent = '存好'
        const r = await send('collect', {
          url,
          category: c.name,
          name: alt ? alt.slice(0, 40) : '',
          pageTitle: document.title,
          pageUrl: location.href,
        })
        imgBusy = false
        if (r.ok) {
          panel.remove()
          toast('已存进「' + c.name + '」· ' + Math.round((r.data.bytes || 0) / 1024) + 'KB')
        } else {
          b.textContent = '失败'
          bd.appendChild(mk('div', 'err', r.error))
        }
      })
      grid.appendChild(b)
    })
    bd.appendChild(grid)
  }

  /* ================= 二、选中文字学习 ================= */

  let textBar = null
  document.addEventListener('mouseup', (e) => {
    setTimeout(() => {
      if (e.target.closest && host.contains(e.target)) return
      const sel = window.getSelection()
      const text = (sel ? sel.toString() : '').trim()
      clear('.bar')
      textBar = null
      if (text.length < 4) return
      let rect
      try {
        rect = sel.getRangeAt(0).getBoundingClientRect()
      } catch {
        return
      }
      if (!rect || (!rect.width && !rect.height)) return

      const bar = mk('div', 'bar')
      const b1 = mk('div', 'dot', '学这段')
      b1.title = '交给 DSH 分析（不会自动写进知识库）'
      b1.addEventListener('mousedown', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
      })
      b1.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        bar.remove()
        startLearn({ kind: 'text', text })
      })
      bar.appendChild(b1)
      bar.style.left = Math.round(Math.min(rect.left, window.innerWidth - 120)) + 'px'
      bar.style.top = Math.round(Math.max(8, rect.top - 32)) + 'px'
      layer.appendChild(bar)
      textBar = bar
    }, 10)
  })

  document.addEventListener('mousedown', (e) => {
    if (e.target.closest && (e.target.closest('.bar') || host.contains(e.target))) return
    clear('.bar')
  })

  /* ================= 三、学习面板 ================= */

  let currentJob = null
  let pollTimer = 0

  function stopPoll() {
    clearInterval(pollTimer)
    pollTimer = 0
  }

  function renderLoading(kindLabel) {
    clear('.panel')
    const panel = mk('div', 'panel')
    const hd = mk('div', 'hd')
    hd.appendChild(mk('b', null, 'DSH 学习'))
    const x = mk('div', 'x', '×')
    x.addEventListener('click', () => {
      stopPoll()
      panel.remove()
    })
    hd.appendChild(x)
    panel.appendChild(hd)
    const bd = mk('div', 'bd')
    const line = mk('div')
    const sp = mk('span', 'spin')
    line.appendChild(sp)
    line.appendChild(document.createTextNode(kindLabel + ' 正在分析…'))
    bd.appendChild(line)
    bd.appendChild(mk('div', 'meta', '分析完你可以决定写不写。'))
    panel.appendChild(bd)
    layer.appendChild(panel)
    return panel
  }

  async function startLearn(payload) {
    stopPoll()
    const panel = renderLoading(payload.kind === 'image' ? '截图' : '这段文字')
    const r = await send('learn', Object.assign({ pageUrl: location.href, pageTitle: document.title }, payload))
    if (!r.ok) {
      panel.querySelector('.bd').innerHTML = ''
      panel.querySelector('.bd').appendChild(mk('div', 'err', '提交失败：' + r.error))
      return
    }
    currentJob = r.data.id
    pollTimer = setInterval(() => poll(currentJob), 1200)
    poll(currentJob)
  }

  async function poll(id) {
    const r = await send('poll', { id })
    if (!r.ok) return
    const d = r.data
    if (d.state === 'running') return
    stopPoll()
    if (d.state === 'error') {
      renderError(d.error || '分析失败')
      return
    }
    renderResult(d)
  }

  function renderError(msg) {
    const panel = layer.querySelector('.panel')
    if (!panel) return
    const bd = panel.querySelector('.bd')
    bd.innerHTML = ''
    bd.appendChild(mk('div', 'err', msg))
  }

  function renderResult(d) {
    const res = d.result || {}
    clear('.panel')
    const panel = mk('div', 'panel')
    const hd = mk('div', 'hd')
    hd.appendChild(mk('b', null, 'DSH 结果'))
    const x = mk('div', 'x', '×')
    x.addEventListener('click', () => panel.remove())
    hd.appendChild(x)
    panel.appendChild(hd)

    const bd = mk('div', 'bd')
    bd.appendChild(mk('div', 'sum', res.summary || '(没摘要)' ))

    const pts = res.points || []
    if (pts.length) {
      const ul = mk('ul')
      pts.forEach((p) => ul.appendChild(mk('li', null, p)))
      bd.appendChild(ul)
    }

    const tags = mk('div')
    const worth = res.worth || 'medium'
    const wt = mk('span', 'tag t-' + worth, worth === 'high' ? '值得留' : worth === 'medium' ? '可参考' : '没啥用')
    tags.appendChild(wt)
    tags.appendChild(mk('span', 'tag t-agent', d.agentLabel || res.agent || '通用'))
    tags.appendChild(mk('span', 'tag', res.kind === 'rule' ? '建议当规则' : '建议当知识'))
    bd.appendChild(tags)

    if (res.why) bd.appendChild(mk('div', 'meta', res.why))

    const acts = mk('div', 'acts')

    const mkWrite = (label, kind, primary) => {
      const b = mk('button', 'btn' + (primary ? ' primary' : ''), label)
      b.addEventListener('click', async () => {
        acts.querySelectorAll('button').forEach((n) => (n.disabled = true))
        b.textContent = '写入中…'
        const r = await send('commit', { id: currentJob, kind })
        if (r.ok) {
          b.textContent = '已写入'
          b.className = 'btn'
          const p = mk('div', 'ok', '✓ ' + r.data.agentLabel + (r.data.kind === 'rule' ? ' · 规则候选' : ' · 知识') + '\n' + r.data.path)
          p.style.whiteSpace = 'pre-wrap'
          p.style.fontSize = '11px'
          p.style.marginTop = '8px'
          bd.appendChild(p)
        } else {
          b.textContent = '写入失败'
          bd.appendChild(mk('div', 'err', r.error))
        }
      })
      return b
    }

    acts.appendChild(mkWrite('写进知识', 'knowledge', res.kind !== 'rule'))
    acts.appendChild(mkWrite('写进规则', 'rule', res.kind === 'rule'))

    const drop = mk('button', 'btn ghost', '丢弃')
    drop.addEventListener('click', () => panel.remove())
    acts.appendChild(drop)

    bd.appendChild(acts)

    // 完整正文折叠显示：想细看再展开
    if (res.body) {
      const det = document.createElement('details')
      det.style.marginTop = '10px'
      const sm = document.createElement('summary')
      sm.textContent = '看完整正文'
      sm.style.cssText = 'cursor:pointer;font-size:12px;color:#8b949e;outline:none;'
      det.appendChild(sm)
      det.appendChild(mk('div', 'body', res.body))
      bd.appendChild(det)
    }

    bd.appendChild(mk('div', 'meta', '模型：' + (d.model ? d.model.model : '?') + ' · 由你决定留不留 · 右下角可拖大'))
    panel.appendChild(bd)
    layer.appendChild(panel)
  }

  /* ================= 四、框选截图 ================= */

  let picking = false
  function startPick() {
    if (picking) return
    picking = true
    clear('.mask')
    clear('.sel')
    clear('.panel')

    const mask = mk('div', 'mask')
    const hint = mk('div', 'hint', '拖拽框选要学习的区域 · Esc 取消')
    const selBox = mk('div', 'sel')
    selBox.style.display = 'none'
    layer.appendChild(mask)
    layer.appendChild(hint)
    layer.appendChild(selBox)

    let sx = 0
    let sy = 0
    let drawing = false

    const done = () => {
      mask.remove()
      hint.remove()
      selBox.remove()
      picking = false
      document.removeEventListener('keydown', onKey, true)
    }
    const onKey = (ev) => {
      if (ev.key === 'Escape') done()
    }
    document.addEventListener('keydown', onKey, true)

    mask.addEventListener('mousedown', (ev) => {
      drawing = true
      sx = ev.clientX
      sy = ev.clientY
      selBox.style.display = 'block'
      selBox.style.left = sx + 'px'
      selBox.style.top = sy + 'px'
      selBox.style.width = '0px'
      selBox.style.height = '0px'
    })
    mask.addEventListener('mousemove', (ev) => {
      if (!drawing) return
      const x = Math.min(sx, ev.clientX)
      const y = Math.min(sy, ev.clientY)
      const w = Math.abs(ev.clientX - sx)
      const h = Math.abs(ev.clientY - sy)
      selBox.style.left = x + 'px'
      selBox.style.top = y + 'px'
      selBox.style.width = w + 'px'
      selBox.style.height = h + 'px'
    })
    mask.addEventListener('mouseup', async (ev) => {
      if (!drawing) return
      drawing = false
      const x = Math.min(sx, ev.clientX)
      const y = Math.min(sy, ev.clientY)
      const w = Math.abs(ev.clientX - sx)
      const h = Math.abs(ev.clientY - sy)
      done()
      if (w < 20 || h < 20) return
      toast('截图处理中…', 1200)
      const r = await send('captureRegion', { rect: { x, y, w, h, dpr: window.devicePixelRatio || 1 } })
      if (!r.ok) {
        toast('截图失败：' + r.error, 3000)
        return
      }
      startLearn({ kind: 'image', imageBase64: r.data.base64, mediaType: r.data.mediaType })
    })
  }

  async function startFullPage() {
    const panel = renderLoading('整页截图')
    const r = await send('captureFull')
    if (!r.ok) {
      renderError('整页截图失败：' + r.error)
      return
    }
    panel.remove()
    startLearn({ kind: 'image', imageBase64: r.data.base64, mediaType: r.data.mediaType })
  }

  /* ================= 五、来自 background / popup 的指令 ================= */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'panel') {
      if (msg.action === 'open' && msg.payload?.mode === 'pick') startPick()
      else if (msg.action === 'open' && msg.payload?.mode === 'full') startFullPage()
      sendResponse({ ok: true })
    }
    return true
  })

  window.addEventListener('scroll', () => clear('.bar'), true)
  window.addEventListener('resize', () => clear('.bar'))
})()