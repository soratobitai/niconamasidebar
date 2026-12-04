import { mapNotifyboxRowToInfo } from './api.js'
import { isLiveScreenshotUrl } from './followPageSource.js'
import { upsertProgramInfos, getProgramInfos, patchProgramThumbnail } from './storage.js'
import { newProgramFastPollMs } from '../config/constants.js'

/**
 * 【新しく始まった番組を早く出す】ニコ生ページと kick.com の**両方がこれを使う**（doc/09 項目AD・AT・AZ・DF）。
 *
 * notifybox は user番組の新着検知がフォローAPIより **20〜101秒** 速い（2026-07-29 実測）。
 * そこで両方を**和集合**にし、notifybox にしか居ない番組（＝フォローAPIがまだ拾えていない新着）も
 * すぐカードにする。部品は3つで、**3つ揃って初めて「早く・絵つきで」出る**:
 *
 *   1. `mergeProgramSources`       … 和集合を作る（新着は notifybox の行から最小レコードを作る）
 *   2. `seedNewProgramsToStorage`  … 新着の最小レコードを storage に蒔く（3 の前提）
 *   3. `chaseLiveThumbIfYoung`     … 若くてライブサムネが空の番組だけ、詳細APIでライブサムネを取る
 *
 * 🔴 **各ページに写さないこと。** 2026-09-23 まではニコ生ページ（UpdateManager）にしか無く、
 *    kick.com では新着がフォローAPIの拾うまで出なかった（項目DF）。ページごとに違うのは
 *    「詳細APIの聞き方」だけなので、3 はそれを引数で受け取る。
 */

/**
 * 2つの取得元を和集合にする。
 *
 * 優先順位は「フォローAPI の実データ ＞ storage の前回値 ＞ notifybox の最小情報」。
 * notifybox にしか無い番組＝フォローAPIがまだ拾えていない**新着**なので、
 * 詳細が来るまでの間だけ最小レコードのカードを出す（フォローAPIが拾えば本来の姿になる）。
 *
 * ⚠️ storage を読むのは notifybox が取れた周期だけ（`getStored` は必要な時にだけ呼ぶ）。
 *
 * @param {false|Array<any>} notifyList notifybox の notifybox_content（失敗時・権限なし false）
 * @param {null|Array<object>} fetched  フォローAPI の programInfo 配列（失敗時 null）
 * @param {() => Array<object>} getStored storage の programInfo 配列を返す
 * @returns {Array<object>} 表示対象の programInfo 配列
 */
export function mergeProgramSources(notifyList, fetched, getStored) {
    const byId = new Map()
    if (Array.isArray(fetched)) {
        for (const p of fetched) if (p && p.id) byId.set(String(p.id), p)
    }
    if (!Array.isArray(notifyList)) return Array.from(byId.values())

    // フォローAPIが失敗した周期でも、storage の前回値で詳細を補って描画を保つ
    const stored = getStored()
    const storedById = new Map(Array.isArray(stored) ? stored.map((x) => [x.id, x]) : [])
    const now = Date.now()

    // 🔴 **前回の一覧を土台にした周期は、土台の「仮のレコード」より storage の本物を使う**（2026-12-03 のレビュー）。
    //    フォローAPIだけ落ちた周期は、両ページとも前回の一覧を fetched として渡す（doc/09 項目DF）。そこには
    //    notifybox から作った仮のレコード（来場者0・開始時刻は推定）が混じる。その間に**別のタブ**がフォローAPIで
    //    同じ番組の本物を storage に書いていても、仮のほうが勝ち、種蒔き（seedNewProgramsToStorage）が本物を
    //    仮で上書きしていた。来場者の履歴に0が入るので、次に本物が書かれた時に推定同接が跳ねる。
    //    ⚠️ 置き換えるのは仮のレコードだけ。フォローAPIで今取ったレコードは storage より新しいので触らない。
    for (const [id, p] of byId) {
        if (!p || p._source !== 'notifybox') continue
        const cached = storedById.get(id)
        if (cached && cached._source !== 'notifybox') byId.set(id, cached)
    }

    notifyList.forEach((row, i) => {
        if (!row || row.id == null) return
        const id = 'lv' + String(row.id).replace(/^lv/, '')
        if (byId.has(id)) return                     // フォローAPI側にあるならそちらが正
        const cached = storedById.get(id)
        if (cached) { byId.set(id, cached); return } // 前回値があれば使う（古くても出す）

        // どこにも詳細が無い＝たった今始まった番組。
        // notifybox は放送開始が新しい順に返すので、その並びを保ったまま
        // 「今この瞬間に始まった」扱いにして新着順の先頭へ置く。
        //
        // ⚠️ **notifybox の行を id と title だけに削らないこと。** 配信者名(community_name)と
        // アイコン(thumbnail_url)と種別(provider_type)も入っている。ここで捨てると、
        // フォローAPIが同じ番組を拾うまでの 20〜101秒＋1周期のあいだ、新着カードが
        // 「配信者名不明・アイコンなし・ローディング画像」で立つ（doc/09 項目AT）。
        const info = mapNotifyboxRowToInfo(row, new Date(now - i).toISOString())
        if (info) byId.set(id, info)
    })
    return Array.from(byId.values())
}

