/**
 * 見た配信者の回数を数える。「おすすめ順」の材料。
 *
 * 【方針】
 * 数えるのは**配信者**であって番組ではない。ニコ生は放送ごとに lv 番号が変わるので、
 * 番組で数えても次回の放送には効かない。
 *
 * 🔴 **保存は `chrome.storage.local`。`localStorage` を使わないこと。**
 *    あちらはオリジンごとに分かれるので、**ニコ生ページと kick.com で履歴が別々**になる。
 *    視聴履歴は両方で共有すべきもの。
 *
 * 【数える契機】
 * 番組ページを開いた時に1回。**滞在時間は問わない**（利用者判断・2026-08-10。
 * 「3分以内に移動しても興味はある」ため）。ただし次の2つは数えない:
 *   - **自動移動で飛んできた時** … 自分で選んでいない
 *   - **リロード** … 同じ視聴を2回にしない（`isPageReload`）
 *
 * 🔴 **「そのタブで既に見た相手を弾く」にしないこと**（2026-08-10 に一度そうして戻した）。
 *    同じ配信者を続けて開いた時まで弾かれ、**何回開いても回数が増えない**ように見える。
 *
 * 【外へ出さない】
 * この記録は端末内に留まる。送信も同期もしない。
 *
 * 【一覧の画面】（doc/09 項目DN・2026-12-20）
 * 拡張のページ history.html（src/historyPageMain.js）が、配信者ごとに点数を見せ、直し、消す。
 * 書き換えはここの関数（setWatchPoints・addWatchPoints・removeWatchEntry・clearWatchHistory）だけ。
 * 配信者の名前とアイコンは点数とは**別のキー**（watchOwners）に持つ（noteOwner）。
 */

import { watchHistoryMaxOwners, watchPointIntervalMs, watchPointMaxPerVisit } from '../config/constants.js'
import { kickChannelSlugOf } from '../utils/kickChannel.js'

/** chrome.storage.local のキー。 */
const STORE_KEY = 'watchCounts'

/**
 * 配信者の名前とアイコン（ownerKey -> { name, icon }）の chrome.storage.local のキー（一覧の画面で出す・doc/09 項目DN）。
 * 🔴 **点数（watchCounts）とは別のキーにすること。** 同じキーに書くと、名前が変わるたびに全タブで並べ替え直しが走り、
 *    しかも点数と同じ「読む→書く」の重なりで、他のタブが足した点を消しうる（recordWatchNow の注意と同じ形）。
 */
const OWNERS_KEY = 'watchOwners'

/** 一覧の画面が変化を待つキー（storage.onChanged）。 */
export const WATCH_HISTORY_STORAGE_KEYS = [STORE_KEY, OWNERS_KEY]

/** 点数を直す時の上限（打ち間違いで桁が増えた時に、並びが壊れたまま戻せなくならないように）。 */
export const WATCH_POINTS_EDIT_MAX = 99999

/** ownerKey -> { points, lastAt } */
let counts = new Map()
/** ownerKey -> { name, icon } */
let owners = new Map()
let loaded = false

/** 保存の形（watchCounts）をメモリの表へ。点数が無い・0以下の行は捨てる。 */
function parseCounts(raw) {
    const out = new Map()
    if (!raw || typeof raw !== 'object') return out
    for (const [key, v] of Object.entries(raw)) {
        // ⚠️ 旧版は回数を count で持っていた。**1回＝1点として引き継ぐ**（移行を書かないと、貯まっていた記録がゼロに戻る）。
        const points = Number(v && (v.points != null ? v.points : v.count))
        if (!key || !Number.isFinite(points) || points <= 0) continue
        out.set(key, { points, lastAt: Number(v.lastAt) || 0 })
    }
    return out
}

/**
 * 保存の形（watchOwners）をメモリの表へ。名前もアイコンも問い合わせた印も無い行は捨てる。
 * lookedUpAt = 一覧の画面がニコ生に問い合わせた時刻（取れなかった配信者を毎回問い合わせないため・ownerLookup.js）。
 */
