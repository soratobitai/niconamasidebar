/**
 * 視聴履歴の一覧の画面（拡張のページ history.html・doc/09 項目DN）。
 * 2026-12-20 利用者「よく見る順の履歴を配信者ごとにリセットしたい。画面は別に用意してリスト表示。数値も見たい・編集もしたい」
 * 「もっと見やすくリッチに」。
 *
 * 配信者ごとに点数を見せ、直し（直接入力と＋／−・利用者判断で両方）、消す（1件ずつ・全部）。
 * 上にまとめ（配信者の数・点数の合計・いちばん見ている配信者）、各行に順位・アイコン・点数の棒・最後に見た日時（「3時間前」）。
 *
 * 🔴 **書き換えは watchHistory.js の関数だけ**（deps で受け取る）。ここで chrome.storage を直接書かないこと。
 *    一覧を開いている間も、ほかのタブは視聴の点を足し続けている。それを消さない書き方（1件だけ読み直して書く）は、あちらの1か所にある。
 * 🔴 **書いた結果は保存の変化（deps.subscribe）から戻ってくる。** ここで表を先に書き換えない（道を1本にする。別のタブで直した時と同じ道）。
 * 🔴 **点数が変わっても並べ替えない**（＋を押すたびに行が逃げる）。並べ替えるのは、開いた時・並びを選び直した時・配信者が増えた時だけ。
 *    順位の数字と棒は点数に合わせてその場で変わる（行は動かない）。
 * ⚠️ **入力中の欄は上書きしない・行を差し替えない。** 並びが同じなら行は動かさず中身だけ直す
 *    （差し替えると入力中の欄のフォーカスが外れ、打っている途中の数字が消える）。
 */

/** 並びの選択肢（<select id="sort"> の値）。先頭が既定。 */
export const HISTORY_SORTS = ['points', 'recent', 'name']

/** サービスの絞り込み（#service_filter のボタンの data-service）。空は「すべて」。 */
export const HISTORY_SERVICES = ['', 'nico', 'kick']

const SERVICE_LABELS = { nico: 'ニコ生', kick: 'Kick' }

/** 1件のリセット・全部リセットの確認を出しておく時間（設定の他の2段階の操作と同じ）。 */
const CONFIRM_MS = 6000

const pad2 = (v) => String(v).padStart(2, '0')

