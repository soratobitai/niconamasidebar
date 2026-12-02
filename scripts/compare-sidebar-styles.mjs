// 両サイト（ニコ生の視聴ページ・kick.com）の本物のページに、本番ビルドの CSS とサイドバーのマークアップ（設定パネル・
// 番組カード・吹き出しを含む）を差し込み、全要素の計算後スタイルを DOM の同じ位置どうしで突き合わせる（doc/09 項目DI）。
// 手で走らせる道具（本物のサイトにつなぐ・数十秒かかる）。先に `npm run build` で dist を作っておくこと。
//   node scripts/compare-sidebar-styles.mjs
//   KICK_URL=https://kick.com/<配信中のチャンネル> node scripts/compare-sidebar-styles.mjs   … チャンネルページで測る
// 🔴 **トップページだけで「0件」と言わないこと**（2026-12-02 のレビュー）。チャンネルページは別の CSS（プレイヤー・チャット）を読む。
// ⚠️ 片方の要素が足りない・どちらかが空なら「違い0件」にせず失敗として終わる（読み込みに失敗した時に0件と出ていた）。
// 期待: 「違い 0 件」。出たら、kick.com 側だけ受け継いでいる値（Tailwind の土台など）か、kickPage.css の指定を疑う。
// ⚠️ こちらの CSS はページの CSS より前に置く（本物の拡張の注入と同じ順）。<html> に nns-kick-active も付ける（本物と同じ）。
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
const APP = fileURLToPath(new URL('../', import.meta.url)).replace(/\\/g, '/')
const require = createRequire(APP + 'package.json')
const { chromium } = require('playwright-core')

globalThis.chrome = { runtime: { getURL: (p) => 'chrome-extension://x/' + p } }
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
globalThis.location = { href: 'https://live.nicovideo.jp/watch/lv1' }
const { installMockDom } = await import(pathToFileURL(APP + 'scripts/mock-dom.mjs').href)
const sb = await import(pathToFileURL(APP + 'src/render/sidebar.js').href)
const { sidebarHtml, sidebarLine, optionHtml } = sb.buildSidebarShell({ reloadImageURL: '', optionsImageURL: '' })
// カードは偽DOMで組んで outerHTML を取る（本物と同じ関数で作る）
installMockDom()
const nicoCard = sb.makeProgramElement({ id: 'lv351450111', title: 'テスト番組 ABC あいう', providerType: 'user',
    contentOwner: { id: '1', name: '配信者ABC', icon: '' }, thumbnailUrl: '', viewers: 100, comments: 10,
    onAirTime: { beginAt: new Date(Date.now() - 600000).toISOString() } }, '')
const kickCard = sb.makeProgramElement({ id: 'k1', service: 'kick', title: 'Kick 配信 テスト', watchUrl: 'https://kick.com/x', providerType: 'user',
    contentOwner: { id: 'x', name: 'x', icon: '' }, thumbnailUrl: '', viewers: 0, comments: 0, concurrentViewers: 5,
    onAirTime: { beginAt: new Date(Date.now() - 600000).toISOString() } }, '')
// 偽DOMの要素を HTML に書き出す（outerHTML を持たないため）
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
const toHtml = (el) => {
    if (!el || !el.tag) return ''
    if (el.tag === '#text') return esc(el.textContent || '')
    const at = []
    if (el.id) at.push(`id="${esc(el.id)}"`)
    if (el.className) at.push(`class="${esc(el.className)}"`)
    for (const [k, v] of Object.entries(el.attrs || {})) if (k !== 'id' && k !== 'class') at.push(`${k}="${esc(v)}"`)
    const st = Object.entries((el.style && el.style._props) || {}).map(([k, v]) => `${k}:${v}`).join(';')
    if (st) at.push(`style="${esc(st)}"`)
    const inner = el.children && el.children.length ? el.children.map(toHtml).join('') : esc(el.textContent || '')
    return `<${el.tag}${at.length ? ' ' + at.join(' ') : ''}>${inner}</${el.tag}>`
}
const cardsHtml = toHtml(nicoCard) + toHtml(kickCard)
// 自動移動のモーダルも本物の関数で作る（kick.com では body 直下＝サイドバーの箱の外に置かれる・doc/09 項目DJ）
const { AutoNextManager } = await import(pathToFileURL(APP + 'src/managers/AutoNextManager.js').href)
// 偽DOMは文字ノードを持たないので、文字だけの要素で代用する（toHtml が中身だけを書き出す）
if (typeof document.createTextNode !== 'function') document.createTextNode = (t) => { const el = document.createElement('#text'); el.textContent = String(t); return el }
const modalEl = new AutoNextManager({ autoNext: {} }).ensureModal()
const modalHtml = toHtml(modalEl).replace('id="auto_next_modal"', 'id="auto_next_modal" class="show"')
const nicoCss = fs.readFileSync(APP + 'dist/style.css', 'utf8')
const kickCss = fs.readFileSync(process.env.KICK_CSS || (APP + 'dist/kickpage.css'), 'utf8')
const r = await fetch('https://live.nicovideo.jp/front/api/pages/recent/v1/programs?status=onair')
const lv = (await r.json()).data[0].id

