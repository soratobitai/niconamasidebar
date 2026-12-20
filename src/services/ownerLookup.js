/**
 * 配信者の名前とアイコンを、配信者の ID からニコ生に問い合わせる（視聴履歴の一覧の画面・doc/09 項目DN）。
 * 2026-12-20 利用者「名前やアイコンを取得する…」→「自動にしてください」。
 *
 * 取り先はニコ生の「配信者の過去の配信」の API（ログイン不要・1人1回・最新の1件だけ）。2026-12-20 に実物で確かめた形:
 *   素人番組   providerType=user    … programsList[0].programProvider.name と .icons.uri150x150（programProviderId.value が ID と一致）
 *   チャンネル providerType=channel … programsList[0].socialGroup.name と .thumbnail（socialGroupId が ID と一致）
 *   ⚠️ チャンネルの programProvider.name は運営会社（「株式会社ドワンゴ」）。使わない
 *   配信が1件も無い配信者は programsList が空（名前は取れない）
 *
 * 🔴 **許可を足さずに呼べる**（2026-12-20 に本物の Chrome で確かめた）。サイトは他所からの呼び出しを許す印を返さないが、
 *    拡張はもともとニコ生の視聴ページに入る権限を持っており、拡張のページからの呼び出しが通る。
 *    ニコニコのユーザー情報の API（nvapi）は許可が無いと呼べない＝使わない。
 * 🔴 **cookie は送らない**（credentials: 'omit'）。誰が問い合わせたかを結び付けさせない。送るのは配信者の ID だけ（点数などは送らない）。
 * Kick は扱わない（名前はチャンネル名＝ID のまま。アイコンは kick.com のサイドバーに出た時に埋まる）。
 */
import { userBroadcastHistoryAPI } from '../config/constants.js'

/**
 * 履歴のキーから、問い合わせ先の種類と ID。問い合わせられないキー（Kick・それ以外の形）は null。
 * @param {string} key `nico:<数字>`（素人）/ `nico:ch<数字>`（チャンネル）
 * @returns {{providerId: string, providerType: 'user'|'channel'}|null}
 */
export function lookupTargetOf(key) {
    const m = /^nico:(ch\d+|\d+)$/.exec(String(key || ''))
    if (!m) return null
    return { providerId: m[1], providerType: m[1].startsWith('ch') ? 'channel' : 'user' }
}

/** 問い合わせの URL。 */
export function lookupUrlOf(target) {
    const q = new URLSearchParams({
        providerId: target.providerId,
        providerType: target.providerType,
        isIncludeNonPublic: 'false',
        offset: '0',
        limit: '1',
        withTotalCount: 'false',
    })
    return `${userBroadcastHistoryAPI}?${q.toString()}`
}

const httpsOrEmpty = (v) => (typeof v === 'string' && /^https:\/\//.test(v) ? v : '')

/** 1件の問い合わせの時間切れ（返らない応答で「取得しています…」のまま止まらないように）。 */
export const OWNER_LOOKUP_TIMEOUT_MS = 10000

/**
 * 応答から名前とアイコンを読む。
 * 🔴 **「配信が無い」と「形が思っていたのと違う」を分ける**（2026-12-20 のレビュー）。形の変化（項目名の変更・meta.status が 200 でない・
 *    ID が一致しない・名前もアイコンも無い）を「配信が無い」にすると、全員に「取れなかった」の印が付き、30日問い合わせなくなる。
 *    想定外の形を「0件」と読まない決まりは rankingSource.js と同じ。
 * @returns {{kind: 'ok', name: string, icon: string} | {kind: 'none'} | {kind: 'shape'}}
 */
export function readOwnerFromBroadcastHistory(json, target) {
    if (!target || !json || !json.meta || json.meta.status !== 200 || !json.data || !Array.isArray(json.data.programsList)) return { kind: 'shape' }
    const p = json.data.programsList[0]
    if (!p) return { kind: 'none' } // 配信が1件も無い
    let name = ''
    let icon = ''
    if (target.providerType === 'user') {
        const pp = p.programProvider || {}
        const id = pp.programProviderId && pp.programProviderId.value
        if (String(id || '') !== target.providerId) return { kind: 'shape' } // 別人の名前を付けない
        const icons = pp.icons || {}
        name = typeof pp.name === 'string' ? pp.name.trim() : ''
        icon = httpsOrEmpty(icons.uri150x150) || httpsOrEmpty(icons.uri50x50)
    } else {
        const sg = p.socialGroup || {}
        if (String(sg.socialGroupId || '') !== target.providerId) return { kind: 'shape' }
        name = typeof sg.name === 'string' ? sg.name.trim() : ''
        icon = httpsOrEmpty(sg.thumbnail)
    }
    return name || icon ? { kind: 'ok', name, icon } : { kind: 'shape' }
}

/**
 * 1人ぶん問い合わせる。
 * @returns {Promise<{ok: true, name: string, icon: string} | {ok: false, reason: 'unsupported'|'none'|'shape'|'http'|'network'}>}
 *   none = 配信が1件も無い（次に問い合わせるのは間を空ける）／shape・http・network = その時だけの失敗か、形の変化（印を付けない＝次に開いた時にまた問い合わせる）
 */
export async function lookupOwner(key, fetchImpl = fetch, timeoutMs = OWNER_LOOKUP_TIMEOUT_MS) {
    const target = lookupTargetOf(key)
    if (!target) return { ok: false, reason: 'unsupported' }
    const ctl = typeof AbortController === 'function' ? new AbortController() : null
    let timer = null
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => { if (ctl) ctl.abort(); resolve('timeout') }, timeoutMs)
    })
    try {
        const res = await Promise.race([
            fetchImpl(lookupUrlOf(target), { credentials: 'omit', cache: 'no-store', signal: ctl ? ctl.signal : undefined }),
            timeout,
        ])
        if (res === 'timeout') return { ok: false, reason: 'network' }
        if (!res || !res.ok) return { ok: false, reason: 'http' }
        let json = null
        try { json = await res.json() } catch (_e) { return { ok: false, reason: 'shape' } }
        const r = readOwnerFromBroadcastHistory(json, target)
        if (r.kind === 'ok') return { ok: true, name: r.name, icon: r.icon }
        return { ok: false, reason: r.kind }
    } catch (_e) {
        return { ok: false, reason: 'network' }
    } finally {
        clearTimeout(timer)
    }
}