/** 最後に見た日時（そのまま）。0 は「—」。 */
export function formatLastAt(ms) {
    const n = Number(ms)
    if (!Number.isFinite(n) || n <= 0) return '—'
    const d = new Date(n)
    return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** 最後に見た日時（「3時間前」）。30日より前は日付。0 は「—」。 */
export function formatRelative(ms, now) {
    const n = Number(ms)
    if (!Number.isFinite(n) || n <= 0) return '—'
    const diff = Math.max(0, now - n)
    const min = Math.floor(diff / 60000)
    if (min < 1) return 'たった今'
    if (min < 60) return `${min}分前`
    const hour = Math.floor(min / 60)
    if (hour < 24) return `${hour}時間前`
    const day = Math.floor(hour / 24)
    if (day < 30) return `${day}日前`
    const d = new Date(n)
    return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`
}

/** 出す名前。名前が分からない配信者は ID（Kick はチャンネル名＝ID）。 */
export function displayNameOf(entry) {
    return (entry && (entry.name || entry.id)) || ''
}

/** アイコンが無い時の頭文字（英字は大文字）。 */
export function initialOf(entry) {
    const ch = Array.from(displayNameOf(entry))[0] || '?'
    return ch.toUpperCase()
}

/** アイコンが無い時の色（配信者ごとに決まった色相）。 */
export function hueOf(key) {
    let h = 0
    for (const c of String(key || '')) h = (h * 31 + c.codePointAt(0)) % 360
    return h
}

/** 並べ替え。点数の多い順（同点は最後に見たのが新しい順）・最後に見た順・名前順。 */
export function sortEntries(entries, sort) {
    const arr = entries.slice()
    if (sort === 'recent') arr.sort((a, b) => (b.lastAt - a.lastAt) || (b.points - a.points))
    else if (sort === 'name') arr.sort((a, b) => displayNameOf(a).localeCompare(displayNameOf(b), 'ja'))
    else arr.sort((a, b) => (b.points - a.points) || (b.lastAt - a.lastAt))
    return arr
}

/** 絞り込み（名前か ID に含む・大文字小文字は区別しない）。 */
export function matchesFilter(entry, query) {
    const q = String(query || '').trim().toLowerCase()
    if (!q) return true
    return displayNameOf(entry).toLowerCase().includes(q) || String(entry.id || '').toLowerCase().includes(q)
}

/** 入力欄の文字を点数へ。0 以上の整数でなければ NaN。 */
export function parsePointsInput(text) {
    const t = String(text == null ? '' : text).trim()
    return /^\d+$/.test(t) ? Number(t) : NaN
}

/**
 * @param {object} deps
 * @param {Document} deps.doc
 * @param {() => Promise<Array<{key, service, id, name, icon, points, lastAt, pageUrl}>>} deps.read  今の保存の姿（watchHistory の readWatchHistoryEntries）
 * @param {(cb: () => void) => void} deps.subscribe  保存が変わったら cb（自分で書いた時も来る）
 * @param {(key: string, points: number) => Promise} deps.setPoints  0 はその配信者の履歴を消す
 * @param {(key: string, delta: number) => Promise} deps.addPoints
 * @param {(key: string) => Promise} deps.remove
 * @param {() => Promise} deps.clearAll
 * @param {{intervalMin: number, maxPerVisit: number, maxPoints: number}} deps.rules  説明文と入力の上限
 * @param {number} [deps.confirmMs]
 * @param {() => number} [deps.now]
 * @param {number} [deps.relativeTickMs]  「3時間前」を進める間隔（0 で止める・検査用）
 * @param {(key: string) => Promise<{ok: boolean, reason?: string, name?: string, icon?: string}>} [deps.lookupOwner]  名前とアイコンの問い合わせ（ownerLookup.js）
 * @param {(key: string) => boolean} [deps.canLookup]  問い合わせられる配信者か（ニコ生の素人・チャンネル）
 * @param {(list: Array) => Promise} [deps.saveOwners]  問い合わせた結果を書く（watchHistory.js）
 * @param {number} [deps.lookupDelayMs]  問い合わせの間隔
 * @param {number} [deps.statusHideMs]  終わった知らせを消すまで
 */
export function createHistoryPage(deps) {
    const doc = deps.doc
    const $ = (id) => doc.getElementById(id)
    const confirmMs = Number.isFinite(deps.confirmMs) ? deps.confirmMs : CONFIRM_MS
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
    const maxPoints = deps.rules.maxPoints

    let entries = []
    let byKey = new Map()
    let rankOf = new Map() // key -> 点数の順位（並びに関係なく点数で決まる）
    let order = [] // 見せている並び（key）
    let sort = HISTORY_SORTS[0]
    let service = ''
    let query = ''
    let readSeq = 0
    let pendingRender = false // 入力中に後回しにした並べ直し
    const rows = new Map() // key -> 行の部品

    function el(tag, cls, text) {
        const e = doc.createElement(tag)
        if (cls) e.className = cls
        if (text != null) e.textContent = text
        return e
    }

    function armButton(btn, state, text, idleText) {
        btn.textContent = text
        btn.classList.toggle('is-armed', true)
        if (state.timer) clearTimeout(state.timer)
        state.timer = setTimeout(() => disarmButton(btn, state, idleText), confirmMs)
        state.armed = true
    }

    function disarmButton(btn, state, idleText) {
        if (state.timer) clearTimeout(state.timer)
        state.timer = null
        state.armed = false
        btn.textContent = idleText
        btn.classList.toggle('is-armed', false)
    }

    // 書き換えを頼む。書けなかった時（拡張の更新の直後など）は保存の姿を読み直して、画面を元の値へ戻す（変化の知らせが来ないため）
    function act(p) {
        Promise.resolve(p).then((ok) => { if (ok === false) refresh(false) }, () => refresh(false))
    }

    // 入力欄の値を確定する（Enter・欄を離れた時）。同じ値なら書かない（Enter と change で2回来るため）。
    // 🔴 **打った時だけ確定する**（row.dirty・2026-12-20 のレビュー）。欄を選んでいる間は表示を書き換えないので、別のタブで点が増えても
    //    欄は古い数字のまま。打たずに Enter で確定すると、増えた点を古い数字へ戻していた。
    function commit(key, row) {
        const e = byKey.get(key)
        if (!e) return
        if (!row.dirty) {
            row.input.value = String(e.points)
            return
        }
        row.dirty = false
        const v = parsePointsInput(row.input.value)
        if (!Number.isFinite(v)) {
            row.input.value = String(e.points) // 数字でなければ元に戻す
            return
        }
        const next = Math.min(maxPoints, v)
        row.input.value = String(next) // 上限で切った時も、その場で欄を直す
        if (next === e.points) return
        // 0 はその配信者の履歴を消す（利用者に示した決め）。結果は保存の変化から戻ってくる
        act(deps.setPoints(key, next))
    }

    /** アイコン（無い・読めない時は頭文字）。一覧の行とまとめの「いちばん見ている」で共通。 */
    function fillAvatar(box, e) {
        box.style.setProperty('--avatar-hue', String(hueOf(e.key)))
        const want = e.icon || ''
        // 描き直すのは、アイコンか頭文字が変わった時だけ（名前が後から入ると頭文字も変わる）
        const sig = want ? 'icon:' + want : 'initial:' + initialOf(e)
        if (box.getAttribute('data-avatar') === sig && box.children.length) return
        box.setAttribute('data-avatar', sig)
        const initial = el('span', 'avatar-initial', initialOf(e))
        if (!want) {
            box.replaceChildren(initial)
            return
        }
        const img = el('img', 'avatar-img')
        img.alt = ''
        img.loading = 'lazy'
        img.referrerPolicy = 'no-referrer'
        // 読めなかったら頭文字へ（消えた・変わったアイコン）
        img.addEventListener('error', () => box.replaceChildren(initial))
        img.src = want
        box.replaceChildren(img)
    }

    function makeRow(key) {
        const row = { resetState: { armed: false, timer: null } }
        const tr = el('div', 'row')
        tr.setAttribute('data-key', key)
        tr.setAttribute('role', 'listitem')

        row.rank = el('div', 'rank')
        row.avatarLink = el('a', 'avatar')
        row.avatarLink.target = '_blank'
        row.avatarLink.rel = 'noopener noreferrer'
        row.avatarLink.setAttribute('tabindex', '-1') // 名前のリンクと同じ先（キーボードでは1回で済むように）

        const info = el('div', 'info')
        const top = el('div', 'info-top')
        row.link = el('a', 'owner-name')
        row.link.target = '_blank'
        row.link.rel = 'noopener noreferrer'
        row.badge = el('span', 'service')
        row.idEl = el('span', 'owner-id')
        top.appendChild(row.link)
        top.appendChild(row.badge)
        top.appendChild(row.idEl)
        const meter = el('div', 'meter')
        row.meterFill = el('div', 'meter-fill')
        meter.appendChild(row.meterFill)
        info.appendChild(top)
        info.appendChild(meter)

        row.last = el('div', 'last')

        // ⚠️ 入力欄と＋／−は1つの箱（並べ方は CSS）
        const ctl = el('div', 'points-ctl')
        row.minus = el('button', 'step step-minus', '−')
        row.minus.type = 'button'
        row.minus.title = '1点減らす'
        // 🔴 **数字専用の欄（type=number）にしない**（2026-12-20 のレビュー）。選んだまま↓キーやホイールで数字が変わり、0 になると
        //    確認なしで配信者が消えた。打った数字だけを受け付ける普通の欄にする（数字のキーボードは inputMode で出す）。
        row.input = el('input', 'points-input')
        row.input.type = 'text'
        row.input.inputMode = 'numeric'
        row.input.setAttribute('autocomplete', 'off')
        row.input.maxLength = String(maxPoints).length + 1
        row.dirty = false
        row.plus = el('button', 'step step-plus', '＋')
        row.plus.type = 'button'
        row.plus.title = '1点増やす'
        ctl.appendChild(row.minus)
        ctl.appendChild(row.input)
        ctl.appendChild(row.plus)

        row.reset = el('button', 'reset', 'リセット')
        row.reset.type = 'button'
        row.reset.title = 'この配信者の履歴を消す'

        for (const part of [row.rank, row.avatarLink, info, row.last, ctl, row.reset]) tr.appendChild(part)
        row.tr = tr

        // −は1点まで（0 にして消すのは「リセット」か、欄に 0 を打つ時だけ＝連打で消えない）
        // ⚠️ 保存する側（addWatchPoints）も1点で止める。ここは押せない時に何もしないだけ
        row.minus.addEventListener('click', () => {
            const e = byKey.get(key)
            if (e && e.points > 1) act(deps.addPoints(key, -1))
        })
        row.plus.addEventListener('click', () => {
            const e = byKey.get(key)
            if (e && e.points < maxPoints) act(deps.addPoints(key, 1))
        })
        row.input.addEventListener('input', () => { row.dirty = true })
        row.input.addEventListener('change', () => commit(key, row))
        row.input.addEventListener('keydown', (ev) => {
            if (ev && ev.key === 'Enter') commit(key, row)
            else if (ev && ev.key === 'Escape') {
                const e = byKey.get(key)
                row.dirty = false
                if (e) row.input.value = String(e.points)
            }
        })
        // 入力の間に後回しにした並べ直しを、欄を離れた後にする（3）
        row.input.addEventListener('blur', () => {
            setTimeout(() => { if (pendingRender && !isEditing()) { pendingRender = false; render() } }, 0)
        })
        // 取り消せないので2段階（1回目は文言が確認へ変わるだけ・放っておくと戻る）
        row.reset.addEventListener('click', () => {
            if (!row.resetState.armed) {
                armButton(row.reset, row.resetState, '本当に消す', 'リセット')
                return
            }
            disarmButton(row.reset, row.resetState, 'リセット')
            act(deps.remove(key))
        })
        rows.set(key, row)
        return row
    }

    function updateRow(row, e, top) {
        const rank = rankOf.get(e.key) || 0
        row.rank.textContent = String(rank)
        row.rank.className = 'rank' + (rank >= 1 && rank <= 3 ? ' rank-' + rank : '')
        fillAvatar(row.avatarLink, e)
        row.badge.textContent = SERVICE_LABELS[e.service] || ''
        row.badge.className = 'service' + (e.service ? ' service-' + e.service : '')
        row.link.textContent = displayNameOf(e)
        for (const a of [row.link, row.avatarLink]) {
            if (e.pageUrl) a.href = e.pageUrl
            else a.removeAttribute('href')
        }
        row.link.title = e.pageUrl ? '配信者のページを開く' : ''
        // 名前が分かっている時だけ ID を小さく添える（分からない時は名前の場所に ID が出ている）
        row.idEl.textContent = e.name ? e.id : ''
        row.tr.classList.toggle('no-name', !e.name)
        // 点数の棒（いちばん多い配信者を 100%）
        const pct = top > 0 ? Math.max(2, Math.round((e.points / top) * 100)) : 0
        row.meterFill.style.width = pct + '%'
        if (doc.activeElement !== row.input) row.input.value = String(e.points)
        // ⚠️ disabled にしない（押せなくなった瞬間にキーボードの選択がページの先頭へ外れる）。押せない印だけ付け、押しても何もしない
        row.minus.setAttribute('aria-disabled', String(e.points <= 1))
        row.plus.setAttribute('aria-disabled', String(e.points >= maxPoints))
        // 読み上げでどの配信者のボタンか分かるように
        const who = displayNameOf(e)
        row.minus.setAttribute('aria-label', `${who} の点数を1点減らす`)
        row.plus.setAttribute('aria-label', `${who} の点数を1点増やす`)
        row.input.setAttribute('aria-label', `${who} の点数`)
        row.reset.setAttribute('aria-label', `${who} の履歴を消す`)
        row.last.textContent = formatRelative(e.lastAt, now())
        row.last.title = formatLastAt(e.lastAt)
    }

    function renderSummary() {
        const total = entries.reduce((sum, e) => sum + e.points, 0)
        const topEntry = sortEntries(entries, 'points')[0]
        const set = (id, text) => { const x = $(id); if (x) x.textContent = text }
        set('stat_count', `${entries.length}`)
        set('stat_total', `${total}`)
        set('stat_top_name', topEntry ? displayNameOf(topEntry) : '—')
        const av = $('stat_top_avatar')
        if (av) {
            if (topEntry) fillAvatar(av, topEntry)
            else { av.replaceChildren(); av.removeAttribute('data-avatar') }
        }
        // サービスごとの数（絞り込みのボタン）
        const sf = $('service_filter')
        if (sf) {
            for (const btn of Array.from(sf.children)) {
                const sv = btn.getAttribute('data-service') || ''
                btn.classList.toggle('is-active', sv === service)
                btn.setAttribute('aria-pressed', String(sv === service))
                const n = sv ? entries.filter((e) => e.service === sv).length : entries.length
                const badge = btn.children[0]
                if (badge) badge.textContent = String(n)
            }
        }
    }

    function render() {
        const tbody = $('rows')
        const visible = order.filter((k) => {
            const e = byKey.get(k)
            return e && (!service || e.service === service) && matchesFilter(e, query)
        })
        const top = entries.reduce((m, e) => Math.max(m, e.points), 0)
        const trs = visible.map((k) => {
            const row = rows.get(k) || makeRow(k)
            updateRow(row, byKey.get(k), top)
            return row.tr
        })
        for (const k of Array.from(rows.keys())) {
            if (byKey.has(k)) continue
            const r = rows.get(k)
            if (r.resetState.timer) clearTimeout(r.resetState.timer)
            rows.delete(k)
        }
        // 並びが同じなら差し替えない（入力中の欄のフォーカスを外さない）
        const cur = Array.from(tbody.children)
        const same = cur.length === trs.length && trs.every((t, i) => cur[i] === t)
        if (!same) {
            if (isEditing()) {
                // 🔴 入力中は差し替えない（2026-12-20 のレビュー: 別のタブで配信者が増えると並べ直しで欄の選択が外れ、打っていた数字が消えた）。
                //    消えた行だけ外し、新しい行は末尾に足す。並べ直しは欄を離れた後（blur）。
                const want = new Set(trs)
                for (const tr of cur) if (!want.has(tr)) tr.remove()
                for (const tr of trs) if (!cur.includes(tr)) tbody.appendChild(tr)
                pendingRender = true
            } else {
                tbody.replaceChildren(...trs)
            }
        }

        const total = entries.length
        const filtered = !!(query || service)
        const count = $('count')
        if (count) count.textContent = total === 0 ? '' : (filtered ? `${visible.length} / ${total}人` : `${total}人`)
        const empty = $('empty')
        if (empty) empty.hidden = total !== 0
        const noMatch = $('no_match')
        if (noMatch) noMatch.hidden = !(total > 0 && visible.length === 0)
        const list = $('list')
        if (list) list.hidden = total === 0
        const toolbar = $('toolbar')
        if (toolbar) toolbar.hidden = total === 0
        renderSummary()
    }

    function resort() {
        order = sortEntries(entries, sort).map((e) => e.key)
    }

    // 一覧の点数の欄に入力中か（入力中は行を差し替えない）
    function isEditing() {
        const a = doc.activeElement
        return !!(a && a.classList && a.classList.contains('points-input'))
    }

    async function refresh(forceSort) {
        const seq = ++readSeq
        let list = []
        try { list = await deps.read() } catch (_e) { list = [] }
        if (seq !== readSeq) return // 後から読んだほうを使う
        entries = Array.isArray(list) ? list : []
        byKey = new Map(entries.map((e) => [e.key, e]))
        rankOf = new Map(sortEntries(entries, 'points').map((e, i) => [e.key, i + 1]))
        const known = new Set(order)
        // 配信者が増えた時（別のタブで初めて見た等）だけ並べ直す。点数の変化では並べ替えない
        if (forceSort || entries.some((e) => !known.has(e.key))) resort()
        else order = order.filter((k) => byKey.has(k))
        render()
    }

    function wireToolbar() {
        const sortEl = $('sort')
        if (sortEl) {
            sortEl.value = sort
            sortEl.addEventListener('change', () => {
                sort = HISTORY_SORTS.includes(sortEl.value) ? sortEl.value : HISTORY_SORTS[0]
                resort()
                render()
            })
        }
        const filterEl = $('filter')
        if (filterEl) {
            filterEl.addEventListener('input', () => {
                query = String(filterEl.value || '')
                render()
            })
        }
        const sf = $('service_filter')
        if (sf) {
            sf.addEventListener('click', (ev) => {
                const btn = ev && ev.target && ev.target.closest ? ev.target.closest('button') : null
                if (!btn) return
                const sv = btn.getAttribute('data-service') || ''
                service = HISTORY_SERVICES.includes(sv) ? sv : ''
                render()
            })
        }
        const all = $('reset_all')
        if (all) {
            const IDLE = '全部リセット'
            const state = { armed: false, timer: null }
            all.addEventListener('click', async () => {
                if (!entries.length) {
                    all.textContent = '履歴はまだありません'
                    if (state.timer) clearTimeout(state.timer)
                    state.timer = setTimeout(() => disarmButton(all, state, IDLE), confirmMs)
                    return
                }
                if (!state.armed) {
                    armButton(all, state, `本当に消す（${entries.length}人ぶん）`, IDLE)
                    return
                }
                disarmButton(all, state, IDLE)
                let ok = false
                try { ok = (await deps.clearAll()) !== false } catch (_e) { ok = false }
                all.textContent = ok ? '消しました' : '消せませんでした'
                state.timer = setTimeout(() => disarmButton(all, state, IDLE), confirmMs)
            })
        }
    }

    /**
     * 名前かアイコンが無い配信者の分を、開いた時に1人ずつニコ生に問い合わせる（利用者「自動にしてください」2026-12-20）。
     * 結果は保存へ書き、画面へは保存の変化から戻ってくる（いつもの道）。取れなかった配信者（配信が1件も無い）は lookedUpAt を書き、
     * しばらく（rules.lookupRetryMs）問い合わせない。その時だけの失敗（通信・応答）は書かない＝次に開いた時にまた問い合わせる。
     */
    async function fillMissingOwners() {
        if (typeof deps.lookupOwner !== 'function' || typeof deps.saveOwners !== 'function') return
        const canLookup = typeof deps.canLookup === 'function' ? deps.canLookup : () => true
        const retryMs = deps.rules.lookupRetryMs || 0
        const t = now()
        const targets = entries
            .filter((e) => (!e.name || !e.icon) && canLookup(e.key) && !(e.lookedUpAt && t - e.lookedUpAt < retryMs))
            .map((e) => e.key)
        if (!targets.length) return
        const status = $('fill_status')
        const show = (text, busy) => {
            if (!status) return
            status.hidden = false
            status.textContent = text
            status.classList.toggle('is-busy', !!busy)
            // 取得中は読み上げを控えさせる（0.4秒ごとに数字が変わる）。終わった知らせだけ読ませる
            status.setAttribute('aria-busy', String(!!busy))
        }
        const delayMs = Number.isFinite(deps.lookupDelayMs) ? deps.lookupDelayMs : 400
        const pending = []
        const flush = async () => {
            if (!pending.length) return
            try { await deps.saveOwners(pending.splice(0)) } catch (_e) { /* 書けなければ次に開いた時にまた問い合わせる */ }
        }
        let done = 0
        let found = 0
        let failed = 0
        let streak = 0 // 続けて問い合わせられなかった回数（配信が無い、は数えない）
        let stopped = false
        show(`名前とアイコンを取得しています… 0 / ${targets.length}`, true)
        for (const key of targets) {
            // 🔴 問い合わせる直前に、まだ一覧に居て名前かアイコンが無いかを確かめる（2026-12-20 のレビュー: 取得の途中で消した配信者にも問い合わせ続けていた）
            const cur = byKey.get(key)
            if (!cur || (cur.name && cur.icon)) { done++; continue }
            let r = null
            try { r = await deps.lookupOwner(key) } catch (_e) { r = null }
            done++
            if (r && r.ok) {
                found++
                streak = 0
                pending.push([key, { name: r.name, icon: r.icon, lookedUpAt: now() }])
            } else if (r && r.reason === 'none') {
                failed++
                streak = 0
                pending.push([key, { name: '', icon: '', lookedUpAt: now() }]) // 配信が無い＝しばらく問い合わせない
            } else {
                // 通信・応答・形の変化は印を付けない（次に開いた時にまた問い合わせる）。🔴 続けば止める（開くたびに全員へ問い合わせ続けない）
                failed++
                streak++
                if (streak >= 3) { stopped = true; break }
            }
            // 少しずつ書く（名前が順に入っていくのが見える・途中で閉じても取れた分は残る）
            if (pending.length >= 5) await flush()
            show(`名前とアイコンを取得しています… ${done} / ${targets.length}`, true)
            if (done < targets.length && delayMs > 0) await new Promise((r2) => setTimeout(r2, delayMs))
        }
        await flush()
        if (stopped) show('名前とアイコンを取得できませんでした（ニコ生に問い合わせられませんでした）。次に開いた時にもう一度試します。', false)
        else if (found === 0) show(`名前とアイコンを取得できませんでした（${failed}人）`, false)
        else show(failed ? `名前とアイコンを取得しました（${found}人・取得できなかった配信者 ${failed}人）` : `名前とアイコンを取得しました（${found}人）`, false)
        // 名前順にしていたら、入った名前で一度並べ直す（2026-12-20 のレビュー: 名前が後から入っても並びが古いままだった）
        if (sort === 'name' && found > 0) await refresh(true)
        const hideMs = Number.isFinite(deps.statusHideMs) ? deps.statusHideMs : 8000
        if (status && hideMs > 0) setTimeout(() => { status.hidden = true }, hideMs)
    }

    function writeLead() {
        const lead = $('lead')
        if (!lead) return
        const r = deps.rules
        lead.textContent = `点数は、番組を開くと1点、見続けると${r.intervalMin}分ごとに1点増えます（見続けた分は1回の視聴で${r.maxPerVisit}点まで）。`
    }

    return {
        async start() {
            writeLead()
            wireToolbar()
            deps.subscribe(() => { refresh(false) })
            await refresh(true)
            // 名前とアイコンが無い配信者の分を取りに行く（待たない。取れた分から画面に入る）
            fillMissingOwners()
            // 「3時間前」を進める（1分ごと・行は動かさない）。⚠️ 検査では 0 で止める（張ったままだと検査が終わらない）
            const tickMs = Number.isFinite(deps.relativeTickMs) ? deps.relativeTickMs : 60000
            if (tickMs > 0) setInterval(() => { if (entries.length) render() }, tickMs)
        },
        refresh,
        /** 検査用: 名前とアイコンの問い合わせ（start が呼ぶものと同じ）。 */
        fillMissingOwners,
        /** 検査用: 見せている並び（key）。 */
        visibleKeys: () => Array.from($('rows').children, (tr) => tr.getAttribute('data-key')),
    }
}
