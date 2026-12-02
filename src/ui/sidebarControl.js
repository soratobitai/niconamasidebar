import { setIsOpenSidebar, setSidebarWidth } from '../services/storage.js'
import { OVERLAY_CLASS } from './placement.js'
import { clampSidebarWidth, maxSidebarWidth, draggedWidthToKeep } from './sidebarWidth.js'
import { attachLineDrag } from './lineDrag.js'
import { nicoContentGap } from '../config/constants.js'

export function createSidebarControl(elems, state) {

    // 設定の幅（利用者が選んだ幅＝保存値）。
    // 🔴 **画面に合わせて縮めた値でこれを上書きしないこと**（2026-12-02・利用者報告「ニコ生側で、設定より狭く開くことがある。リロードで直る」）。
    //    以前は開く時に「その時の画面幅で収めた値」を state へ書き戻しており、画面幅が一時的に小さい瞬間に開くと、
    //    狭い値が設定として残った（保存はしないので、リロードで保存値を読み直すまで戻らない）。
    // `state.sidebarWidth.value` は**表示している幅**（列数の計算とドラッグの保存が使う）。これから毎回計算する。
    let preferredWidth = Number(state.sidebarWidth.value) || 0

    /** 表示する幅＝設定の幅を今の画面に収めたもの（両ページ共通の上下限・doc/09 項目DJ-8）。 */
    function displayWidth() {
        return clampSidebarWidth(preferredWidth, window.innerWidth, nicoContentGap)
    }

    /**
     * 今「重ねる」設定か。
     * ⚠️ **設定値ではなく `<html>` の印を見ること。** ここへ options を配ると、
     *    設定変更のたびに渡し直す約束が要る。印は `applySidebarPlacement` が1箇所で付ける。
     */
    function isOverlay() {
        try { return document.documentElement.classList.contains(OVERLAY_CLASS) } catch (e) { return false }
    }

    function setRootWidth() {
        if (!elems.root || !elems.sidebar) return
        // CSS transition中の場合は、次のフレームで再実行する
        // これにより、transition開始直後に実行される場合でも、実際の幅が確定した後に調整される
        requestAnimationFrame(() => {
            const actualSidebarWidth = elems.sidebar.offsetWidth

            // 境目ラインの置き場所（重ねる時だけ使う）。**本命は `applySidebarWidth`。**
            // ⚠️ ここは「幅を書かずに実寸が変わる経路」（窓の変形・他ページからの同期）の保険。
            //    rAF の中なので**1フレーム遅れる**。掴んでいる間の追従をここに頼らないこと
            //    （頼っていたせいで、ラインだけ遅れて付いてきた。2026-08-08・項目CE-2）。
            document.documentElement.style.setProperty('--nns-sb-w', actualSidebarWidth + 'px')

            // 🔴 **重ねる時はページの幅を触らない**（doc/09 項目CE）。
            //    ここで縮めるのが「寄せる」の実体。重ねる時に縮めると、
            //    場所を空けたうえに上から被せることになり、右側が無駄に空く。
            //    ⚠️ 空文字で消すこと。**前に入れた値が残るので、消さないと切り替えても戻らない。**
            if (isOverlay()) {
                elems.root.style.width = ''
                elems.root.style.maxWidth = ''
                return
            }
            const calculatedWidth = window.innerWidth - actualSidebarWidth - nicoContentGap
            elems.root.style.width = calculatedWidth + 'px'
            elems.root.style.maxWidth = calculatedWidth + 'px'
        })
    }

    /**
     * サイドバーの幅を当てる。**幅を書く場所はここ1つだけにすること。**
     *
     * 🔴 重ねる時、境目ラインは `left: var(--nns-sb-w)` で位置が決まる。
     *    幅を書いた場所と変数を更新する場所が別だと、**ラインだけ遅れて付いてくる。**
     *    実際にそうなっていた（ドラッグ中は `onMouseMove` が幅だけ書き、変数は
     *    `setRootWidth()` の rAF まで更新されなかった）。
     *    kick.com で踏んだ「動かすものが2つに分かれてズレる」と同じ形（doc/09 項目BO）。
     *
     * ⚠️ **変数の更新を rAF に入れないこと。** 1フレーム遅れるとそのぶんラインが遅れる。
     */
    function applySidebarWidth(px) {
        elems.sidebar.style.width = px + 'px'
        elems.sidebar.style.maxWidth = px + 'px'
        elems.sidebar.style.minWidth = px + 'px'
        document.documentElement.style.setProperty('--nns-sb-w', px + 'px')
    }

    function openSidebar() {
        // 🔴 **設定の幅を今の画面に収めた幅で表示する**（2026-12-02 のレビュー・doc/09 項目DJ-8）。
        //    幅は両ページで共有するので、広い窓の kick.com で保存した幅が狭い窓のここへ来ると、
        //    ページ本体の幅が負になって潰れる。⚠️ 設定の幅（preferredWidth）は縮めない（上の説明）。
        state.sidebarWidth.value = displayWidth()
        applySidebarWidth(state.sidebarWidth.value)
        elems.sidebar_container.style.width = state.sidebarWidth.value + 'px'

        sidebar_arrow.classList.add('sidebar_arrow_re')
        elems.sidebar_line.classList.add('col_resize')
        setRootWidth()
    }

    function closeSidebar() {
        applySidebarWidth(0)

        sidebar_arrow.classList.remove('sidebar_arrow_re')
        elems.sidebar_line.classList.remove('col_resize')
        setRootWidth()
    }

    function toggleSidebar() {
        state.isOpenSidebar.value = !state.isOpenSidebar.value
        if (state.isOpenSidebar.value) openSidebar()
        else closeSidebar()
        setIsOpenSidebar(state.isOpenSidebar.value)
    }

    // 境目のドラッグ（掴んでいる最中かを他タブの幅の反映が見る）。
    let lineDrag = null

    /**
     * 境目のドラッグ。**掴み方は kick.com と共通の部品**（ui/lineDrag.js・doc/09 項目DJ-8）。
     * 幅は両ページ共通の上下限（clampSidebarWidth）に収める。
     * 🔴 以前は mouse イベントで上限も無く、窓の外で離すとドラッグが続き、極端に広げた幅が
     *    kick.com に同期されると向こうのページ本体が潰れた。
     */
    function enableSidebarLine() {
        let startWidth = 0
        // 最後に表示した幅と、上下限に収める前の幅（離した時に「設定の幅として残すか」を決めるのに使う）
        let lastWidth = 0
        let lastRaw = 0
        lineDrag = attachLineDrag(elems.sidebar_line, {
            canStart: () => !!state.isOpenSidebar.value,
            onStart: () => {
                elems.sidebar.classList.remove('sidebar_transition')
                // 🔴 **ラインにも同じ掛け外しをすること。** 重ねる時、ラインは `left` で動く。
                //    片方だけアニメを止めると、掴んでいる間ラインが遅れて追ってくる。
                elems.sidebar_line.classList.remove('sidebar_transition')
                startWidth = parseInt(document.defaultView.getComputedStyle(elems.sidebar).width, 10)
                lastWidth = startWidth
                lastRaw = startWidth
            },
            onMove: (dx) => {
                // 🔴 **表示の幅だけ動かす。設定の幅（preferredWidth）はここで書き換えない**（離した時に決める・sidebarWidth.js）。
                lastRaw = startWidth + dx
                lastWidth = clampSidebarWidth(lastRaw, window.innerWidth, nicoContentGap)
                applySidebarWidth(lastWidth)
                elems.sidebar_container.style.width = lastWidth + 'px'
                state.sidebarWidth.value = lastWidth
            },
            onEnd: (moved) => {
                elems.sidebar.classList.add('sidebar_transition')
                elems.sidebar_line.classList.add('sidebar_transition')
                // 設定の幅として残すかは共通の1関数で決める（動いていない・元へ戻した・上限に押し当てただけなら残さない）
                const keep = moved ? draggedWidthToKeep({ startWidth, endWidth: lastWidth, rawEnd: lastRaw,
                    preferred: preferredWidth, maxWidth: maxSidebarWidth(window.innerWidth, nicoContentGap) }) : null
                if (keep !== null) {
                    preferredWidth = keep
                    setSidebarWidth(keep)
                }
                // 表示は設定の幅から収め直す（残さなかった時・掴んでいる間に他タブから届いた時も、ここで揃う）
                state.sidebarWidth.value = displayWidth()
                if (state.isOpenSidebar.value) {
                    applySidebarWidth(state.sidebarWidth.value)
                    elems.sidebar_container.style.width = state.sidebarWidth.value + 'px'
                }
                setRootWidth()
            },
        })
    }

    /**
     * 他のタブ（ニコ生ページ・kick.com）で変えた幅を、このタブにも当てる（doc/09 項目DJ-7）。
     * 🔴 以前は値を覚えるだけで画面の幅を変えず、列数だけ新しい幅で計算されて見た目とずれていた。
     *    kick.com は元からすぐ当てている。
     * ⚠️ 掴んでいる最中は当てない（手の動きと取り合いになる）。閉じている時は覚えるだけ（開いた時に使う）。
     * ⚠️ 届いた幅は**設定の幅**として覚え、表示だけ今の画面に収める（縮めた値で覚えない）。
     * @param {number} px
     * @returns {number} 設定の幅（掴んでいる最中は今の設定の幅）
     */
    function applyWidthFromOtherTab(px) {
        const n = Number(px)
        if (Number.isFinite(n) && n > 0) preferredWidth = n
        // 掴んでいる最中は表示に当てない（手の動きと取り合いになる）。設定の幅は上で覚えたので、離した時に揃う。
        if (lineDrag && lineDrag.isDragging()) return preferredWidth
        state.sidebarWidth.value = displayWidth()
        if (state.isOpenSidebar.value) {
            applySidebarWidth(state.sidebarWidth.value)
            elems.sidebar_container.style.width = state.sidebarWidth.value + 'px'
            setRootWidth()
        }
        return preferredWidth
    }

    /**
     * 画面の大きさが変わった時に、設定の幅から表示する幅を収め直す（main.js の resize から呼ぶ）。
     * 🔴 画面が一時的に狭かった時に開いても、広くなれば設定の幅へ戻る（2026-12-02・利用者報告）。
     * ⚠️ 掴んでいる最中は何もしない。
     */
    function refitWidth() {
        if (lineDrag && lineDrag.isDragging()) return
        const width = displayWidth()
        if (width === state.sidebarWidth.value) return
        state.sidebarWidth.value = width
        if (!state.isOpenSidebar.value) return
        applySidebarWidth(width)
        elems.sidebar_container.style.width = width + 'px'
        setRootWidth()
    }

    return { setRootWidth, openSidebar, closeSidebar, toggleSidebar, enableSidebarLine, applyWidthFromOtherTab, refitWidth }
}


