/**
 * 【ニコ生公式のランキング（放送中）を読む】**両ページ共通**（2026-12-20・doc/09 項目DM）。
 *
 * 🔴 **一覧だけを返す API は無い。** `https://live.nicovideo.jp/ranking` の HTML に
 *    `<script id="embedded-data" data-props="…">` として埋め込まれている（サーバー描画）。
 *    ページのスクリプトも、切り替えのたびにページごと読み直している（2026-12-20 実測）。
 *    中身は `ranking.userPrograms`（素人・50件）と `ranking.officialAndChannelPrograms`（公式・チャンネル・34件）で、
 *    **並びがそのまま順位**。ログインは要らない（ログインしていれば、その人のミュートとセンシティブの設定も入る）。
 *
 * 🔴 **番組の変換はフォローAPIと同じ関数を通す**（`mapApiProgramToInfo`）。ランキングの1件は項目名が少し違うだけで
 *    中身は同じなので、フォローAPIの形に直してから渡す。サムネの決まり（ライブスクショだけを定期更新の対象にする等）を
 *    ここに写さないこと（写すと片方だけ直る）。
 *
 * センシティブな番組（利用者が表示を許可していない時）とミュートした配信者の番組は、**サイトと同じく絵を隠す**
 * （カードは出す。サイトも消さずに覆っている）。`masked` に理由を入れ、ライブサムネの定期更新の対象からも外す。
 *
 * ページごとに違うのは取り方だけ: ニコ生ページは同じサイトなのでそのまま（`fetchRankingViaPage`）、
 * kick.com は SW 経由（kickPage.js の `fetchRankingViaSw`・`nico:ranking`）。読み方はここの `parseRankingHtml` 1つ。
 */
import { mapApiProgramToInfo } from './followPageSource.js'
import { rankingPageUrl } from '../config/constants.js'

/** ランキングの種類（サイトのタブと同じ2つ）。保存値もこの名前。先頭が既定。 */
export const RANKING_KINDS = ['user', 'official']

const NAMED_ENTITIES = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" }

/** HTML の属性値の文字参照を戻す（実測で出るのは &quot; &amp; &#x27; だけだが、数値参照は全部戻す）。 */
function decodeAttribute(text) {
    return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body) => {
        const key = body.toLowerCase()
        if (key[0] === '#') {
            const code = key[1] === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10)
            return Number.isFinite(code) ? String.fromCodePoint(code) : whole
        }
        return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : whole
    })
}

/**
 * 素人の番組か。**配信者として出すもの（とミュートの鍵）の分かれ目**で、サイトと同じ決まり。
 * ⚠️ 公式・チャンネルの番組にも supplier があるが、中身は運営会社（実測「株式会社ドワンゴ」）。サイトはチャンネル（socialGroup）を出す。
 */
function isCommunityProgram(v) {
    return v.providerType === 'community'
}

/** ランキングの1件（`value`）を、フォローAPIの番組と同じ形に直す。 */
function toFollowApiShape(v) {
    const supplier = isCommunityProgram(v) ? v.supplier : null
    return {
        id: v.nicoliveProgramId,
        title: v.title,
        providerType: v.providerType,
        listingThumbnail: v.listingThumbnail || '',
        // 🔴 **flipped も渡すこと**（2026-12-20 のレビュー）。配信者が固定画像を設定している番組は listingThumbnail が固定画像で、
        //    ライブスクショはこちらに入る（実測: ユーザー番組50件中9件・10位以内に2件）。渡さないと配信者アイコンのまま、定期更新の対象にも入らない。
        flippedListingThumbnail: v.flippedListingThumbnail || '',
        // 素人は supplier、公式・チャンネルは socialGroup（フォローAPIの programProvider / socialGroup と同じ役）。
        // 公式・チャンネルの supplier（運営会社）は渡さない（渡すと配信者名が運営会社になる）。
        programProvider: supplier
            ? { id: supplier.programProviderId, name: supplier.name, icon: (supplier.icons && supplier.icons.uri150x150) || '' }
            : undefined,
        socialGroup: v.socialGroup,
        statistics: v.statistics,
        // ⚠️ ランキングの beginTime は**秒**（フォローAPIの beginAt はミリ秒）
        beginAt: Number.isFinite(v.beginTime) ? v.beginTime * 1000 : null,
        isFollowerOnly: !!v.isFollowerOnly,
        liveCycle: v.status,
        watchPageUrl: v.watchPageUrl,
    }
}

