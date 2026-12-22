/**
 * kick.com 用のサイドバー（2本目のエントリ）。
 *
 * 🔴 **これは `main.js` とは別のバンドル。** ビルドが単一 IIFE のため、Rollup は複数エントリを
 *    iife 形式で出せない。`vite.kickpage.config.js` で2本目のビルドとして `dist/kickpage.js` を作る。
 *
 * 🔴 **静的な content_scripts で宣言していない。** そうすると kick.com が必須のホスト権限になり、
 *    既存ユーザーの拡張が更新時に無効化される。SW が `chrome.scripting.registerContentScripts` で
 *    動的に登録する（連携ONで登録・OFFで解除）。
 *
 * 【main.js と何が違うか】
 * ニコ生固有の機能は持たない: notifybox・フォロー中ページのスクレイプ。
 * **自動移動は 2026-08-07 から動く**（終了の見張り方だけ違う。doc/09 項目BU）。
 * カードの描画・並び替え・サムネのクロスフェードは main.js と同じモジュールを共有している。
 *
 * 【レイアウト】
 * ニコ生では視聴ページの DOM を組み替えて場所を空けているが、Kick の DOM 構造には依存しない。
 * 画面**左**に固定配置し、開いている間だけ `<body>` にインラインで `margin-left` と
 * `width: calc(100vw - 幅)` を当てて内容を寄せる（`applyShift`）。
 * それだけでは Kick のビューポート単位のレイアウトが 100vw を主張し続けるので、
 * kickPage.css の読み替えルールと**両方で1組**。
 */

import './styles/main.css'
import './styles/kickPage.css'
import { watchTargetIdOf, buildSidebarShell, startElapsedTicker, makeProgramElement, applyRankAttributes, applyProgramInfoToCard, syncServiceTabs, setKickNotice, setNicoNotice, NICO_NOTICE_NONE, NICO_NOTICE_AUTH, NICO_NOTICE_UNREACHABLE, setupServiceTabHandlers, updateThumbnailsFromStorage, setAnimThumbnailFeed, setThumbnailImageProxy, flipReorder, reapplyRankAttributes, releaseThumbnailBlobs, cardIdOf, setReloadButtonLoading, shouldOpenSidebarAtStart, autoUpdateIntervalMs } from './render/sidebar.js'
import { setAnimatedThumbnailEnabled, teardownAnimatedThumbnails, ingestAnimatedThumbnailFrame, isAnimatedThumbnailEnabled } from './render/animatedThumbnail.js'
import { sortPrograms } from './utils/sorting.js'
import { orderComparator, orderByBeginAtDesc } from './utils/programOrder.js'
import { fetchKickPrograms, isKickSessionLost, kickPageImageProxy, kickProgramsForCycle } from './services/kickSource.js'
import { nudgeFixedOverlays, clearAllNudges } from './services/fixedOverlayNudge.js'
import { applyGridColumnFix, clearAllGridFixes, CARD_GRID_SELECTOR, sameElements } from './services/gridColumnFix.js'
import { mapApiProgramToInfo, fillMissingDetails } from './services/followPageSource.js'
import { applyLiveStatistics } from './services/liveStatistics.js'
import { EndedProgramFilter } from './services/endedPrograms.js'
import { mergeProgramSources, seedNewProgramsToStorage, createLiveThumbChaser } from './services/newPrograms.js'
import { parseRankingHtml } from './services/rankingSource.js'
import { createRankingTab } from './ui/rankingTab.js'
import { interpretProgramInfoResponse } from './services/api.js'
import { setupPermNotice } from './ui/permNotice.js'
import { getOptions as getOptionsFromStorage, upsertProgramInfos, getProgramInfos, setSidebarWidth } from './services/storage.js'
import { setupOptionsHandler } from './handlers/optionsHandler.js'
import { AppState } from './core/AppState.js'
import { AutoNextManager } from './managers/AutoNextManager.js'
import { observeKickProgramEnd } from './services/kickStatus.js'
import { consumeAutoNextHopMark, takeEndedByAutoNext } from './services/status.js'
import { loadWatchHistory, recordWatch, currentOwnerKeyOnKickPage, startWatchHistorySync, isPageReload, startDwellPoints, stopDwellPoints, pauseDwellPoints, resumeDwellPoints } from './services/watchHistory.js'
import { initThumbLoopState, installThumbLoop } from './services/thumbLoop.js'
import { checkExtensionAlive, onExtensionInvalidated } from './utils/extensionAlive.js'
import { setProgramContainerWidth, setCardSize } from './ui/layout.js'
import { clampSidebarWidth, maxSidebarWidth, draggedWidthToKeep } from './ui/sidebarWidth.js'
import { attachLineDrag } from './ui/lineDrag.js'
import { kickChannelSlugOf, kickChannelContextOf } from './utils/kickChannel.js'
import { applySidebarPlacement, isOverlayPlacement, SIDEBAR_PLACEMENT_DEFAULT } from './ui/placement.js'
import { applyShowViewerCount } from './ui/viewerCount.js'
import { applyShowElapsedTime } from './ui/elapsedTime.js'
import { kickContentGap, updateThumbnailInterval, reorderFlipDurationMs, minLoadingDurationMs, loadingSessionTimeoutMs, kickEndCheckIntervalMs, kickRaidGraceMs, defaultCardSize, defaultShowViewerCount, defaultShowElapsedTime, endedByAutoNextValidMs } from './config/constants.js'

const SIDEBAR_ROOT_ID = 'niconamasidebar-kick-root'

// ⚠️ **main.js の defaultOptions と揃えること。**サイドバーの中身は両ページで同一仕様にする、
//    というのが利用者の要求（2026-08-04）。ここだけ欠けると設定画面のラジオが無選択になる。
//    自動移動（autoNextProgram）は 2026-08-07 から kick.com でも動く（doc/09 項目BU）。
const defaultOptions = {
    programsSort: 'newest',
    autoOpen: '3',
    updateProgramsInterval: '120',
    sidebarWidth: 360,
    isOpenSidebar: false,
    sidebarTheme: 'light',
    autoNextProgram: 'off',
    animatedThumbnail: 'off',
    kickDisplayMode: 'mixed',
    kickActiveTab: 'nicolive', // 'mixed'（統合）| 'nicolive' | 'kick'
    sidebarMainTab: 'follow',  // サイドバーの見出しのタブ（'follow' | 'ranking'・doc/09 項目DM）
    rankingKind: 'user',       // ランキングの種類（'user' | 'official'）
    // 🔴 **既定値を直書きしないこと**（main.js と同じ理由）。constants.js の default* が唯一の定義。
    cardSize: defaultCardSize,
    sidebarPlacement: SIDEBAR_PLACEMENT_DEFAULT,
    showViewerCount: defaultShowViewerCount,
    showElapsedTime: defaultShowElapsedTime,
}

let options = { ...defaultOptions }
let updateTimer = null
let reconcileTimer = null
let isOpen = false
// 直近に取得した Kick の番組。サムネ更新ループへ渡すために持つ（storage には入れていない）。
let lastKickPrograms = []
// 直近に取得したニコ生の番組。取得に失敗した周期で「0件」に落とさず据え置くために持つ。
let lastNicoPrograms = []
// 更新中か。定期・ボタン・開閉・設定変更の4経路から呼ばれるので多重実行を防ぐ。
let isRefreshing = false
// 更新の世代。🔴 **60秒で固まった更新を見捨てる**ため（ニコ生ページの LoadingManager と同じ・doc/09 項目DJ-11）。
// 見捨てた更新が後から戻ってきても、世代が古ければ描画もスピナーの消灯もしない（ニコ生ページの項目AP と同じ考え方）。
let refreshGen = 0
// document へ張るリスナーはサイドバーを差し込み直しても残るので、1度だけにする。
let escKeyWired = false
// ポインタのボタンが押されている間 true。**小窓を掴んで動かしている最中に押さない**ため
// （doc/09 項目BY-2）。掴んでいる最中に押すと、小窓がカーソルから 360px 離れて飛ぶ。
let pointerActive = false
let pointerWatchWired = false

// 列数を当て直した時の目印。**変わった時だけ走らせる**ための覚え書き。
// 🔴 毎周期やらないこと。CSS 規則の走査が入るので、定期処理に置く種類ではない。
let lastGridKey = ''
// 🔴 **幅だけを見張っていては足りない**（2026-08-08・利用者が実機で発見）。
//    Kick は SPA なので、別のページから来るとカードの器が React に作り直されて**別物**になる。
//    幅は変わらないので走らず、カードが小さいままだった（サイドバー幅を動かすと直る＝これが証拠）。
//    器そのものが入れ替わったかも見る。一覧は1ページに複数あるので全部（実測: 1回 1〜1.5ms・500ms に1回）。
let lastGridEls = [] // 今のページのカードの器（全部・項目DO）
// 掴んでいる間の表示の幅。掴んでいない時は null（currentWidth は設定の幅を画面に収めて返す）。
// 🔴 **掴んでいる間に設定の幅（options.sidebarWidth）を書き換えないこと**（2026-12-02 の4回目のレビュー）。
//    以前は動かすたびに書き換えていて、クリックの手ぶれだけで狭い窓の表示幅が設定として残った。
//    また、掴んでいる最中に他タブから届いた幅で表示が飛んだ（設定の幅は覚えるが、表示はこちらを優先する）。
let dragWidth = null
// 一度でも差し込んだか。差し込み直しでは「自動で開く」の規則を使わず、今の開閉のままにする。
let sidebarInserted = false
// 差し込んだサイドバー。kick.com に消された後も、中のカードが抱えるサムネの blob を手放すために覚えておく（releaseCardBlobsIn）。
let sidebarRootEl = null

/**
 * サイドバーのカード（フォロー中・ランキング）が抱えるサムネの blob を手放す。
 * 🔴 kick.com はページの作り替えでサイドバーごと消すことがあり、消えたカードの blob は誰も解放しない
 *    ＝ページに居る間ずっと残る（2026-12-20 のレビュー・ランキングの分だけ増えた・doc/09 項目DM）。
 */
function releaseCardBlobsIn(root) {
    if (!root) return
    for (const card of root.querySelectorAll('.program_container')) releaseThumbnailBlobs(card)
}
// 最後に列数を合わせた時の表示幅。画面の大きさで表示幅が変わった時だけ列数を合わせ直す（定期の突き合わせ）。
let lastShownWidth = 0
// 境界線を掴んでいる最中か。掴んだまま画面外で離された等の取りこぼしを
// 定期の突き合わせが拾えるようにするために持つ。
let isDraggingLine = false
// サイドバーが有効か。連携を切る（teardown）まで true。
// ⚠️ **`isOpen` と混同しないこと。**閉じていてもハンドルのぶんはページを寄せ続ける。
let isActive = false
// 自動移動。ニコ生ページと同じ Manager を使う（モーダル・カウントダウン・移動先選びを共有）。
// ⚠️ 終了の見張り方だけが違う。ニコ生は DOM、Kick は公開APIに聞く（kickStatus.js）。
let appState = null
let autoNextManager = null
// このページが「自動移動で飛んできた先」か。飛んできたのでなければ、
// **開いた時点で配信していなくても勝手に移動しない**（自分で開いたチャンネルを奪わない）。
let arrivedByAutoNext = false
// 自動移動の監視を張った時のチャンネル（null = まだ一度も張っていない）。
// 🔴 **SPA で別のチャンネルへ移ったら張り直す**（doc/09 項目DJ-4）。定期の突き合わせが見比べる。
let autoNextSlug = null
// 自動移動で飛んできた先のチャンネル。**SPA で離れたら空にする**（飛んできたのはそのチャンネルだけ）。
let autoNextArrivalSlug = ''
// おすすめ順: 直近で数えたチャンネル。Kick は SPA なのでページ読み込みが起きず、
// 起動時の1回だけでは**別のチャンネルへ移っても数えられない**。突き合わせで拾う。
// ⚠️ 二重に数えない仕組みは watchHistory 側（タブ単位）。ここは呼びすぎを避けるだけ。
let lastCountedOwnerKey = ''

