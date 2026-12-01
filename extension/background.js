/**
 * DSH 知识库助手 · background（MV3 service worker）
 *
 * 职责：
 *  - 跟本地桥 http://127.0.0.1:47100 通信（content 里直接 fetch 会被 CORS/权限挡，统一走这里）
 *  - 抓图（带 cookie，绕防盗链）→ 转 base64 → 交给桥存进道具库
 *  - 截图：可视区域 / 整页拼接
 *  - 把「学习任务」转发给桥，并轮询结果
 */

const BRIDGE = 'http://127.0.0.1:47100'
const JOB_KEY = 'kb_last_job'

/* ---------------- 桥通信 ---------------- */

async function bridge(pathname, opts = {}) {
  const res = await fetch(BRIDGE + pathname, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('桥返回了非 JSON：' + text.slice(0, 120))
  }
  if (!res.ok) throw new Error(data?.error || 'HTTP ' + res.status)
  return data
}

/* ---------------- 抓图 ---------------- */

function bufToBase64(buf) {
  const bytes = new Uint8Array(buf)
  let bin = ''
  const CH = 0x8000
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH))
  }
  return btoa(bin)
}

/** 抓图：优先用带 cookie 的 fetch（能过防盗链），失败再用 offscreen 的方式交给页面 canvas */
async function fetchImageAsBase64(url, referer) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: referer ? { referer } : {},
    cache: 'no-store',
  })
  if (!res.ok) throw new Error('图片抓取失败 HTTP ' + res.status)
  const blob = await res.blob()
  const mediaType = blob.type || 'image/jpeg'
  const buf = await blob.arrayBuffer()
  return { base64: bufToBase64(buf), mediaType, bytes: buf.byteLength }
}

/* ---------------- 截图 ---------------- */

async function captureVisible(windowId) {
  return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' })
}

/** 整页：滚动 + 分段截图 → 交给 content 里的 canvas 拼接（worker 里没有 DOM） */
async function captureFullPage(tabId) {
  const [{ result: metrics }] = await Promise.all([
    chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        total: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
        view: window.innerHeight,
        width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0),
        dpr: window.devicePixelRatio || 1,
        scrollY: window.scrollY,
      }),
    }),
  ])

  const shots = []
  const step = Math.max(200, metrics.view - 2)
  const count = Math.min(30, Math.ceil(metrics.total / step))
  for (let i = 0; i < count; i++) {
    const y = i * step
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (top) => window.scrollTo(0, top),
      args: [y],
    })
    await new Promise((r) => setTimeout(r, 320))
    const dataUrl = await captureVisible()
    shots.push({ y, dataUrl })
  }
  // 还原
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (top) => window.scrollTo(0, top),
    args: [metrics.scrollY],
  })

  // 拼图（在页面里做，worker 没 canvas）
  const [{ result: merged }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (payload) => {
      const { shots, step, view, dpr } = payload
      return new Promise((resolve) => {
        const imgs = []
        let loaded = 0
        shots.forEach((s, i) => {
          const im = new Image()
          im.onload = () => {
            imgs[i] = { im, y: s.y }
            if (++loaded === shots.length) {
              const w = imgs[0].im.width
              const h = imgs[0].im.height
              const totalH = Math.min(16000, Math.round((shots[shots.length - 1].y + view) * dpr))
              const cv = document.createElement('canvas')
              cv.width = w
              cv.height = totalH
              const ctx = cv.getContext('2d')
              ctx.fillStyle = '#fff'
              ctx.fillRect(0, 0, w, totalH)
              for (const { im, y } of imgs) {
                const dy = Math.round(y * dpr * (w / (window.innerWidth * dpr)))
                ctx.drawImage(im, 0, dy)
              }
              try {
                resolve({ ok: true, dataUrl: cv.toDataURL('image/png') })
              } catch (e) {
                resolve({ ok: false, error: String(e) })
              }
            }
          }
          im.onerror = () => {
            if (++loaded === shots.length) resolve({ ok: false, error: '截图解码失败' })
          }
          im.src = s.dataUrl
        })
      })
    },
    args: [{ shots, step, view: metrics.view, dpr: metrics.dpr }],
  })

  if (!merged?.ok) throw new Error(merged?.error || '整页拼接失败')
  return merged.dataUrl
}