function parseOwners(raw) {
    const out = new Map()
    if (!raw || typeof raw !== 'object') return out
    for (const [key, v] of Object.entries(raw)) {
        if (!key || !v || typeof v !== 'object') continue
        const name = typeof v.name === 'string' ? v.name : ''
        const icon = typeof v.icon === 'string' ? v.icon : ''
        const lookedUpAt = Number(v.lookedUpAt) > 0 ? Number(v.lookedUpAt) : 0
        if (name || icon || lookedUpAt) out.set(key, { name, icon, lookedUpAt })
    }
    return out
}

/** 配信者の情報を足し合わせる。**空の値では上書きしない**（ミュートした配信者のカードはアイコンを空にしている・ランキング）。 */
function mergeOwner(prev, next) {
    const p = prev || { name: '', icon: '', lookedUpAt: 0 }
    return { name: next.name || p.name, icon: next.icon || p.icon, lookedUpAt: Math.max(p.lookedUpAt || 0, next.lookedUpAt || 0) }
}

function sameOwner(a, b) {
    return !!a && !!b && a.name === b.name && a.icon === b.icon && (a.lookedUpAt || 0) === (b.lookedUpAt || 0)
}

function plainObject(v) {
    return v && typeof v === 'object' ? v : {}
}

/** 拡張が無効化された後もコンテンツスクリプトは動き続ける。触る前に確かめる。 */
function storageAlive() {
    try {
        return typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id
            && !!chrome.storage && !!chrome.storage.local
    } catch (_e) {
        return false
    }
}

/**
 * programInfo から履歴のキーを作る。**この対応はここだけに書く。**
 *
 * 🔴 記録する側（視聴ページ）とカード側で**同じ文字列**にならないと、数えても順位に出ない。
 *    しかも**エラーもログも出ない**（ただ全部0のまま並ぶ）ので気付けない。
 *
 * @param {object} info programInfo
 * @returns {string} 例 `nico:10856175` / `kick:someone`。作れなければ空文字
 */
export function ownerKeyOf(info) {
    if (!info) return ''
    const id = info.contentOwner && info.contentOwner.id
    if (!id) return ''
    // Kick は小文字に揃える。記録側（currentOwnerKeyOnKickPage）は URL を小文字にしている。
    // ⚠️ 2026-12-02 の実測では API の slug は64件すべて小文字だった。大文字が来ても食い違わないための保険。
    return info.service === 'kick' ? 'kick:' + String(id).toLowerCase() : 'nico:' + String(id)
}

/**
 * 保存済みの履歴を読み込む。**描画より前に1回呼ぶこと。**
 * 読めなくても実害は無い（全部0として並ぶ＝実質いまの人気順）。
 */
export async function loadWatchHistory() {
    if (loaded) return
    loaded = true
    if (!storageAlive()) return
    try {
        const got = await chrome.storage.local.get(STORE_KEY)
        counts = parseCounts(got && got[STORE_KEY])
    } catch (_e) { /* 読めなければ 0 件で始める */ }
    // 名前とアイコンは別に読む（読めなくても並びには関係しない）。⚠️ get は1キーずつ（配列で引く形を検査の偽 storage が持たない所がある）
    try {
        const got = await chrome.storage.local.get(OWNERS_KEY)
        owners = parseOwners(got && got[OWNERS_KEY])
    } catch (_e) { /* 名前が無いだけ */ }
}

/**
 * その配信者の点数。**同期で返す**（並び替えの最中に呼ぶため）。
 * @param {string} key
 * @returns {number}
 */
export function getWatchPoints(key) {
    if (!key) return 0
    const rec = counts.get(key)
    return rec ? rec.points : 0
}

/**
 * このページ読み込みが「リロード」か。
 *
 * 🔴 **二重計上を防ぐのはこれだけでよい**（2026-08-10・利用者が実機で発見）。
 *    以前は sessionStorage に「直前に数えた相手」を置いて弾いていたが、それだと
 *    **同じ配信者を続けて開いた時**（別の番組でも、開き直しでも）まで弾かれ、
 *    「何回開いても回数が増えない」ように見える。
 *    ブラウザは遷移とリロードを区別できるので、そちらを使えば取りこぼしが無い。
 *
 * @returns {boolean} 判定できなければ false（＝数える側に倒す）
 */