// 寄せが打ち消されていないか確かめる間隔。短くしても目に見えて良くならず、
// 長いと打ち消された状態が見えてしまう。
const RECONCILE_MS = 500

/**
 * 拡張が無効化された後もこのスクリプトは動き続ける。呼ぶ前に必ず確かめる。
 * 🔴 **死んでいたら、その場で後始末（stopOnInvalidated）を1回だけ走らせる**（ニコ生ページと同じ部品・doc/09 項目DJ-10）。
 *    以前は見つけた場所のタイマーを止めるだけで、自動移動の監視が Kick の公開APIを叩き続けていた。
 */
function extensionAlive() {
    return checkExtensionAlive()
}

function runtimeUrl(path) {
    try {
        return extensionAlive() ? chrome.runtime.getURL(path) : ''
    } catch (e) {
        return ''
    }
}

/**
 * サイドバーを差し込む。既にあれば何もしない。
 *
 * ⚠️ Kick は Next.js の SPA。ページ遷移で React が body 配下を作り替えることがあるため、
 *    差し込み先は html 直下の**専用ルート**にして、消えたら作り直す（下の startReconciler）。
 */
function insertSidebar() {
    if (document.getElementById(SIDEBAR_ROOT_ID)) return
    releaseCardBlobsIn(sidebarRootEl) // 消された前のサイドバーの分

    const { sidebarHtml, sidebarLine, optionHtml } = buildSidebarShell({
        reloadImageURL: runtimeUrl('images/reload.png'),
        optionsImageURL: runtimeUrl('images/options.png'),
    })

    const root = document.createElement('div')
    root.id = SIDEBAR_ROOT_ID
    root.innerHTML = sidebarLine + sidebarHtml
    // 🔴 **`<body>` ではなく `<html>` 直下に置く。**
    //    ページを寄せるのに body へ `margin-left` と `width` を当てるため（applyShift）、
    //    body の中に居るとサイドバー自身もその内側に押し込まれて一緒に寄ってしまう。
    //    html 直下なら影響を受けない。
    // ⚠️ この root 自体が開閉で動く箱。中身とラインはこの中に貼り付いている（kickPage.css）。
    document.documentElement.appendChild(root)
    sidebarRootEl = root
    // 🔴 **applyWidth / setOpen より前に立てること。**これが false だと reservedWidth() が 0 を返し、
    //    ページが一切寄らない（＝ハンドルがコンテンツに被ったままになる）。
    isActive = true

    const optionContainer = root.querySelector('#optionContainer')
    if (optionContainer) optionContainer.innerHTML = optionHtml

    // ⚠️ クラス名は `nicosidebar-light`（ダークが既定、ライトの時だけ付ける）。
    //    付ける先は **body ではなくこのルート**。body の外に居るので body のクラスは効かない。
    applyTheme(options.sidebarTheme)

    applyWidth(options.sidebarWidth)
    // 「自動で開く」の解釈はニコ生ページと共有する。以前はここが `isOpenSidebar` 直読みで、
    // **設定を「ON（常に開く）」にしても効かなかった**（記憶と同じ動きになっていた）。
    // 🔴 **差し込み直しは今の開閉のまま**（2026-12-02 の3回目のレビュー）。「自動で開く」の規則は起動時だけのもの。
    //    以前は差し込み直すたびに起動時の規則で開閉し、利用者が開いたサイドバーが閉じる（またはその逆）ことがあった。
    // ランキングのタブ（doc/09 項目DM）。**最初の差し込みでは開く前に**保存してあったタブを当てる
    // （後だと、ランキングを開いていた人が開いた時に取りに行かない）。差し込み直しは部品が覚えている状態のまま。
    if (!sidebarInserted) rankingTab.setState({ main: options.sidebarMainTab, kind: options.rankingKind })
    setOpen(sidebarInserted ? isOpen : shouldOpenSidebarAtStart(options), { save: false })
    sidebarInserted = true
    wireControls(root)
    // 追加の許可の案内（doc/09 項目DE・DH）。**配線も判断も ui/permNotice.js の1つ**（ニコ生ページと同じ）。
    // 🔴 差し込み直すたびに呼ぶ。新しい器は hidden で生まれるので、読み直さないと案内が黙って消える。
    setupPermNotice()
    // 🔴 差し込み直した時に更新が走っていたら、新しいボタンも更新中の見た目にする（2026-12-02 の4回目のレビュー）。
    //    しないと、押せるのに何も起きないボタンになる（更新中は手動更新が素通りする）。
    if (isRefreshing) setReloadButtonLoading(true)
    // 🔴 ランキングのタブも差し込み直すたびに呼ぶ（doc/09 項目DM）。新しい器のタブを配線し直し、今の状態と覚えている一覧を当てる。
    rankingTab.attach()
}

/**
 * storage の番組に、直近に取った Kick の番組を足す（Kick は storage に入れていない）。
 * 🔴 サムネや順位へ渡す時は必ずこれを通す。足し忘れると Kick のサムネが更新されず、動くサムネのコマも貯まらない。
 */
function withKickPrograms(stored) {
    return lastKickPrograms.length ? stored.concat(lastKickPrograms) : stored
}

/** いま適用されているサイドバー幅（px）。列数計算と body を寄せる量の両方がこれを使う。 */
function currentWidth() {
    // 掴んでいる間は手の位置の幅（設定の幅はまだ変えない・離した時に決める）
    if (dragWidth !== null) return dragWidth
    // 表示する幅＝設定の幅を今の画面に収めたもの（両ページ共通の上下限・doc/09 項目DJ-8）。以前は上限が無く、
    // ニコ生ページで極端に広げた幅が届くとページ本体の幅が 0 以下になって中身が潰れた。
    // 画面の大きさが変わっても、定期の突き合わせ（applyHostStyles）が毎回ここから計算し直す。
    return clampSidebarWidth(Number(options.sidebarWidth) || defaultOptions.sidebarWidth, window.innerWidth, kickContentGap)
}

/** テーマ。ダークが既定で、ライトの時だけクラスを付ける（ニコ生側と同じ規約）。 */
function applyTheme(theme) {
    const root = document.getElementById(SIDEBAR_ROOT_ID)
    if (root) root.classList.toggle('nicosidebar-light', theme === 'light')
}

function applyWidth(width) {
    // 🔴 **設定の幅は縮めずに覚える。** 上下限は表示する時（currentWidth）に掛ける（2026-12-02・利用者報告）。
    //    以前はここで「その時の画面幅で収めた値」を設定として覚えており、画面幅が一時的に小さいと狭いまま残った。
    options.sidebarWidth = Number(width) || defaultOptions.sidebarWidth
    applyHostStyles()
}

/**
 * ページ本体の左に確保する幅（px）。**開いていても閉じていても空ける。**
 *
 * 🔴 **閉じている時も 0 ではない。** 閉じるとサイドバーは画面外へ出るが、開閉ハンドルは
 *    残る（ラインが `[0, 5]`、その中の開閉ボタンが `[0, 20]`）。0 にすると
 *    **閉じた状態でハンドルが Kick のコンテンツに被る**（2026-08-07 に利用者が指摘）。
 * ⚠️ 空ける量は**ラインの 5px ではなくボタンの 20px** を基準にした `kickContentGap`。
 */
function reservedWidth() {
    if (!isActive) return 0
    // 🔴 **重ねる時は 0。** ここを 0 にするだけで、body の寄せ・ビューポート単位の読み替え・
    //    固定要素の押し出し・カードの列数の決め直しが**すべて止まる**（どれも 0 で降りる作り）。
    //    置き方ごとに分岐を増やさない。
    if (isOverlayPlacement(options.sidebarPlacement)) return 0
    return (isOpen ? currentWidth() : 0) + kickContentGap
}

/**
 * `<html>` に当てている印（class と CSS 変数）と、ページ本体の寄せをまとめて当て直す。
 *
 * 🔴 **確保した幅は `--nns-kick-reserved` 1本で CSS へ渡すこと。**
 *    以前は CSS 側が `calc(100vw - var(--nns-kick-width) - var(--nns-kick-gap))` と
 *    **同じ計算をもう一度やっていた**。開閉で式が変わる（閉じている時はサイドバー幅を足さない）
 *    ようになった時点で、2箇所を手で揃える約束は必ず破れる。
 *    **JS が実際に body へ当てた数値をそのまま渡し、CSS は引くだけにする。**
 */
function applyHostStyles() {
    const root = document.documentElement
    // ⚠️ Kick 側のテーマ切り替えで html の class が丸ごと書き換わることがある。
    //    定期の突き合わせがここを呼び直すので、毎回 toggle でよい。
    root.classList.toggle('nns-kick-active', isActive)
    setHostVar('--nns-kick-width', currentWidth() + 'px')
    setHostVar('--nns-kick-reserved', reservedWidth() + 'px')
    applyShift()
}

/** 同じ値なら書かない。定期の突き合わせから毎回呼ばれるので、無駄な再計算を避ける。 */
function setHostVar(name, value) {
    const style = document.documentElement.style
    if (style.getPropertyValue(name) !== value) style.setProperty(name, value)
}

/**
 * ページ本体を右へ寄せる。**インラインスタイルで当てる。**
 *
 * 🔴 **`transform` で寄せる方式は捨てた（2026-08-04）。**
 *    「transform を掛けた要素は子孫の `position: fixed` の包含ブロックになる」ことを
 *    当てにしていたが、実機の計測で **body に transform が効いているのに子孫が x=0 に居る**
 *    という結果になり、当てが外れた。そもそも Kick のレイアウト要素は fixed ではなく
 *    static / relative だった（fixed は不可視の計測用 iframe だけ）ので、
 *    transform で固定要素を動かす必要自体が無かった。
 *
 * 🔴 **これだけでは足りない。** Kick は `w-xvw`（ビューポート幅）などの単位でレイアウトを
 *    組んでおり、body を細くしても中身は 100vw を主張し続ける。
 *    残り幅への読み替えは kickPage.css の `!important` ルールが担当する。**両方で1組。**
 *
 * ⚠️ **寄せる量は `reservedWidth()` が唯一の定義**（開いていても閉じていても空ける）。
 *    空いた帯はページ自身の背景が見える（body の背景がキャンバスへ伝播する）。
 * ⚠️ 寄せを外すのは**連携を切った時（`isActive === false`）だけ**。閉じただけでは外さない。
 */