/** 框选：content 给了矩形 → 截可视区域 → 在页面 canvas 里裁剪 */
async function captureRegion(tabId, rect) {
  const dataUrl = await captureVisible()
  const [{ result: cropped }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (payload) => {
      const { dataUrl, rect, dpr } = payload
      return new Promise((resolve) => {
        const im = new Image()
        im.onload = () => {
          const sx = Math.round(rect.x * dpr)
          const sy = Math.round(rect.y * dpr)
          const sw = Math.max(1, Math.round(rect.w * dpr))
          const sh = Math.max(1, Math.round(rect.h * dpr))
          const cv = document.createElement('canvas')
          cv.width = sw
          cv.height = sh
          cv.getContext('2d').drawImage(im, sx, sy, sw, sh, 0, 0, sw, sh)
          try {
            resolve({ ok: true, dataUrl: cv.toDataURL('image/png') })
          } catch (e) {
            resolve({ ok: false, error: String(e) })
          }
        }
        im.onerror = () => resolve({ ok: false, error: '截图解码失败' })
        im.src = dataUrl
      })
    },
    args: [{ dataUrl, rect, dpr: Math.max(1, rect.dpr || 1) }],
  })
  if (!cropped?.ok) throw new Error(cropped?.error || '裁剪失败')
  return cropped.dataUrl
}

function splitDataUrl(dataUrl) {
  const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl || '')
  if (!m) throw new Error('截图数据格式不对')
  return { mediaType: m[1], base64: m[2] }
}

/* ---------------- 消息分发 ---------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  ;(async () => {
    try {
      switch (msg?.type) {
        case 'ping': {
          sendResponse({ ok: true, data: await bridge('/ping') })
          break
        }
        case 'categories': {
          sendResponse({ ok: true, data: await bridge('/categories') })
          break
        }
        case 'collect': {
          const tab = sender.tab
          const img = await fetchImageAsBase64(msg.url, tab?.url)
          const out = await bridge('/collect-image', {
            method: 'POST',
            body: {
              base64: img.base64,
              mediaType: img.mediaType,
              category: msg.category,
              pageTitle: msg.pageTitle || tab?.title || '',
              pageUrl: msg.pageUrl || tab?.url || '',
              imgUrl: msg.url,
              name: msg.name || '',
            },
          })
          sendResponse({ ok: true, data: out })
          break
        }
        case 'learn': {
          const body = {
            kind: msg.kind,
            text: msg.text || '',
            imageBase64: msg.imageBase64 || '',
            mediaType: msg.mediaType || 'image/png',
            note: msg.note || '',
            pageUrl: msg.pageUrl || '',
            pageTitle: msg.pageTitle || '',
          }
          const out = await bridge('/learn', { method: 'POST', body })
          await chrome.storage.local.set({ [JOB_KEY]: out.id })
          sendResponse({ ok: true, data: out })
          break
        }
        case 'poll': {
          sendResponse({ ok: true, data: await bridge('/learn?id=' + encodeURIComponent(msg.id)) })
          break
        }
        case 'commit': {
          const out = await bridge('/commit', { method: 'POST', body: { id: msg.id, kind: msg.kind } })
          sendResponse({ ok: true, data: out })
          break
        }
        case 'captureRegion': {
          const d = await captureRegion(sender.tab.id, msg.rect)
          sendResponse({ ok: true, data: { ...splitDataUrl(d) } })
          break
        }
        case 'captureFull': {
          const d = await captureFullPage(sender.tab.id)
          sendResponse({ ok: true, data: { ...splitDataUrl(d) } })
          break
        }
        case 'openPanel': {
          try {
            await chrome.tabs.sendMessage(sender.tab.id, { type: 'panel', action: 'open', payload: msg.payload })
          } catch {}
          sendResponse({ ok: true })
          break
        }
        default:
          sendResponse({ ok: false, error: '未知消息：' + msg?.type })
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) })
    }
  })()
  return true // 异步
})