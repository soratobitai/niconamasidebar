/**
 * サムネ更新の「番組ごとの次に更新してよい時刻」の決め方。**両ページ共通**（doc/09 項目DJ-6）。
 *
 * サムネ更新の常設ループ（services/thumbLoop.js・ニコ生ページと kick.com で1つ）が、この関数で期限を配り・選び・寝る時間を決める。
 * ここは時刻の計算だけ（状態もタイマーも持たない）なので、単体で確かめられる。
 *
 * 🔴 以前は kick.com だけ「20秒ごとに全件まとめて」更新しており、全カードが一斉に切り替わっていた。
 *    一斉に切り替わるのを嫌う利用者要望が、番組ごとにずらす今の形の起点（ニコ生ページ側の説明を参照）。
 * ⚠️ ズレは「各番組の取得が終わった時点＋周期」で次の期限を置くことで自然に生まれる。
 *    機械的な位相分散はしない（利用者判断・2026-08-01）。
 */
import { kickThumbnailInterval } from '../config/constants.js'

/**
 * カード1枚ぶんのサムネ更新周期（ms）。**サービスごとに違う。**
 * ニコ生は基準の周期（20秒）、Kick は60秒（2026-08-04 実測: 平均約57秒でしか絵が変わらない）。
 * @param {Element|null} el カード要素
 * @param {number} baseCycleMs ニコ生の周期（ms）
 */
export function thumbCycleMsFor(el, baseCycleMs) {
    const isKick = !!(el && typeof el.getAttribute === 'function' && el.getAttribute('data-service') === 'kick')
    return isKick ? kickThumbnailInterval * 1000 : baseCycleMs
}

/**
 * 今のカードと期限表を突き合わせる。新しいカードには初回の期限を配り、消えたカードの期限は捨てる。
 *
 * 期限の配り方は2通りだけ:
 *   - `deferNew` が真（読み込み直後の一斉配布・手動更新中）→ `今 + 周期`
 *     その場面では手動更新が全カードをまとめて取り直しているので、重ねて取らない。
 *   - それ以外（途中で増えた新着カード）→ `今すぐ`
 * @param {Map<string, number>} dueAt 期限表（破壊的に更新する）
 * @param {Iterable<Element>} cards カード要素
 * @param {{now: number, deferNew: boolean, cycleMsFor: (el: Element) => number}} opts
 */
export function syncThumbDueTable(dueAt, cards, { now, deferNew, cycleMsFor }) {
    const present = new Set()
    for (const el of cards) {
        const id = el && el.id
        if (!id) continue
        present.add(id)
        if (!dueAt.has(id)) dueAt.set(id, deferNew ? now + cycleMsFor(el) : now)
    }
    for (const id of Array.from(dueAt.keys())) {
        if (!present.has(id)) dueAt.delete(id)
    }
}

/**
 * 期限が来ている番組のうち、いちばん古いものを1件選ぶ。取得中の番組は選ばない。
 * @returns {string|null}
 */
export function pickDueThumb(dueAt, inFlight, now) {
    let target = null
    let oldest = Infinity
    for (const [id, due] of dueAt) {
        if (inFlight.has(id)) continue
        if (due <= now && due < oldest) { oldest = due; target = id }
    }
    return target
}

/**
 * 次に起きるまでの時間＝「いちばん早い期限」まで。対象が無ければ1周期後に様子を見に来る。
 *
 * 🔴 **取得中の番組を数に入れないこと。** 期限切れなのに選べない番組が残っていると
 *    「0ms で起きる → 選べない → また 0ms」の無限ループになる（doc/09 R-1 で踏んだ形）。
 */
export function thumbNextDelayMs(dueAt, inFlight, now, cycleMs) {
    let min = Infinity
    for (const [id, t] of dueAt) {
        if (inFlight.has(id)) continue
        if (t < min) min = t
    }
    if (!Number.isFinite(min)) return cycleMs
    const remain = min - now
    if (!(remain > 0)) return 0          // 既に期限切れ＝すぐ処理する
    return Math.min(remain, cycleMs)     // 異常に先の期限でも1周期以内には見に来る
}
