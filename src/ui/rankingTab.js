/**
 * 【サイドバーのランキングのタブ】タブの切り替え・取得・描画を受け持つ。**両ページ共通**（2026-12-20・doc/09 項目DM）。
 *
 * 🔴 **ランキングはフォロー中とは別の器（#rankingProgramContainer）に描く。** フォロー中の器は、並べ替え・終了確認・
 *    自動移動の行き先・件数・よく見る順がみな「器の中＝フォロー中の番組」の前提で動いている。混ぜると全部に分岐が要る。
 *    出し分けは #sidebar_container の data-main-tab と CSS で行う（描画の経路に触らない）。タブは見出しにある（見出しとタブを1つにした）。
 * 🔴 **ランキングのカードの DOM id は「r＋番組番号」**（rankingCardIdOf）。同じ番組がフォロー中にもあると、
 *    同じ id の要素がページに2つになり、getElementById が別の要素を拾う（doc/09 項目DJ の5回目のレビュー 9 の形）。
 *
 * ページごとに違うのは「口」だけ（取り方・開いているか・更新ボタンの表示・サムネのループへの知らせ・カードの幅）。
 * 取りに行くのは**ランキングのタブを開いている間だけ**。間隔は「自動更新」の設定（OFF なら開いた時と更新ボタンだけ）。
 */
import { RANKING_KINDS } from '../services/rankingSource.js'
import { makeProgramElement, applyProgramInfoToCard, flipReorder, releaseThumbnailBlobs, cardIdOf } from '../render/sidebar.js'
import { reorderFlipDurationMs, loadingSessionTimeoutMs } from '../config/constants.js'

/** 見出しのタブ（保存値もこの名前）。先頭が既定。 */
export const MAIN_TABS = ['follow', 'ranking']
export const RANKING_CONTAINER_ID = 'rankingProgramContainer'
/**
 * タブを開いた時・サイドバーを開いた時に取り直す古さ。順位は1分ごとに大きく動く（2026-12-20 実測）。
 * 自動更新の間隔が長くても、開いた時に1分より古ければ取り直す。
 */
export const RANKING_STALE_MS = 60000

/** ランキングのカードの DOM id（r＋番組番号）。フォロー中のカード（番組番号）と重ならない。 */
export function rankingCardIdOf(info) {
    return 'r' + cardIdOf(info)
}

const MASKED_LABELS = { sensitive: 'センシティブな番組', muted: 'ミュート中の配信者' }

/** 取得の失敗の知らせ。前の一覧がある時は、それを出したまま知らせる（古い順位のまま黙らない・2026-12-20 のレビュー）。 */
export const RANKING_ERROR_TEXTS = {
    none: 'ランキングを取得できませんでした。',
    stale: 'ランキングを更新できませんでした。前の順位を表示しています。',
}

function formatCount(n) {
    const v = Number(n)
    return Number.isFinite(v) ? v.toLocaleString('ja-JP') : '0'
}

/**
 * 作ったカード（makeProgramElement）に、ランキングの印を付ける。何度呼んでも同じ形になる。
 * ⚠️ 「フォロー中」の印は付けない（利用者「不要です」2026-12-20）。
 */
export function decorateRankingCard(el, info) {
    el.id = rankingCardIdOf(info)
    el.setAttribute('data-rank', String(info.rank))
    const thumb = el.querySelector('.program_thumbnail')
    if (thumb) {
        let badge = thumb.querySelector('.rank_badge')
        if (!badge) {
            badge = document.createElement('span')
            badge.className = 'rank_badge'
            thumb.appendChild(badge)
        }
        badge.textContent = String(info.rank)
        let label = thumb.querySelector('.masked_label')
        if (info.masked) {
            if (!label) {
                label = document.createElement('span')
                label.className = 'masked_label'
                thumb.appendChild(label)
            }
            label.textContent = MASKED_LABELS[info.masked] || ''
        } else if (label) {
            label.remove()
        }
    }
    if (info.masked) el.setAttribute('data-masked', info.masked)
    else el.removeAttribute('data-masked')

    let stats = el.querySelector('.ranking_stats')
    if (!stats) {
        stats = document.createElement('div')
        stats.className = 'ranking_stats'
        el.appendChild(stats)
    }
    stats.textContent = `来場 ${formatCount(info.viewers)}・コメ ${formatCount(info.comments)}`
}

/**
 * @param {object} deps
 * @param {() => Promise<{ok: boolean, user?: object[], official?: object[]}>} deps.fetchRanking 取り方（ページごと）
 * @param {string} deps.loadingImageURL
 * @param {() => number|null} deps.intervalMs 自動更新の間隔（OFF は null）
 * @param {() => boolean} deps.canFetch 取りに行ってよいか（開いている・拡張が生きている）。⚠️ 裏タブかは見ないこと（下の restartTimer）
 * @param {(on: boolean) => void} deps.setLoading 更新ボタンの表示（更新ボタンから取る時だけ使う）
 * @param {() => void} deps.onContainerChange 見せる器・カードが変わった（サムネのループに知らせる）
 * @param {() => void} deps.applyCardWidth カードの幅（列数）を当てる
 * @param {(tab: string) => void} deps.saveMainTab
 * @param {(kind: string) => void} deps.saveKind
 * @param {() => void} [deps.afterManualRefresh] 更新ボタンで取れた後（ランキングのサムネをまとめて取り直す）
 * @param {number} [deps.timeoutMs] 取得を見捨てるまで（既定 loadingSessionTimeoutMs＝60秒。検査で短くする）
 */
