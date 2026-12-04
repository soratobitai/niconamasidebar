/**
 * kick.com の URL が「チャンネルページ」かを決める。**判定はここ1つ**（2026-12-02）。
 *
 * 🔴 以前は2か所に別々の一覧があった:
 *    自動移動の `watchTargetIdOf`（render/sidebar.js）と、よく見る順の記録の `currentOwnerKeyOnKickPage`（services/watchHistory.js）。
 *    記録の側には dashboard・settings・leaderboards・events・drops などが無く、それらを**チャンネルとして数えていた。**
 *    kick.com は SPA なので、そこから元のチャンネルへ戻ると**同じチャンネルをもう1回数えていた**（「Kick の回数が正確でない」の一因）。
 *    逆に自動移動の側の一覧には、実際はチャンネルページになる名前（messages・about・clips など）が入っていた。
 *
 * 【一覧の根拠】2026-12-02 に1階層のパスを実際に開いて確かめた（ログインしていない状態）。
 *   - サイトのページ（チャンネルではない）: 下の一覧。ログインが要るページ（following・dashboard・settings・drops・
 *     transactions・subscriptions・wallet）は、ログインしていないとトップへ戻されるか「Channel Not Found」になる。
 *   - **チャンネルページになる**（ログインしていない時）: about・video・videos・clips・transparency・notifications・signup・brand・
 *     download・terms-and-conditions・careers・creators・store・shop（その名前のチャンネルがある）。
 *     ⚠️ 公開API（/api/v2/channels/<名前>）では区別できない。上の名前は API も 200 を返す。**ページを開いて確かめること。**
 *   - ⚠️ **messages は一覧に残す**（2026-12-02 のレビュー）。ログインしていない時はチャンネルページだったが、ログインしている時は
 *     メッセージの画面の可能性があり、確かめられていない。1.21.4 の自動移動の一覧にも入っていた。
 *     間違えた時の害は、一覧に入れると「messages という名前のチャンネルを数えない」、入れないと「メッセージの画面を数え、戻るたびに数え直す」。
 *
 * ⚠️ 一覧に無いサイトのページが増えた時の害は「そのページをチャンネルとして数える＋戻った時に数え直す」。
 *    一覧に入れたチャンネルの害は「そのチャンネルを数えない・自動移動しない」。増えたら実際に開いて足す。
 */
export const KICK_SITE_PATHS = new Set([
    'browse', 'following', 'categories', 'category', 'search', 'subscriptions', 'messages',
    'dashboard', 'settings', 'drops', 'transactions', 'wallet', 'login',
    'leaderboards', 'events', 'help', 'kick-plus', 'partner', 'news-and-press',
    'community-guidelines', 'privacy-policy', 'terms-of-service', 'dmca-policy', 'cookie-policy', 'copyright-policy',
])

/**
 * kick.com の URL が**どのチャンネルの中か**（小文字）。チャンネルページと、そのチャンネルの動画・概要・クリップのページ。
 * チャンネルの外（一覧・設定・トップなど）は `''`。`/xqc/videos` → `'xqc'`。
 * 自動移動の監視の張り直しに使う（同じチャンネルの中を動く間は張り直さず、外へ出たら張り直す・2026-12-02）。
 * ⚠️ 1階層目だけで決める。`/video/<id>`（VOD）は 'video' になるが、チャンネルページそのものではないので監視は聞かない＝外へ出たのと同じ扱いになる。
 * @param {URL|string} url 絶対URL
 * @returns {string}
 */
export function kickChannelContextOf(url) {
    let u
    try { u = url instanceof URL ? url : new URL(String(url)) } catch (_e) { return '' }
    if (!/(^|\.)kick\.com$/i.test(u.hostname)) return ''
    const m = u.pathname.match(/^\/([A-Za-z0-9_-]+)(?:\/|$)/)
    if (!m) return ''
    const first = m[1].toLowerCase()
    return KICK_SITE_PATHS.has(first) ? '' : first
}

/**
 * kick.com のチャンネルページなら slug（小文字）を返す。それ以外は `''`。
 * チャンネルページは `kick.com/<slug>` の1階層だけ（`/<slug>/videos` や `/video/<id>` はチャンネルページではない）。
 * @param {URL|string} url 絶対URL
 * @returns {string}
 */
export function kickChannelSlugOf(url) {
    let u
    try { u = url instanceof URL ? url : new URL(String(url)) } catch (_e) { return '' }
    if (!/(^|\.)kick\.com$/i.test(u.hostname)) return ''
    const m = u.pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/)
    if (!m) return ''
    const slug = m[1].toLowerCase()
    return KICK_SITE_PATHS.has(slug) ? '' : slug
}
