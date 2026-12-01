/**
 * 【追加の許可の案内】サイドバーの上部（設定アイコンの下）に「アップデートで新しい許可が必要になりました」を出す
 * （doc/09 項目DE・DH）。**ニコ生ページと kick.com の両方に出す。**
 *
 * 【なぜ要るか】Kick 連携の権限は optional なので、後から origin を足しても**既に連携を有効に
 * している利用者には付かない。** Chrome は ON にし直すまで聞かないし、
 * `chrome.permissions.request()` は拡張のページでのボタン操作からしか呼べない
 * （コンテンツスクリプトからも SW からも呼べない）。よって「案内 → 設定ページのボタン」の2手になる。
 *
 * ⚠️ **ここは案内だけ。許可は設定ページ（static/options.js の「追加の許可」）で取る。**
 * 🔴 **両ページに出すこと**（2026-12-01・項目DH）。以前は kick.com だけに出しており、
 *    ニコ生ページで使う web.kick.com（Kick の動くサムネの中継・項目DG）を足した 1.21.2 で、
 *    **ニコ生ページを主に使う人に案内が一切届かなかった**（利用者報告「動く設定なのに動かない・案内が出ない」）。
 *    足した origin の用途は2通り: live2・papi・api.cas は kick.com 上、web.kick.com はニコ生ページ上。
 *    どちらのページでも、Kick 連携を使っている人なら目に入る所に出す。
 * 🔴 **配線は `setupPermNotice` 1つ。** 各ページに写さないこと（kick.com 側にだけ書いて片方が抜けた）。
 *
 * 🔴 **保存キーを `optionKeys` に入れないこと。** 設定ではなく一度きりのUI状態。入れると `getOptions` が毎回書き戻す。
 */
import { setPermNoticeVisible } from '../render/sidebar.js'

/** ×で閉じた時に、その時足りなかった origin を覚えるキー。 */
export const PERM_NOTICE_KEY = 'permNoticeDismissedOrigins'

/**
 * 案内を出してよいか。
 *
 * 🔴 **×で閉じた origin では二度と出さない。** ただし**後でまた origin を足したら出す**
 *    （閉じた時に無かった origin が足りなくなった＝新しい話なので）。
 * ⚠️ **判断できない時は出さない。** SW が答えない・storage が読めない時に出すと、
 *    閉じたはずの案内が復活する。壊れ方は「出ない」側へ倒す。
 *
 * @param {{missing: string[]|null, dismissed: string[]|null}} state
 * @returns {boolean}
 */
export function shouldShowPermNotice(state) {
    if (!state || !Array.isArray(state.missing) || !Array.isArray(state.dismissed)) return false
    return state.missing.some((origin) => !state.dismissed.includes(origin))
}

/**
 * まだ許可されていない origin を SW に聞く（`chrome.permissions` はコンテンツスクリプトから呼べない）。
 * ⚠️ Kick 連携が無効なら SW は空を返す（連携を使っていない人に「足りない」とは言わない）。
 * @returns {Promise<string[]|null>} 答えが得られなければ null（＝出さない側へ倒す）
 */
export function readMissingPermissions() {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage({ type: 'kick:extraPermissions' }, (res) => {
                if (chrome.runtime.lastError || !res || res.ok !== true || !Array.isArray(res.missing)) {
                    resolve(null)
                    return
                }
                resolve(res.missing.filter((o) => typeof o === 'string'))
            })
        } catch (e) {
            resolve(null) // 拡張が無効化済み
        }
    })
}

/**
 * ×で閉じた origin を読む。**キーが無ければ空**（＝まだ閉じていない）。
 * @returns {Promise<string[]|null>} 読めなければ null（＝出さない側へ倒す）
 */
export function readPermNoticeDismissed() {
    return new Promise((resolve) => {
        try {
            chrome.storage.local.get(PERM_NOTICE_KEY, (res) => {
                if (chrome.runtime.lastError) { resolve(null); return }
                const v = res && res[PERM_NOTICE_KEY]
                resolve(Array.isArray(v) ? v.filter((o) => typeof o === 'string') : [])
            })
        } catch (e) {
            resolve(null)
        }
    })
}

/**
 * ×で閉じたことを保存する。**前に閉じた分に足す**（上書きすると、前に閉じた origin の案内が復活する）。
 * @param {string[]} missing 閉じた時点で足りなかった origin
 * @returns {Promise<void>}
 */