function applyShift() {
    const body = document.body
    if (!body) return

    const w = reservedWidth()
    // 🔴 **寄せ幅が 0（＝重ねる設定）なら、指定ごと外すこと。**
    //    `margin-left: 0px` と `width: calc(100vw - 0px)` を当てても見た目は同じに見えるが、
    //    body に元から付いていた幅の指定を上書きしてしまう。**何も書かないのが正しい。**
    const want = isActive && w > 0
        ? { marginLeft: `${w}px`, width: `calc(100vw - ${w}px)`, minWidth: '0px' }
        : { marginLeft: '', width: '', minWidth: '' }

    // 既に同じなら書かない（無駄な再レイアウトを避ける）。
    if (body.style.marginLeft !== want.marginLeft) body.style.marginLeft = want.marginLeft
    if (body.style.width !== want.width) body.style.width = want.width
    if (body.style.minWidth !== want.minWidth) body.style.minWidth = want.minWidth

    // 🔴 **body の `padding-left` を 0 で押さえる**（2026-08-20・doc/09 項目DC・利用者報告）。
    //    Kick のモーダル（レイド・クリップ再生ほか全部）はスクロールを止める時、
    //    `react-remove-scroll-bar` が **body の左端を測って、同じ値を左の余白へ書き戻す。**
    //    向こうは同時に `margin-left: 0` も書くので、向こうだけなら差し引き 0 で位置が保たれる。
    //    ところが**こちらの `margin-left` はインライン**なので、規則である向こうの `margin-left: 0`
    //    に勝って残る。結果、**帯の幅が2つ効いて中身が 2×W まで押し出される。**
    //
    //    実測（doc/09 実測5・帯 674・画面 1920）:
    //      body の枠 left=674・幅 1246 ／ 左の余白 674 → 中身は 1348 から、幅は 572 しか残らない
    //
    //    ⚠️ **`!important` で当てること。** インラインの `!important` は**スタイルシート側の
    //       `!important` よりも強い。** 向こうが後の版で付けても効き続ける。
    //    ⚠️ **常時当てること。** 向こうが書くのはモーダルが開いた瞬間。こちらが 500ms の
    //       突き合わせで後追いすると、**開くたびに一瞬 2×W へ跳ねてから戻る。**
    //    🔴 **触るのは左だけ。** 右と上の余白は本物のスクロールバー補正なので残す。
    //       まとめて消すと、スクロールバーが消えるぶんのガタつきを向こうが直せなくなる。
    //    ⚠️ 寄せていない時（連携off・重ねる設定）は外す。Kick 本来の余白を奪わない。
    //    🔴 **条件は `want` から導くこと。** 別に書くと、寄せの条件を変えた時にここだけ取り残される。
    const shifted = want.marginLeft !== ''
    const pad = body.style.getPropertyValue('padding-left')
    if (shifted) {
        if (pad !== '0px' || body.style.getPropertyPriority('padding-left') !== 'important') {
            body.style.setProperty('padding-left', '0px', 'important')
        }
    } else if (pad !== '') {
        body.style.removeProperty('padding-left')
    }
}

/**
 * Kick 側が body の style / html の class を書き換えて寄せを打ち消したら、当て直す。
 *
 * 🔴 **MutationObserver で書き換えを検知しないこと。**
 *    2026-08-04、`body` の属性変化を監視して `applyShift()` を呼ぶ実装にしたところ、
 *    kick.com を開いた瞬間に**ブラウザごと操作不能になった**。
 *    MutationObserver のコールバックはマイクロタスクで走るため、こちらの書き戻しと
 *    相手の書き換えが噛み合うとフレームを1つも返さないまま延々と往復する。
 *    値が同じ時は書かないガードを入れても、**相手が書き換え続ける限り止まらない。**
 *
 *    そこで「変化に反応する」のをやめ、**一定間隔で現状を突き合わせて直すだけ**にした。
 *    取りこぼしても次の周期で直る。最悪でも `RECONCILE_MS` ぶん遅れるだけで、固まらない。
 */
/**
 * 「今ボタンが押されているか」を見張る。**小窓は掴んで動かせる**（利用者が実機で発見）。
 *
 * ⚠️ 張り先は document・capture 付き。Kick 側が止めても届かせるため。
 *    SPA で差し込み直しても生き残るので**1度だけ**張る。
 * 🔴 離した直後にその場で押し直すこと。次の周期を待たせると、
 *    サイドバーの裏へ置いた小窓が最悪 500ms 見えないままになる。
 */
function watchPointerForNudge() {
    if (pointerWatchWired) return
    pointerWatchWired = true
    const opts = { capture: true, passive: true }
    document.addEventListener('pointerdown', () => { pointerActive = true }, opts)
    const release = () => {
        if (!pointerActive) return
        pointerActive = false
        try { nudgeFixedOverlays(reservedWidth(), { ignoreMoving: true }) } catch (e) { /* 押せなくても本体は止めない */ }

    }
    document.addEventListener('pointerup', release, opts)
    // ⚠️ ウィンドウ外で離すと pointerup が来ない。pointercancel と blur で取りこぼしを拾う
    //    （境界線のドラッグで同じ穴を踏んでいる。doc/09 項目BO）。
    document.addEventListener('pointercancel', release, opts)
    window.addEventListener('blur', release)
}

/**
 * 取得せずに順位だけ計算し直して並べ替える。
 * 「人気順の基準」を動かした時と、**別のタブで視聴回数が増えた時**に使う。
 * ⚠️ Kick は保存領域に入れていないので、直近の取得結果を足す。
 */
function rerankInPlace() {
    if (!isActive) return // 撤収した古い写しは並べ直さない（新しい写しの器を古い Kick の一覧で並べ直していた）
    const c = document.getElementById('liveProgramContainer')
    if (!c) return
    const stored = getProgramInfos() || []
    reapplyRankAttributes(c, withKickPrograms(stored))
    sortPrograms(c, options.programsSort)
}

function startReconciler() {
    stopReconciler()
    if (!extensionAlive()) return // 無効化された後は張らない
    watchPointerForNudge()
    reconcileTimer = setInterval(() => {
        if (!extensionAlive()) return stopReconciler()

        // 掴んでいないのに「ドラッグ中」の印が残っていたら剥がす。
        // pointer capture の取りこぼし（掴んだままハンドルごと差し替えられた等）で
        // ここに落ちる。付いたままだと開閉のアニメが死んだままになる。
        if (!isDraggingLine) document.documentElement.classList.remove('nns-kick-dragging')

        // おすすめ順: SPA でチャンネルを移った時にも数える（ページ読み込みが起きないため）。
        // ⚠️ 自動移動で飛んできた直後は数えない。その判定は起動時に済んでいる。
        // 🔴 ここで `arrivedByAutoNext` を見ないこと。あれは**このページに来た時**の話で、
        //    ずっと true のまま残る。見てしまうと、飛んできた後に**自分で選んだ**チャンネルまで
        //    数えられなくなる。最初のチャンネルは起動時に処理済み（下で印を置いてある）。
        // 🔴 **見続けた加点も今のチャンネルへ付け替える**（doc/09 項目DJ-15）。以前は起動時のチャンネルに付き続けた。
        // 🔴 **チャンネルページ以外（同じチャンネルの動画・概要・クリップ、一覧など）では何もしない。**
        //    そこで印を空にすると、戻ってきた時に同じチャンネルを数え直し、加点の上限まで戻る
        //    （タブを行き来するだけで点が増える。2026-12-02 のレビュー）。
        const ownerKey = currentOwnerKeyOnKickPage()
        if (ownerKey && ownerKey !== lastCountedOwnerKey) {
            lastCountedOwnerKey = ownerKey
            stopDwellPoints()
            recordWatch(ownerKey)
            startDwellPoints(ownerKey)
        } else if (!ownerKey) {
            // 🔴 **チャンネルページを離れている間は、見続けた加点を止める**（2026-12-02 のレビュー）。
            //    ニコ生ページは視聴ページを離れればページごと止まる。止めないと、一覧を見ている間も前のチャンネルが加点される。
            pauseDwellPoints()
        } else {
            // 同じチャンネルに戻った。数え直さず、加点は続きから（1回の視聴の上限は通算）。
            resumeDwellPoints(ownerKey)
        }

        // 🔴 **自動移動の監視は今のチャンネルに張り直す**（doc/09 項目DJ-4）。
        //    SPA で移ると、前のチャンネルで「配信中を見た」状態が残り、自分で開いた配信していない
        //    チャンネルから連れ出していた。起動時にチャンネルページでなかった場合も、ここで初めて張られる。
        // ⚠️ **同じチャンネルの中（動画・概要など）を動く間は張り直さない。** 張り直すと「配信中を見た」状態が消え、
        //    戻ってきた時に目の前で終わっていても動かなくなる。寄っている間は見張りが '' を返して聞かない。
        // 🔴 **チャンネルの外（一覧など）へ出たら張り直す**（2026-12-02 の3回目のレビュー）。張り直さないと、
        //    出ている間に終わったチャンネルを自分で開き直しただけで、前の「配信中を見た」のまま連れ出された。
        //    ニコ生ページは視聴ページを離れればページごと捨てるのと同じ。
        const nowContext = kickChannelContextOf(location.href)
        if (autoNextSlug !== null && nowContext !== autoNextSlug) startKickAutoNext()


        // SPA 対策も兼ねる。Kick は Next.js App Router なので、遷移で body 配下が
        // 作り替えられうる。サイドバーごと消えていたら差し込み直す。
        if (!document.getElementById(SIDEBAR_ROOT_ID)) {
            // 🔴 掴んでいる最中に差し込み直されると、線ごと作り直されて離した知らせが届かないことがある。
            //    掴んでいる状態を畳む（2026-12-02 のレビュー）。残すと幅が掴んだ時の値のまま固まり、開閉のアニメも止まったまま。
            if (isDraggingLine || dragWidth !== null) {
                isDraggingLine = false
                dragWidth = null
                document.documentElement.classList.remove('nns-kick-dragging')
            }
            insertSidebar()
            // 🔴 **差し込み直したら動くサムネを張り直すこと。**
            //    ホバーのリスナーは `#liveProgramContainer` に付いており、SPA で作り直されると
            //    新しいコンテナには付かない。`enabled` フラグは立ったままなので取得だけ走り、
            //    **ホバーしても動かない**状態になる（初回配線で踏んだのと同じ形）。
            setAnimatedThumbnailEnabled(false)
            setAnimatedThumbnailEnabled(options.animatedThumbnail === 'on')
            // 🔴 ページが作り替わった＝カードの器も別物。覚え書きを捨てて測り直させる。
            lastGridKey = ''
            lastGridEls = []
            return
        }

        // 🔴 **開いている時だけ当て直す形にしないこと。** 閉じていてもハンドルのぶんは
        //    ページを寄せているので、打ち消されたまま戻らなくなる。
        applyHostStyles()

        // 画面の大きさで表示する幅が変わった（設定の幅を収め直した）ら、サイドバーの列数も合わせる。
        const shownWidth = currentWidth()
        if (shownWidth !== lastShownWidth) {
            lastShownWidth = shownWidth
            if (document.getElementById('liveProgramContainer')) setProgramContainerWidth(null, shownWidth)
        }

        // カードの列数を、ウィンドウ幅ではなく実際に使える幅で決め直す（doc/09 項目BZ・BZ-2）。
        // ⚠️ 走らせるのは「変わった時」だけ。毎周期やると CSS 規則の走査が走り続ける。
        //    見張るのは3つ: 画面幅・使える幅・**今のページと器そのもの**（SPA 対策）。
        let gridEls = []
        try { gridEls = document.querySelectorAll(CARD_GRID_SELECTOR) } catch (e) { /* 無ければ空 */ }
        const gridKey = window.innerWidth + '|' + reservedWidth() + '|' + location.pathname
        if (gridKey !== lastGridKey || !sameElements(gridEls, lastGridEls)) {
            lastGridKey = gridKey
            lastGridEls = gridEls
            try { applyGridColumnFix(reservedWidth()) } catch (e) { /* 直せなくても本体は止めない */ }
        }

        // 帯に潜り込んだ固定要素（モーダル・番組視聴中の小窓）を測って押す。
        // 🔴 **ここ（定期の突き合わせ）からだけ呼ぶこと。** `applyHostStyles` の中に入れると
        //    境界線のドラッグ中に pointermove のたびに走る。採取は 15 点の当たり判定なので
        //    1回は軽いが、毎フレームやる種類の処理ではない。ドラッグ後は次の周期で揃う。
        try { nudgeFixedOverlays(reservedWidth(), { pointerActive }) } catch (e) { /* 押せなくても本体は止めない */ }

    }, RECONCILE_MS)
}

function stopReconciler() {
    if (reconcileTimer) clearInterval(reconcileTimer)
    reconcileTimer = null
}