const PROPS = ['max-width', 'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'box-sizing', 'display',
    'width', 'height', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin-top', 'margin-bottom',
    'border-top-width', 'border-top-style', 'list-style-type', 'text-decoration-line', 'vertical-align', 'white-space']

async function collect(page) {
    return page.evaluate((PROPS) => {
        const root = document.getElementById('sidebar')
        const out = []
        const walk = (el, path) => {
            const cs = getComputedStyle(el)
            const v = {}
            for (const p of PROPS) v[p] = cs.getPropertyValue(p)
            const r = el.getBoundingClientRect()
            v.rect = `${Math.round(r.width)}x${Math.round(r.height)}`
            const name = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + Array.from(el.classList).join('.') : '')
            out.push({ path, name, v })
            Array.from(el.children).forEach((c, i) => walk(c, path + '/' + i))
        }
        if (root) walk(root, '0')
        const line = document.getElementById('sidebar_line'); if (line) walk(line, 'L')
        const modal = document.getElementById('auto_next_modal'); if (modal) walk(modal, 'M')
        return out
    }, PROPS)
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true })
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36' })
const setupScript = ({ css, html, optionHtml, cardsHtml, modalHtml, kick }) => {
    const st = document.createElement('style'); st.textContent = css; document.head.insertBefore(st, document.head.firstChild)
    if (kick) {
        const root = document.createElement('div'); root.id = 'niconamasidebar-kick-root'; root.innerHTML = html
        root.classList.add('nicosidebar-light'); root.style.transform = 'none'
        document.documentElement.appendChild(root)
        document.documentElement.style.setProperty('--nns-kick-width', '360px')
        document.documentElement.classList.add('nns-kick-active')
    } else {
        document.body.insertAdjacentHTML('afterbegin', html)
        document.body.classList.add('nicosidebar-light')
    }
    const sbEl = document.getElementById('sidebar'); if (sbEl) sbEl.style.width = '360px'
    const oc = document.getElementById('optionContainer'); if (oc) oc.insertAdjacentHTML('beforeend', optionHtml)
    const lc = document.getElementById('liveProgramContainer'); if (lc) lc.insertAdjacentHTML('beforeend', cardsHtml)
    const pn = document.getElementById('perm_notice'); if (pn) pn.hidden = false
    document.body.insertAdjacentHTML('beforeend', modalHtml)
}
const kickUrl = process.env.KICK_URL || 'https://kick.com/'
let exitCode = 0
try {
const nico = await ctx.newPage()
await nico.goto(`https://live.nicovideo.jp/watch/${lv}`, { waitUntil: 'load', timeout: 60000 }).catch(() => {})
await nico.waitForTimeout(4000)
await nico.evaluate(setupScript, { css: nicoCss, html: sidebarHtml + sidebarLine, optionHtml, cardsHtml, modalHtml, kick: false })
const kick = await ctx.newPage()
await kick.goto(kickUrl, { waitUntil: 'load', timeout: 60000 }).catch(() => {})
console.log('kick.com で測るページ:', kick.url())
await kick.waitForTimeout(5000)
await kick.evaluate(setupScript, { css: kickCss, html: sidebarLine + sidebarHtml, optionHtml, cardsHtml, modalHtml, kick: true })
await nico.waitForTimeout(500); await kick.waitForTimeout(500)

// 設定パネルも測るため、両方で設定を開いた状態も取る
const A1 = await collect(nico), B1 = await collect(kick)
await nico.evaluate(() => document.querySelector('.sidebar_body')?.classList.add('show-settings'))
await kick.evaluate(() => document.querySelector('.sidebar_body')?.classList.add('show-settings'))
await nico.waitForTimeout(300); await kick.waitForTimeout(300)
const A2 = await collect(nico), B2 = await collect(kick)

const byPropAll = {}
function diff(A, B, label) {
    const mapB = new Map(B.map((x) => [x.path, x]))
    let n = 0
    for (const a of A) {
        const b = mapB.get(a.path)
        if (!b) { n++; continue } // 片方に無い要素も違いとして数える（読み込みの失敗を0件にしない）
        for (const k of Object.keys(a.v)) {
            if (a.v[k] === b.v[k]) continue
            n++
            const key = k
            ;(byPropAll[key] ||= new Map())
            const sig = `${a.name}  ニコ生=${a.v[k].slice(0, 60)} | kick=${b.v[k].slice(0, 60)}`
            byPropAll[key].set(sig, (byPropAll[key].get(sig) || 0) + 1)
        }
    }
    if (A.length === 0 || B.length === 0 || A.length !== B.length) {
        exitCode = 1
        console.log(`${label}: 🔴 要素の数が合わない（${A.length}/${B.length}）。差し込みか読み込みに失敗している。違いの件数は当てにならない`)
    }
    console.log(`${label}: 要素 ${A.length}/${B.length}・違い ${n} 件`)
    if (n > 0) exitCode = 1
}
diff(A1, B1, 'リスト表示')
diff(A2, B2, '設定パネル表示')
for (const [prop, m] of Object.entries(byPropAll)) {
    console.log(`\n== ${prop}（${m.size} 通り）`)
    for (const [sig, c] of Array.from(m.entries()).slice(0, 12)) console.log(`  ${c}× ${sig}`)
}
} finally {
    await browser.close() // 途中で失敗しても Chrome を残さない
}
process.exitCode = exitCode