export function isPageReload() {
    try {
        const nav = performance.getEntriesByType('navigation')[0]
        return !!nav && nav.type === 'reload'
    } catch (_e) {
        return false
    }
}

/**
 * 別のタブで数えた分をこのタブへも反映する。
 *
 * 🔴 **これが無いと、開きっぱなしのタブは古い回数のまま並ぶ。** 履歴は起動時に1回しか
 *    読まないので、別タブで視聴して増えても気付けない（2026-08-10・利用者が実機で発見）。
 *
 * @param {() => void} [onChanged] 反映後に呼ぶ（並べ替え直しに使う）
 */
let syncWired = false
export function startWatchHistorySync(onChanged) {
    if (syncWired) return
    syncWired = true
    try {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area !== 'local' || !changes) return
            // 名前・アイコンだけの変化では並べ替え直さない（並びに関係しない）
            if (changes[OWNERS_KEY]) owners = parseOwners(changes[OWNERS_KEY].newValue)
            if (!changes[STORE_KEY]) return
            // 一覧の画面で点数を直した・消した時もここを通る（このタブの並べ替え直しは別タブと同じ1本の道）
            counts = parseCounts(changes[STORE_KEY].newValue)
            if (typeof onChanged === 'function') onChanged()
        })
    } catch (_e) { /* 拡張が無効化されていれば張れないだけ */ }
}

// 記録の書き込みの列。🔴 **同じタブの中では1つずつ書く**（2026-12-02）。
// 書き込みは「読む→足す→書く」なので、2つが重なると両方が同じ値を読み、**1点消える**
// （例: 開いた直後の記録と、SPA で移った先の記録・見続けた加点が重なった時）。
// ⚠️ 別のタブとの重なりはここでは防げない（書き込みは数ミリ秒で、加点は6分おきなので実際にはまず重ならない）。
let writeQueue = Promise.resolve()

/**
 * 点数を加える。同じタブの中の書き込みは順番に1つずつ行う（上の writeQueue）。
 *
 * @param {string} key `ownerKeyOf` が作ったキー
 * @param {number} [amount] 加える点数
 * @param {number} [now] 現在時刻(ms)
 * @returns {Promise<boolean>} 加えたか
 */
export function recordWatch(key, amount = 1, now = Date.now()) {
    return enqueueWrite(() => recordWatchNow(key, amount, now))
}

async function recordWatchNow(key, amount, now) {
    if (!key || !(amount > 0)) return false

    await loadWatchHistory()

    if (!storageAlive()) {
        // 保存できない状況（拡張が無効化された等）。このタブの表だけ進めておく。
        const rec = counts.get(key)
        counts.set(key, { points: (rec ? rec.points : 0) + amount, lastAt: now })
        return true
    }

    // 🔴 **メモリ上の表を丸ごと保存しないこと**（2026-08-10・利用者が「点数が減る」と報告）。
    //    サイドバーはニコ生ページと kick.com の**両方**に居て、タブの数だけ書き手が居る。
    //    自分の表を丸ごと書くと、**他のタブが直前に足した点を消す**（lost update）。
    //    増えるはずの数字が減るので、見ればすぐ分かるのに原因は分かりにくい。
    //
    //    直前に保存を読み直し、**その相手の1件だけ**を足して書き戻す。
    //    サムネの `patchProgramThumbnail` が同じ理由で同じ形になっている。
    try {
        const got = await chrome.storage.local.get(STORE_KEY)
        const raw = (got && got[STORE_KEY] && typeof got[STORE_KEY] === 'object')
            ? { ...got[STORE_KEY] } : {}
        const prev = raw[key]
        const prevPoints = Number(prev && (prev.points != null ? prev.points : prev.count)) || 0
        raw[key] = { points: prevPoints + amount, lastAt: now }

        // ⚠️ **上限を設けること。** フォローが入れ替わっても記録だけが増え続ける。
        //    落とすのは**最後に見たのが古い順**（点数が高くても何年も見ていない相手は落ちてよい）。
        //    一覧の画面で直した時刻（editedAt）も「最後」として数える（2026-12-20 のレビュー: 見ていないまま点数を上げた配信者が先に落ちていた）。
        const keys = Object.keys(raw)
        const lastOf = (k) => Math.max(Number(raw[k].lastAt) || 0, Number(raw[k].editedAt) || 0)
        if (keys.length > watchHistoryMaxOwners) {
            const sorted = keys.sort((a, b) => lastOf(a) - lastOf(b))
            for (const k of sorted.slice(0, keys.length - watchHistoryMaxOwners)) delete raw[k]
        }

        await chrome.storage.local.set({ [STORE_KEY]: raw })

        // 書けた内容をこのタブの表にも反映する（onChanged を待たずに画面へ出せる）。
        counts = parseCounts(raw)
    } catch (_e) { /* 保存できなくてもこのタブの間は効く */ }
    return true
}