/**
 * 開閉。開いている間だけページ側を寄せる。
 *
 * ⚠️ サイドバー側の移動は CSS の仕事。ここでは `is-open` を付けるだけで、
 *    **動くのは root 1枚**（中身とラインはその箱に貼り付いている）。
 *    2つを別々に動かすと、メインスレッドが詰まった時に分離する（kickPage.css の説明を参照）。
 * ⚠️ ページ本体の寄せだけはインラインで当てる。CSS に書くと Kick 側のインライン style に負ける。
 * 🔴 **サムネまで取り直す手動更新は、利用者が開いた時だけ**（manual・既定は save と同じ）。
 *    起動時と SPA での差し込み直し（insertSidebar・save:false）はリストだけ取る。差し込み直しのたびに
 *    全サムネを取り直し、定期取得の位相も後ろへずらしていた（2026-12-02 のレビュー）。カードはその場で作られるので絵は新しい。
 */
function setOpen(open, { save = true, manual = save } = {}) {
    isOpen = !!open
    const root = document.getElementById(SIDEBAR_ROOT_ID)
    if (root) root.classList.toggle('is-open', isOpen)
    // 開閉ボタンの矢印の向きと、境界線のリサイズカーソル。**ニコ生ページと同じクラスを使う**
    // （main.css の `.sidebar_arrow_re` / `.col_resize`）。付け忘れると開いても矢印が
    // 「開く向き」のままで、境界線を掴めることにも気付けない。
    const arrow = root && root.querySelector('#sidebar_arrow')
    if (arrow) arrow.classList.toggle('sidebar_arrow_re', isOpen)
    const line = root && root.querySelector('#sidebar_line')
    if (line) line.classList.toggle('col_resize', isOpen)
    applyHostStyles()
    // 開閉で帯の幅が変わる。次の周期（最悪 500ms）を待たずにここでも押し直す。
    // 待たせると、開いた直後にモーダルが半分隠れたまま一拍置いて動く。
    try { nudgeFixedOverlays(reservedWidth(), { pointerActive }) } catch (e) { /* 押せなくても開閉は続ける */ }

    if (save && extensionAlive()) {
        options.isOpenSidebar = isOpen
        try {
            chrome.storage.local.set({ isOpenSidebar: isOpen })
        } catch (e) { /* 無効化済み */ }
    }
    if (isOpen) {
        if (manual) manualRefresh()
        else refreshPrograms()
        // ランキングを開いていて古ければ取り直す（doc/09 項目DM）
        rankingTab.refreshIfStale()
    }
}

/**
 * 境界線をドラッグしてサイドバーの幅を変える（ニコ生ページの `enableSidebarLine` と同じ操作感）。
 *
 * ニコ生側は `#sidebar` の style を直接いじるが、こちらは幅の出どころが CSS 変数
 * `--nns-kick-width` の1本なので `applyWidth` を呼ぶだけでよい（サイドバー・ハンドルの位置・
 * ページの寄せ幅がまとめて追従する）。
 *
 * ⚠️ 張り先は root の中の `#sidebar_line`。差し込み直しでハンドルごと作り直されるので、
 *    リスナーも一緒に消える＝積み上がらない。
 *
 * 🔴 **掴み方（pointer capture・取れない時の受け方・終わりの3経路）はニコ生ページと共通の部品**（ui/lineDrag.js）。
 *    ここに書き戻さないこと（2026-12-02 のレビュー。写しは片方だけ直る形でずれていく）。
 */
function enableSidebarLineDrag(root) {
    const line = root.querySelector('#sidebar_line')
    if (!line) return

    let startWidth = 0
    let lastRaw = 0
    attachLineDrag(line, {
        canStart: () => isOpen,
        onStart: () => {
            startWidth = currentWidth()
            dragWidth = startWidth
            lastRaw = startWidth
            isDraggingLine = true
            // 🔴 **掴んでいる間はアニメを切ること。** 開閉用の transition（--nns-open-duration）が付いたままだと
            //    幅がひと呼吸遅れて追従し、掴んでいる感触が無くなる。
            document.documentElement.classList.add('nns-kick-dragging')
        },
        onMove: (dx) => {
            // サイドバーは画面左。右へ引くほど広くなる（ニコ生側と同じ式）。
            // ⚠️ 上限を切る。kick.com は本体を `calc(100vw - 幅 - 余白)` で寄せているので、
            //    画面幅を越えるとページ側の幅が 0 以下になって中身が潰れる。
            // 🔴 **表示の幅（dragWidth）だけ動かす。設定の幅はここで書き換えない**（離した時に決める・ニコ生ページと同じ）。
            lastRaw = startWidth + dx
            dragWidth = clampSidebarWidth(lastRaw, window.innerWidth, kickContentGap)
            applyHostStyles()
            const container = document.getElementById('liveProgramContainer')
            if (container) setProgramContainerWidth(null, currentWidth())
        },
        onEnd: (moved) => {
            isDraggingLine = false
            document.documentElement.classList.remove('nns-kick-dragging')
            const endWidth = dragWidth
            dragWidth = null
            // 設定の幅として残すかは共通の1関数で決める（動いていない・元へ戻した・上限に押し当てただけなら残さない）
            const keep = moved ? draggedWidthToKeep({ startWidth, endWidth, rawEnd: lastRaw,
                preferred: Number(options.sidebarWidth) || defaultOptions.sidebarWidth,
                maxWidth: maxSidebarWidth(window.innerWidth, kickContentGap) }) : null
            if (keep !== null) {
                options.sidebarWidth = keep
                // 保存はニコ生ページと同じ経路。どちらで変えても両方に効く。
                if (extensionAlive()) setSidebarWidth(keep)
            }
            // 表示は設定の幅から収め直す（残さなかった時・掴んでいる間に他タブから届いた時も、ここで揃う）
            applyHostStyles()
            const container = document.getElementById('liveProgramContainer')
            if (container) setProgramContainerWidth(null, currentWidth())
        },
    })
}

function wireControls(root) {
    const toggle = root.querySelector('#sidebar_button')
    if (toggle) toggle.addEventListener('click', () => setOpen(!isOpen))

    const reload = root.querySelector('#reload_programs')
    // ランキングを開いている時は、ランキングを取り直す（見えているものを更新する・doc/09 項目DM）
    if (reload) reload.addEventListener('click', () => (rankingTab.isActive() ? rankingTab.manualRefresh() : manualRefresh()))

    enableSidebarLineDrag(root)

    // 設定は番組リストと入れ替え表示（ニコ生側と同じ挙動）
    const optionsBtn = root.querySelector('#setting_options')
    const body = root.querySelector('.sidebar_body')
    if (optionsBtn && body) {
        optionsBtn.addEventListener('click', (e) => {
            e.preventDefault()
            body.classList.toggle('show-settings')
        })
        const close = root.querySelector('#settings_close')
        if (close) close.addEventListener('click', () => body.classList.remove('show-settings'))
        // Esc で設定を閉じて番組リストへ戻る（ニコ生ページと同じ）。
        // ⚠️ 張り先が document なので、SPA でサイドバーを差し込み直しても**生き残る**。
        //    毎回張ると積み上がるので1度だけにし、その時々の .sidebar_body を引き直す。
        if (!escKeyWired) {
            escKeyWired = true
            document.addEventListener('keydown', (e) => {
                if (e.key !== 'Escape') return
                const b = document.querySelector(`#${SIDEBAR_ROOT_ID} .sidebar_body`)
                if (b && b.classList.contains('show-settings')) b.classList.remove('show-settings')
            })
        }
    }

    // 設定パネルの中身はニコ生ページと同一。保存も同じ経路（chrome.storage）なので
    // どちらで変えても両方に効く。
    setupOptionsHandler(
        options,
        (c) => sortPrograms(c, options.programsSort),
        () => { refreshPrograms() },
    )
    setupServiceTabHandlers((count) => {
        const el = document.getElementById('program_count')
        if (el) el.textContent = String(count)
    }, (tab) => {
        options.kickActiveTab = tab
        try { chrome.storage.local.set({ kickActiveTab: tab }) } catch (e) { /* 無効化済み */ }
    })
}

/**
 * ニコ生のフォロー中番組を SW 経由で取得する。
 *
 * 🔴 **kick.com からは直接叩けない。** クロスオリジンで、ニコ生は任意のオリジンに
 *    CORS を許可していない。SW ならホスト権限（optional）でログインcookieごと叩ける。
 *    写像は `mapApiProgramToInfo` を共有しているので、ニコ生側と同じ形になる。
 */
/**
 * 自動移動でニコ生から飛んできた時に、離れた（＝終了した）番組をリストから外す。
 *
 * 🔴 **ニコ生ページ側と対**（あちらは `UpdateManager._isEndedByAutoNext`）。片方だけだと
 *    ニコ生 → kick.com の移動でだけカードが残る（doc/09 項目BN の型）。
 * ⚠️ **期限を切ってあること。** この印は終了確認の「鳴る罠」（消した番組が notifybox に戻ってきたら
 *    印を落とす）の対象外なので、万一取り違えても自分で戻れるようにする。
 */
let endedByAutoNextId = ''
let endedByAutoNextUntil = 0

function dropEndedByAutoNext(programs) {
    if (!endedByAutoNextId || Date.now() > endedByAutoNextUntil) return programs
    return programs.filter((p) => !(p && String(p.id) === endedByAutoNextId))
}

/** 自動移動で離れた番組か（期限内のみ）。終了確認に「聞くまでもない番組」として渡す。 */
function isEndedByAutoNext(id) {
    return !!endedByAutoNextId && Date.now() <= endedByAutoNextUntil && String(id) === endedByAutoNextId
}

/**
 * notifybox を SW 経由で取る（doc/09 項目DE）。終了確認の「疑い」を立てる材料。
 *
 * 🔴 **失敗・権限なしは false**（ニコ生ページの `fetchLivePrograms` と同じ約束）。
 *    `[]` は「放送中0件」という答えなので混ぜないこと。混ぜると全番組が疑いになる。
 */
async function fetchNotifyboxViaSw() {
    try {
        const res = await chrome.runtime.sendMessage({ type: 'nico:notifybox' })
        return res && res.ok === true && Array.isArray(res.rows) ? res.rows : false
    } catch (e) {
        return false // 拡張が無効化された・SW が答えない
    }
}

/**
 * 詳細APIを SW 経由で1件聞く（doc/09 項目DE）。終了の「確認」に使う。
 *
 * 🔴 **応答の読み方は `interpretProgramInfoResponse`（ニコ生ページと同じ関数）。** 自前で読まないこと。
 * ⚠️ 答えが得られない時は `metaStatus: 0`（＝消さない）。
 * @param {string} liveId lv を外した数字
 */
async function fetchProgramInfoViaSw(liveId) {
    try {
        const res = await chrome.runtime.sendMessage({ type: 'nico:programInfo', id: String(liveId) })
        if (!res || res.ok !== true) return { data: undefined, metaStatus: 0 }
        return interpretProgramInfoResponse(res.json)
    } catch (e) {
        return { data: undefined, metaStatus: 0 }
    }
}

/** 詳細APIの `data` だけを返す（ライブサムネの追撃用）。取れなければ undefined。 */
async function fetchProgramDetailViaSw(liveId) {
    return (await fetchProgramInfoViaSw(liveId)).data
}

// 若い番組のライブサムネの追撃。**ニコ生ページと同じ部品**（services/newPrograms.js の createLiveThumbChaser・2026-12-04）。
// 描いた直後の新しいカード（chaseNewNicoThumbs）とサムネのループ（thumbHost）の両方がこの1つを使い、同じ番組を重ねて聞かない。
const nicoThumbChaser = createLiveThumbChaser(fetchProgramDetailViaSw)

/**
 * 描いた直後の新しいニコ生のカードのライブサムネを取りに行く（doc/09 項目AZ・DF）。取れた番組はその場で絵を差し替える。
 * @param {string[]} ids カードの id（lv を外した数字）
 * @param {Array<object>} stored storage の programInfo（呼ぶ側が既に読んだもの）
 */