export function createRankingTab(deps) {
    const state = {
        main: MAIN_TABS[0],
        kind: RANKING_KINDS[0],
        lists: null,       // { user: [...], official: [...] }
        fetchedAt: 0,
        error: false,
        inFlight: null,
        gen: 0,            // 取得の世代。止めた後・後から始めた取得がある時の古い結果は描かない
        timer: null,
        stopped: false,
    }

    function applyDom() {
        // 印は見出しと本文を両方含む #sidebar_container に付ける（タブは見出し・器は本文にある）
        const holder = document.getElementById('sidebar_container')
        if (holder) holder.setAttribute('data-main-tab', state.main)
        const mt = document.getElementById('mainTabs')
        if (mt) {
            for (const btn of mt.querySelectorAll('.main_tab')) {
                const on = btn.dataset.mainTab === state.main
                btn.classList.toggle('is-active', on)
                btn.setAttribute('aria-selected', on ? 'true' : 'false')
            }
        }
        const kt = document.getElementById('rankingKindTabs')
        if (kt) {
            for (const btn of kt.querySelectorAll('.service_tab')) btn.classList.toggle('is-active', btn.dataset.rankingKind === state.kind)
        }
        const err = document.getElementById('ranking_error')
        // 失敗しても、前に取れた一覧があればそれを出したまま（点滅させない）。
        // 🔴 その時も上に知らせる（2026-12-20 のレビュー）。以前は一度も取れていない時だけで、メンテナンス中などは古い順位のまま何も出なかった。
        if (err) {
            err.hidden = !state.error
            err.textContent = state.lists ? RANKING_ERROR_TEXTS.stale : RANKING_ERROR_TEXTS.none
        }
    }

    function render() {
        const container = document.getElementById(RANKING_CONTAINER_ID)
        if (!container) return
        const list = (state.lists && state.lists[state.kind]) || []
        const existing = new Map()
        for (const el of container.children) if (el && el.id) existing.set(el.id, el)
        const ordered = []
        for (const info of list) {
            try {
                let el = existing.get(rankingCardIdOf(info))
                if (el) applyProgramInfoToCard(el, info)
                else el = makeProgramElement(info, deps.loadingImageURL)
                if (!el) continue
                decorateRankingCard(el, info)
                ordered.push(el)
            } catch (e) { /* 1件の不正データで一覧全体を落とさない */ }
        }
        const keep = new Set(ordered.map((el) => el.id))
        for (const el of existing.values()) if (!keep.has(el.id)) releaseThumbnailBlobs(el)
        const same = ordered.length === container.children.length && ordered.every((el, i) => container.children[i] === el)
        if (!same) {
            // 順位が入れ替わった時は動いて見せる（フォロー中の並べ替えと同じ FLIP）。初回は動かない。
            flipReorder(container, () => {
                container.replaceChildren(...ordered)
                deps.applyCardWidth()
            }, reorderFlipDurationMs)
        }
        deps.onContainerChange()
    }

    function isStale() {
        return !state.lists || (Date.now() - state.fetchedAt) >= RANKING_STALE_MS
    }

    /**
     * 取りに行く。重ねない（走っていればその約束を返す）。
     * 🔴 **60秒で見捨てる**（フォロー中の更新と同じ）。取得の fetch に期限は無く、返らないと二度と取れなくなる。
     */
    function refresh({ manual = false } = {}) {
        if (state.stopped) return Promise.resolve()
        if (state.inFlight) return state.inFlight
        const gen = ++state.gen
        if (manual) deps.setLoading(true)
        let timer = null
        const waitMs = Number.isFinite(deps.timeoutMs) ? deps.timeoutMs : loadingSessionTimeoutMs
        const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), waitMs) })
        // 止めた直後にまだ始まっていない取得は始めない（無効化・連携を切った後に通信しない）
        const run = Promise.race([Promise.resolve().then(() => (state.stopped ? { ok: false, reason: 'stopped' } : deps.fetchRanking())), timeout])
            .catch(() => ({ ok: false, reason: 'network' }))
            .then((res) => {
                if (state.stopped || gen !== state.gen) return
                const ok = !!(res && res.ok && Array.isArray(res.user) && Array.isArray(res.official))
                if (ok) {
                    state.lists = { user: res.user, official: res.official }
                    state.fetchedAt = Date.now()
                    state.error = false
                } else {
                    state.error = true
                }
                applyDom()
                render()
                // ⚠️ 取得の間にフォロー中へ戻っていたら呼ばない（見えないランキングのサムネを取り直し、フォロー中の期限まで送ってしまう）
                if (ok && manual && state.main === 'ranking' && typeof deps.afterManualRefresh === 'function') deps.afterManualRefresh()
            })
            .finally(() => {
                clearTimeout(timer)
                if (manual) deps.setLoading(false)
                if (state.inFlight === run) state.inFlight = null
            })
        state.inFlight = run
        // 🔴 取った時点から次の定期を数え直す（フォロー中の resetSidebarSchedule と同じ）。
        //    開いた直後・更新ボタンの直後に、定期がもう一度取っていた（約150KB と並び替えの動きが続けて2回・2026-12-20 のレビュー）。
        if (state.timer !== null) restartTimer()
        return run
    }

    function selectMain(main) {
        if (!MAIN_TABS.includes(main)) return
        if (main === state.main) {
            // 選んでいるランキングをもう一度押した時も、古ければ取る（裏タブで開いて取れていなかった時の逃げ道）
            if (main === 'ranking' && deps.canFetch() && isStale()) refresh()
            return
        }
        state.main = main
        deps.saveMainTab(main)
        applyDom()
        deps.onContainerChange()
        if (main === 'ranking' && deps.canFetch() && isStale()) refresh()
    }

    function selectKind(kind) {
        if (!RANKING_KINDS.includes(kind) || kind === state.kind) return
        state.kind = kind
        deps.saveKind(kind)
        applyDom()
        render()
    }

    /**
     * サイドバーを差し込んだ後に呼ぶ（kick.com は差し込み直すたび）。ボタンを配線し、今の状態を DOM に当て、覚えている一覧を描く。
     * ⚠️ 配線は器ごとに1回（dataset.wired）。差し込み直した新しい器には付け直す。
     */
    function attach() {
        const mt = document.getElementById('mainTabs')
        if (mt && mt.dataset.wired !== '1') {
            mt.dataset.wired = '1'
            mt.addEventListener('click', (event) => {
                const btn = event.target.closest('.main_tab')
                if (!btn) return
                // 🔴 設定を開いていたら閉じる。タブは見出しにあるので設定の間も押せ、閉じないと下線だけ動いて画面は設定のままだった（2026-12-20 のレビュー）
                const holder = document.getElementById('sidebar_container')
                const sbody = holder && holder.querySelector('.sidebar_body')
                if (sbody) sbody.classList.remove('show-settings')
                selectMain(btn.dataset.mainTab)
            })
        }
        const kt = document.getElementById('rankingKindTabs')
        if (kt && kt.dataset.wired !== '1') {
            kt.dataset.wired = '1'
            kt.addEventListener('click', (event) => {
                const btn = event.target.closest('.service_tab')
                if (btn) selectKind(btn.dataset.rankingKind)
            })
        }
        applyDom()
        if (state.lists) render()
    }

    function restartTimer() {
        if (state.timer !== null) clearInterval(state.timer)
        state.timer = null
        if (state.stopped) return
        const ms = deps.intervalMs()
        if (ms === null || !Number.isFinite(ms) || ms <= 0) return // OFF は開いた時と更新ボタンだけ
        // 🔴 **裏タブでは定期に取らない**（見えないものを取り直さない）。⚠️ 開いた時（refreshIfStale）は裏タブでも取ること。
        //    裏タブで開いたページは表に戻った時に起こす処理が無く、取らないと次の定期（既定120秒・OFF なら永久）まで空のままだった（2026-12-20 のレビュー）。
        state.timer = setInterval(() => {
            if (state.main === 'ranking' && deps.canFetch() && !(typeof document !== 'undefined' && document.hidden)) refresh()
        }, ms)
    }

    return {
        attach,
        /** 保存されていた状態を当てる（知らない値は既定のまま）。保存はしない。 */
        setState({ main, kind } = {}) {
            if (MAIN_TABS.includes(main)) state.main = main
            if (RANKING_KINDS.includes(kind)) state.kind = kind
            applyDom()
        },
        isActive: () => state.main === 'ranking' && !state.stopped,
        container: () => document.getElementById(RANKING_CONTAINER_ID),
        /** サムネの更新に渡す番組（id はカードの id＝r＋番号）。見せている種類だけ。 */
        thumbInfos() {
            const list = (state.lists && state.lists[state.kind]) || []
            return list.map((info) => ({ ...info, id: rankingCardIdOf(info) }))
        },
        refresh,
        /** 更新ボタン。更新ボタンの表示も回す。 */
        manualRefresh: () => refresh({ manual: true }),
        /** サイドバーを開いた時など。ランキングを開いていて古ければ取り直す。 */
        refreshIfStale() {
            if (state.main === 'ranking' && deps.canFetch() && isStale()) return refresh()
            return Promise.resolve()
        },
        restartTimer,
        /**
         * 後始末の後に再開する（ニコ生ページで、pagehide の後もページが生き続けた時。サムネとリストのループと同じく、開いた時に張り直す）。
         * ⚠️ 拡張が生きているかは呼ぶ側が確かめること。
         */
        resume() {
            if (!state.stopped) return
            state.stopped = false
            restartTimer()
        },
        /** 後始末（拡張の無効化・連携を切った時）。resume まで何もしない。 */
        stop() {
            state.stopped = true
            state.gen++
            if (state.timer !== null) clearInterval(state.timer)
            state.timer = null
        },
    }
}