/** 同じタブの書き込みの列（writeQueue）に並べる。 */
function enqueueWrite(run) {
    const done = writeQueue.then(run, run)
    writeQueue = done.catch(() => {})
    return done
}

/**
 * 点数を直す（一覧の画面から・doc/09 項目DN）。**0 以下はその配信者の履歴を消す**（名前も）。
 * 🔴 **最後に見た日時（lastAt）は変えない。** 直すのは「見た」ことではない（変えると最後に見た順の並びと、上限超えで落とす順が狂う）。
 * 🔴 書き方は recordWatch と同じ（直前に読み直し、**その1件だけ**書き戻す・同じタブの中では1つずつ）。
 *    一覧の画面を開いている間も、ほかのタブは視聴の点を足し続けている。丸ごと書くとその点を消す。
 * 履歴に無い配信者は作らない（別のタブで消された直後に直した時など）。
 * @param {string} key
 * @param {number} points
 * @returns {Promise<boolean>} 書いたか
 */
export function setWatchPoints(key, points) {
    return enqueueWrite(() => editPoints(key, () => points))
}

/**
 * 点数を足す・引く（一覧の画面の＋／−）。足し算は書く直前の値に対して行う（連打しても取りこぼさない）。
 * 🔴 **引く時は1点で止める**（2026-12-20 のレビュー）。画面の「1点で止める」は保存が戻ってくる前の値で判断するので、
 *    素早く2回押す・2つのタブで押すと 0 になり、名前ごと消えていた。消すのは setWatchPoints(0)・removeWatchEntry だけ。
 */
export function addWatchPoints(key, delta) {
    return enqueueWrite(() => editPoints(key, (prev) => (delta < 0 ? Math.max(1, prev + delta) : prev + delta)))
}

/** その配信者の履歴を消す（一覧の画面の「リセット」）。 */
export function removeWatchEntry(key) {
    return setWatchPoints(key, 0)
}

async function editPoints(key, next) {
    if (!key || !storageAlive()) return false
    try {
        const got = await chrome.storage.local.get(STORE_KEY)
        const raw = (got && got[STORE_KEY] && typeof got[STORE_KEY] === 'object') ? { ...got[STORE_KEY] } : {}
        const prev = raw[key]
        if (!prev) return false
        const prevPoints = Number(prev.points != null ? prev.points : prev.count) || 0
        let value = Math.floor(Number(next(prevPoints)))
        if (!Number.isFinite(value)) return false
        value = Math.min(WATCH_POINTS_EDIT_MAX, value)
        if (value === prevPoints) return true // 変わらないなら書かない（全タブに変化の知らせを出さない）
        if (value <= 0) {
            delete raw[key]
        } else {
            // 最後に見た日時（lastAt）はそのまま。直した時刻は editedAt（上限超えで落とす順にだけ使う）
            raw[key] = { points: value, lastAt: Number(prev.lastAt) || 0, editedAt: Date.now() }
        }
        await chrome.storage.local.set({ [STORE_KEY]: raw })
        counts = parseCounts(raw)
        if (value <= 0) {
            // 名前とアイコンも捨てる（一覧に戻ってきた時に古いものを出さない）。点数を書いた後なので、ここで失敗しても次の書き込みで掃除される
            const gotOwners = await chrome.storage.local.get(OWNERS_KEY)
            const rawOwners = plainObject(gotOwners && gotOwners[OWNERS_KEY])
            if (key in rawOwners) {
                const copy = { ...rawOwners }
                delete copy[key]
                await chrome.storage.local.set({ [OWNERS_KEY]: copy })
                owners = parseOwners(copy)
            }
        }
        return true
    } catch (_e) {
        return false
    }
}