/**
 * notifybox が先に見つけた新番組の最小レコードを storage にも載せる。
 *
 * 【なぜ必要か】ライブサムネの追撃 `chaseLiveThumbIfYoung` は **storage のレコードを
 * 見て動く**。notifybox 由来の番組は storage に居ないので追撃が始まらず、フォローAPIが
 * その番組を返すまで（実測 **20〜101秒**）サムネを取りに行けなかった。
 * ここで種を蒔いておけば、サムネの周期（20秒）が来た時点で詳細APIを叩ける＝
 * フォローAPIを待たずにライブサムネが出る（doc/09 項目AZ）。
 * 次の周期からは `mergeProgramSources` が storage の前回値として拾うので、
 * 開始時刻（並び順）も周期ごとに揺れない。
 *
 * ⚠️ 蒔くのは `_source==='notifybox'`（＝フォローAPIにも storage にも無い正真正銘の新着）だけ。
 *    フォローAPI由来のレコードを上書きしないこと。`mergeProgramSources` の優先順位がそれを保証している。
 * ⚠️ この最小レコードは 来場者0・コメント0 なので、**盛り上がりの計算で「前回値」に使わない**
 *    （0からの差分を急増と誤認する）。`nextMomentum` が `_source` を見て弾いている。
 * @param {Array<object>} programs `mergeProgramSources` の結果
 */
export function seedNewProgramsToStorage(programs) {
    const seeds = programs.filter((p) => p && p._source === 'notifybox')
    if (!seeds.length) return
    // 🔴 **書く直前に storage を読み直し、本物（仮でないレコード）が入っている番組は蒔かない**（2026-12-03 のレビュー）。
    //    和集合を作ってから蒔くまでの間に、両ページとも終了確認（詳細API）を待つ。その間に**別のタブ**がフォローAPIで
    //    本物を書くと、仮のレコード（来場者0）で上書きして推定同接が跳ねる。和集合の時の確かめ（mergeProgramSources）だけでは
    //    この間をすり抜けた。読み直しから書き込みまでは await を挟まないこと。
    const current = new Map((getProgramInfos() || []).map((x) => [x && x.id, x]))
    const toSeed = seeds.filter((p) => {
        const c = current.get(p.id)
        return !c || c._source === 'notifybox'
    })
    if (toSeed.length) upsertProgramInfos(toSeed)
}

/**
 * 追撃が要る番組か（user・非会員・ライブサムネ空・開始から newProgramFastPollMs 以内）。
 * **判定はここ1箇所。** `chaseLiveThumbIfYoung` も、呼ぶ前に候補を絞る側（kick.com のサムネ周期）も使う。
 * ⚠️ 絞り込みを呼ぶ側で書き直さないこと。条件がずれると、追撃が要る番組を取りこぼす。
 * @param {object|undefined} info storage の programInfo
 * @param {number} [now]
 * @returns {boolean}
 */
export function needsLiveThumbChase(info, now = Date.now()) {
    if (!info || info.providerType !== 'user' || info.isMemberOnly) return false
    const hasLive = info.liveScreenshotThumbnailUrls && info.liveScreenshotThumbnailUrls.middle
    if (hasLive || info.thumbnailUrl) return false // 既にライブサムネあり＝追撃不要
    // beginAt ゲート：開始から newProgramFastPollMs 以内の若い番組だけ追撃（古い/不明は追わない）
    const beginAt = info.onAirTime && info.onAirTime.beginAt
    const startMs = beginAt ? Date.parse(beginAt) : NaN
    return Number.isFinite(startMs) && (now - startMs) < newProgramFastPollMs
}

/**
 * 「user・非会員・ライブサムネ空」かつ beginAt が「若い」番組だけ、詳細APIでライブスクショを
 * 1回追撃し、取れたら storage を更新する（doc/09 項目AZ）。
 * 若さ(newProgramFastPollMs)を過ぎた空番組＝ほぼ固定画像運用とみなし追撃しない
 * （以降はリスト更新の補完に委譲）。旧「8回打ち切り」の代替。
 *
 * @param {string} id 番組ID（数値文字列・lvなし）
 * @param {(liveId: string) => Promise<any|undefined>} fetchDetail 詳細APIの `data` を返す（取れなければ undefined）。
 *   ニコ生ページは `fetchProgramInfo`、kick.com は SW 経由（`nico:programInfo`）を渡す
 * @returns {Promise<boolean>} storage のサムネを書き換えたら true
 */