function chaseNewNicoThumbs(ids, stored) {
    nicoThumbChaser.chaseNew(ids, stored, (patched) => {
        // ⚠️ **裏タブでも描くこと**（2026-12-03 のレビュー）。描画は requestAnimationFrame で進むので、裏では表に戻るまで溜まるが、
        //    溜まるのは「若い番組の追撃が取れた回」だけで、表に戻った最初のフレームで描かれる。裏で描かないと、
        //    kick.com には表に戻った時に起こす処理が無く、共通のループも裏では1周期（20秒）寝ているので、最大20秒アイコンのまま。
        const latest = getProgramInfos() || []
        updateThumbnailsFromStorage(withKickPrograms(latest), { onlyIds: patched })
    })
}

// 終了した番組を外す判断。**ニコ生ページ（UpdateManager）と同じ部品**（doc/09 項目BF-2・DE）。
// 🔴 **ここに判断を書かないこと。** 以前は kick.com にだけ無く、終わった番組がフォローAPIの
//    手放すまで（実測 40〜240秒）残っていた。違うのは詳細APIの聞き方（SW 経由）だけ。
const nicoEndedFilter = new EndedProgramFilter({ fetchStatus: fetchProgramInfoViaSw })

/**
 * live2 の来場者数を SW 経由で取る（kick.com からは CORS で直接叩けないため）。
 * @param {string[]} ids
 * @returns {Promise<Map<string, {watchCount:number, commentCount:number}>|null>}
 */
async function fetchLiveStatisticsViaSw(ids) {
    try {
        const res = await chrome.runtime.sendMessage({ type: 'nico:statistics', ids })
        if (!res || res.ok !== true || !res.stats) return null
        return new Map(Object.entries(res.stats))
    } catch (e) {
        return null   // 権限なし・SW 停止など。一覧APIの値のまま進む
    }
}

async function fetchNicoPrograms() {
    // 🔴 **「失敗」と「0件」を区別して返すこと。** 両方 `[]` にすると、取得に失敗しただけの周期で
    //    ニコ生のカードが**全部消えて次の周期で戻る**（＝リストが点滅する）。
    //    ok:false は「今回は分からない」であって「0件だった」ではない。
    let res
    try {
        res = await chrome.runtime.sendMessage({ type: 'nico:followed' })
    } catch (e) {
        return { ok: false, programs: [] }
    }
    // 理由（未ログインなど）は渡す。捨てると、両方失敗した時の案内がいつも「接続できません」になる（ログインの案内が出ない）。
    if (!res || res.ok !== true || !Array.isArray(res.programs)) return { ok: false, programs: [], reason: res && res.reason }
    // 🔴 **途中のページで失敗した一覧（partial）は失敗として扱う**（ニコ生ページの followPageSource と同じ・2026-12-04 のレビュー）。
    //    途中までの一覧をそのまま使うと、後ろのページに居た番組（notifybox に無いもの）がその周期だけ消える。
    //    失敗なら前回の一覧を土台にする（refreshProgramsInner の nicoBase）。
    if (res.partial) return { ok: false, programs: [], reason: 'partial' }

    // 🔴 **写像する前に来場者数を新しくする**（doc/09 項目CT。ニコ生ページ側と同じ位置・同じ関数）。
    //    live2 は live.nicovideo.jp オリジンにしか CORS を開いていないので、ここからは直接叩けない。
    //    取り方だけ SW 経由にして、混ぜ方は `applyLiveStatistics` の1箇所に置いてある。
    // ⚠️ 権限が無い／取れない時は何もしない（一覧APIの値のまま＝従来どおり）。
    await applyLiveStatistics(res.programs, fetchLiveStatisticsViaSw)

    const out = []
    for (const p of res.programs) {
        try {
            const info = mapApiProgramToInfo(p)
            if (info) out.push(info)
        } catch (e) { /* 1件の不正データでリスト全体を落とさない */ }
    }
    // 🔴 **フォローAPIで埋まらない穴（サムネ空・配信者名空）を詳細APIで埋める**（doc/09 項目DJ-12）。
    //    ニコ生ページと同じ関数で、聞き方だけ SW 経由。以前は kick.com に無く、空のまま並んでいた。
    // ⚠️ 追加の許可が無い利用者は聞けずに空のまま（従来どおり）。
    await fillMissingDetails(out, fetchProgramDetailViaSw)
    return { ok: true, programs: out }
}

/**
 * ニコ生の案内。ニコ生ページ側と同じ `#api_error` を、同じ関数で出し分ける。
 *
 * 🔴 **「ログイン」を出すのは 401/403 の時だけ**（doc/09 項目CH）。SW の
 *    `nico:fetch` が理由を返すので、それをそのまま使う。
 */
function setApiError(show, reason) {
    if (!show) return setNicoNotice(NICO_NOTICE_NONE)
    setNicoNotice(reason === 'unauthorized' ? NICO_NOTICE_AUTH : NICO_NOTICE_UNREACHABLE)
}

/**
 * 両サービスの番組を取得して描画する。中身の仕様はニコ生ページ側と同じ。
 *
 * ⚠️ **多重実行を防ぐこと。** 定期更新・更新ボタン・開閉・設定変更の4経路から呼ばれる。
 *    重なるとスピナーの消灯が先に来た方に引きずられ、実行中なのにボタンが復活する。
 */
async function refreshPrograms() {
    if (!extensionAlive()) return
    // 🔴 **連携を切った後（teardown）の写しは何もしない**（2026-12-03 のレビュー）。連携を切って入れ直すと、SW が
    //    同じタブへ新しい写しを注入し、古い写しは撤収したまま残る。古い写しのリスナー（設定の「有効にした直後は取り直す」）は
    //    外れないので、以後の許可の知らせで古い写しが一覧を取り、**新しい写しの器へ**古い状態で描いていた。
    if (!isActive) return
    if (isRefreshing) return

    const container = document.getElementById('liveProgramContainer')
    if (!container) return

    isRefreshing = true
    const gen = ++refreshGen
    const startedAt = Date.now()
    setReloadButtonLoading(true)
    // 🔴 **60秒で見捨てる**（ニコ生ページの LoadingManager と同じ時間・doc/09 項目DJ-11）。
    //    取得の fetch にタイムアウトは無い。返らないとスピナーが回り続け、以後この画面では更新が二度と走らない。
    // 🔴 **見捨てたら、この関数も返ること**（2026-12-02 のレビュー）。返らないと、待っている手動更新が
    //    「手動更新中」の印を立てたまま止まり、以後の新しいカードのサムネが1周期遅れる。取得と見捨てを競わせる。
    let abandon = null
    const abandoned = new Promise((resolve) => {
        abandon = setTimeout(() => {
            if (gen !== refreshGen) return resolve()
            console.error('[kickPage] 更新が60秒で終わらないため打ち切りました')
            refreshGen++ // 戻ってきても描かせない
            setReloadButtonLoading(false)
            isRefreshing = false
            resolve()
        }, loadingSessionTimeoutMs)
    })
    const inner = refreshProgramsInner(container, gen)
    inner.catch(() => { /* 見捨てた後の失敗で未処理の拒否にしない（先に失敗した時は下の await が受ける） */ })
    try {
        await Promise.race([inner, abandoned])
    } catch (e) {
        console.error('[kickPage] 更新に失敗しました:', e)
    } finally {
        clearTimeout(abandon)
        // 取得が速くても最低 minLoadingDurationMs は回す（ニコ生ページと同じ）。
        // 一瞬で消えると「押しても何も起きなかった」ように見える。
        const remain = minLoadingDurationMs - (Date.now() - startedAt)
        if (remain > 0) await new Promise((r) => setTimeout(r, remain))
        // ⚠️ 見捨てられた後なら触らない。後から始まった更新のスピナーと印を消してしまう。
        if (gen === refreshGen) {
            setReloadButtonLoading(false)
            isRefreshing = false
        }
    }
}