// 名前とアイコンの書き込み待ち（ownerKey -> { name, icon }）。カードを描くたびに来るので、まとめて書く。
let pendingOwners = new Map()
let ownersFlushTimer = null
const OWNERS_FLUSH_DELAY_MS = 1000

/**
 * 履歴にある配信者の名前とアイコンを覚える（一覧の画面で出すため・doc/09 項目DN）。
 * カードを描くたびに呼ばれる（render/sidebar.js の applyRankAttributes）。ニコ生の視聴ページでは見た時にも呼ぶ。
 * **履歴に無い配信者は覚えない**（フォロー中の全員を貯めない）。**変わった時だけ**、少し待ってまとめて書く。
 * 空の値では上書きしない（ミュートした配信者のカードはアイコンが空）。
 * 🔴 点数とは別のキー（OWNERS_KEY の注意）。
 * @param {string} key ownerKeyOf が作ったキー
 * @param {{name?: string, icon?: string}} info
 */
export function noteOwner(key, info) {
    const name = info && typeof info.name === 'string' ? info.name.trim() : ''
    const icon = info && typeof info.icon === 'string' && /^https:\/\//.test(info.icon.trim()) ? info.icon.trim() : ''
    if (!key || (!name && !icon) || !counts.has(key)) return
    const known = mergeOwner(pendingOwners.get(key) || owners.get(key), {})
    const next = mergeOwner(known, { name, icon })
    // 保存と同じに戻った → 古い書き込み待ちは捨てる（2026-12-20 のレビュー: 2つの出どころが違うアイコンを出すと、古い方が書かれて交互に入れ替わった）
    if (sameOwner(next, owners.get(key))) { pendingOwners.delete(key); return }
    if (sameOwner(next, pendingOwners.get(key))) return
    pendingOwners.set(key, next)
    if (ownersFlushTimer === null) ownersFlushTimer = setTimeout(flushOwners, OWNERS_FLUSH_DELAY_MS)
}

/** 待っている名前とアイコンを今すぐ書く（検査と、視聴ページで見ている配信者をすぐ書く時用・main.js）。 */
export function flushOwners() {
    if (ownersFlushTimer !== null) clearTimeout(ownersFlushTimer)
    ownersFlushTimer = null
    const batch = pendingOwners
    pendingOwners = new Map()
    if (!batch.size) return Promise.resolve(false)
    return enqueueWrite(() => writeOwners(batch))
}

async function writeOwners(batch) {
    for (const [k, v] of batch) owners.set(k, mergeOwner(owners.get(k), v)) // このタブの表は先に進める
    if (!storageAlive()) return false
    try {
        const gotCounts = await chrome.storage.local.get(STORE_KEY)
        const stored = plainObject(gotCounts && gotCounts[STORE_KEY])
        const gotOwners = await chrome.storage.local.get(OWNERS_KEY)
        const raw = { ...plainObject(gotOwners && gotOwners[OWNERS_KEY]) }
        let changed = false
        for (const [k, v] of batch) {
            if (!stored[k]) continue
            const next = mergeOwner(parseOwners({ [k]: raw[k] }).get(k), v)
            if (!sameOwner(next, parseOwners({ [k]: raw[k] }).get(k))) { raw[k] = next; changed = true }
        }
        // 履歴から落ちた配信者の分は捨てる（名前とアイコンだけが増え続けないように。上限で落とした分・消した分）
        for (const k of Object.keys(raw)) {
            if (!stored[k]) { delete raw[k]; changed = true }
        }
        if (changed) await chrome.storage.local.set({ [OWNERS_KEY]: raw })
        owners = parseOwners(raw)
        return changed
    } catch (_e) {
        return false
    }
}

