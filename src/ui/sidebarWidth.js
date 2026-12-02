import { sidebarMinWidth } from '../config/constants.js'

/**
 * 【サイドバーの幅の上下限】ニコ生ページと kick.com の**両方がこれを使う**（doc/09 項目DJ-8）。
 *
 * 以前は kick.com のドラッグだけが上限を持ち、ニコ生ページは上限なし・他タブから届いた幅にも上限をかけていなかった。
 * 幅は storage で両ページに共有されるので、ニコ生ページで極端に広げた幅が kick.com に届くと
 * kick.com 側のページ本体の幅が 0 以下になって中身が潰れた。
 *
 * 上限 = 画面幅 − ページ側に残す最小幅（240px）− 境目の余白（ページごとに違う）。
 * ⚠️ 余白はページごとに違う: ニコ生ページは 20px（sidebarControl.setRootWidth）、kick.com は kickContentGap。
 */

/** ページ本体に最低限残す幅（px）。 */
export const PAGE_MIN_WIDTH = 240

/**
 * @param {number} viewportWidth 画面幅（window.innerWidth）
 * @param {number} gap 境目の余白（px）
 * @returns {number}
 */
export function maxSidebarWidth(viewportWidth, gap) {
    return Math.max(sidebarMinWidth, (Number(viewportWidth) || 0) - PAGE_MIN_WIDTH - (Number(gap) || 0))
}

/**
 * 境目を掴んで離した時に、**設定の幅として残す値**を決める。両ページ共通（2026-12-02 の4回目のレビュー）。
 * `null` は「設定の幅を変えない」。
 *
 *  - 最後の幅が掴んだ時の幅と同じ（動かしていない・元へ戻した）→ null
 *  - 上限に押し当てた（引いた先が上限を越えた）時に、設定の幅のほうが広い → null
 *    （狭い窓で広げようとしただけ。そこで上限の幅を残すと、広い窓でも狭いままになる）
 *  - それ以外 → 最後の幅
 *
 * 🔴 **掴んでいる間に設定の幅を書き換えないこと。** 書き換えるのは離した時のここだけ。
 *    以前は動かすたびに設定の幅を表示の幅で上書きしており、クリックの手ぶれ（横に動かない pointermove）だけで
 *    狭い窓の表示幅が設定として残った（保存はしないので、リロードで直る形）。
 * @param {{startWidth: number, endWidth: number, rawEnd: number, preferred: number, maxWidth: number}} p
 *   rawEnd は上下限に収める前の幅（掴んだ時の幅＋動かした量）
 * @returns {number|null}
 */
export function draggedWidthToKeep({ startWidth, endWidth, rawEnd, preferred, maxWidth }) {
    if (!Number.isFinite(endWidth) || endWidth === startWidth) return null
    if (rawEnd > maxWidth && Number(preferred) > endWidth) return null
    return endWidth
}

/**
 * 幅を上下限に収める。数でない値は最小幅にする。
 * @param {number} px
 * @param {number} viewportWidth
 * @param {number} gap
 * @returns {number}
 */
export function clampSidebarWidth(px, viewportWidth, gap) {
    const n = Number(px)
    const base = Number.isFinite(n) ? n : sidebarMinWidth
    return Math.min(maxSidebarWidth(viewportWidth, gap), Math.max(sidebarMinWidth, base))
}