export async function savePermNoticeDismissed(missing) {
    const before = (await readPermNoticeDismissed()) || []
    const merged = Array.from(new Set([...before, ...(Array.isArray(missing) ? missing : [])]))
    return new Promise((resolve) => {
        try {
            chrome.storage.local.set({ [PERM_NOTICE_KEY]: merged }, () => {
                // lastError を読んでおかないと未処理エラーとして残る。保存できなくても画面は閉じる。
                void chrome.runtime.lastError
                resolve()
            })
        } catch (e) {
            resolve()
        }
    })
}

// ---- 吹き出しの配線（両ページ共通・項目DH） ----

// 最後に読んだ「まだ許可されていない origin」。×で閉じる時に、この一覧を「閉じた」として覚える。
let lastMissingPermissions = []
// 読み直しの世代。最後に始まった1回だけが画面に反映できる。
let permNoticeGen = 0
// runtime / storage へのリスナーは1度だけ（サイドバーを差し込み直しても積み上げない）。
let globalWired = false

/**
 * 案内を出すかどうかを決めて反映する。**判断はここ1箇所。**
 * ⚠️ 非同期で2つ読む（足りない origin／閉じた origin）。どちらも「分からない時は出さない」に倒す。
 */
export async function reflectPermNotice() {
    const gen = ++permNoticeGen
    const [missing, dismissed] = await Promise.all([readMissingPermissions(), readPermNoticeDismissed()])
    // 🔴 **後から始まった読み直し、または×が先に済んでいたら反映しない**（2026-10-23 のレビューで直した）。
    //    先に始まった読み直しが×の後に終わると、閉じる前の「閉じた一覧」で案内を出し直していた。
    if (gen !== permNoticeGen) return
    if (Array.isArray(missing)) lastMissingPermissions = missing
    setPermNoticeVisible(shouldShowPermNotice({ missing, dismissed }))
}

/**
 * ×で閉じる。**その時足りなかった origin では二度と出さない。**
 * 🔴 画面を先に閉じてから保存する。保存に失敗しても押した手応えは返す。
 */
export function dismissPermNotice() {
    permNoticeGen++ // 走っている読み直しの結果で出し直さない（保存が済めば storage の変化で読み直す）
    setPermNoticeVisible(false)
    savePermNoticeDismissed(lastMissingPermissions)
}

/**
 * 吹き出しのボタンを配線し、今の状態を反映する。**サイドバーを差し込んだ直後に毎回呼ぶ**（両ページ）。
 *
 * - ［×］… その時足りなかった origin では二度と出さない
 * - ［確認する］… 設定ページを開くだけ（許可はそこでしか取れない）。
 *   ⚠️ 押しただけでは閉じない。許可されれば権限の変化（kick:stateChanged）で消える。
 *   押しただけで閉じると、許可しないまま戻った人に二度と出なくなる。
 * - 権限が変わった（SW の kick:stateChanged）・別のタブで閉じた（storage の変化）時に読み直す
 *
 * ⚠️ ボタンは要素ごとに1回だけ配線する（`data-wired`）。kick.com はサイドバーを差し込み直すので、
 *    新しい器には改めて配線される。runtime / storage のリスナーはページで1回だけ。
 */
export function setupPermNotice() {
    const close = document.getElementById('perm_notice_close')
    if (close && !close.dataset.wired) {
        close.dataset.wired = '1'
        close.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); dismissPermNotice() })
    }
    const open = document.getElementById('perm_notice_open')
    if (open && !open.dataset.wired) {
        open.dataset.wired = '1'
        open.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            try {
                chrome.runtime.sendMessage({ type: 'kick:openOptions' }, () => { void chrome.runtime.lastError })
            } catch (err) { /* 拡張が無効化されている */ }
        })
    }
    if (!globalWired) {
        globalWired = true
        try {
            // 設定ページで許可が通った（または連携が切られた）ら読み直す。
            chrome.runtime.onMessage.addListener((msg) => {
                if (msg && msg.type === 'kick:stateChanged') reflectPermNotice()
            })
            // 別のタブで閉じたら、こちらも読み直す。
            chrome.storage.onChanged.addListener((changes) => {
                if (changes && changes[PERM_NOTICE_KEY]) reflectPermNotice()
            })
        } catch (e) { /* 拡張が無効化されている */ }
    }
    // 🔴 **差し込み直すたびに反映する。** 新しい器は hidden で生まれるので、読み直さないと案内が黙って消える。
    reflectPermNotice()
}