async function refreshProgramsInner(container, gen) {
    // notifybox は終了確認の材料（doc/09 項目DE）。**同じ Promise.all に並べる**（待ちを増やさない）。
    const [kickRes, nicoRes, notifyList] = await Promise.all([fetchKickPrograms(), fetchNicoPrograms(), fetchNotifyboxViaSw()])
    // 見捨てられた（60秒を超えた）更新は描かない。後から始まった更新の結果を古い結果で巻き戻さない。
    if (gen !== refreshGen) return

    // 🔴 **取れなかったサービスは「0件」にせず、前回の結果を据え置く。**
    //    片方だけ落ちた周期でそのサービスのカードが全消えし、次の周期で戻る＝点滅する。
    //    連携OFF（そもそも取りに行かない）と取得失敗を混同しないよう、ok で分ける。
    // 「権限なし」は Kick 連携 OFF＝空にする（据え置かない）。判断はニコ生ページと同じ1関数（doc/09 項目DJ-1）。
    const kickPrograms = kickProgramsForCycle(kickRes, lastKickPrograms)
    // 🔴 **自動移動でニコ生から飛んできた場合、離れた番組は終了している**（doc/09 項目CS）。
    //    フォローAPIはしばらくその番組を返し続けるので、外さないとカードが残る。
    //    ⚠️ ニコ生ページ側は `_isEndedByAutoNext` で同じことをしている。**片方だけにしないこと。**
    //
    // 🔴 **終わった番組を外す**（doc/09 項目DE）。ニコ生ページと同じ部品・同じ判断で、
    //    notifybox に居ない番組だけ詳細APIに聞き、`ended`／404 と確認できた番組を落とす。
    //    ⚠️ 追加の許可がまだ無い利用者は notifyList が false になり、従来どおり（フォローAPIが手放すまで残る）。
    //
    // 🔴 **新着を早く出す**（doc/09 項目AD・DF）。notifybox とフォローAPIの**和集合**にする。
    //    notifybox は新着をフォローAPIより 20〜101秒 早く返すので、notifybox にしか居ない番組も
    //    すぐカードにする。**ニコ生ページと同じ関数・同じ順番**（和集合を作ってから終わった番組を外す）。
    //    ⚠️ 順番を入れ替えないこと。先に外しても和集合が notifybox の行を足し直す。
    //    ⚠️ 追加の許可がまだ無い利用者は notifyList が false になり、和集合はフォローAPIの結果そのまま＝従来どおり。
    // ⚠️ **両方取れなかった周期だけ**前回の結果をそのまま据え置く（ニコ生ページの bothFailed と同じ）。
    //    前回の結果は既にここを通っている。
    // 🔴 **フォローAPIだけ落ちた周期は、前回のリストをフォローAPIの代わりに使う**（2026-10-23 のレビューで直した）。
    //    notifybox は最大100件しか返さないので、notifybox と storage だけで組むと、100件を超えた番組や
    //    notifybox に載らない番組が**その周期だけ消えて次の周期で戻る（点滅）**。前回のリストを土台にすれば
    //    消えず、新着は notifybox から足され、終わった番組は終了確認で外れる。
    //    ニコ生ページも 2026-12-02 から同じ形（前回の一覧を土台にする・doc/09 項目DF）。
    const nicoFetched = nicoRes.ok ? nicoRes.programs : null
    const nicoBothFailed = !nicoFetched && !Array.isArray(notifyList)
    const nicoBase = nicoFetched || lastNicoPrograms
    const nicoFresh = nicoBothFailed
        ? lastNicoPrograms
        : await nicoEndedFilter.apply(mergeProgramSources(notifyList, nicoBase, getProgramInfos), notifyList, isEndedByAutoNext)
    if (gen !== refreshGen) return
    // 🔴 **描く先はここで取り直す**（2026-12-02 の3回目のレビュー）。待っている間に SPA でサイドバーが差し込み直されると、
    //    最初に受け取った器はもうページに無い。古い器に描くと、見えている新しい器が次の更新まで空のまま
    //    （差し込み直しの取得は「更新中」で素通りするため）。
    container = document.getElementById('liveProgramContainer')
    if (!container) return
    const nicoPrograms = dropEndedByAutoNext(nicoFresh)

    // 両方ダメ＝未ログイン・権限なしの可能性。ニコ生ページと同じ場所に案内を出す。
    // ⚠️ **「片方でも失敗」に緩めないこと。** `#api_error` の中身はニコ生のログインリンクなので、
    //    ニコ生を使わない利用者の kick.com に**永久にニコ生のログイン誘導**が出ることになる。
    const bothFailed = !kickRes.ok && !nicoRes.ok
    setApiError(bothFailed, nicoRes.reason)

    // Kick のログイン切れはニコ生と別枠で知らせる（doc/09 項目CG）。
    // ⚠️ **毎周期 true/false を渡し切る。** 出す時だけ呼ぶと、ログインし直しても消えない。
    setKickNotice(isKickSessionLost(kickRes))
    if (bothFailed && !kickPrograms.length && !nicoPrograms.length) return

    // 「盛り上がり」と到着レートは前回値との差分なので、保存を通さないと計算できない。
    // ⚠️ ここは kick.com の localStorage。ニコ生ページ側とは別に貯まるが、
    //    数周期で収束するので実害は無い（初回は開始からの平均で代用される）。
    // ⚠️ 据え置き（取得失敗）の値は書かない。同じ値で上書きすると差分が 0 になり、
    //    盛り上がりの推定が実際より低く出る。
    //    ⚠️ 書くのは**フォローAPIの結果だけ**（ニコ生ページと同じ）。和集合には storage の前回値が
    //       混ざるので、それを書き戻すと同じ値で上書きして差分が 0 になる。
    if (nicoRes.ok && nicoRes.programs.length) upsertProgramInfos(nicoRes.programs)
    // 新着（notifybox にしか居ない番組）の最小レコードを蒔く。ライブサムネ追撃の前提で、
    // 次の周期からは storage の前回値として拾われる（開始時刻が周期ごとに揺れない）。doc/09 項目AZ・DF。
    if (!nicoBothFailed) seedNewProgramsToStorage(nicoPrograms)

    // サムネ更新ループへ渡すために控える。Kick は storage に入れていないので、
    // `getProgramInfos()` からは引けない（渡し忘れるとコマが貯まらない）。
    lastKickPrograms = kickPrograms
    lastNicoPrograms = nicoPrograms

    const combined = nicoPrograms.concat(kickPrograms)

    // 🔴 **放送中0件（取得は成功）の周期はカードを消す**（ニコ生ページと同じ・2026-12-02 利用者決定・doc/09 項目AN・DJ-9）。
    //    残すと終わった番組が並び続け、自動移動がそこへ飛ぶ。取得の失敗は上で据え置いている。

    // 新着順の基準。data-api-index はこの並びの位置を表す。
    // 🔴 並べ方はニコ生ページと同じ1関数（同時刻は lv 番号の降順・時刻不明は末尾・doc/09 項目DJ-13）。
    const ordered = orderByBeginAtDesc(combined)

    // 🔴 **毎周期 `replaceChildren` しないこと。**
    //    以前はここで無条件に全カードを入れ替えていた。要素自体は再利用しているので画像は
    //    読み直されないが、**DOM から一度外れるのでリストがチラつき、FLIP も効かない**
    //    （2026-08-04 に利用者から報告。ニコ生ページ側は元から差分更新になっている）。
    //
    //    ニコ生側と同じ形にする: 既存カードは**その場で属性だけ更新**し、
    //    追加・削除・並び替えが必要な時だけ組み替える。
    const existingMap = new Map()
    for (const el of container.children) if (el && el.id) existingMap.set(el.id, el)

    let structuralChange = false
    const orderedIds = []
    const newElements = new Map()

    ordered.forEach((data, apiIndex) => {
        // 🔴 **`String(data.id)` を直接使わないこと。** ニコ生の番組は `lv123` で来るのに
        //    カードの DOM id は `123`（lv を外した数値）なので、生の id で引くと
        //    **ニコ生の番組だけ毎周期「新規」扱いになり、カードが作り直される**。
        //    2026-08-04 まで実際にそうなっており、35枚中23枚（＝ニコ生の全件）が
        //    毎周期作り直されてリストがチラついていた。cardIdOf が唯一の定義。
        // 🔴 **1番組の失敗でその周期の描画全体を止めない**（ニコ生ページと同じ・doc/09 項目DJ-14）。
        //    不正データを踏んでもサイドバー全体が古いまま固まらないようにする。
        try {
            const id = cardIdOf(data)
            const el = existingMap.get(id)
            if (el) {
                // その場更新。**DOM は動かさない。**
                applyRankAttributes(el, data)
                applyProgramInfoToCard(el, data)
                el.setAttribute('data-api-index', String(apiIndex))
                orderedIds.push(id)
            } else {
                const created = makeProgramElement(data, runtimeUrl('images/loading.gif'))
                if (!created) return
                applyRankAttributes(created, data)
                created.setAttribute('data-api-index', String(apiIndex))
                newElements.set(id, created)
                orderedIds.push(id)
                structuralChange = true
            }
        } catch (e) {
            console.error('[kickPage] カードの生成に失敗しました（この番組だけ飛ばす）:', e)
        }
    })

    // 削除: DOM にあって新リストに無いものがあれば構造変更
    if (!structuralChange) {
        const wanted = new Set(orderedIds)
        for (const el of container.children) {
            if (el && el.id && !wanted.has(el.id)) { structuralChange = true; break }
        }
    }

    // 追加も削除も無くても、その場更新で順位が入れ替わっていれば並べ替えが要る。
    // ⚠️ 判定に使う比較器は実際に並べ替えるものと**同一**にすること（`programOrder.js` が唯一の定義）。
    //    食い違うと毎周期組み替えが走り、ユーザーが何もしていないのにカードが動き続ける。
    if (!structuralChange) {
        // ⚠️ 見えているカードだけで判定する形は試して撤回した（UpdateManager._sortOrderChanged 参照）。
        const els = Array.from(container.children)
        const sorted = els.slice().sort(orderComparator(options.programsSort))
        for (let i = 0; i < els.length; i++) {
            if (els[i] !== sorted[i]) { structuralChange = true; break }
        }
    }

    if (structuralChange) {
        // 🔴 **フラグメントの組み立ては flipReorder のコールバックの中で行うこと。**
        //    `frag.appendChild(既存カード)` は DOM 仕様上そのカードを現在の親から外すため、
        //    外で組むと FLIP が First を測る時点で container が空になり、**アニメが出ない**。
        // リストから外れるカードが抱えている blob URL（動くサムネのコマ）をここで解放する。
        // 外れた要素は DOM から辿れなくなるので、手放さないとページ滞在中ずっと残る。
        // ⚠️ ニコ生ページ側（UpdateManager）には元からある処理で、ここだけ抜けていた。
        //    id の不一致で毎周期23枚が捨てられていた間、そのぶん漏れ続けていた。
        {
            const keep = new Set(orderedIds)
            for (const el of container.children) {
                if (el && el.id && !keep.has(el.id)) releaseThumbnailBlobs(el)
            }
        }
        flipReorder(container, () => {
            const frag = document.createDocumentFragment()
            for (const id of orderedIds) {
                const el = existingMap.get(id) || newElements.get(id)
                if (el) frag.appendChild(el)
            }
            container.replaceChildren(frag)
            // 🔴 **幅の設定はここ（flipReorder の中）。**外でやると新規カードが幅未設定のまま
            //    測られ、折り返しが崩れた座標で FLIP が当たる（UpdateManager 側の同じ箇所を参照）。
            setProgramContainerWidth(null, currentWidth())
            sortPrograms(container, options.programsSort)
        }, reorderFlipDurationMs)
    }

    // 🔴 **列数の設定を忘れないこと。** これを呼ばないとカードが `width` 未設定のまま
    //    コンテナ幅いっぱいに広がり、どれだけ広げても1列になる（2026-08-04 に実際に踏んだ）。
    //    ニコ生側は描画のたびに呼んでいる。
    setProgramContainerWidth(null, currentWidth())

    // タブ分離／混在の出し分け。ニコ生ページ側と同じ関数・同じ仕様。
    const visible = syncServiceTabs(container, options.kickDisplayMode, options.kickActiveTab)

    const count = document.getElementById('program_count')
    if (count) count.textContent = String(visible)

    // 新しく立ったニコ生のカードは、次のサムネ周期（20秒）を待たずにライブサムネを取りに行く
    // （ニコ生ページは新着カードの初回サムネを後ろへ倒さない＝項目BB と同じ考え方）。
    const newNicoIds = []
    for (const [id, el] of newElements) if (el.getAttribute('data-service') !== 'kick') newNicoIds.push(id)
    if (newNicoIds.length) chaseNewNicoThumbs(newNicoIds, getProgramInfos() || [])

    // 新しく立ったカードにサムネの期限を配り、目覚ましを張り直す（ニコ生ページの _refreshThumbSchedule と同じ・2026-12-02 のレビュー）。
    // ⚠️ 次の起床まで待たせると、新しいカードの最初の定期更新が最大1周期遅れる。
    // ⚠️ _refreshThumbSchedule（止めたループを張り直す）は使わない。撤収・無効化の後に張り直さないため。
    //    _resyncThumbSchedule は、ループが止まっていれば何もしない。
    thumbHost._resyncThumbSchedule()
}

/**
 * リストの定期取得を（張り直して）始める。呼んだ時点から1周期後が次の取得になる。
 * ⚠️ サムネのループは別（startThumbLoop）。**この設定（自動更新）とは無関係に回す。**
 */
function startTimer() {
    stopListTimer()
    if (!extensionAlive()) return // 無効化された後は張らない（起動の await の間に無効化されると、後始末の後にここへ来る）

    // 🔴 **OFF はタイマーを張らない。** 判定はニコ生ページと共有（`autoUpdateIntervalMs`）。
    //    ここで `Number(...) || 120` と書くと、`Number('off')` = NaN が 120 に落ちて
    //    **OFF にしたのに 120秒で回り続ける**。無言で効かない設定になる。
    // ⚠️ 止めるのはリスト更新だけ。**サムネのループは止めない**（OFF でも回す）。
    const listMs = autoUpdateIntervalMs(options)
    if (listMs !== null) {
        updateTimer = setInterval(() => {
            if (!extensionAlive()) return stopListTimer() // 後始末が先に走った後に張られた場合も自分で止まる
            if (isOpen) refreshPrograms()
        }, Math.max(30000, listMs))
    }
}

/**
 * 手動更新（更新ボタン・開いた時）。リストを取り直し、**サムネも全件その場で取り直す**
 * （ニコ生ページの performManualUpdate と同じ・doc/09 項目DJ-5）。
 * 🔴 以前はリストだけで、サムネは次の周期まで変わらなかった。
 * ⚠️ 定期取得の位相も「今から1周期後」に置き直す（ニコ生ページの resetSidebarSchedule と同じ）。
 */
async function manualRefresh() {
    if (!extensionAlive()) return // 無効化された後は何もしない（画像の取り直しもしない・4回目のレビュー）
    // 🔴 **重ねない**（2026-12-02 の4回目のレビュー）。先の手動更新が全件を取り直すので、後から来た分は要らない。
    //    重ねると、後の分が先に終わって「手動更新中」の印を下ろし、先の分の新しいカードと全件をもう1回取っていた。
    //    ニコ生ページの isPerformingManualUpdate と同じ。
    if (manualRefreshing) return
    manualRefreshing = true
    // 全件を取り直すので、ループの期限を**始める時に1回だけ**先へ送る（共通のループ・ニコ生ページと同じ）。
    // ⚠️ 手動更新の間ずっと送り続けないこと。取得が遅い（最大60秒）と、その間サムネが1枚も更新されなくなる。
    try {
        // ⚠️ try の中で送ること。外で例外が出ると finally を通らず「手動更新中」の印が残り、以後ずっと新しいカードを後回しにする。
        thumbHost._deferThumbsForManualUpdate()
        // この更新で増えたカードは、描いた直後の組み直し（_resyncThumbSchedule）で手動更新中として期限を先へ置かれる。下でまとめて取る。
        await refreshPrograms()
        refreshAllThumbsNow()
    } catch (e) {
        console.error('[kickPage] 手動更新に失敗しました:', e)
    } finally {
        manualRefreshing = false
    }
    // ⚠️ 待っている間に連携が切られた（teardown）・拡張が無効化された時は張り直さない。張ると空回りのタイマーが残る。
    if (isActive && extensionAlive()) startTimer()
}