export async function chaseLiveThumbIfYoung(id, fetchDetail) {
    const infos = getProgramInfos()
    if (!Array.isArray(infos)) return false
    const info = infos.find((i) => i && i.id === `lv${id}`)
    if (!needsLiveThumbChase(info)) return false
    try {
        const detail = await fetchDetail(id)
        if (!detail) return false
        const ss = detail.liveScreenshotThumbnailUrls
        const cand = (ss && (ss.middle || ss.large || ss.small)) || ''
        if (isLiveScreenshotUrl(cand)) {
            // await を跨いだ stale スナップショットの全置換だと、その間にスクレイプが入れた最新の
            // 視聴者数等を巻き戻す(lost update)。サムネ欄だけを最新レコードに再read→マージする。
            return patchProgramThumbnail(id, { liveScreenshotThumbnailUrls: { middle: cand }, large1280x720ThumbnailUrl: cand, thumbnailUrl: cand })
        }
    } catch (_e) { /* 個別失敗は次サイクルで再挑戦（若いうちは） */ }
    return false
}

/**
 * 若い番組のライブサムネの追撃を受け持つ。**両ページがこれを使う**（2026-12-04・利用者「ニコ生も取りに行きましょう」）。
 * 描いた直後の新しいカード（chaseNew）と、サムネのループの1枚ごと（needed・chaseOne）の両方がこの1つを使い、
 * **同じ番組を同時に2回聞かない**（追撃中の印は番組ごと）。
 *
 * 🔴 ニコ生ページは 1.21.4 まで、描いた直後に追撃しなかった。新しいカードの追撃はサムネのループの番を待ち、
 *    読み込み直後・手動更新中は1周期（20秒）後だった（その間は配信者アイコンのまま）。kick.com は描いた直後に追撃していた（項目DF）。
 * 🔴 **全体を1本のフラグで止めないこと**（2026-10-23 のレビューで直した）。ループの追撃が走っている間に
 *    新しいカードの追撃が来ると、まるごと捨てられて20秒待たされていた。止めるのは同じ番組だけ。
 * @param {(id: string) => Promise<object|undefined>} fetchDetail 詳細APIの聞き方（ニコ生ページは直接・kick.com は SW 経由）
 */
export function createLiveThumbChaser(fetchDetail) {
    const chasing = new Set()

    /** 1番組ぶんの追撃が要るか（追撃中でなく、部品の判定が要ると言う）。⚠️ 全番組の Map は作らない（1枚ごとに呼ばれる）。 */
    function needed(id, stored, now = Date.now()) {
        if (chasing.has(id)) return false
        const list = Array.isArray(stored) ? stored : []
        return needsLiveThumbChase(list.find((p) => p && p.id === `lv${id}`), now)
    }

    /** 1番組ぶん（サムネのループ用）。取れたら true。 */
    async function chaseOne(id, stored) {
        if (!needed(id, stored)) return false
        chasing.add(id)
        try {
            return !!(await chaseLiveThumbIfYoung(id, fetchDetail))
        } catch (e) {
            return false
        } finally {
            chasing.delete(id)
        }
    }

    /**
     * 描いた直後の新しいカード。候補は部品の判定で先に1回だけ絞る（番組ごとに storage を読み直さない）。
     * 取れた番組の id の Set を onPatched へ渡す（その場で絵を差し替える）。
     * @returns {Promise<void>}
     */
    function chaseNew(ids, stored, onPatched) {
        const byId = new Map((Array.isArray(stored) ? stored : []).map((p) => [p && p.id, p]))
        const now = Date.now()
        const targets = ids.filter((id) => !chasing.has(id) && needsLiveThumbChase(byId.get(`lv${id}`), now))
        if (!targets.length) return Promise.resolve()
        for (const id of targets) chasing.add(id)
        return Promise.all(targets.map((id) => chaseLiveThumbIfYoung(id, fetchDetail).then((ok) => (ok ? id : null), () => null)))
            .then((done) => {
                const patched = new Set(done.filter(Boolean))
                if (patched.size) onPatched(patched)
            })
            .catch(() => { /* 追撃の失敗で本体を止めない */ })
            .finally(() => { for (const id of targets) chasing.delete(id) })
    }

    return { needed, chaseOne, chaseNew }
}
