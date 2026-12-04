/**
 * サイドバーの境目（`#sidebar_line`）を掴んで幅を変える。**両ページ共通の1つ**（2026-12-02 のレビュー・doc/09 項目DJ-8）。
 *
 * 掴み方（いつ始めて、どこで動きを受け、いつ終わるか）だけをここに置く。幅の当て方はページごとに違うので、
 * 呼ぶ側が onStart / onMove / onEnd で渡す。
 * 🔴 以前はニコ生ページ（sidebarControl.js）と kick.com（kickPage.js）に同じ処理が写してあり、
 *    capture が取れない時の直しを両方に入れる必要があった。写しは片方だけ直る形でずれていく。
 *
 * 🔴 **mouse ではなく pointer イベント＋`setPointerCapture` を使うこと。**
 *    mouse だと**ウィンドウの外で離した時に `mouseup` が来ず**、ボタンを離してもカーソルを動かすだけで
 *    幅が変わり続けた（kick.com・2026-08-07）。capture を取れば枠外で離しても `pointerup` はラインに届き、
 *    OS にポインタを取り上げられた時は `pointercancel` になる。どちらも `lostpointercapture` に集まる。
 * 🔴 **capture が取れなかった時は、動きをページ全体で受ける。** ラインで受けたままだと、5px の線から外れた瞬間に
 *    幅が止まる（2026-12-02 のレビュー）。
 * ⚠️ 終わりは3つの経路（lostpointercapture / pointerup / pointercancel）から来る。capture が取れていても
 *    pointerup はラインから documentElement へ伝わるので、**2回呼ばれうる。最初の1回で全部畳む。**
 * ⚠️ pointerdown で preventDefault すれば、掴んでいる間にページの文字は選択されない（2026-12-02 に Chrome で実測。
 *    何もしないと401文字が選択された）。
 *
 * @param {HTMLElement} line 境目の要素
 * 🔴 **動かさずに離しただけの時は onEnd に moved=false を渡す。保存は moved の時だけにすること**（2026-12-02 の3回目のレビュー）。
 *    以前は境目をクリックしただけでも「表示している幅」（画面に収めた幅）を保存しており、
 *    狭い窓でクリックすると設定の幅が縮んだまま全タブへ広がった（リロードでも戻らない）。
 *
 * @param {{canStart: () => boolean, onStart: () => void, onMove: (dx: number) => void, onEnd: (moved: boolean) => void}} handlers
 *   onMove の dx は掴んだ位置からの横の移動量（px・右が正）。onEnd の moved は一度でも動いたか
 * @returns {{isDragging: () => boolean}}
 */
export function attachLineDrag(line, { canStart, onStart, onMove, onEnd }) {
    let startX = 0
    let dragging = false
    let moved = false
    // 動きを受ける要素。capture が取れればライン、取れなければページ全体。
    let moveTarget = null

    const move = (e) => {
        const dx = e.clientX - startX
        if (dx !== 0) moved = true
        onMove(dx)
    }

    const end = () => {
        if (!dragging) return
        dragging = false
        if (moveTarget) moveTarget.removeEventListener('pointermove', move)
        moveTarget = null
        line.removeEventListener('lostpointercapture', end)
        document.documentElement.removeEventListener('pointerup', end)
        document.documentElement.removeEventListener('pointercancel', end)
        onEnd(moved)
    }

    line.addEventListener('pointerdown', (e) => {
        if (!canStart()) return
        if (e.button !== 0) return // 左ボタン以外では掴まない
        // ハンドルの中の開閉ボタンはドラッグ開始にしない（クリックを潰さないため）
        if (e.target && (e.target.id === 'sidebar_button' || e.target.id === 'sidebar_arrow')) return
        e.preventDefault()
        e.stopPropagation()

        startX = e.clientX
        dragging = true
        moved = false
        onStart()
        moveTarget = line
        try { line.setPointerCapture(e.pointerId) } catch (err) { moveTarget = document.documentElement }
        moveTarget.addEventListener('pointermove', move)
        line.addEventListener('lostpointercapture', end)
        document.documentElement.addEventListener('pointerup', end)
        document.documentElement.addEventListener('pointercancel', end)
    })

    return { isDragging: () => dragging }
}