/** 全カードのサムネをその場で取り直す。背景タブでは rAF が止まって1枚も反映できないので何もしない。 */
function refreshAllThumbsNow() {
    if (!isOpen || document.hidden) return
    if (!extensionAlive()) return
    // 🔴 **見えている器を取り直す**（doc/09 項目DM）。ランキングを開いている時はランキングの器（ニコ生ページの updateThumbnail と同じ）。
    if (rankingTab.isActive()) {
        updateThumbnailsFromStorage(rankingTab.thumbInfos(), { force: true, container: rankingTab.container() })
        return
    }
    const stored = getProgramInfos() || []
    const infos = withKickPrograms(stored)
    if (!infos.length) return
    updateThumbnailsFromStorage(infos, { force: true })
}

// === サムネの定期更新（番組ごと）。**ニコ生ページと同じ1つのループ**（services/thumbLoop.js・2026-12-02）===
// 番組ごとに「次に更新してよい時刻」を持ち、その番組の取得が終わった時点＋周期で置き直す（一斉に切り替わらない・doc/09 項目DJ-6）。
// 🔴 **ここにループの判断を書かないこと。** 以前は UpdateManager のループを手で写して持っており、写しの側だけで
//    不具合が出た（手動更新が重なると全件を2回取る・手動更新の間ずっとサムネが止まる）。ここで渡すのは「口」だけ。

// 手動更新の最中か。その間に増えたカードは手動更新がまとめて取るので、期限を先へ置く（ニコ生ページと同じ）。
let manualRefreshing = false

/**
 * ニコ生のサムネ周期（ms）。Kick のカードは thumbCycleMsFor が60秒にする。
 * 🔴 **`updateThumbnailInterval` は「秒」。ミリ秒ではない。** そのまま使うと 20ミリ秒間隔になり、
 *    毎フレーム再取得が走る（2026-08-04 に実際にやった）。
 */
function nicoThumbCycleMs() {
    return Math.max(5000, (Number(updateThumbnailInterval) || 20) * 1000)
}

/**
 * サムネのループの持ち主（kick.com の口）。ループのメソッドと状態は共通の部品から入れる（下の2行）。
 *
 * 🔴 **ニコ生のライブサムネはリスト更新では差し替わらない**（同じURLで中身が変わる形式・doc/09 項目BB）。
 *    差し替えは `updateThumbnailsFromStorage` の仕事で、これを呼ばないと初回の絵のまま固まる。
 * 🔴 **Kick を「データから外す」ことで間引かないこと。** データが見つからないカードは素の URL へ戻され
 *    （`syncStaticThumb`）、動くサムネのコマ表示まで打ち消される（2026-08-04 に踏んだ）。1枚に絞るのは `onlyIds`。
 *    渡すデータには Kick を必ず足す（storage に入っていない）。
 * ⚠️ 1枚を更新する前に、若くてライブサムネが空のニコ生の番組を詳細APIで追撃する（ニコ生ページと同じ順番・doc/09 項目AZ・DF）。
 */
const thumbHost = {
    _isSidebarOpen: () => isOpen,
    _isBackgroundTab: () => !!document.hidden,
    _currentThumbCycleMs: () => nicoThumbCycleMs(),
    _thumbIsAlive: () => extensionAlive(),
    _thumbIsManualUpdating: () => manualRefreshing,
    // ランキングのタブを開いている間はランキングの器（doc/09 項目DM）。見えている器だけを更新する。
    _thumbContainer: () => (rankingTab.isActive() ? rankingTab.container() : document.getElementById('liveProgramContainer')),
    // 返り値は「1枚の更新でもそのまま使える保存データ」（共通のループが _thumbUpdateOne へ渡す）。
    // 追撃しない時は、ここで読んだものをそのまま使う（1枚につき保存データを1回だけ読む）。
    // 🔴 **追撃した時は返さない**（2026-12-02 のレビュー）。追撃は時間がかかりうるので、その間に保存データが新しくなる。
    //    古い読み込みで更新すると、表示中のライブサムネを静止画へ戻すことがあった。更新の側で読み直す。
    _fetchLiveThumbIfPendingYoung: async (id) => {
        const container = document.getElementById('liveProgramContainer')
        const card = container ? thumbHost._thumbCardIn(container, id) : null
        if (!card || card.getAttribute('data-service') === 'kick') return undefined
        const stored = getProgramInfos() || []
        if (!nicoThumbChaser.needed(id, stored)) return stored
        await nicoThumbChaser.chaseOne(id, stored)
        return undefined
    },
    _thumbUpdateOne: (id, onSettled, prepared) => {
        if (rankingTab.isActive()) {
            // ランキングの番組は storage に入れていない。ランキングの部品が持つ番組（id はカードの id）で描く。
            updateThumbnailsFromStorage(rankingTab.thumbInfos(), {
                onlyIds: new Set([id]), onSettled, container: rankingTab.container(),
            })
            return
        }
        const stored = prepared || getProgramInfos() || []
        updateThumbnailsFromStorage(withKickPrograms(stored), { onlyIds: new Set([id]), onSettled })
    },
}
initThumbLoopState(thumbHost)
installThumbLoop(thumbHost)

/**
 * ランキングを SW 経由で取る（kick.com からはニコ生へ直接取りに行けない・doc/09 項目DM）。
 * 🔴 読み方はニコ生ページと同じ1つ（rankingSource.js の parseRankingHtml）。SW は HTML をそのまま返すだけ。
 */
async function fetchRankingViaSw() {
    let res
    try {
        res = await chrome.runtime.sendMessage({ type: 'nico:ranking' })
    } catch (e) {
        return { ok: false, reason: 'network' }
    }
    if (!res || res.ok !== true || typeof res.html !== 'string') return { ok: false, reason: (res && res.reason) || 'network' }
    return parseRankingHtml(res.html)
}

// ランキングのタブ（doc/09 項目DM）。**部品はニコ生ページと共通**（ui/rankingTab.js）で、ここは口だけ。
const rankingTab = createRankingTab({
    fetchRanking: () => fetchRankingViaSw(),
    loadingImageURL: runtimeUrl('images/loading.gif'),
    intervalMs: () => autoUpdateIntervalMs(options),
    // ⚠️ 裏タブかは見ない（部品が定期の時だけ見る）。裏タブで開いた時も取らないと、表に戻った時に空のまま。
    canFetch: () => isActive && isOpen && extensionAlive(),
    // フォロー中の更新が走っている間は、ランキングの取得が終わっても更新中の表示を消さない
    setLoading: (on) => { if (on || !isRefreshing) setReloadButtonLoading(on) },
    onContainerChange: () => thumbHost._resyncThumbSchedule(),
    applyCardWidth: () => setProgramContainerWidth(null, currentWidth()),
    saveMainTab: (tab) => {
        options.sidebarMainTab = tab
        try { chrome.storage.local.set({ sidebarMainTab: tab }) } catch (e) { /* 無効化済み */ }
    },
    saveKind: (kind) => {
        options.rankingKind = kind
        try { chrome.storage.local.set({ rankingKind: kind }) } catch (e) { /* 無効化済み */ }
    },
    // 更新ボタンで取れた後は、ランキングのサムネもまとめて取り直す（作ったばかりのカードは取り直さない＝freshAt）。
    afterManualRefresh: () => {
        if (document.hidden) return
        thumbHost._deferThumbsForManualUpdate()
        refreshAllThumbsNow() // 見えている器（ランキング）の全件
    },
})

function startThumbLoop() {
    if (!extensionAlive()) return // 無効化された後は張らない（起動の await の間に無効化されると、後始末の後にここへ来る）
    thumbHost.startThumbnailLoop()
}

/**
 * 今いる kick.com のチャンネル名。チャンネルページでなければ `''`。
 * 判定は共通の1関数（utils/kickChannel.js・自動移動と視聴記録で共有）。
 * ⚠️ ここで自前に正規表現を書かないこと。サイトのページ（/browse 等）の一覧が2つになる。
 */
function currentKickSlug() {
    return kickChannelSlugOf(location.href)
}

/**
 * 自動移動の監視を始める（設定がONで、チャンネルページに居る時だけ）。
 *
 * モーダル・カウントダウン・移動先選びはニコ生ページと同じ `AutoNextManager` を使う。
 * **違うのは終了の見張り方だけ**で、ニコ生は DOM の終了ガイド、Kick は公開APIに聞く。
 *
 * 🔴 **飛んできたのでなければ、開いた時点で配信していなくても移動しないこと。**
 *    自分で開いたチャンネルが配信前/配信後だった時に、**見始めた瞬間に連れて行かれる**。
 *    ニコ生側の「タイムシフトを自分で開いた時は動かさない」と同じ規則（doc/09 項目BI-2）。
 */
function startKickAutoNext() {
    stopKickAutoNext()
    // 🔴 **張った時に居たチャンネルを覚える**（OFF でも・チャンネルの外でも）。定期の突き合わせが
    //    これと今いるチャンネル（その動画・概要のページも含む）を見比べ、変わったら張り直す（doc/09 項目DJ-4）。
    const slug = kickChannelContextOf(location.href)
    autoNextSlug = slug
    // 飛んできたのは最初のチャンネルだけ。チャンネルの外や別のチャンネルへ移ったら、戻ってきても「飛んできた先」ではない。
    // ⚠️ 同じチャンネルの動画・概要などでは外さない（いるチャンネルは同じ）。
    if (slug !== autoNextArrivalSlug) autoNextArrivalSlug = ''
    if (options.autoNextProgram !== 'on') return
    if (!slug) return // チャンネルの外なら何もしない
    // 8: 拡張が無効化された後は張らない（後始末は1回しか走らないので、その後に張ると誰も止めない）
    if (!extensionAlive()) return

    if (!appState) appState = new AppState()
    if (!autoNextManager) autoNextManager = new AutoNextManager(appState)

    autoNextManager.startWatcher(
        // 終了を検知した最初の1回だけリストを取り直す（2回目以降は今あるカードから選ぶ）。
        () => refreshPrograms(),
        // ⚠️ 見張るのは**張った時のチャンネルだけ**。移った後は '' を返して聞かない（張り直しまでの隙間に
        //    前のチャンネルの「配信中を見た」状態のまま次のチャンネルを判定しないため）。
        // ⚠️ 拡張が無効化されたら聞かない（念のため。後始末が止めるが、止まる前の隙間でも聞かない）。
        (onEnded) => observeKickProgramEnd(() => (extensionAlive() && currentKickSlug() === slug ? slug : ''), onEnded, {
            intervalMs: kickEndCheckIntervalMs,
            graceMs: kickRaidGraceMs,
            arrivedByAutoNext: arrivedByAutoNext && slug === autoNextArrivalSlug,
        }),
    )
}

function stopKickAutoNext() {
    if (autoNextManager) autoNextManager.stopWatcher()
}

/** リストの定期取得とサムネのループを両方止める。 */
function stopTimer() {
    stopListTimer()
    stopThumbTimer()
}

function stopListTimer() {
    if (updateTimer) clearInterval(updateTimer)
    updateTimer = null
}

function stopThumbTimer() {
    // 期限表を捨て、待っている1枚ぶんも終わらせる（共通のループ）
    thumbHost.destroyThumbnailLoop()
}