/**
 * 一覧の画面がニコ生に問い合わせた名前とアイコンを書く（ownerLookup.js・doc/09 項目DN）。
 * 一覧の画面はこのタブの点数の表を持たない（読み込まない）ので、noteOwner ではなくこちら。書く前に保存の履歴に居るかを確かめる（writeOwners）。
 * 取れなかった配信者は名前とアイコンを空のまま lookedUpAt だけ書く（しばらく問い合わせない）。空の値では上書きしない。
 * @param {Array<[string, {name?: string, icon?: string, lookedUpAt?: number}]>} list
 */
export function saveOwners(list) {
    const batch = new Map()
    for (const [key, v] of list || []) {
        if (!key || !v) continue
        const name = typeof v.name === 'string' ? v.name.trim() : ''
        const icon = typeof v.icon === 'string' && /^https:\/\//.test(v.icon.trim()) ? v.icon.trim() : ''
        const lookedUpAt = Number(v.lookedUpAt) > 0 ? Number(v.lookedUpAt) : 0
        if (!name && !icon && !lookedUpAt) continue
        batch.set(key, { name, icon, lookedUpAt })
    }
    if (!batch.size) return Promise.resolve(false)
    return enqueueWrite(() => writeOwners(batch))
}

/** 履歴のキーから、配信者のページの URL。分からなければ空文字。 */
export function ownerPageUrlOf(key) {
    const m = /^(nico|kick):(.+)$/.exec(String(key || ''))
    if (!m) return ''
    if (m[1] === 'kick') return 'https://kick.com/' + encodeURIComponent(m[2])
    if (/^ch\d+$/.test(m[2])) return 'https://ch.nicovideo.jp/' + m[2]
    if (/^\d+$/.test(m[2])) return 'https://www.nicovideo.jp/user/' + m[2]
    return ''
}

/**
 * 保存の姿を一覧の行へ（一覧の画面用）。
 * @returns {Array<{key: string, service: 'nico'|'kick'|'', id: string, name: string, icon: string, lookedUpAt: number, points: number, lastAt: number, pageUrl: string}>}
 */
export function watchHistoryEntriesFrom(rawCounts, rawOwners) {
    const c = parseCounts(rawCounts)
    const o = parseOwners(rawOwners)
    const out = []
    for (const [key, v] of c) {
        const m = /^(nico|kick):(.+)$/.exec(key)
        out.push({
            key,
            service: m ? m[1] : '',
            id: m ? m[2] : key,
            name: (o.get(key) || {}).name || '',
            icon: (o.get(key) || {}).icon || '',
            lookedUpAt: (o.get(key) || {}).lookedUpAt || 0,
            points: v.points,
            lastAt: v.lastAt,
            pageUrl: ownerPageUrlOf(key),
        })
    }
    return out
}

/** 一覧の画面用。**今の保存の姿**を読み直して返す（このタブの表ではなく）。 */
export async function readWatchHistoryEntries() {
    if (!storageAlive()) return []
    try {
        const gotCounts = await chrome.storage.local.get(STORE_KEY)
        const gotOwners = await chrome.storage.local.get(OWNERS_KEY)
        return watchHistoryEntriesFrom(gotCounts && gotCounts[STORE_KEY], gotOwners && gotOwners[OWNERS_KEY])
    } catch (_e) {
        return []
    }
}

