/* popup：探活 + 两个截图按钮 */
const $ = (id) => document.getElementById(id)

function setStatus(text, cls) {
  const el = $('status')
  el.textContent = text
  el.className = 'st ' + (cls || '')
}

function send(type, payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(Object.assign({ type }, payload || {}), (res) => {
      if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message })
      else resolve(res || { ok: false, error: '没有回包' })
    })
  })
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  return tab
}

async function ping() {
  const r = await send('ping')
  if (r.ok) {
    setStatus('已连上 DSH · 端口 ' + r.data.port, 'ok')
    $('pick').disabled = false
    $('full').disabled = false
  } else {
    setStatus('连不上 DSH 桥（' + r.error + '）', 'err')
    $('pick').disabled = true
    $('full').disabled = true
  }
}

/** popup 没法直接往页面塞遮罩，交给 content script */
async function askContent(mode) {
  const tab = await activeTab()
  if (!tab?.id) return
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'panel', action: 'open', payload: { mode } })
    window.close()
  } catch (err) {
    $('msg').className = 'err'
    $('msg').textContent = '这个页面注入不了（可能是浏览器内置页），换个网页再试。'
  }
}

$('pick').addEventListener('click', () => askContent('pick'))
$('full').addEventListener('click', () => askContent('full'))

$('pick').disabled = true
$('full').disabled = true
ping()