/**
 * 拡張が無効化された時の後始末（ニコ生ページの cleanup と同じ範囲・doc/09 項目DJ-10）。
 * 定期取得・サムネ・突き合わせ・自動移動の監視とモーダル・動くサムネ・見続けた加点を止める。
 * ⚠️ サイドバーの表示は残す（ニコ生ページも残す）。ここで chrome.* を触らないこと（もう使えない）。
 */
function stopOnInvalidated() {
    rankingTab.stop()
    stopTimer()
    stopReconciler()
    stopKickAutoNext()
    stopDwellPoints()
    try { teardownAnimatedThumbnails() } catch (e) { /* 未初期化なら何もしない */ }
}

/**
 * 連携が無効化された時の後始末。
 *
 * SW は `unregisterContentScripts` で**今後の注入**を止めるが、
 * **既に開いているページで動いているスクリプトは止まらない**。
 * 権限を外したのにサイドバーが残り、ページも寄ったままになるので、自分で畳む。
 */
function teardown() {
    // 取得の途中なら、その結果を捨てる（世代を進める）。入れ直した後、新しい写しの器へ古い写しが描いていた（2026-12-03 のレビュー）。
    // 描く前の確かめ（gen !== refreshGen）は await のたびにある。スピナーと印も、世代が違えば触らない。
    refreshGen++
    rankingTab.stop()
    stopTimer()
    stopReconciler()
    stopKickAutoNext()
    stopDwellPoints() // 連携を切った後まで見た時間を数えない
    // 動くサムネが抱えている blob URL とホバーのリスナーを手放す。
    try { teardownAnimatedThumbnails() } catch (e) { /* 未初期化なら何もしない */ }
    setThumbnailImageProxy(null)
    // 🔴 **`isActive` を先に倒すこと。** これを落とさないと reservedWidth() が幅を返し続け、
    //    連携を切ったのにページが寄ったままになる。
    isActive = false
    isOpen = false
    document.documentElement.classList.remove('nns-kick-active')
    // 🔴 押した固定要素を戻す。**`applyShift` だけでは戻らない**（あちらは body の指定で、
    //    こちらは相手の要素に直接あてているため）。放置すると連携を切った後も
    //    モーダルや小窓が右にずれたままになる。
    try { clearAllNudges() } catch (e) { /* 何もできなくても撤収は続ける */ }
    // 🔴 列数の指定も戻す。放置すると連携を切った後もカードの並びが変わったままになる。
    try { clearAllGridFixes() } catch (e) { /* 同上 */ }
    applyShift() // body のインラインスタイルを外して元の幅へ戻す
    document.documentElement.style.removeProperty('--nns-kick-width')
    document.documentElement.style.removeProperty('--nns-kick-reserved')
    releaseCardBlobsIn(sidebarRootEl)
    sidebarRootEl = null
    const root = document.getElementById(SIDEBAR_ROOT_ID)
    if (root) root.remove()
}

async function init() {
    if (!extensionAlive()) return
    // 無効化を見つけた最初の1回で全部止める。**ループを起こす前に**登録すること（ニコ生ページと同じ）。
    onExtensionInvalidated(stopOnInvalidated)
    options = await getOptionsFromStorage(defaultOptions)
    // 🔴 insertSidebar より前に入れること。後だと初回だけ既定（中）の列数で並ぶ。
    setCardSize(options.cardSize)
    applySidebarPlacement(options.sidebarPlacement)
    // 同時視聴者数を出すか。印を付けるだけで、カードは作り直さない。
    applyShowViewerCount(options.showViewerCount)
    // 経過時間を出すか。同上。
    applyShowElapsedTime(options.showElapsedTime)


    // 動くサムネ。**kick.com では画像を SW 経由で取る。**
    //
    // 画像の配信元はどちらも kick.com のオリジンに ACAO を返さない（2026-08-04 実測）:
    //   - ニコ生の `*.dlive.nicovideo.jp` … ニコ生のページでは通るが kick.com からは拒否
    //   - Kick の `images.kick.com`        … どこからも返さない
    // CORS はブラウザがページに課す制限なので、**拡張の SW からの取得には適用されない**。
    // SW に取ってもらって data URL で受け取れば canvas は汚染されない。
    setAnimThumbnailFeed({ isEnabled: isAnimatedThumbnailEnabled, ingest: ingestAnimatedThumbnailFrame })
    setThumbnailImageProxy(kickPageImageProxy)

    insertSidebar()

    // 🔴 **`setAnimatedThumbnailEnabled` は insertSidebar の「後」で呼ぶこと。**
    //    中で `getContainers()`（= `#liveProgramContainer` と `#rankingProgramContainer`）にホバーのリスナーを張るため、
    //    前に呼ぶと **リスナーが一度も付かず、ホバーしても何も起きない**。
    //    `enabled` フラグだけは立つので取得は走る＝「設定はONで通信も増えるのに動かない」
    //    という気付きにくい壊れ方をする（2026-08-04 に実際に踏んだ）。
    setAnimatedThumbnailEnabled(options.animatedThumbnail === 'on')

    // 🔴 **この拡張の kick.com 側に MutationObserver は置かない。**
    //    書き換えに反応して書き戻す形にすると、相手の書き換えと噛み合った時に
    //    マイクロタスクの中で延々と往復し、**ブラウザごと固まる**（2026-08-04 に実際に発生）。
    //    差し込み直しも寄せの復帰も、この定期の突き合わせ1本に集約する。
    // 🔴 **突き合わせを始める前に、今のチャンネルへ印を置くこと（同期で）。**
    //    あちらは「印と違うチャンネルなら数える」なので、印が空のまま回ると
    //    **自動移動で飛んできた先を数えてしまう**。await を挟むと間に合わない。
    // ⚠️ 起動時の記録は**開いた時のチャンネル**で数える（下の firstOwnerKey）。下の await の間に SPA で移ると、
    //    lastCountedOwnerKey は突き合わせが移った先へ書き換えて、そちらで数える。書き換わった値で数えると二重になる。
    const firstOwnerKey = currentOwnerKeyOnKickPage()
    lastCountedOwnerKey = firstOwnerKey
    // 自動移動で飛んできた先かどうかは、**今のチャンネル**についての話（SPA で離れたら外す・doc/09 項目DJ-4）。
    autoNextArrivalSlug = kickChannelContextOf(location.href)

    // 🔴 **取得を始める前に受け取ること。** ニコ生から自動移動で飛んできた場合、離れた番組は
    //    終了している（doc/09 項目CS）。startTimer の最初の取得より後だと、いちばん効いてほしい
    //    1回目に間に合わない。ニコ生ページ側が種蒔きを await しているのと同じ理由。
    endedByAutoNextId = await takeEndedByAutoNext()
    if (endedByAutoNextId) endedByAutoNextUntil = Date.now() + endedByAutoNextValidMs

    startReconciler()
    startTimer()
    startThumbLoop()
    rankingTab.restartTimer() // ランキングの取り直し（開いている時だけ取りに行く・doc/09 項目DM）
    // 経過時間の書き換え（doc/09 項目CX）。取得はしない・DOM の文字列だけ。
    startElapsedTicker()

    // 自動移動。**印の確認を待ってから**始めること。
    // 監視は開いた直後に1回聞きに行くので、先に始めると
    // 「飛んできた先か」が未確定のまま最初の判定が走る。
    arrivedByAutoNext = await consumeAutoNextHopMark(watchTargetIdOf(location.href))
    startKickAutoNext()

    // おすすめ順の材料。**自分で開いた時だけ数える**（自動移動で飛んできた分は除く）。
    // ⚠️ **上の2行の間に挟まないこと。** 「印を読み切ってから監視を始める」という順序が肝で、
    //    間に await を入れると最初の終了判定がそのぶん遅れる（検査BUが鳴って気付いた）。
    //    印の値は `arrivedByAutoNext` に取ってあるので、こちらは後で構わない。
    // ⚠️ 今のチャンネルの印（lastCountedOwnerKey）は startReconciler より前に同期で置いてある。
    await loadWatchHistory()
    // 別のタブで視聴した分をこのタブへも反映する（反映後に並べ直す）。
    startWatchHistorySync(() => rerankInPlace())
    if (!arrivedByAutoNext && !isPageReload()) await recordWatch(firstOwnerKey)
    // 見続けている間の加点（上限あり・裏タブでも加点する＝利用者判断・watchHistory.js）。
    if (extensionAlive()) startDwellPoints(lastCountedOwnerKey) // 無効化された後は始めない

    try {
        chrome.runtime.onMessage.addListener((msg) => {
            if (!msg || msg.type !== 'kick:stateChanged') return
            if (!msg.granted) teardown()
        })
    } catch (e) { /* 拡張が無効化されている */ }

    try {
        chrome.storage.onChanged.addListener((changes) => {
            // 🔴 **連携を切った後（teardown）は何も当てない**（2026-12-02 の3回目のレビュー）。以前は自動移動を ON にすると
            //    撤収したページで監視が始まり、幅の変更で消した変数を書き戻していた。
            if (!isActive) return
            if (changes.sidebarTheme) {
                options.sidebarTheme = changes.sidebarTheme.newValue
                applyTheme(options.sidebarTheme)
            }
            if (changes.programsSort) {
                options.programsSort = changes.programsSort.newValue
                const container = document.getElementById('liveProgramContainer')
                if (container) sortPrograms(container, options.programsSort)
            }
            if (changes.updateProgramsInterval) {
                options.updateProgramsInterval = changes.updateProgramsInterval.newValue
                startTimer()
                rankingTab.restartTimer() // ランキングの取り直しも同じ間隔（doc/09 項目DM）
            }
            if (changes.animatedThumbnail) {
                options.animatedThumbnail = changes.animatedThumbnail.newValue
                setAnimatedThumbnailEnabled(options.animatedThumbnail === 'on')
            }
            if (changes.kickDisplayMode || changes.kickActiveTab) {
                if (changes.kickDisplayMode) options.kickDisplayMode = changes.kickDisplayMode.newValue
                if (changes.kickActiveTab) options.kickActiveTab = changes.kickActiveTab.newValue
                const container = document.getElementById('liveProgramContainer')
                if (container) {
                    const visible = syncServiceTabs(container, options.kickDisplayMode, options.kickActiveTab)
                    const el = document.getElementById('program_count')
                    if (el) el.textContent = String(visible)
                }
            }
            if (changes.autoNextProgram) {
                options.autoNextProgram = changes.autoNextProgram.newValue
                startKickAutoNext() // OFF なら中で止めるだけ
            }
            if (changes.sidebarPlacement) {
                options.sidebarPlacement = changes.sidebarPlacement.newValue
                applySidebarPlacement(options.sidebarPlacement)
                // 🔴 寄せ幅が変わる。当て直さないとページが寄ったまま／寄らないままになる。
                applyHostStyles()
            }
            if (changes.showViewerCount) {
                options.showViewerCount = changes.showViewerCount.newValue
                // 印の付け替えだけ。取得も再描画もしない（見た目の出し分けなので）。
                applyShowViewerCount(options.showViewerCount)
            }
            if (changes.showElapsedTime) {
                options.showElapsedTime = changes.showElapsedTime.newValue
                applyShowElapsedTime(options.showElapsedTime)
            }
            if (changes.cardSize) {
                options.cardSize = changes.cardSize.newValue
                setCardSize(options.cardSize)
                // 列数と中身の倍率を当て直す。**取得はしない**（見た目だけの設定なので）。
                const container = document.getElementById('liveProgramContainer')
                if (container) setProgramContainerWidth(null, currentWidth())
            }
            if (changes.sidebarWidth) {
                applyWidth(changes.sidebarWidth.newValue)
                // 幅が変われば列数も変わる。
                const container = document.getElementById('liveProgramContainer')
                if (container) setProgramContainerWidth(null, currentWidth())
            }
        })
    } catch (e) { /* 無効化済み */ }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true })
} else {
    init()
}