/**
 * 見続けている間、一定時間ごとに加点する。**両ページ共通。**
 *
 * 🔴 **上限を必ず設けること**（`watchPointMaxPerVisit`）。付けっぱなしのタブが一晩で
 *    何十点も稼ぐと、一度も見ていない配信者が上位に居座る。
 *
 * ⚠️ **裏タブでも加点する**（利用者判断・2026-08-10）。ニコ生は音声だけ聞く使い方があり、
 *    裏に置いている時間も視聴のうち。放置されたタブと区別は付かないが、
 *    1回の視聴の上限（`watchPointMaxPerVisit`）があるので稼ぎ続けることはない。
 *
 * ⚠️ 呼ぶのは**開いた分を記録した後**。ニコ生ページは止めるのをページの破棄任せでよい（タイマーはページと一緒に消える）。
 *    kick.com は SPA なので、チャンネルを移る時・離れる時・連携を切る時に止める／一時停止する／続ける（kickPage.js）。
 *    同じページで2回呼んでも二重にならない。
 *
 * @param {string} key `ownerKeyOf` が作ったキー
 * @returns {() => void} 止める関数（連携解除など、ページより先に止めたい時用）
 */
let dwellTimer = null
// 加点している相手と、今回の視聴で付けた点数。一時停止の間も覚えておく（再開は続きから・上限は通算）。
let dwellKey = ''
let dwellGiven = 0
// 次の加点までに既に見た時間（ms）と、今の区間を数え始めた時刻。
// 🔴 **一時停止をまたいで持ち越すこと**（2026-12-02 の3回目のレビュー）。再開のたびに6分を数え直すと、
//    5分おきに同じチャンネルの概要・動画を見に行くだけで、見続けた加点が1点も付かなかった。
let dwellCarryMs = 0
let dwellSince = 0

export function startDwellPoints(key) {
    if (!key) return () => {}
    if (dwellTimer !== null) return () => stopDwellPoints()
    dwellKey = key
    dwellGiven = 0
    dwellCarryMs = 0
    armDwell()
    return () => stopDwellPoints()
}

// 次の加点まで（持ち越しを引いた残り）待ち、その後は watchPointIntervalMs ごと。
function armDwell() {
    dwellSince = Date.now()
    const step = () => {
        dwellCarryMs = 0
        dwellSince = Date.now()
        if (dwellGiven >= watchPointMaxPerVisit) return stopDwellPoints()
        dwellGiven++
        recordWatch(dwellKey, 1)
        dwellTimer = setTimeout(step, watchPointIntervalMs)
    }
    dwellTimer = setTimeout(step, Math.max(0, watchPointIntervalMs - dwellCarryMs))
}

/**
 * 一時停止。kick.com でチャンネルページを離れている間に使う（2026-12-02 のレビュー）。
 * ⚠️ 相手と付けた点数は覚えたまま。**同じ相手に戻った時に上限が戻らない**ようにするため。
 */
export function pauseDwellPoints() {
    if (dwellTimer === null) return
    clearTimeout(dwellTimer)
    dwellTimer = null
    dwellCarryMs += Date.now() - dwellSince // 見ていた分を次へ持ち越す
}

/** 一時停止した相手に戻った時に続きから加点する。別の相手・上限に達した後・止めた後は何もしない。 */
export function resumeDwellPoints(key) {
    if (dwellTimer !== null || !key || key !== dwellKey || dwellGiven >= watchPointMaxPerVisit) return
    armDwell()
}

export function stopDwellPoints() {
    if (dwellTimer !== null) clearTimeout(dwellTimer)
    dwellTimer = null
    dwellKey = ''
    dwellGiven = 0
    dwellCarryMs = 0
}

/**
 * 履歴を全部消す（一覧の画面の「全部リセット」・doc/09 項目CW・DN）。名前も消す。
 *
 * 🔴 **消した後の並べ替えをここから呼ばないこと。** `chrome.storage.local.remove` は
 *    **自分のタブを含む全コンテキスト**で `storage.onChanged` を起こす（削除は
 *    `newValue` が undefined で通知される）。`startWatchHistorySync` が既にそれを受けて
 *    メモリを空にし、並べ替え直しまでやる。ここで別に呼ぶと、
 *    **自分のタブだけ2回走る**うえ「同じことをする道が2本」になる。
 * ⚠️ 拡張が無効化されている時は storage を触れないので通知も起きない。
 *    その場合はメモリだけ空にして黙って戻る（次に開けば storage 側は残っている）。
 */