/**
 * ランキングの1件を programInfo へ。順位・隠す理由・出どころを足す。
 * @param {{type?: string, value?: object}} item
 * @param {number} rank 1始まり（サイトの並びの位置）
 * @param {{allowSensitive: boolean, muted: Set<string>}} ctx
 * @returns {object|null}
 */
export function mapRankingProgram(item, rank, { allowSensitive, muted }) {
    const v = item && item.value
    if (!v || !v.nicoliveProgramId) return null
    const info = mapApiProgramToInfo(toFollowApiShape(v))
    if (!info) return null
    // ミュートの照合はサイトと同じ鍵（素人は programProviderId・公式とチャンネルは socialGroup.id）
    const providerKey = isCommunityProgram(v)
        ? String((v.supplier && v.supplier.programProviderId) || '')
        : String((v.socialGroup && v.socialGroup.id) || '')
    let masked = ''
    if (v.isSensitive && !allowSensitive) masked = 'sensitive'
    else if (providerKey && muted.has(providerKey)) masked = 'muted'
    if (masked) {
        // 絵を隠す。ライブサムネの定期更新の対象からも外す（URL を持たせない）。
        info.liveScreenshotThumbnailUrls = undefined
        info.large1280x720ThumbnailUrl = undefined
        info.thumbnailUrl = ''
        // ミュートした配信者はアイコンも出さない（繋ぎの絵にアイコンが使われるため）
        if (masked === 'muted') info.contentOwner = { ...info.contentOwner, icon: '' }
    }
    info.rank = rank
    info.masked = masked
    info._source = 'ranking'
    return info
}

/**
 * ランキングのページの HTML から、2つの一覧を取り出す。
 * @param {string} html
 * @returns {{ok: true, user: object[], official: object[]} | {ok: false, reason: string}}
 */
export function parseRankingHtml(html) {
    if (typeof html !== 'string' || !html) return { ok: false, reason: 'parse' }
    const m = /\bid="embedded-data"[^>]*?\bdata-props="([^"]*)"/.exec(html)
    if (!m) return { ok: false, reason: 'parse' }
    let props
    try {
        props = JSON.parse(decodeAttribute(m[1]))
    } catch (e) {
        return { ok: false, reason: 'parse' }
    }
    const r = props && props.ranking
    // 🔴 **形が違う応答を「0件」にしないこと**（フォローAPIと同じ考え方）。メンテナンスのページなどで一覧が無ければ失敗。
    if (!r || !Array.isArray(r.userPrograms) || !Array.isArray(r.officialAndChannelPrograms)) return { ok: false, reason: 'parse' }
    const ctx = {
        allowSensitive: !!(props.user && props.user.allowSensitiveContents),
        muted: new Set(((props.userMute && Array.isArray(props.userMute.targets)) ? props.userMute.targets : []).map(String)),
    }
    const mapList = (list) => {
        const out = []
        list.forEach((item, i) => {
            try {
                const info = mapRankingProgram(item, i + 1, ctx)
                if (info) out.push(info)
            } catch (e) { /* 1件の不正データで一覧全体を落とさない */ }
        })
        return out
    }
    return { ok: true, user: mapList(r.userPrograms), official: mapList(r.officialAndChannelPrograms) }
}

/**
 * ニコ生ページから取る（同じサイトなので許可は要らない）。ログインしていればその人の設定が入るよう cookie を載せる。
 * @param {typeof fetch} [fetchImpl] 検査用に差し替える
 */
export async function fetchRankingViaPage(fetchImpl = fetch) {
    let res
    try {
        res = await fetchImpl(rankingPageUrl, { credentials: 'include', cache: 'no-store' })
    } catch (e) {
        return { ok: false, reason: 'network' }
    }
    if (!res || !res.ok) return { ok: false, reason: 'http', status: res ? res.status : 0 }
    let html
    try {
        html = await res.text()
    } catch (e) {
        return { ok: false, reason: 'network' }
    }
    return parseRankingHtml(html)
}