export function clearWatchHistory() {
    counts = new Map()
    owners = new Map()
    pendingOwners = new Map()
    // 🔴 **ほかの書き込みと同じ列に並べ、2つのキーを1回で消す**（2026-12-20 のレビュー）。以前は列の外で1つずつ消していて、
    //    一覧の画面の名前の取得の書き込みと重なると、消した名前が書き戻されていた。消せたかを返す（画面が「消せませんでした」を出す）。
    return enqueueWrite(async () => {
        if (!storageAlive()) return false
        try {
            await chrome.storage.local.remove([STORE_KEY, OWNERS_KEY])
            return true
        } catch (_e) {
            return false
        }
    })
}

/**
 * いま開いているニコ生の視聴ページの配信者キー。
 *
 * 🔴 **詳細APIを叩かないこと。** 視聴ページのHTMLに最初から入っている
 *    `embedded-data` から取れる（2026-08-10 実測）。フォローしていない番組でも取れる。
 *      user 番組    … `program.supplier.pageUrl` の `/user/<数字>`
 *      channel 番組 … `socialGroup.id`（`ch...`）
 *    どちらも `contentOwner.id` と同じ文字列になる（カード側と突き合うのはここ）。
 *
 * @returns {string} 取れなければ空文字
 */
export function currentOwnerKeyOnNicoPage() {
    return currentOwnerOnNicoPage().key
}

/**
 * いま開いているニコ生の視聴ページの配信者（キー・名前・アイコン）。名前は一覧の画面で出す（doc/09 項目DN）。
 * 名前の場所は2026-12-20 に実物の視聴ページで確かめた:
 *   user 番組    … `program.supplier.name`（例「うちゃん」）
 *   channel 番組 … `socialGroup.name`（例「テレビ朝日（ニコニコ実況）」）。⚠️ supplier.name は運営会社（「株式会社ドワンゴ」）なので使わない
 * アイコン: user 番組は `program.supplier.icons.uri150x150`、channel 番組は `socialGroup.thumbnailImageUrl`。
 * @returns {{key: string, name: string, icon: string}} 取れなければ空文字
 */
export function currentOwnerOnNicoPage() {
    try {
        const el = document.getElementById('embedded-data')
        const props = el && el.dataset ? el.dataset.props : ''
        if (!props) return { key: '', name: '', icon: '' }
        const data = JSON.parse(props)
        const supplier = (data.program && data.program.supplier) || {}
        if (supplier.supplierType === 'user') {
            const m = String(supplier.pageUrl || '').match(/\/user\/(\d+)/)
            const icons = supplier.icons || {}
            return m ? { key: 'nico:' + m[1], name: String(supplier.name || ''), icon: String(icons.uri150x150 || icons.uri50x50 || '') } : { key: '', name: '', icon: '' }
        }
        const social = data.socialGroup || {}
        return social.id
            ? { key: 'nico:' + String(social.id), name: String(social.name || ''), icon: String(social.thumbnailImageUrl || '') }
            : { key: '', name: '', icon: '' }
    } catch (_e) {
        return { key: '', name: '', icon: '' }
    }
}

/**
 * いま開いている kick.com のチャンネルの配信者キー。チャンネルページでなければ空文字。
 *
 * 🔴 **判定は utils/kickChannel.js の1つ**（自動移動と共有・2026-12-02）。ここに一覧を書かないこと。
 *    以前はここに独自の短い一覧があり、dashboard・settings・leaderboards などをチャンネルとして数えていた。
 *    kick.com は SPA なので、そこから戻ると元のチャンネルを数え直していた。
 * @param {string} [href]
 * @returns {string}
 */
export function currentOwnerKeyOnKickPage(href = location.href) {
    const slug = kickChannelSlugOf(href)
    return slug ? 'kick:' + slug : ''
}
