/**
 * サイドバー常設ループの自動検証（ブラウザ・ログイン不要）
 *
 *   npm run verify:loop          … 短縮スケールで全項目（約1分）
 *   npm run verify:loop -- --real … 実スケール(間隔60秒)で周期だけ確認（約4分）
 *
 * doc/10-verification-playbook.md ブロックD の D1〜D5 を機械的に検証する。
 * これらは純粋なスケジューリング論理なので、実機・ログイン・DevTools は要らない。
 * ブロックDで**手作業が残るのは D6（裏タブでも取得が続く）と D7（スピナー固着）だけ**。
 *
 * 【何を本物のまま動かしているか】
 *   UpdateManager の _sidebarTick / _scheduleSidebarTick / _sidebarDelayToNextMs /
 *   resetSidebarSchedule / startSidebarLoop / destroySidebarLoop、および
 *   LoadingManager と AppState は実コードをそのまま import して使う。
 *
 * 【何を差し替えているか】
 *   ネットワークに出る updateSidebar() だけ。差し替え版は実物と同じセッション処理
 *   （動いているセッションがあれば相乗りして null を返す）を再現し、
 *   「取得に F ミリ秒かかる」という振る舞いだけを足したもの。
 *
 * 【なぜ短縮スケールでよいか】
 *   周期の式は 間隔 ＋ max(取得時間, 最低表示1秒) でスケール不変のため。
 *   ただし最低表示1秒は固定値なので、短縮時もそこは実寸で効いている。
 */

const SRC = new URL('../src/', import.meta.url).href

// --- 最小限のブラウザAPIスタブ（import と LoadingManager.updateLoadingState 用） ---
globalThis.chrome = {
    // 🔴 `id` を消さないこと。本物の content script では必ず入っており、**これが undefined になる＝
    // 拡張が無効化された合図**として各ループが自分を止める（項目BK）。スタブに無いと全ループが
    // 「無効化された」と判断して即死し、周期・描画まわりの項目が丸ごと落ちる。
    runtime: { id: 'test-extension-id', getURL: (p) => 'chrome-extension://test/' + p },
    storage: { local: { get: () => {}, set: () => {} }, onChanged: { addListener: () => {} } },
}
/** 本物の要素の style の代わり。書かれた値を持っておくだけ。 */
const mockStyle = () => ({ _props: {}, setProperty(k, v) { this._props[k] = v }, removeProperty(k) { delete this._props[k] }, getPropertyValue(k) { return this._props[k] ?? "" } })

globalThis.document = {
    getElementById: () => null, // 更新ボタンは無い扱い（.loading の付け外しは検証対象外）
    hidden: false,
}

// localStorage / location も最小限だけ用意する（storage.js と utils/error.js が触るため）
const _ls = new Map([['programInfos', '[]']])
globalThis.localStorage = {
    getItem: (k) => (_ls.has(k) ? _ls.get(k) : null),
    setItem: (k, v) => { _ls.set(k, String(v)) },
    removeItem: (k) => { _ls.delete(k) },
}
globalThis.location = { href: 'https://live.nicovideo.jp/watch/lv1' }

const { AppState } = await import(`${SRC}core/AppState.js`)
const { LoadingManager } = await import(`${SRC}managers/LoadingManager.js`)
const { UpdateManager } = await import(`${SRC}managers/UpdateManager.js`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const MIN_LOADING_MS = 1000 // _sidebarTick が finishSessionWithMinDuration に渡す値

function build(intervalSec, fetchMs) {
    const appState = new AppState()
    appState.sidebar.isOpen = true
    const loadingManager = new LoadingManager(appState, 60000)
    const options = { updateProgramsInterval: String(intervalSec) }
    const um = new UpdateManager(appState, loadingManager, options, {}, 'loading.gif')

    const marks = [] // 取得を開始した時刻（= notifybox の Started at 相当）

    um.updateSidebar = async () => {
        const sessionId = loadingManager.getCurrentSessionId()
            ? null
            : loadingManager.startSession()
        marks.push(Date.now())
        await sleep(fetchMs)
        return sessionId
    }
    return { appState, loadingManager, options, um, marks }
}

const periods = (marks) => marks.slice(1).map((t, i) => t - marks[i])
const fmt = (a) => a.map((x) => (x / 1000).toFixed(2) + 's').join(', ')

let failures = 0
function check(label, ok, detail) {
    console.log(`${ok ? '  OK  ' : '  NG  '} ${label}`)
    if (detail) console.log(`       ${detail}`)
    if (!ok) failures++
}

/** D1: 周期は「間隔 ＋ 作業時間」か。間隔ちょうどに詰まっていたら修正前の退行 */
async function d1(intervalSec, fetchMs, cycles = 3) {
    const I = intervalSec * 1000
    const W = Math.max(fetchMs, MIN_LOADING_MS)
    const expect = I + W
    const { um, marks } = build(intervalSec, fetchMs)

    um.startSidebarLoop()
    await sleep(expect * cycles + I * 0.6)
    um.destroySidebarLoop()

    const p = periods(marks)
    const tol = Math.max(250, I * 0.02)
    const ok = p.length >= 2 && p.every((x) => Math.abs(x - expect) < tol)
    check(
        `D1 間隔${intervalSec}s / 取得${fetchMs}ms → 周期 ${(expect / 1000).toFixed(2)}s`,
        ok,
        `実測: ${fmt(p)}${ok ? '' : `  <- 期待 ${(expect / 1000).toFixed(2)}s`}`
    )
    const exactly = p.some((x) => Math.abs(x - I) < 150)
    check(
        `D1 間隔ちょうど(${intervalSec}.00s)に詰まっていない`,
        !exactly,
        exactly
            ? '取得の前に期限を進めている＝ニコ生への取得頻度が上がる退行（doc/09 AB-2）'
            : `最小の周期 ${(Math.min(...p) / 1000).toFixed(2)}s > ${intervalSec}.00s`
    )
}

/** D2: 開いている状態から閉じたら止まるか */
async function d2() {
    const I = 2000
    const { appState, um, marks } = build(2, 200)
    um.startSidebarLoop()
    await sleep((I + MIN_LOADING_MS) * 2 + 300)
    const before = marks.length
    appState.sidebar.isOpen = false
    await sleep((I + MIN_LOADING_MS) * 3)
    um.destroySidebarLoop()
    check('D2 閉じたら取得が止まる', marks.length - before === 0,
        `閉じた後 ${marks.length - before} 回（閉じる前 ${before} 回）`)
}

/** D3: 閉じた状態で起動 → 開くと動き出すか（ループが殺されていないか）*/
async function d3() {
    const I = 3000
    const { appState, um, marks } = build(3, 200)

    appState.sidebar.isOpen = false // 閉じた状態で起動＝初回ユーザーの既定
    um.startSidebarLoop()

    // 閉パス（main.js の stopAllTimers 相当）が走ってもループが死なないこと。
    // 現行 stopAllTimers が触るのは autoNext だけ。'sidebar'/'thumbnail' は削除済みキー。
    appState.clearTimer('autoNext')   // 現行 stopAllTimers が触るのはこれだけ
    appState.clearTimer('autoNext')
    appState.clearTimer('sidebar')

    await sleep(I * 2.5)
    check('D3 閉じている間は取得しない', marks.length === 0, `取得 ${marks.length} 回`)

    appState.sidebar.isOpen = true // 開く（handleSidebarOpenStateChange(true) 相当）
    um.resetSidebarSchedule()

    await sleep((I + MIN_LOADING_MS) * 3 + 500)
    um.destroySidebarLoop()
    check('D3 開いた後に定期取得が復活する（最重要）', marks.length >= 2,
        `開いた後 ${marks.length} 回 / 周期: ${fmt(periods(marks))}`)
}

/** D4: 更新間隔の変更が効くか／変更の瞬間に取得しないか */
async function d4() {
    const { options, um, marks } = build(5, 200)
    um.startSidebarLoop()
    await sleep(1000)
    const before = marks.length
    options.updateProgramsInterval = '2'
    um.resetSidebarSchedule()
    await sleep(200)
    check('D4 間隔を変えた瞬間には取得しない', marks.length === before,
        `変更直後 ${marks.length - before} 回`)

    await sleep((2000 + MIN_LOADING_MS) * 3 + 400)
    um.destroySidebarLoop()
    const p = periods(marks)
    const ok = p.length >= 2 && p.slice(-2).every((x) => Math.abs(x - 3000) < 250)
    check('D4 新しい間隔（2s＋作業1s＝3.00s）で回る', ok, `実測: ${fmt(p)}`)
}

/**
 * BK: 拡張が無効化されたら、取り残されたループが自分で止まること。
 *
 * 【なぜ要るか】拡張を再読み込み/更新/無効化しても、注入済みの content script は動き続ける。
 * 検知が無かった頃は**ニコ生への取得が延々と続いていた**（実測 2026-08-02: 無効化後60秒で
 * サムネ+9回・別の回で follow+1 / notifybox+1）。doc/09 項目BK。
 *
 * 【落とし穴】「止まった」だけを見る検査は、**常に止まる実装でも通ってしまう**（空振り）。
 * 先に「生きている間は回り続ける」を同じ土台で確かめてから、無効化して止まることを見る。
 * さらに **finally の張り直しを通っていないこと**（＝内部タイマーが残っていないこと）まで見る。
 * try の中で return すると finally が次を張るので、止めたつもりで生き残る。
 */
async function invalidated() {
    const realChrome = globalThis.chrome
    try {
        // --- ① 生きている間は回る（この土台で本当に取得が起きることの確認＝空振り防止） ---
        const { um, marks } = build(1, 100)
        um.startSidebarLoop()
        await sleep(5200) // 周期は約2秒（間隔1s＋最低表示1s）。2周期は確実に入る長さを取る
        const alive = marks.length
        check('BK 前提: 拡張が生きている間はリスト取得が回る', alive >= 2, `${alive} 回`)

        // --- ② 無効化する（本物と同じく chrome.runtime.id が消える） ---
        globalThis.chrome = { ...realChrome, runtime: { ...realChrome.runtime, id: undefined } }
        const atInvalidate = marks.length
        await sleep(5200) // 生きていれば2回は回る長さ。ここで0回なら本当に止まっている
        const after = marks.length - atInvalidate
        check('BK 🔴 無効化した後はリスト取得が1回も起きない', after === 0, `無効化後 ${after} 回`)

        // --- ③ 内部タイマーが残っていない（finally の張り直しを通っていない） ---
        check('BK 次の目覚ましを張り直していない（止めたつもりで生き残らない）',
            um._sidebarLoopTimer === null, `_sidebarLoopTimer=${um._sidebarLoopTimer}`)

        // --- ④ 後始末フックが1回だけ走る（毎tick走ると cleanup が何度も動く） ---
        const { _resetExtensionAliveForTest, onExtensionInvalidated, checkExtensionAlive } =
            await import(`${SRC}utils/extensionAlive.js`)
        _resetExtensionAliveForTest()
        let fired = 0
        onExtensionInvalidated(() => { fired++ })
        checkExtensionAlive(); checkExtensionAlive(); checkExtensionAlive()
        check('BK 後始末フックは何度検知しても1回だけ', fired === 1, `${fired} 回`)

        // ⑤ 登録が1箇所だけであること。④は「1回の検知で複数回呼ばない」を見るが、
        //    **同じ後始末を2箇所で登録する**ミスは素通りする（実際に一度やった）。
        //    その場合 cleanup が2回走り、動くサムネの解放やモーダル操作が二重に動く。
        const { readFileSync } = await import('fs')
        const mainSrc = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
        const regs = (mainSrc.match(/^\s*onExtensionInvalidated\(/gm) || []).length
        check('BK 後始末の登録は1箇所だけ（二重登録で cleanup が2回走らない）', regs === 1, `${regs} 箇所`)
        // 登録はループを起こす前に済んでいること（検知は1回で打ち止め＝先に気付かれると永久に走らない）
        const regAt = mainSrc.search(/^\s*onExtensionInvalidated\(/m)
        const loopAt = mainSrc.indexOf('startSidebarLoop()')
        check('BK 後始末の登録がループ開始より前にある', regAt >= 0 && loopAt >= 0 && regAt < loopAt,
            `登録=${regAt} / ループ開始=${loopAt}`)

        um.destroySidebarLoop()
    } finally {
        globalThis.chrome = realChrome
        const { _resetExtensionAliveForTest } = await import(`${SRC}utils/extensionAlive.js`)
        _resetExtensionAliveForTest()
    }
}

/** D5: 手動更新の後に位相が数え直されるか */
async function d5() {
    const I = 4000
    const { um, marks } = build(4, 200)
    um.startSidebarLoop()
    await sleep(2500) // 次回まで残り約1.5秒のところで
    um.resetSidebarSchedule() // 手動更新の完了相当
    const t0 = Date.now()
    await sleep(I + MIN_LOADING_MS + 800)
    um.destroySidebarLoop()
    const first = marks.find((t) => t > t0)
    const ok = first && Math.abs(first - t0 - I) < 300
    check('D5 手動更新の後は「そこから1周期後」に取得する', !!ok,
        first
            ? `リセットから ${((first - t0) / 1000).toFixed(2)}s 後（期待 ${(I / 1000).toFixed(2)}s。リセット前の残り約1.5sではない）`
            : '取得されなかった')
}

/** 破棄後にページが生き残った場合（bfcache 復帰・遷移キャンセル）、開き直しで復活するか */
async function revive() {
    const I = 2000
    const { um, marks } = build(2, 200)
    um.startSidebarLoop()
    await sleep(500)
    um.destroySidebarLoop() // cleanup 相当
    await sleep((I + MIN_LOADING_MS) * 2)
    check('破棄後は取得が止まる', marks.length === 0, `取得 ${marks.length} 回`)

    um.resetSidebarSchedule() // 開き直し相当
    await sleep((I + MIN_LOADING_MS) * 2 + 400)
    um.destroySidebarLoop()
    check('破棄後もページが生きていれば開き直しで復活する', marks.length >= 1,
        `復活後 ${marks.length} 回`)
}

/** ループが二重にならないか（start 連打・取得中の start）*/
async function noDouble() {
    const I = 2000, F = 1500
    const { um, marks } = build(2, F)
    um.startSidebarLoop()
    um.startSidebarLoop()
    um.startSidebarLoop()
    await sleep(I + 300) // 取得中（await 中）＝_sidebarLoopTimer は null のはず
    um.startSidebarLoop()
    um.startSidebarLoop()
    await sleep((I + F) * 3)
    um.destroySidebarLoop()
    const p = periods(marks)
    const expect = I + Math.max(F, MIN_LOADING_MS)
    const ok = p.length >= 2 && p.every((x) => Math.abs(x - expect) < 300)
    check('start を連打・取得中に呼んでもループは1本のまま', ok,
        `周期: ${fmt(p)}（期待 ${(expect / 1000).toFixed(2)}s。2本になると半分の間隔が混ざる）`)
}

/** 取得中に閉じても、自分のセッションは閉じられるか（スピナー固着の防止＝D7の論理部分）*/
async function sessionOnClose() {
    const I = 2000, F = 1500
    const { appState, loadingManager, um } = build(2, F)
    um.startSidebarLoop()
    await sleep(I + 300) // 取得中
    appState.sidebar.isOpen = false // その最中に閉じる
    await sleep(F + MIN_LOADING_MS + 600)
    um.destroySidebarLoop()
    check('取得中に閉じてもローディングセッションが宙吊りにならない',
        !appState.isLoading() && !loadingManager.getCurrentSessionId(),
        `isLoading=${appState.isLoading()} / sessionId=${loadingManager.getCurrentSessionId()}`)
}

/**
 * D6: サイドバーの更新ループに「裏タブでは走らない」ガードが混入していないこと。
 *
 * これは実ブラウザでの挙動テストにできない。CDP で操作しているページは Chrome が
 * 常に visible 扱いにするため、自動化から本物の非表示状態を作れない
 * （別タブ前面化・ウィンドウ最小化・Page.setWebLifecycleState('frozen') を試して全滅。
 *  Emulation.setPageVisibilityOverride は現行 Chrome に存在しない）。
 *
 * しかし D6 が本当に問うているのは「可視ガードを混入させていないか」なので、
 * ソースを直接検査するほうが挙動テストより決定的。655df9c で意図的に全撤去した仕様を守る。
 */
async function d6Static() {
    const { readFileSync } = await import('fs')
    const um = readFileSync(new URL('../src/managers/UpdateManager.js', import.meta.url), 'utf8')

    // _sidebarTick 本体を切り出す
    const start = um.indexOf('async _sidebarTick()')
    const end = um.indexOf('\n    }', um.indexOf('} finally {', start))
    const tick = start >= 0 && end > start ? um.slice(start, end) : ''
    check('D6 _sidebarTick を特定できる', tick.length > 200, `${tick.length} 文字`)

    const hasVis = /document\.hidden|visibilityState|isVisible\s*\(/.test(tick)
    check('D6 サイドバーの tick に可視ガードが無い（655df9c の仕様）', !hasVis,
        hasVis ? '⚠ 可視判定が混入している。裏タブでリスト取得が止まる＝仕様変更' : '可視判定なし')

    // サムネ側にだけ document.hidden があること（取り違えて消していないかの裏返し）
    // 2026-12-02: サムネのループは services/thumbLoop.js の1つ（kick.com と共通）へ移した。そちらを見る。
    const loopD6 = readFileSync(new URL('../src/services/thumbLoop.js', import.meta.url), 'utf8')
    const thumbHasHidden = /_isBackgroundTab/.test(loopD6.slice(loopD6.indexOf('async _thumbTick'), loopD6.indexOf('_updateOneThumbnailAndWait(id) {')))
    check('D6 サムネ側の document.hidden は残っている（消し違えていない）', thumbHasHidden)

    // visibilitychange リスナーが src 全体で0件であること
    const files = [
        'main.js', 'core/AppState.js', 'managers/UpdateManager.js',
        'managers/LoadingManager.js', 'managers/AutoNextManager.js', 'render/sidebar.js',
    ]
    let listeners = []
    for (const f of files) {
        const s = readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
        if (/addEventListener\(\s*['"]visibilitychange/.test(s)) listeners.push(f)
    }
    check('D6 visibilitychange のリスナーが1つも無い', listeners.length === 0,
        listeners.length ? `混入: ${listeners.join(', ')}` : '0件')

    // --- BH: サイドバーを開いた時の更新が2回走らないこと ---
    //
    // rAF と setTimeout の2経路で更新を撃っている。裏タブで止まっていた rAF は
    // **タブを表に戻した時に遅れて実行される**ので、掛け金が無いとフォールバック完走後に
    // もう一度フル更新が走る（isPerformingManualUpdate は「同時」しか防げない）。
    //
    // ⚠️ **開くパスを固定幅で切り出さないこと**（コメントを足すと窓から押し出される）。
    //    関数名でアンカーし、次の `async function` までを見る。
    const mainSrc = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
    const openStart = mainSrc.indexOf('async function handleSidebarOpenStateChange')
    const openEnd = mainSrc.indexOf('\nasync function ', openStart + 1)
    const openBody = openStart >= 0
        ? mainSrc.slice(openStart, openEnd > openStart ? openEnd : mainSrc.indexOf('\nconst resetSidebarSchedule', openStart))
        : ''
    check('BH handleSidebarOpenStateChange を特定できる', openBody.length > 200, `${openBody.length} 文字`)
    // 「rAF と setTimeout の両方から撃つ」構造自体は維持されていること（＝裏タブでも更新が走る）
    check('BH 裏タブ用のフォールバックが残っている（rAF と setTimeout の両方から撃つ）',
        /requestAnimationFrame\(/.test(openBody) && /setTimeout\(/.test(openBody))
    // 🔴 呼び出し口は1つだけ。2経路がそれぞれ performManualUpdate() を直接呼ぶ形に戻すと落ちる。
    const calls = (openBody.match(/performManualUpdate\s*\(/g) || []).length
    check('BH 🔴 performManualUpdate の呼び出しは1箇所だけ（rAF とフォールバックの二重発火を防ぐ）',
        calls === 1, `${calls}箇所（2箇所なら掛け金が外れている＝タブ復帰時にフル更新が2回走る）`)
    // 正常系（裏タブで rAF が止まる）で警告を出さないこと。利用者が異常と誤解した実績がある。
    check('BH 裏タブのフォールバックで警告を出さない（正常系なので）',
        !/console\.(warn|error)/.test(openBody),
        '⚠️ requestAnimationFrameが実行されなかったため… は正常系。鳴らさない')
}

/**
 * 項目AC-1: 背景タブで手動更新が固まらないこと。
 *
 * updateThumbnailsFromStorage は requestAnimationFrame で始まるため、背景タブでは
 * tick が一度も走らず onComplete が永久に来ない。待っている performManualUpdate が固まり、
 * isPerformingManualUpdate が立ちっぱなしで「押せるのに無反応」になっていた。
 */
async function ac1() {
    const { appState, um } = build(3, 200)

    // 背景タブでは即座に完了扱いになること。
    // ※この判定は getProgramInfos（localStorage 依存＝Node には無い）より手前に無いといけない。
    //   下へ移すとここで例外になるので、順序の入れ替えもこのテストが検出する。
    globalThis.document.hidden = true
    let completed = false, settled = false
    um.updateThumbnail(true, () => { completed = true }, undefined, () => { settled = true })
    globalThis.document.hidden = false
    check('AC-1 背景タブでは updateThumbnail が即座に完了通知を返す（固まらない）',
        completed && settled, `onComplete=${completed} / onSettled=${settled}`)

    // 待ち上限が定義され、ローディングのタイムアウトより手前で切れること
    const c = await import(new URL('../src/config/constants.js', import.meta.url).href)
    const ok = Number.isFinite(c.manualThumbWaitMaxMs)
        && c.manualThumbWaitMaxMs > 0
        && c.manualThumbWaitMaxMs < c.loadingSessionTimeoutMs
    check('AC-1 サムネ待ちの上限がローディングのタイムアウトより手前にある', ok,
        `manualThumbWaitMaxMs=${c.manualThumbWaitMaxMs} / loadingSessionTimeoutMs=${c.loadingSessionTimeoutMs}`)

    // 手動更新が「待ちっぱなし」にならないこと。
    // 完了通知が一切来ない状況（＝待っている最中にタブが背景へ回り rAF が止まった状態）を作る。
    // 上限は実運用30秒なので、検証用に 600ms へ短縮して打ち切りが効くことを確かめる。
    um._manualThumbWaitMs = 600
    um.updateSidebar = async () => null                // ネットワークは出さない
    um.updateThumbnail = () => { /* 完了通知を一切呼ばない */ }
    const t0 = Date.now()
    const p = um.performManualUpdate()
    const raced = await Promise.race([p.then(() => 'done'), sleep(4000).then(() => 'hang')])
    const elapsed = Date.now() - t0
    check('AC-1 完了通知が来なくても手動更新が上限で打ち切られる', raced === 'done',
        raced === 'done' ? `${elapsed}ms で完了（上限600msで打ち切られた）` : '4秒待っても抜けない＝固まっている')
    check('AC-1 手動更新の多重防止フラグが残らない（次回以降も押せる）',
        um.isPerformingManualUpdate === false, `isPerformingManualUpdate=${um.isPerformingManualUpdate}`)
    appState.sidebar.isOpen = false
}

/** 項目AC-2: 設定の保存が「サイドバーの開閉状態・幅」を書き込まないこと */
async function ac2() {
    const { saveOptions } = await import(new URL('../src/services/storage.js', import.meta.url).href)
    let written = null
    globalThis.chrome.storage.local.set = (obj, cb) => { written = obj; if (cb) cb() }
    await saveOptions({
        updateProgramsInterval: '60', programsSort: 'active', sidebarTheme: 'dark',
        isOpenSidebar: true, sidebarWidth: 480,
    })
    const keys = Object.keys(written || {})
    check('AC-2 設定保存が isOpenSidebar を書き込まない', !keys.includes('isOpenSidebar'),
        `書き込まれたキー: ${keys.join(', ')}`)
    check('AC-2 設定保存が sidebarWidth を書き込まない', !keys.includes('sidebarWidth'))
    check('AC-2 本来の設定はちゃんと書き込まれる',
        keys.includes('updateProgramsInterval') && keys.includes('sidebarTheme'))
}

/**
 * R-1: サムネ更新も常設ループ1本になったことの検証。
 *
 * 旧実装は番組数ぶんの自己連鎖タイマー＋世代トークン（_thumbGen）で、stop→即再開の境界で
 * 二重化する「ゴースト連鎖」を世代照合で押さえていた。作り直さない構造にして発生源ごと消した。
 * ドリフト（番組ごとに更新タイミングがばらける）は「完了時点＋20秒」という期限の持ち方で
 * 表現されるので、タイマーが1本でも保たれる——それをここで確かめる。
 */
async function r1(cards = 4, cycleSec = 2, workMs = 200) {
    const { appState, um } = build(60, 0)   // サイドバー側は動かさない
    um.options.updateThumbnailInterval = cycleSec
    appState.sidebar.isOpen = true

    // DOM を差し替えてカードを模す
    // ⚠️ style を持たせること。本物の要素には必ずあり、setProgramContainerWidth が
    //    カードの拡縮倍率（--nns-card-scale）をここへ書く。無いと描画系の検査が丸ごと落ちる。
    const container = { id: 'liveProgramContainer', children: [], style: mockStyle(), contains: (el) => container.children.includes(el) }
    const els = Array.from({ length: cards }, (_, i) => ({ id: String(1000 + i) }))
    container.children = els
    globalThis.document.getElementById = (q) =>
        q === 'liveProgramContainer' ? container : (els.find((e) => e.id === q) || null)

    const marks = []   // [id, 時刻]
    um._fetchLiveThumbIfPendingYoung = async () => {}
    um._updateOneThumbnailAndWait = async (id) => { marks.push([id, Date.now()]); await sleep(workMs) }

    um.startThumbnailLoop()
    um.startThumbnailLoop()      // 連打しても増えないこと
    const cycleMs = cycleSec * 1000
    await sleep(cycleMs * 2 + (cycleMs + workMs) * 2 + 600)
    um.destroyThumbnailLoop()

    check('R-1 全カードが更新される', new Set(marks.map((m) => m[0])).size === cards,
        `更新された番組 ${new Set(marks.map((m) => m[0])).size} / ${cards}`)

    // 同一番組の周期＝間隔＋作業時間 になっているか（ドリフトの根拠）
    const per = new Map()
    for (const [id, t] of marks) { if (!per.has(id)) per.set(id, []); per.get(id).push(t) }
    const periods = []
    for (const ts of per.values()) for (let i = 1; i < ts.length; i++) periods.push(ts[i] - ts[i - 1])
    const expect = cycleMs + workMs
    const ok = periods.length > 0 && periods.every((p) => Math.abs(p - expect) < 400)
    check('R-1 同一番組の周期が「間隔＋作業時間」（ドリフトが保たれている）', ok,
        periods.length ? `実測 ${periods.map((p) => (p / 1000).toFixed(2) + 's').join(', ')}（期待 ${(expect / 1000).toFixed(2)}s）` : '2周目まで到達せず')

    // ⚠️ ここには以前「初回の位相が分散している」という検査があったが、**機械的な位相分散は
    //    撤去した**（利用者判断・2026-08-01。doc/09 項目BD）。分散は「同時に取ると帯域を分け合って
    //    遅くなる」という誤った前提の細工で、実際の重さは相手の応答待ちなので重ねてよい。
    //    ズレは「各番組の取得が終わってから20秒」で自然に生まれる（上の周期の検査がそれを見ている）。
    //    初回は全員同じ期限になるのが**正しい姿**なので、分散を要求する検査は残さない。
    const firsts = [...per.values()].map((ts) => ts[0]).sort((a, b) => a - b)
    const spread = firsts.length > 1 ? firsts[firsts.length - 1] - firsts[0] : 0
    check('R-1 初回は全番組をまとめて取りにいく（機械的な位相分散はしない）', spread < cycleMs * 0.5,
        `先頭と末尾の差 ${(spread / 1000).toFixed(2)}s（1周期 ${cycleSec}s）`)

    // 閉じている間は動かないこと
    marks.length = 0
    appState.sidebar.isOpen = false
    um.startThumbnailLoop()
    await sleep(cycleMs * 2 + 500)
    um.destroyThumbnailLoop()
    check('R-1 サイドバーを閉じている間はサムネを更新しない', marks.length === 0, `更新 ${marks.length} 回`)

    // 閉→開で復活すること
    appState.sidebar.isOpen = true
    um.startThumbnailLoop()
    await sleep(cycleMs * 2 + workMs + 600)
    um.destroyThumbnailLoop()
    check('R-1 開き直すとサムネ更新が復活する', marks.length >= 1, `復活後 ${marks.length} 回`)

    // 世代トークンが消えていること（構造の保証）
    const { readFileSync } = await import('fs')
    // ループは services/thumbLoop.js へ移した（2026-12-02）。両方を見る（UpdateManager だけ見ていると何も確かめていない）。
    const src = readFileSync(new URL('../src/managers/UpdateManager.js', import.meta.url), 'utf8')
        + readFileSync(new URL('../src/services/thumbLoop.js', import.meta.url), 'utf8')
    check('R-1 サムネ側の世代トークン・番組ごとタイマーが消えている',
        /_thumbLoopTimer/.test(src) && !/_thumbGen|_thumbTimers|_scheduleThumbCycle/.test(src),
        '_thumbGen / _thumbTimers / _scheduleThumbCycle の残存なし')
}

/**
 * AZ: 新番組のサムネイルが出るまで。
 *
 * ① ライブサムネを持たない番組（チャンネル等）は、カードが先に立つと**そのカードに触れる経路が
 *    サムネ更新ループしか無い**。そこが「loading.gif の時だけ戻す」だったため、繋ぎ画像を
 *    アイコンに変えた瞬間に絵が永久に出なくなった（実測: 改修前58秒 → 出ない・更新ボタンも効かない）。
 * ② notifybox が先に見つけた新番組は storage に居ないため、ライブサムネの追撃が始まらず
 *    フォローAPI（20〜101秒遅い）を待っていた。
 */
/**
 * CJ. 補完が1回失敗しただけでライブサムネが巻き戻らないか。
 *
 * 【何が起きていたか（利用者報告・2026-08-10／再現済み）】
 * 一覧APIは**縦型配信や固定画像運用のライブスクショを listing-thumbnail プロキシに包んで**返す。
 * その形は意図的に弾いている（doc/09 項目AA）ので、詳細APIでの補完に回る。
 * ところが `upsertProgramInfos` はレコードを**丸ごと置き換える**ので、
 * 詳細APIが一瞬返らなかった周期に**前回埋まったURLが消えた**。
 * その後は `applyProgramInfoToCard` が `data-src` をアイコンへ戻し、表示もアイコンに戻る。
 */
/**
 * CK. 拡張の画像（更新ボタン・オプション・ローディング）が、サイドバーを出す全ページから読めること。
 *
 * 【なぜ要るか】`web_accessible_resources.matches` を「全ホスト」から2ホストへ絞った（2026-08-10）。
 * 絞りすぎると **画像だけが 404 になる**。例外は出ず、ボタンが空欄・繋ぎ画像が出ない、
 * という形でしか気付けない。広すぎると審査で理由を聞かれる。**両方向を固定する。**
 *
 * ⚠️ ここに全ホストのワイルドカード（アスタリスク＋スラッシュ＋アスタリスク）を
 *    そのまま書かないこと。**その並びがブロックコメントの終端**になり、
 *    ファイルが構文エラーになる（2026-08-10 に踏んだ）。
 */
/**
 * CL. 新着番組が「いきなり上位に入って、じわじわ落ちる」のを直したこと。
 *
 * 初回は前回値が無いので `累計来場者 ÷ 経過分` で仮置きするが、推定同接はそれに
 * `min(W, 経過分)` を掛けるので**経過分どうしが打ち消し合い、推定同接＝累計来場者**になる。
 * ニコ生の来場者は入ってすぐ閉じた人も数えるため、新着は実際の数倍で出る。
 * 以前はその仮置きを普通に均していたので、**根拠の弱い値が20分居座っていた。**
 */
/**
 * CM. 表示順序「おすすめ」。見た回数の多い配信者を上に出す。
 *
 * 🔴 **いちばん危ないのはキーの食い違い。** 記録する側（視聴ページの埋め込みデータ／URL）と
 *    カード側（programInfo）で**別々にキーを作っている**。文字列がずれても例外は出ず、
 *    ただ全部 0 のまま並ぶ。実機では「おすすめにしても何も変わらない」としか見えない。
 */
async function recommendOrder() {
    console.log('=== CM 表示順序「おすすめ」（よく見る配信者を上に・点数制） ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const sb = rd('render/sidebar.js')
    const kpc = stripComments(rd('kickPage.js'))
    const mn = stripComments(rd('main.js'))
    const wh = stripComments(rd('services/watchHistory.js'))

    const { orderComparator, compareByWatchCount } = await import('../src/utils/programOrder.js')

    // --- ① 比較器: 回数の多い順、同点は人気順 ---
    const card = (watch, point, beginAt = 0) => ({
        dataset: { watchCount: String(watch) },
        getAttribute: (k) => (k === 'active-point' ? String(point) : String(beginAt)),
    })
    check('CM ① 回数が多いほど上',
        compareByWatchCount(card(5, 1), card(2, 999)) < 0, '回数が第1キー')
    check('CM ② 同じ回数なら人気順（推定同接の多い順）',
        compareByWatchCount(card(3, 10), card(3, 99)) > 0)
    // 🔴 全員 0 でも並びが決まること。決まらないと毎周期入れ替わってちらつく。
    check('CM ③ 履歴が空（全員0）でも人気順で決まる',
        compareByWatchCount(card(0, 10), card(0, 99)) > 0
        && compareByWatchCount(card(0, 99), card(0, 10)) < 0)
    check('CM 表示順序の解釈は orderComparator ただ1つ',
        orderComparator('recommend') === compareByWatchCount)

    // --- 🔴 ④ キーの作り方が両側で一致すること ---
    const { ownerKeyOf, currentOwnerKeyOnKickPage } = await import('../src/services/watchHistory.js')
    check('CM ④ ニコ生: カード側のキー',
        ownerKeyOf({ contentOwner: { id: '10856175' } }) === 'nico:10856175')
    check('CM ④ Kick: カード側のキー',
        ownerKeyOf({ service: 'kick', contentOwner: { id: 'someone' } }) === 'kick:someone')
    // 記録側（URL）とカード側が同じ文字列になること
    check('CM 🔴 ④ Kick: 記録側とカード側のキーが一致する',
        currentOwnerKeyOnKickPage('https://kick.com/someone')
        === ownerKeyOf({ service: 'kick', contentOwner: { id: 'someone' } }),
        'ずれても例外は出ず、全部 0 のまま並ぶだけ')
    check('CM ④ Kick: 大文字のURLでも同じキーになる',
        currentOwnerKeyOnKickPage('https://kick.com/SomeOne') === 'kick:someone')
    for (const url of ['https://kick.com/', 'https://kick.com/browse', 'https://kick.com/categories/x',
        'https://kick.com/someone/videos', 'https://example.com/someone']) {
        check(`CM ④ チャンネルページ以外は数えない: ${url}`,
            currentOwnerKeyOnKickPage(url) === '')
    }
    // ニコ生側は埋め込みデータの `/user/<数字>` を読む（2026-08-10 実測の形）
    check('CM ④ ニコ生: 記録側は埋め込みデータの user ID を読む',
        /\/\\\/user\\\/\(\\d\+\)\//.test(wh) || /\\\/user\\\/\(\\d\+\)/.test(wh),
        'program.supplier.pageUrl から取る（詳細APIを叩かない）')
    check('CM ④ ニコ生: 詳細APIを叩いていない',
        !/fetchProgramInfo/.test(wh), 'ページに最初から入っているので取得は不要')

    // --- ⑤⑥⑦ 記録の作法 ---
    // 🔴 **条件式の「形」を写さないこと。** 条件を1つ足しただけで、実装は正しいのに落ちる
    //    （2026-08-10 にリロード判定を足して実際に落ちた。この型は今日だけで5回目）。
    //    見たいのは「記録の呼び出しが自動移動の判定に守られているか」だけ。
    // ⚠️ **狙うのは「起動時の記録」だけ。** kick.com には SPA 用の突き合わせからの呼び出しも
    //    あり、あちらは**わざと**自動移動を見ない。素朴に最初の `recordWatch(` を拾うと
    //    そちらに当たって誤検知する（この検査を書いた時に実際に踏んだ）。
    //    起動時のものだけが `await` つき。
    const guardOf = (src) => {
        const lines = src.split('\n')
        const hits = lines.map((l, i) => [l, i]).filter(([l]) => /await recordWatch\(/.test(l))
        if (hits.length !== 1) return `（await つきの呼び出しが ${hits.length} 件）`
        const i = hits[0][1]
        return lines.slice(Math.max(0, i - 1), i + 1).join(' ')  // 呼び出し行とその1つ前
    }
    check('CM 🔴 ⑤ 自動移動で飛んできた分は数えない（ニコ生）',
        /consumeAutoNextHopMark/.test(guardOf(mn)), guardOf(mn).trim().slice(0, 100))
    check('CM 🔴 ⑤ 自動移動で飛んできた分は数えない（kick.com）',
        /arrivedByAutoNext/.test(guardOf(kpc)), guardOf(kpc).trim().slice(0, 100))
    // 🔴 突き合わせ側で arrivedByAutoNext を見ないこと。あれはずっと true のまま残るので、
    //    飛んできた後に**自分で選んだ**チャンネルまで数えられなくなる。
    check('CM 🔴 ⑤ SPA の突き合わせでは arrivedByAutoNext を見ない',
        !/ownerKey !== lastCountedOwnerKey[\s\S]{0,200}?arrivedByAutoNext/.test(kpc),
        'あれは「来た時」の話。ずっと true なので、後で自分で選んだ分まで数えなくなる')
    // ⚠️ 固定幅（{0,200}）で見ないこと。間の行が少し長くなっただけで、順序は正しいのに落ちた（2026-12-02）。init の中で位置を比べる。
    const initForMark = kpc.slice(kpc.indexOf('async function init()'))
    const iMark = initForMark.indexOf('lastCountedOwnerKey = firstOwnerKey')
    const iRecon = initForMark.indexOf('\n    startReconciler()')
    check('CM ⑤ 最初のチャンネルの印は突き合わせを始める前に置く',
        iMark >= 0 && iRecon >= 0 && iMark < iRecon,
        `印 ${iMark} / 突き合わせ ${iRecon}。印が空のまま回ると、飛んできた先を数えてしまう`)
    // 🔴 **リロードだけを弾くこと。** 「そのタブで既に見た相手」を弾く形にすると、
    //    同じ配信者を続けて開いた時まで弾かれ、**何回開いても増えない**（実機で発覚）。
    check('CM ⑥ リロードでは数えない', /isPageReload/.test(wh))
    check('CM 🔴 ⑥ 「既に見た相手」では弾かない（続けて開いても数える）',
        !/countedInThisTab|sessionStorage/.test(wh),
        'タブ単位で弾くと、同じ配信者を続けて開いた時に回数が伸びない')
    for (const [page, src] of [['ニコ生ページ', mn], ['kick.com', kpc]]) {
        check(`CM ⑥ ${page} がリロード判定を通している`, /isPageReload\(\)/.test(src))
    }
    // ⚠️ 並べ替えの**書き方**（Map か素のオブジェクトか）を写さないこと。2026-08-10 に
    //    保存の作りを変えた時、実装は正しいのにここだけ落ちた。見たいのは2つだけ:
    //    「上限があること」と「落とす順が最後に見た時刻であること」。
    // 2026-12-20: 一覧の画面で直した時刻（editedAt）も「最後」として数えるようにした（doc/09 項目DN のレビュー 11）。並べ方の動きは DN の検査が実際に確かめる
    check('CM ⑦ 上限を超えたら最後に見た（直した）のが古い順に落とす',
        /watchHistoryMaxOwners/.test(wh) && /sort\(\(a, b\) => lastOf\(a\) - lastOf\(b\)\)/.test(wh)
        && /const lastOf = \(k\) => Math\.max\(Number\(raw\[k\]\.lastAt\) \|\| 0, Number\(raw\[k\]\.editedAt\) \|\| 0\)/.test(wh))

    // 🔴 保存先。localStorage だとニコ生と kick.com で履歴が別々になる。
    check('CM 🔴 保存は chrome.storage.local（localStorage を使わない）',
        /chrome\.storage\.local/.test(wh) && !/localStorage/.test(wh),
        'localStorage はオリジンごと＝両ページで履歴が分かれる')

    // --- ⑧ 並び替えの規則が1本であること ---
    const srt = stripComments(rd('utils/sorting.js'))
    check('CM 🔴 ⑧ sortPrograms は orderComparator を使う（独自に分岐しない）',
        /orderComparator\(sortType\)/.test(srt) && !/sortType === 'active'/.test(srt),
        '_sortOrderChanged と食い違うと毎周期 replaceChildren と FLIP が走る')

    // --- 設定 ---
    check('CM 設定に「よく見る順」がある（🔴 値は recommend のまま）',
        /name="programsSort" value="recommend"/.test(sb)
        && /<label for="programsSort3">よく見る順<\/label>/.test(sb)
        && !/>おすすめ<\/label>/.test(sb),
        'ラベルと値を一緒に変えないこと。値を変えると保存済みの設定が無効になる')
    check('CM 既存の値を変えていない（保存済みの設定が無効にならない）',
        /name="programsSort" value="newest"/.test(sb) && /name="programsSort" value="active"/.test(sb))
    // ⚠️ **数えるのは「書き手」であって、名前の出現数ではない**（2026-08-13 に踏んだ）。
    //    生の出現数を数えていたので、説明コメントで属性名に触れただけで落ちた。
    check('CM カードが回数を持つ（書き手は applyRankAttributes だけ）',
        /setAttribute\('data-watch-count'/.test(sb)
        && (sb.match(/setAttribute\('data-watch-count'/g) || []).length === 1)
    // 🔴 **視聴点数は画面に出さない**（1.20.3 で撤去・doc/09 項目CM-2）。
    //    「7pt」は実機で数え方を見るためのテスト表示で、**自作用語がそのまま出ていた**もの。
    //    値は並べ替え専用として残っている（上の data-watch-count）。出し直すなら設定にすること。
    //    ⚠️ 消し忘れやすいので**3箇所ぜんぶ**見る。CSS だけ残っても気付けない。
    const cssForBadge = rd('styles/main.css')
    check('CM 🔴 視聴点数を画面に出していない（テスト表示の 7pt）',
        !/watch_count_badge/.test(sb) && !/watch_count_badge/.test(cssForBadge)
        && !/\+ 'pt'/.test(sb),
        'sidebar.js のバッジ生成／点数の書き込み／main.css の .watch_count_badge')
    // 実物のカードでも見る。**ソースの正規表現だけでは、別の名前で出し直された時に素通りする。**
    {
        const { installMockDom } = await import('./mock-dom.mjs')
        const domForBadge = installMockDom()
        try {
            const { makeProgramElement } = await import('../src/render/sidebar.js')
            const card = makeProgramElement({
                id: 'lv1', title: 't', providerType: 'user',
                contentOwner: { id: 'u1', name: 'n', icon: 'https://icon/1.png' },
                thumbnailUrl: 'https://dlive.nicovideo.jp/live/1/screenshot/1.jpg',
                isMemberOnly: false,
                onAirTime: { beginAt: new Date(Date.now() - 60000).toISOString() },
            }, { loadingImageURL: 'l.gif', watchPageBaseUrl: 'https://live.nicovideo.jp/watch/' })
            // 🔴 空振り防止。querySelector が何も返せない土台だと、下の「無い」は当たり前になる。
            check('CM （空振り防止）実物のカードから配信者名を引ける',
                !!(card && card.querySelector && card.querySelector('.provider_name')))
            check('CM 🔴 実物のカードに視聴点数のバッジが無い',
                !!card && !card.querySelector('.watch_count_badge'))
        } finally {
            domForBadge.restore()
        }
    }
    const oh = stripComments(rd('handlers/optionsHandler.js'))
    // --- 点数制（2026-08-10・利用者要望「長く見た番組に加点」）---
    const { watchPointIntervalMs, watchPointMaxPerVisit } = await import('../src/config/constants.js')

    // 🔴 旧版のデータ（回数）を点数として引き継ぐこと。移行が無いと貯めた記録がゼロに戻る。
    check('CM 🔴 旧版の count を points として読み込む（移行）',
        wh.includes('v.points != null ? v.points : v.count'),
        '移行が無いと、貯まっていた記録が消える')
    check('CM 加点は上限つき（付けっぱなしのタブが稼ぎ続けない）',
        /watchPointMaxPerVisit/.test(wh) && watchPointMaxPerVisit > 0 && watchPointMaxPerVisit <= 20,
        '上限=' + watchPointMaxPerVisit)
    check('CM 加点の間隔が現実的（分単位）',
        watchPointIntervalMs >= 60000, watchPointIntervalMs + 'ms')
    // 🔴 **満点までの時間を固定する**（利用者判断・2026-08-11: 25分 → 60分）。
    //    満点は「刻み × 上限」で決まるので、**どちらか片方を動かしただけで黙って変わる。**
    //    間隔にも上限にも個別のガードはあるが、その積は誰も見ていなかった。
    const fullMarksMin = (watchPointIntervalMs / 60000) * watchPointMaxPerVisit
    check('CM 🔴 1回の視聴が満点になるまで 60分',
        Math.abs(fullMarksMin - 60) < 1e-9,
        `${fullMarksMin}分（${watchPointIntervalMs / 60000}分ごと × 上限${watchPointMaxPerVisit}）`)
    // 🔴 **満点の「価値」も別に固定する**（利用者報告・2026-08-12: 開くだけ1点に対して長時間視聴が軽い）。
    //    上の積だけでは、刻みと上限を同時にいじると通ってしまう（実際 6点→11点へ上げた変更が
    //    積を保ったまま入った）。**満点までの時間と満点の価値は別の話**なので両方見る。
    check('CM 🔴 満点の価値は 11点（開くだけの11倍）',
        watchPointMaxPerVisit + 1 === 11,
        `1回の視聴で最大 ${watchPointMaxPerVisit + 1}点（開いた1点＋見続けた${watchPointMaxPerVisit}点）`)
    // 裏タブでも加点する（利用者判断・2026-08-10。音声だけ聞く使い方があるため）。
    check('CM 裏タブでも加点する（可視判定で止めない）',
        !/visibilityState/.test(wh), '止めると音声だけ聞いている時間が入らない')
    check('CM 両ページが加点タイマーを始める',
        /startDwellPoints\(/.test(mn) && /startDwellPoints\(/.test(kpc))

    // 点数の積み上げを実物で確かめる（開いた分＋見続けた分）。
    // 🔴 **保存が残るスタブを用意すること。** 全体のスタブは `get`/`set` が何もしない空実装で、
    //    そのままだと毎回 0 から数え直して「1点しか入らない」と出る＝実装ではなく土台のせい。
    const { recordWatch, getWatchPoints } = await import('../src/services/watchHistory.js')
    const realChromeForPoints = globalThis.chrome
    const box = {}
    globalThis.chrome = {
        ...realChromeForPoints,
        storage: {
            local: {
                get: async (k) => (k in box ? { [k]: box[k] } : {}),
                set: async (o) => { Object.assign(box, o) },
                remove: async (k) => { delete box[k] },
            },
            onChanged: { addListener: () => {} },
        },
    }
    try {
        const K = 'nico:pointtest'
        await recordWatch(K, 1)          // 開いた
        await recordWatch(K, 1)          // 5分たった
        await recordWatch(K, 1)          // さらに5分
        check('CM 点数が積み上がる（開いた1点＋見続けた2点）', getWatchPoints(K) === 3,
            String(getWatchPoints(K)))
        await recordWatch(K, 0)
        check('CM 0点や負の加点は受け付けない', getWatchPoints(K) === 3, String(getWatchPoints(K)))

        // 🔴 **他のタブの加点を消さないこと**（利用者報告「点数が減る」）。
        //    保存を読み直さずにメモリの表を丸ごと書くと、別タブの加点が消える。
        box.watchCounts = { ...(box.watchCounts || {}), 'nico:other': { points: 9, lastAt: 1 } }
        await recordWatch(K, 1)
        const other = (box.watchCounts || {})['nico:other']
        check('CM 🔴 別のタブが足した点を消さない（点数が減らない）',
            !!other && other.points === 9, JSON.stringify(other))
    } finally {
        globalThis.chrome = realChromeForPoints
    }

}

/**
 * CO. 推定同接を「直近 W 分に入ってきた人数」で出す。
 *
 * 以前は「直近2分の到着レート × W」で、**2分の観測を20倍に引き伸ばして**いた。
 * 利用者が他サイトと比べて3つの破綻を報告（2026-08-10）:
 *   来場70人の番組が推定5人 / 累計200人の番組が推定800人 / 同じ番組が 2600→1800
 * どれも引き伸ばしが原因で、窓で数えれば起きない。
 */
async function windowedConcurrent() {
    console.log('=== CO 推定同接を「直近 W 分に入ってきた人数」で出す ===')
    const { estimateConcurrentViewers } = await import('../src/utils/momentum.js')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const st = stripComments(rd('services/storage.js'))
    const { viewerSampleMinGapMs, viewerSampleMaxAgeMs, viewerSampleMaxCount } =
        await import('../src/config/constants.js')

    const W = 40
    const T = 1700000000000
    const prog = (viewers, elapsedMin, samples) => ({
        providerType: 'user', viewers,
        onAirTime: { beginAt: new Date(T - elapsedMin * 60000).toISOString() },
        ...(samples ? { viewerSamples: samples } : {}),
    })
    const est = (info) => estimateConcurrentViewers(info, T, W)
    // 一定の流入が続く履歴を作る
    const steady = (perMin, minutes) => {
        const s = []
        for (let m = minutes; m >= 0; m -= 5) s.push([T - m * 60000, Math.round(perMin * (minutes - m))])
        return s
    }

    // --- ① 放送が W より若い＝まだほとんど誰も帰っていない ---
    // ⚠️ **累計ぴったりを要求しないこと**（2026-08-11・doc/09 項目CQ）。
    //    場合分け（「W より若ければ累計そのもの」）を持っていた頃は完全一致だったが、
    //    その枝は経過が W をまたぐ瞬間に段差を作っていたので消した。今は経過ぶんの減衰が
    //    連続して乗る。ぴったりを求めると場合分けが復活し、段差も一緒に戻ってくる。
    const youngInfo = prog(70, 3, [[T - 180000, 0], [T - 120000, 65]])
    check('CO ① 放送が W より若ければ累計来場者に近い',
        est(youngInfo) >= 70 * 0.85 && est(youngInfo) <= 70 + 1e-9,
        `${est(youngInfo).toFixed(1)} / 累計70（引き伸ばすと 8 になっていた）`)

    // --- 🔴 ② 定常状態では レート×W に収束する（目盛りの校正が保たれる） ---
    const st12 = est(prog(12 * 180, 180, steady(12, 180)))
    check('CO 🔴 ② 定常状態は レート×W に収束（校正が変わらない）',
        Math.abs(st12 - 12 * W) < 12 * W * 0.05, `${Math.round(st12)} / 期待 ${12 * W}`)

    // --- 🔴 ③ 静かな数分で半減しない（利用者報告 2600→1800）---
    const quiet = steady(12, 180)
    quiet[quiet.length - 1] = [T, 12 * 180] // 直近だけ増えていない
    const qv = est(prog(12 * 180, 180, quiet))
    check('CO 🔴 ③ 直近が静かでも大きく下がらない',
        Math.abs(qv - st12) < st12 * 0.1, `静か=${Math.round(qv)} / 通常=${Math.round(st12)}`)

    // --- 🔴 ④ 流入が完全に止まっても 0 にしない（「—」と表示されない）---
    const stalled = []
    for (let m = 120; m >= 0; m -= 5) stalled.push([T - m * 60000, m >= 60 ? Math.round(10 * (120 - m)) : 600])
    const sv = est(prog(600, 120, stalled))
    check('CO 🔴 ④ 直近 W 分の流入が 0 でも 0 にならない',
        sv > 0, `${Math.round(sv)}人（0 だと画面に「計算中」と出る）`)
    check('CO ④ ただし流入が止まれば下がってはいく',
        sv < 600 * 0.5, `${Math.round(sv)} / 累計600`)

    // --- 🔴 ⑤ 一時的な集中を引き伸ばさない（累計を超えない）---
    const burst = []
    for (let m = 180; m >= 0; m -= 5) burst.push([T - m * 60000, m <= 2 ? 200 : 164])
    const bv = est(prog(200, 180, burst))
    check('CO 🔴 ⑤ 一時的な集中を何十分にも引き伸ばさない',
        bv <= 200, `${Math.round(bv)} / 累計200（引き伸ばすと 720 だった）`)

    // --- ⑥ 履歴が足りない時は、覆えている割合で割り戻す ---
    // ⚠️ 長く続いている番組を、**途中から見始めた**状況にすること。累計を小さくすると
    //    上限（累計来場者）に当たって割り戻しが見えない（この検査を書いた時に踏んだ）。
    const partial = []
    for (let m = 10; m >= 0; m -= 5) partial.push([T - m * 60000, 5000 - 12 * m])
    const pv = estimateConcurrentViewers(
        { providerType: 'user', viewers: 5000, onAirTime: { beginAt: new Date(T - 200 * 60000).toISOString() }, viewerSamples: partial },
        T, W,
    )
    check('CO ⑥ 履歴が W に満たなければ割り戻す（過小に出さない）',
        pv > 12 * 10 * 1.5, `${Math.round(pv)} / 10分ぶんの実測は ${12 * 10}（4倍前後まで割り戻る）`)

    // --- ⑦ 履歴が無ければ従来式へ落ちる（初回の1周期）---
    check('CO ⑦ 履歴が無い時も 0 にしない（従来式で代用）',
        estimateConcurrentViewers({ providerType: 'user', viewers: 300, viewerRate: 12, onAirTime: { beginAt: new Date(T - 200 * 60000).toISOString() } }, T, W) > 0)

    // --- ⑧ Kick は実測値。履歴を見ない ---
    check('CO ⑧ Kick は履歴に関係なく実測値',
        estimateConcurrentViewers({ service: 'kick', viewers: 0, concurrentViewers: 777, viewerSamples: [] }, T, W) === 777)

    // --- ⑨ 履歴の記録（保存が膨らまないこと）---
    check('CO ⑨ 間引きの間隔がある（保存が膨らまない）',
        /viewerSampleMinGapMs/.test(st) && viewerSampleMinGapMs >= 60000,
        `${viewerSampleMinGapMs}ms`)
    check('CO ⑨ 古い点を捨てる', /viewerSampleMaxAgeMs/.test(st) && viewerSampleMaxAgeMs > 0)
    check('CO ⑨ 件数の歯止めがある', /viewerSampleMaxCount/.test(st) && viewerSampleMaxCount > 0)
    // W より短いと履歴が足りなくなる。⚠️ 旧「目盛りの最大」ではなく固定値 W と比べる
    //    （2026-08-12 にスライダーを廃止。doc/09 項目CU）。
    const { defaultDwellMinutes, optionKeys } = await import('../src/config/constants.js')
    check('CO 🔴 ⑨ 履歴の保持は W より十分長い',
        viewerSampleMaxAgeMs >= defaultDwellMinutes * 60000 * 3,
        `保持=${viewerSampleMaxAgeMs / 60000}分 / W=${defaultDwellMinutes}分`)

    // --- CU W が固定であること（2026-08-12・「人気順の基準」を廃止した） ---
    // 🔴 **保存値から差し替える経路を復活させないこと。** 復活させると、古い値を持っている
    //    環境だけ違う数字で動く。設定を消しただけでは足りず、読む側も1本にする必要がある。
    const sbSrc = stripComments(rd('render/sidebar.js'))
    check('CU 🔴 W は固定値を直接使う（可変の状態を持たない）',
        /estimateConcurrentViewers\(data, Date\.now\(\), defaultDwellMinutes\)/.test(sbSrc)
        && !/setDwellMinutes/.test(sbSrc),
        '可変にすると、保存値を持つ環境だけ数字が変わる')
    check('CU 🔴 保存対象から外れている（optionKeys に無い）',
        !optionKeys.includes('dwellMinutes') && !optionKeys.some((k) => k.startsWith('dwellScale')),
        `optionKeys=${optionKeys.join(',')}`)
    check('CU 設定 UI から消えている',
        !/name="dwellMinutes"/.test(rd('render/sidebar.js'))
        && !/opt-active-only/.test(rd('render/sidebar.js')))
    for (const [name, f] of [['ニコ生', 'main.js'], ['kick.com', 'kickPage.js'], ['設定ハンドラ', 'handlers/optionsHandler.js']]) {
        check(`CU ${name}に差し替えの配線が残っていない`,
            !/setDwellMinutes|changes\.dwellMinutes|dwellMinutesScale/.test(stripComments(rd(f))))
    }
    check('CU 目盛りと移行は消えている（死にコードを残さない）',
        !/dwellMinutesScale/.test(stripComments(rd('config/constants.js')))
        && !/DWELL_SCALE_MIGRATED_KEY/.test(st))
    // 🔴 渡された info にも書き戻さないと、画面側に履歴が届かず従来式のままになる。
    check('CO 🔴 ⑨ storage が渡された info にも履歴を書き戻す',
        /info\.viewerSamples = appendViewerSample\(/.test(st),
        '保存用のコピーにだけ書くと、画面はいつまでも従来式で出る')

    // --- ⑩ 404 は警告しない（正常な答え）---
    const api = stripComments(readFileSync(new URL('../src/services/api.js', import.meta.url), 'utf8'))
    // 🔴 **200 と 404 の両方を外していること。** 404 は予定どおりの答え（番組が終われば消える）。
    //    200 は「status 200 なのに data が無い」応答で、`API returned status 200` という
    //    意味のない警告が出る（2026-08-17 のレビューで発見。片方だけ外していた）。
    check('CO ⑩ 番組が消えた（404）と中身なし(200)を警告にしない',
        /metaStatus !== 200 && metaStatus !== 404/.test(api),
        '終了確認・サムネ追撃・穴埋めのどれも「まだ在るか」を聞く用途。404 は予定どおりの答え')
    // 🔴 削除の引き金になる値の解釈は厳しく。`Number('404')` を通すと想定外の応答が
    //    「終了の答え」に化けてカードを消す（消しすぎ ≫ 消し足りない）。
    check('CO ⑩-3 meta.status は数値の時だけ採用する',
        /Number\.isFinite\(rawStatus\)/.test(api),
        '緩い変換にすると、文字列や想定外の値が 404 として扱われて番組が消える')
    // 🔴 404（APIの答え）と通信断（答えが無い）を**同じ値にしないこと**。混ぜると終了確認が
    //    「通信が切れただけの番組」を終了とみなして消す（doc/09 項目BF-2）。
    check('CO ⑩-2 通信断は 404 と別の値（metaStatus 0）で返す',
        /metaStatus: 0/.test(api),
        'catch 側を 404 と同じ値にすると、通信断で放送中の番組が消える')
    check('CO ⑩ それ以外の状態コードは今までどおり警告する',
        /handleError\([\s\S]{0,120}?API returned status/.test(api))
}

async function seededRateReplacement() {
    console.log('=== CL 新着の推定同接が、実測が取れ次第すぐ正しい値へ寄ること ===')
    const { estimateConcurrentViewers } = await import('../src/utils/momentum.js')
    const { defaultDwellMinutes } = await import('../src/config/constants.js')

    const T0 = 1000000000000
    const at = (min) => T0 + min * 60000
    const prog = (viewers) => ({ providerType: 'user', viewers, onAirTime: { beginAt: new Date(T0).toISOString() } })

    // --- ⑤⑥⑦ 推定同接そのもの ---
    // 🔴 **2026-08-11 に入口が変わった**（doc/09 項目CQ）。推定は `viewerRate` を読まなくなり、
    //    来場者の履歴（`viewerSamples`）だけから計算する1本の式になった。
    //    ⚠️ ここを「`viewerRate` を渡して確かめる」形に戻さないこと。**その値は今どこにも効かない**ので、
    //       検査は通るのに実物は別の計算をしている、といういちばん悪い形になる。
    const W = defaultDwellMinutes
    /** 一定レートで増える履歴を作る。`[時刻, その時点の累計]` の並び。 */
    const samplesAt = (perMin, fromMin, toMin, base = 0) => {
        const s = []
        for (let m = fromMin; m <= toMin; m += 2) s.push([at(m), base + Math.round(perMin * (m - fromMin))])
        return s
    }
    const withSamples = (viewers, samples) => ({ ...prog(viewers), viewerSamples: samples })

    // --- 🔴 ⑤ 若い番組が沈まないこと（旧: 来場70人の番組が推定5人） ---
    // 経過が W 未満＝まだ誰も帰っていないはずなので、累計に近い値が出る。
    // ⚠️ **累計ぴったりを要求しないこと。** 場合分けを持っていた頃は完全一致だったが、
    //    今は経過ぶんの減衰が乗るので少しだけ小さい。ぴったりを求めると場合分けが復活する。
    const youngCum = 700
    const youngEst = estimateConcurrentViewers(
        withSamples(youngCum, samplesAt(100, 0, 6)), at(7), W)
    check('CL 🔴 ⑤ 経過が W 未満の番組は累計に近い（沈まない）',
        youngEst >= youngCum * 0.8 && youngEst <= youngCum + 1e-9,
        `${youngEst.toFixed(0)} / 累計=${youngCum}。旧実装の引き伸ばしでは 5 になっていた`)

    // 定常に達した番組は レート×W に寄る（目盛りの校正が意味を持つ条件）。
    // ⚠️ 経過は W から導くこと。固定の分数を書くと、既定値を変えた時に落ちる（実際に踏んだ）。
    const steadyEst = estimateConcurrentViewers(
        withSamples(60 * 200, samplesAt(60, 0, 200)), at(200), W)
    check('CL ⑤ 定常に達した番組は レート×W に寄る',
        Math.abs(steadyEst - 60 * W) < 60 * W * 0.1, `${steadyEst.toFixed(0)} / 期待 ${60 * W}`)

    // --- 🔴 ⑦ 累計来場者を超えないこと（利用者報告・2026-08-10） ---
    // 「今見ている人数」が「これまでに入ってきた人数」を超えるのはあり得ない。
    // 直近だけ人が集中した番組（残り時間ぶん引き伸ばすと累計を超える形）で確かめる。
    const burstSamples = samplesAt(0, 0, 176, 164).concat([[at(178), 200], [at(180), 200]])
    for (const w of [10, 45]) {
        const got = estimateConcurrentViewers(withSamples(200, burstSamples), at(180), w)
        check(`CL 🔴 ⑦ 累計来場者を超えない（滞在時間 ${w}分）`,
            got <= 200 + 1e-9, `推定=${got.toFixed(0)} / 累計=200`)
    }
    // 🔴 上限が**常時**効いていたら、それは推定ではなく累計を出しているだけ。素通しも確かめる。
    const passThrough = estimateConcurrentViewers(
        withSamples(12 * 400, samplesAt(12, 0, 400)), at(400), 10)
    check('CL ⑦ 上限に当たらない番組は素通し（上限が常時効いていない）',
        Math.abs(passThrough - 120) < 120 * 0.1 && passThrough < 12 * 400,
        `${passThrough.toFixed(0)} / 期待 120・累計 ${12 * 400}`)
    // ⚠️ Kick は実測値。上限（累計来場者）を持たないので、この処理より前に返ること。
    check('CL ⑦ Kick は累計0でも実測値がそのまま出る',
        estimateConcurrentViewers({ service: 'kick', viewers: 0, concurrentViewers: 900 }, at(180), 10) === 900,
        'Kick に来場者の概念は無い。上限を当てると 0 になる')

    // --- 🔴 ⑥ 通しで、数周期のうちに真値へ寄ること（回帰の砦） ---
    // 立ち上がりで300人 → 以後 12人/分。本当の同接は 12 × Wt = 120。
    // 🔴 **立ち上がりの山を必ず入れること。** 項目CL の症状は「新着がいきなり上位に入り、
    //    じわじわ落ちる」。山を入れないと、寄るのが速いのか単に山が無いのか区別が付かない。
    // ⚠️ 落ち着くまでの時間は W の数倍かかる（山が減衰しきるのに必要）。**W と無関係にはできない。**
    const Wt = 10
    const TRUE = 12 * Wt
    const arrivals = (m) => (m <= 5 ? 60 * m : 300 + 12 * (m - 5))
    let settledAt = null
    for (let m = 6; m <= 60; m += 2) {
        const s = []
        for (let k = 0; k <= m; k += 2) s.push([at(k), arrivals(k)])
        const est = estimateConcurrentViewers(withSamples(arrivals(m), s), at(m), Wt)
        if (settledAt === null && Math.abs(est - TRUE) <= TRUE * 0.05) settledAt = m
    }
    check('CL 🔴 ⑥ 立ち上がりの山が抜けて真値の±5%へ入る', settledAt !== null && settledAt <= 4 * Wt,
        `落ち着いた時刻=${settledAt}分 / 真値=${TRUE} / 上限 ${4 * Wt}分（滞在時間の4倍）`)

}

async function webAccessibleResourcesScope() {
    console.log('=== CK 拡張の画像が、サイドバーを出す全ページから読めること ===')
    const { readFileSync } = await import('fs')
    const rd = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')
    const manifest = JSON.parse(rd('manifest.json'))
    const sw = stripComments(rd('static/sw.js'))
    const code = stripComments(rd('src/main.js')) + stripComments(rd('src/kickPage.js'))

    const hostOf = (pattern) => (String(pattern).match(/^https:\/\/([^/]+)\//) || [])[1] || ''

    // サイドバーを出すページ＝静的な content_scripts ＋ SW が動的に登録する分。
    // 🔴 **動的登録を忘れないこと。** kick.com は必須ホスト権限を避けるため
    //    `chrome.scripting.registerContentScripts` で登録しており、manifest には出てこない。
    const staticHosts = (manifest.content_scripts || []).flatMap((c) => c.matches || []).map(hostOf)
    const dynamicHosts = [...sw.matchAll(/matches:\s*\[([^\]]*)\]/g)]
        .flatMap((m) => [...m[1].matchAll(/'([^']+)'/g)].map((x) => hostOf(x[1])))
    const hosts = [...new Set([...staticHosts, ...dynamicHosts])].filter(Boolean)
    check('CK （空振り防止）サイドバーを出すページを拾えている', hosts.length >= 2, hosts.join(' / '))

    const war = manifest.web_accessible_resources || []
    const warHosts = war.flatMap((w) => w.matches || []).map(hostOf)
    const missing = hosts.filter((h) => !warHosts.includes(h))
    check('CK 🔴 画像の公開先が、サイドバーを出す全ページを覆っている',
        missing.length === 0,
        missing.length ? `覆えていない: ${missing.join(' / ')}（画像だけ 404 になる）` : warHosts.join(' / '))

    const extra = warHosts.filter((h) => !hosts.includes(h))
    check('CK 🔴 必要以上に広げていない（審査で理由を聞かれる）',
        extra.length === 0, extra.length ? `余分: ${extra.join(' / ')}` : 'ちょうど')

    // 実際に getURL で読む画像が、公開している資源のパターンに載っているか。
    const used = [...code.matchAll(/(?:getURL|runtimeUrl)\(\s*'(images\/[^']+)'/g)].map((m) => m[1])
    check('CK （空振り防止）読み込んでいる画像を拾えている', used.length >= 3, used.join(' / '))
    const patterns = war.flatMap((w) => w.resources || [])
    const covered = (f) => patterns.some((p) => {
        const re = new RegExp('^' + p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$')
        return re.test(f)
    })
    const uncovered = [...new Set(used)].filter((f) => !covered(f))
    check('CK 🔴 読み込んでいる画像がすべて公開対象',
        uncovered.length === 0, uncovered.length ? `対象外: ${uncovered.join(' / ')}` : patterns.join(' / '))
}

async function thumbUrlSurvivesFailedFill() {
    const { buildRenderHarness, wireUpdateManager, apiProgram, liveThumbUrl } = await import('./render-harness.mjs')
    console.log('=== CJ 補完が1回失敗してもライブサムネのURLを失わない ===')

    const h = buildRenderHarness({ programsSort: 'newest' })
    const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
    const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
    const NUM = '351143386'
    const stored = () => JSON.parse(globalThis.localStorage.getItem('programInfos') || '[]')
        .find((x) => x.id === 'lv' + NUM)
    const imgOf = () => h.dom.getById(NUM).querySelector('.program_thumbnail_img')

    // 🔴 **補完がまだ必要な形を使うこと。** 放送直後でスクショが未生成の番組は
    //    `listingThumbnail` 自体が空で来る（`warnIfFlippedThumbMissing` のコメントと同じ前提）。
    //
    // ⚠️ **2026-08-17 に土台を差し替えた。** 以前はここに「包まれた縦型URL」を置いていたが、
    //    項目DB で**包みを解いて採用するようにしたので、その形はもう補完を待たずに出る。**
    //    包まれた形のままだと ① が成立せず、この項目が守りたい ③（巻き戻らないこと）まで
    //    確かめられなくなる。**土台だけ替えて、守る対象は変えていない。**
    const prog = apiProgram({ id: 'lv' + NUM, beginAtMs: Date.now() - 30000, thumb: false })
    prog.listingThumbnail = ''
    delete prog.flippedListingThumbnail
    h.state.followPrograms = [prog]
    h.state.notifyRows = [{ id: NUM, title: 'スクショ未生成' }]

    // ① スクショがまだ生成されていない周期＝繋ぎは配信者アイコン
    await run()
    check('CJ ① スクショ未生成の間は配信者アイコン',
        (imgOf().getAttribute('src') || '').includes('icon'), imgOf().getAttribute('src'))
    check('CJ ① （空振り防止）まだライブサムネを持っていない',
        !stored().thumbnailUrl, `保存=${stored().thumbnailUrl}`)

    // ② 詳細APIにスクショが出た周期＝補完されて表示が切り替わる
    h.state.detailThumb = liveThumbUrl(NUM)
    h.ageStorage(60000)
    await run()
    check('CJ ② 補完できたらライブサムネへ切り替わる',
        (imgOf().getAttribute('src') || '').includes('/screenshot/'), imgOf().getAttribute('src'))
    check('CJ ② 保存にもURLが入る', !!stored().thumbnailUrl, `保存=${stored().thumbnailUrl}`)

    // 🔴 ③ ここが本題。**詳細APIが1回返らなかっただけで巻き戻らないこと。**
    h.state.detailFails = true
    h.ageStorage(60000)
    await run()
    check('CJ 🔴 補完が1回失敗しても保存のURLを消さない',
        !!(stored() && stored().thumbnailUrl), `保存=${stored() && stored().thumbnailUrl}`)
    check('CJ 🔴 data-src をアイコンへ戻さない（戻すと syncStaticThumb が表示まで押し戻す）',
        (imgOf().getAttribute('data-src') || '').includes('/screenshot/'),
        `data-src=${imgOf().getAttribute('data-src')}`)
    check('CJ 🔴 表示もライブサムネのまま',
        (imgOf().getAttribute('src') || '').includes('/screenshot/'), imgOf().getAttribute('src'))

    // ④ 失敗が続いても戻らない（1回だけの偶然で通っていないか）
    h.ageStorage(60000)
    await run()
    check('CJ 失敗が2回続いても保たれる', !!(stored() && stored().thumbnailUrl))

    // ⑤ 詳細APIが復活したら、もちろん最新のURLで上書きされる（据え置きが固着しない）
    h.state.detailFails = false
    h.state.detailThumb = 'https://dlive.nicovideo.jp/live/' + NUM + '/screenshot/2.jpg'
    h.ageStorage(60000)
    await run()
    // ⚠️ 一覧が空を返し続けるので補完が入り直す。据え置きが**新しい値を邪魔しない**ことを見る。
    check('CJ 🔴 据え置きが新しいURLの上書きを邪魔しない',
        (stored().thumbnailUrl || '').endsWith('/screenshot/2.jpg'), `保存=${stored().thumbnailUrl}`)

    h.restore()

    // --- ⑥ 書き戻しが破壊的であること（渡された配列がそのまま描画へ回るため） ---
    // ⚠️ 今の作りでは保存レコードを `{ ...info }` から作るので、保存と画面は同じ
    //    オブジェクトに繋がっている＝「保存だけ直って画面はアイコンのまま」は起こり得ない
    //    （空振り検査で壊し方が成立しないことを確認済み）。
    //    ここは**将来その2つが分離された時に鳴らすための杭**。momentum で同じ罠を踏んでいる。
    const { upsertProgramInfos } = await import('../src/services/storage.js')
    globalThis.localStorage.removeItem('programInfos')
    const shot = 'https://dlive.nicovideo.jp/live/999/screenshot/1.jpg'
    const base = { id: 'lv999', title: 'x', providerType: 'user', viewers: 1, comments: 0, onAirTime: { beginAt: new Date().toISOString() } }
    upsertProgramInfos([{ ...base, thumbnailUrl: shot, liveScreenshotThumbnailUrls: { middle: shot } }])
    const passed = { ...base, thumbnailUrl: '' } // 補完に失敗した周期の形
    upsertProgramInfos([passed])
    check('CJ 🔴 渡された info 自身にも書き戻す（保存だけ直っても画面は直らない）',
        passed.thumbnailUrl === shot, `渡した側=${passed.thumbnailUrl}`)
    globalThis.localStorage.removeItem('programInfos')
}

async function newProgramThumb() {
    const { buildRenderHarness, wireUpdateManager, apiProgram, fixedImageUrl } = await import('./render-harness.mjs')
    console.log('=== AZ 新番組のサムネイルが出るまで ===')
    const T = Date.now() - 600000

    // --- ① 静止サムネしか無い番組が、後からでも表示されるか ---
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        // まず notifybox だけが知っている状態でカードを作らせる（サムネURL無し＝繋ぎはアイコン）
        h.state.followPrograms = []
        h.state.notifyRows = [{ id: 555, title: 'ch番組', community_name: 'ch名', thumbnail_url: 'https://icon/ch.jpg', provider_type: 'channel' }]
        await run()
        const img = h.dom.getById('555').querySelector('.program_thumbnail_img')
        check('AZ ① 新着カードの繋ぎは配信者アイコン', img.src === 'https://icon/ch.jpg', img.src)

        // フォローAPIが「絵はあるがライブスクショではない」番組として返す（＝チャンネル番組）。
        // ⚠️ **notifybox の行は残すこと**（lv555 はまだ放送中という設定なので）。空にすると
        //    項目BF の終了判定が働いて正しくカードが消え、この先のサムネ検証が空振りする。
        h.state.followPrograms = [apiProgram({ id: 'lv555', beginAtMs: T, providerType: 'channel', fixedImage: false, thumb: false })]
        h.state.followPrograms[0].listingThumbnail = fixedImageUrl('555')
        await run()
        check('AZ ① 静止サムネが data-src に入る', img.getAttribute('data-src') === fixedImageUrl('555'), img.getAttribute('data-src'))

        // サムネ更新ループが回れば表示される（項目BB で経路を2本にするまでは、ここが唯一の表示経路だった）。
        // 直接表示の経路が先に絵を出してしまうと syncStaticThumb の検証にならないので、繋ぎ画像へ戻して試す
        // （実際にも、読み込み失敗で handleThumbnailError が繋ぎ画像へ落とした後はこの状態になる）。
        img.src = 'https://icon/ch.jpg'
        await new Promise((resolve) => um.updateThumbnail(false, resolve))
        check('AZ ① 🔴 ライブサムネを持たない番組でも、サムネ更新ループが静止サムネを表示する',
            img.src === fixedImageUrl('555'), img.src)
        check('AZ ① 静止サムネは thumbLive=0（動くサムネが最新コマとして混ぜない）',
            img.dataset.thumbLive === '0', img.dataset.thumbLive)
        h.restore()
    }

    // --- ③ 動くサムネへの給餌が返ってこなくても、静止サムネの表示は止まらない ---
    {
        const sb = await import(new URL('../src/render/sidebar.js', import.meta.url).href)
        const { animIngestWaitMaxMs } = await import(new URL('../src/config/constants.js', import.meta.url).href)
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.notifyRows = []
        h.state.followPrograms = [apiProgram({ id: 'lv888', beginAtMs: T })]
        await run()
        const img = h.dom.getById('888').querySelector('.program_thumbnail_img')
        img.src = 'https://old/thumb.jpg'   // 前の絵を表示中ということにする
        // 前からあるカードとして扱う（作ったばかりのカードは TTL の間は取り直さない・makeProgramElement の freshAt）
        delete img.dataset.freshAt

        // 給餌フックが**永久に返らない**（IndexedDB が応答しない環境の再現）
        sb.setAnimThumbnailFeed({ isEnabled: () => true, ingest: () => new Promise(() => {}) })
        try {
            await new Promise((resolve) => um.updateThumbnail(true, resolve))
            await sleep(animIngestWaitMaxMs + 200)
            check('AZ ③ 🔴 給餌が返らなくても静止サムネは表示される（更新ボタンが効かない事故の防止）',
                img.src.includes('/screenshot/'), img.src)
        } finally {
            sb.setAnimThumbnailFeed(null)
            h.restore()
        }
    }

    // --- ② notifybox だけの新番組も storage に載る（＝ライブサムネの追撃が始められる） ---
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.followPrograms = []
        h.state.notifyRows = [{ id: 777, title: '新着', community_name: '配信者', thumbnail_url: 'https://icon/u.jpg', provider_type: 'community' }]
        await run()
        const stored = JSON.parse(globalThis.localStorage.getItem('programInfos') || '[]')
        const seed = stored.find((i) => i.id === 'lv777')
        check('AZ ② 🔴 notifybox だけの新番組も storage に載る（追撃の前提）', !!seed, stored.map((i) => i.id).join(','))
        check('AZ ② 種は最小レコード（ライブサムネ空・user 扱い）',
            !!seed && seed.thumbnailUrl === '' && seed.providerType === 'user')

        // 2026-12-04: 描いた直後にも追撃する（両ページ共通の受け持ち）。この周期は詳細APIにスクショがまだ無いので取れない。
        // その追撃が終わるのを待つ（追撃中はループが重ねて聞かないので、待たずに呼ぶとループの追撃を確かめられない）。
        const storedNow = () => JSON.parse(globalThis.localStorage.getItem('programInfos') || '[]')
        const settleBy = Date.now() + 1000
        while (Date.now() < settleBy && !um._thumbChaser.needed('777', storedNow())) await sleep(10)
        check('AZ ② （空振り防止）描いた直後の追撃は詳細APIを1回叩き、スクショが無いので取れずに終わった',
            h.state.calls.detail === 1 && um._thumbChaser.needed('777', storedNow()) === true, `${h.state.calls.detail} 回`)

        // ループの追撃（取れなかった番組を次の周期にもう一度）が実際に詳細APIを叩き、取れたサムネが storage に入るか
        h.state.detailThumb = 'https://dlive.nicovideo.jp/live/777/screenshot/1.jpg'
        await um._fetchLiveThumbIfPendingYoung('777')
        const after = storedNow().find((i) => i.id === 'lv777')
        check('AZ ② 🔴 フォローAPIを待たずにライブサムネを取得できる',
            !!after && after.thumbnailUrl === h.state.detailThumb, after ? after.thumbnailUrl : '(レコード無し)')
        check('AZ ② ループの追撃は詳細APIを1回だけ叩いた（描いた直後の1回と合わせて2回）', h.state.calls.detail === 2, `${h.state.calls.detail} 回`)
        h.restore()
    }
}

/**
 * BB: 表示経路の二重化と、新着の初回サムネを待たせないこと。
 *
 * 「更新ボタンでは出ないのにページ再読込では出る」という報告が3回続いた。原因は個別の穴ではなく
 * **構造**だった: ページ再読込は makeProgramElement が storage のURLを img.src へ直接入れて絵を出すが、
 * その場更新は img.src を触らない設計だったため、表示を変えられるのは**サムネ更新ループのプリロード
 * 経路ただ1本**しか無かった。その1本には crossOrigin・②給餌・TTL・バックオフ・期限表が直列に載って
 * いるので、どこか1つ滑れば必ずこの症状になる（項目AZ・BA はどちらもその1本の中の穴）。
 *
 * 加えて、本来の目的は「何も押さずに早く出ること」。新着カードの初回サムネ期限を基準間隔ぶん
 * 後ろへ倒していたため、notifybox 先行で立った新着は**アイコンのまま20〜40秒**放置されていた。
 */
async function twoDisplayPaths() {
    const { buildRenderHarness, wireUpdateManager, apiProgram, liveThumbUrl, fixedImageUrl } = await import('./render-harness.mjs')
    const { updateThumbnailInterval } = await import(new URL('../src/config/constants.js', import.meta.url).href)
    console.log('=== BB 表示経路の二重化と新着の初回サムネ ===')
    const T = Date.now() - 600000

    // --- ① サムネ更新ループを1度も回さずに、その場更新だけで絵が出るか ---
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        // notifybox だけが知っている段階（サムネURL未取得）＝繋ぎはアイコン
        h.state.followPrograms = []
        h.state.notifyRows = [{ id: 601, title: '新着', community_name: '配信者', thumbnail_url: 'https://icon/601.png', provider_type: 'community' }]
        await run()
        const img = h.dom.getById('601').querySelector('.program_thumbnail_img')
        check('BB ① 出はじめはアイコン', img.src === 'https://icon/601.png', img.src)
        check('BB ① 繋ぎ画像のカードは thumbLive=0（＝直接表示の対象になる印）',
            img.dataset.thumbLive === '0', String(img.dataset.thumbLive))

        // フォローAPIがライブサムネ付きで返す。**updateThumbnail は一度も呼ばない**
        // ⚠️ **notifybox の行は残すこと**（lv601 はまだ放送中）。空にすると項目BF の終了判定で
        //    カードが消え、この先のサムネ検証が空振りする。
        h.state.followPrograms = [apiProgram({ id: 'lv601', beginAtMs: T })]
        await run()
        check('BB ① 🔴 サムネ更新ループを回さなくても、その場更新が既知のURLを表示する',
            img.src === liveThumbUrl('601'), img.src)
        // ⚠️ この2つは「直接表示が起きたこと」を条件に入れること。単に !includes('cache=') /
        //    thumbLive==='0' だけを見ると、**機能を消してアイコンのままでも合格する**（空振り検査）。
        check('BB ① 直接表示は ?cache= を付けない（同一URLなら再代入されない＝無駄な再取得が出ない）',
            img.src.startsWith('https://dlive.nicovideo.jp/') && !img.src.includes('cache='), img.src)
        check('BB ① 直接表示した絵は thumbLive=0（②の最新コマのフリをさせない）',
            img.src === liveThumbUrl('601') && img.dataset.thumbLive === '0',
            `src=${img.src} thumbLive=${img.dataset.thumbLive}`)
        h.restore()
    }

    // --- ⑤ 既にライブサムネを表示中のカードを、直接表示が取り直さないこと ---
    // ページ再読込直後の正常なカードは thumbLive **未設定**（makeProgramElement は
    // 「ライブサムネではない」時だけ '0' を書く）。ここを `!== '1'` で判定すると、②が '1' を立てるまでの
    // 間、正常なカード全部が毎リスト周期で再代入対象になり **カードの数だけ無駄な再取得**が走る。
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.notifyRows = []
        h.state.followPrograms = [apiProgram({ id: 'lv603', beginAtMs: T })]
        await run()
        const img = h.dom.getById('603').querySelector('.program_thumbnail_img')
        const atBirth = img.src
        check('BB ⑤ 生成時からライブサムネを出しているカードは thumbLive 未設定（＝ライブ表示中の意味）',
            img.dataset.thumbLive === undefined && atBirth.includes('cache='), `thumbLive=${img.dataset.thumbLive} src=${atBirth}`)
        await run()
        check('BB ⑤ 🔴 表示中のライブサムネを直接表示が取り直さない（毎周期の無駄な再取得を作らない）',
            img.src === atBirth, `${atBirth} → ${img.src}`)
        h.restore()
    }

    // --- ⑥ 直接表示がバックオフを無視しない（項目BC） ---
    // 読み込みに失敗したURLは handleThumbnailError が繋ぎ画像へ落とすので、`img.src !== best` は
    // **毎周期成立してしまう**。バックオフを見ないと、壊れたURLをリスト更新のたびに叩き直すことになり、
    // 指数的な再試行間隔が意味を失う（実測: 利用者環境でチャンネル1件の静止サムネが失敗し err が増えていた）。
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.notifyRows = []
        h.state.followPrograms = [apiProgram({ id: 'lv604', beginAtMs: T, providerType: 'channel', thumb: false })]
        h.state.followPrograms[0].listingThumbnail = fixedImageUrl('604')
        await run()
        const img = h.dom.getById('604').querySelector('.program_thumbnail_img')
        // 失敗して繋ぎ画像へ落ちた直後（バックオフ中）を作る
        img.src = 'https://icon/604.png'
        img.dataset.thumbLive = '0'
        img.dataset.nextTryAt = String(Date.now() + 60000)
        await run()
        check('BB ⑥ 🔴 バックオフ中は直接表示も控える（壊れたURLを毎周期叩き直さない）',
            img.src === 'https://icon/604.png', img.src)
        // 期限が切れれば再挑戦する（復旧経路を塞いでいないこと）
        img.dataset.nextTryAt = String(Date.now() - 1)
        await run()
        check('BB ⑥ バックオフが明ければ直接表示が再挑戦する（復旧経路を塞がない）',
            img.src === fixedImageUrl('604'), img.src)
        h.restore()
    }

    // --- ⑦ 一斉取得は全部まとめて投げる（利用者判断・2026-08-01。項目BD） ---
    // 「同時に投げると帯域を分け合って遅くなる」という前提で本数を絞っていたが、実際の重さは
    // 回線ではなく相手の応答待ちで、重ねても問題ない。絞ると逆に「4本ずつ揃って着地」して
    // バラけなくなるので撤去した。
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.notifyRows = []
        h.state.followPrograms = Array.from({ length: 12 }, (_, i) => apiProgram({ id: `lv70${i}`, beginAtMs: T - i * 1000 }))
        await run()
        // 前からあるカードとして扱う（作ったばかりのカードは TTL の間は取り直さない・makeProgramElement の freshAt）
        for (const c of h.dom.container.children) { const im = c.querySelector('.program_thumbnail_img'); if (im) delete im.dataset.freshAt }
        let live = 0
        const holders = []
        const RealImage = globalThis.Image
        globalThis.Image = class {
            constructor() { this.onload = null; this.onerror = null; this.crossOrigin = null; this._src = '' }
            get src() { return this._src }
            set src(v) { this._src = String(v); live++; holders.push(this) }
        }
        try {
            um.updateThumbnail(true, null)
            await sleep(120)
            check('BB ⑦ 🔴 一斉更新は本数を絞らずまとめて取りにいく（待ち行列を作らない）',
                live === 12, `${live} 本（対象12件）`)
        } finally {
            globalThis.Image = RealImage
            h.restore()
        }
    }

    // --- ② 既にライブサムネを出しているカードには触らない（項目AV を壊さない） ---
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.notifyRows = []
        h.state.followPrograms = [apiProgram({ id: 'lv602', beginAtMs: T })]
        await run()
        const img = h.dom.getById('602').querySelector('.program_thumbnail_img')
        // ②が返したコマを表示中の状態を作る（blob URL ＋ thumbLive=1）
        img.src = 'blob:frame-latest'
        img.dataset.thumbLive = '1'
        img.dataset.thumbSeq = '7'
        await run()
        check('BB ② 🔴 ライブサムネ表示中のカードは直接表示で上書きしない（表示中の絵＝コマ を守る）',
            img.src === 'blob:frame-latest', img.src)
        check('BB ② コマの通し番号も消さない', img.dataset.thumbSeq === '7', img.dataset.thumbSeq)
        h.restore()
    }

    // --- ③ 途中で増えた新着カードは、初回サムネ取得を待たされない ---
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        const cycleMs = updateThumbnailInterval * 1000
        h.state.notifyRows = []
        h.state.followPrograms = [apiProgram({ id: 'lv611', beginAtMs: T }), apiProgram({ id: 'lv612', beginAtMs: T - 1000 })]
        um.startThumbnailLoop()   // ここで初回の一斉配布が起きる
        await run()
        const d611 = um._thumbDueAt.get('611') - Date.now()
        const d612 = um._thumbDueAt.get('612') - Date.now()
        check('BB ④ 読み込み直後の一斉配布は1周期ぶん後ろへ倒す（force 一斉更新と衝突させない）',
            d611 > cycleMs * 0.9 && d612 > cycleMs * 0.9,
            `${(d611 / 1000).toFixed(1)}秒後 / ${(d612 / 1000).toFixed(1)}秒後（基準間隔 ${updateThumbnailInterval}秒）`)
        check('BB ④ 🔴 機械的な位相分散はしない（全員同じ期限。ズレは「取得完了＋20秒」で自然に生む）',
            Math.abs(d611 - d612) < 50, `2件の期限の差 ${Math.abs(d611 - d612)}ms`)

        // 放送が始まって新しい番組がリストに増える
        h.state.followPrograms.unshift(apiProgram({ id: 'lv613', beginAtMs: Date.now() }))
        await run()
        const newDue = um._thumbDueAt.get('613') - Date.now()
        check('BB ③ 🔴 途中で増えた新着は待たされない（他は未来の期限なので次の起床で真っ先に選ばれる）',
            newDue <= 50, `${(newDue / 1000).toFixed(1)}秒後`)

        // 手動更新（force 一斉更新）が動いている間は後ろへ倒す
        um.isPerformingManualUpdate = true
        h.state.followPrograms.unshift(apiProgram({ id: 'lv614', beginAtMs: Date.now() }))
        await run()
        const duringManual = um._thumbDueAt.get('614') - Date.now()
        um.isPerformingManualUpdate = false
        check('BB ④ 手動更新の一斉取得中は後ろへ倒す（同じ<img>に2本目の取得が走るのを避ける）',
            duringManual > cycleMs * 0.9, `${(duringManual / 1000).toFixed(1)}秒後`)
        um.destroyThumbnailLoop()
        h.restore()
    }
}

/**
 * BD: 番組数が増えても、各番組の更新間隔が伸びないこと。
 *
 * 🔴 **この検証が無かったせいで1年ぶんの遅延を見逃した。**
 * 常設ループ化（項目AE）の時に「ドリフトはタイマーの本数と無関係」と判断したが、その検証は
 * **4カード・作業0.2秒**（一周0.8秒＝間隔2秒に余裕で収まる）でしか行っていなかった。
 * 実際は1件の完了を `await` で待っていたため、
 *     一周の時間 ＝ 番組数 × 1件あたりの所要時間
 * となり、**収まらない件数になると各番組の間隔が黙って伸びる**。実測では18番組で一周60秒以上、
 * 新着カードは行列の最後尾で62秒待たされた（doc/09 項目BD）。
 *
 * ここでは「1件の取得が、間隔÷件数 より長くかかる」状況を作る。**直列に待つ実装なら必ず落ちる。**
 */
async function loopKeepsUpWithManyCards() {
    console.log('=== BD 番組数が増えても各番組の間隔が伸びないこと ===')
    const { buildRenderHarness, wireUpdateManager, apiProgram } = await import('./render-harness.mjs')
    const N = 10
    const cycleSec = 2          // 基準間隔2秒（短縮スケール）
    const fetchMs = 600         // 1件の取得に0.6秒 → 直列なら一周 10×0.6=6秒（間隔2秒を大きく超える）
    const T = Date.now() - 600000

    const h = buildRenderHarness({ programsSort: 'newest' })
    const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
    um.options.updateThumbnailInterval = cycleSec
    h.state.notifyRows = []
    h.state.followPrograms = Array.from({ length: N }, (_, i) => apiProgram({ id: `lv80${i}`, beginAtMs: T - i * 1000 }))
    const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s)

    // 画像の読み込みに fetchMs かかる状況を作る
    const RealImage = globalThis.Image
    globalThis.Image = class {
        constructor() { this.onload = null; this.onerror = null; this.crossOrigin = null; this._src = '' }
        get src() { return this._src }
        set src(v) { this._src = String(v); setTimeout(() => { if (this.onload) this.onload() }, fetchMs) }
    }
    // 番組ごとの更新時刻を記録する
    const hits = new Map()
    const origUpdate = um._updateOneThumbnailAndWait.bind(um)
    um._updateOneThumbnailAndWait = (id) => {
        if (!hits.has(id)) hits.set(id, [])
        hits.get(id).push(Date.now())
        return origUpdate(id)
    }
    try {
        um.startThumbnailLoop()
        // 初回配布は「1周期後」なので、そこから3周期ぶん観測する
        await sleep(cycleSec * 1000 * 4 + fetchMs * 2)
        um.destroyThumbnailLoop()

        const covered = Array.from(hits.keys()).length
        check('BD 前提: 観測中に全番組が少なくとも1回は更新される',
            covered === N, `${covered}/${N} 番組`)

        // 各番組の「連続する更新の間隔」を集め、その最大値を見る
        let worst = 0, worstId = ''
        for (const [id, times] of hits) {
            for (let i = 1; i < times.length; i++) {
                const gap = times[i] - times[i - 1]
                if (gap > worst) { worst = gap; worstId = id }
            }
        }
        const limit = cycleSec * 1000 + fetchMs * 2 + 400   // 間隔＋取得時間ぶんの余裕
        check('BD 🔴 番組数が増えても各番組の間隔が伸びない（直列に待つ実装なら必ず落ちる）',
            worst > 0 && worst <= limit,
            `最悪の間隔 ${(worst / 1000).toFixed(2)}秒（許容 ${(limit / 1000).toFixed(2)}秒 / 直列なら ${(N * fetchMs / 1000).toFixed(1)}秒級）id=${worstId}`)

        // 同じ番組を二重に走らせていないこと（飛行中の番組は選ばない）
        let dup = 0
        for (const times of hits.values()) {
            for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] < fetchMs * 0.8) dup++
        }
        check('BD 同じ番組の取得を重ねて走らせない（飛行中は選ばない）', dup === 0, `重なり ${dup} 回`)
    } finally {
        globalThis.Image = RealImage
        h.restore()
    }
}

/**
 * AY: 人気順の並べ替え規則（第1キー＝推定同接 / 同点は放送開始が新しい順）。
 *
 * 🔴 **2026-08-13 に「勢い（momentum）」の検査を丸ごと落とした。** 計算そのものを撤去したため
 *    （doc/09 項目CM-2）。ここに残すのは**比較器の規則だけ**で、スコアの作り方は
 *    項目CL（推定同接）と、下の AY(実描画経路) が見ている。
 */
async function activePointOrdering() {
    console.log('=== AY 人気順の並べ替え規則 ===')
    const { compareByActivePoint } = await import(new URL('../src/utils/programOrder.js', import.meta.url).href)

    // --- 同点時の第2キー ---
    // 🔴 **2026-08-04 に `data-total`（累計エンゲージメント）から `data-begin-at` へ変えた。**
    //    累計はコメントを含むので Kick では常に 0 になり、統合表示で Kick が必ず沈む（項目BL-5）。
    //    ここが `data-total` に戻ったら、その回帰を意味する。
    const el = (ap, beginAt) => ({ getAttribute: (k) => (k === 'active-point' ? ap : k === 'data-begin-at' ? beginAt : null) })
    check('AY 推定同接が違えば推定同接が優先',
        [el('1', '9999'), el('5', '1')].sort(compareByActivePoint)[0].getAttribute('active-point') === '5')
    check('AY 同点なら放送開始が新しい順',
        [el('0', '1000'), el('0', '5000')].sort(compareByActivePoint)[0].getAttribute('data-begin-at') === '5000')
    check('AY 第2キーに data-total を使っていない',
        [
            { getAttribute: (k) => (k === 'active-point' ? '0' : k === 'data-total' ? '50' : k === 'data-begin-at' ? '1000' : null) },
            { getAttribute: (k) => (k === 'active-point' ? '0' : k === 'data-total' ? '5' : k === 'data-begin-at' ? '5000' : null) },
        ].sort(compareByActivePoint)[0].getAttribute('data-total') === '5',
        '累計が少ない方でも、開始が新しければ上に来る')
    check('AY 属性が欠けたカードが混ざっても落ちない',
        Number.isFinite(compareByActivePoint(el(null, null), el(null, null))))
}

/**
 * AY(実描画経路): 長時間放送と新しい番組が同じ土俵に乗るか。
 *
 * 旧スコア `(来場者+1 + コメント+1) / 経過分` なら、下の 3時間番組(累計30000)は 167、
 * 10分の番組(累計400)は 40 で、**今どちらが伸びていても3時間番組が勝つ**。
 * ここが入れ替わることを固定する＝この検証は旧実装では必ず落ちる。
 */
async function momentumRanking() {
    const { buildRenderHarness, wireUpdateManager, apiProgram } = await import('./render-harness.mjs')
    console.log('=== AY 長時間放送と新番組を同じ土俵で比べる（実描画経路） ===')
    const NOW = Date.now()
    const h = buildRenderHarness({ programsSort: 'active' })
    const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
    const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
    const ids = () => h.dom.ids().join(',')
    h.state.notifyRows = []

    // ① 基準。lv900=3時間で累計30000（今は静か） / lv901=10分で累計100（これから伸びる）
    h.state.followPrograms = [
        apiProgram({ id: 'lv900', beginAtMs: NOW - 180 * 60000, viewers: 30000, comments: 0 }),
        apiProgram({ id: 'lv901', beginAtMs: NOW - 10 * 60000, viewers: 100, comments: 0 }),
    ]
    await run()
    // ② 1分ずつ経過させ、直近の伸びを 10/分 対 300/分 で与える。
    // 初回は前回値が無いので「開始からの平均」で立ち上がる（lv900=167, lv901=10）。そこから
    // 実際の直近レートへ寄っていくので、**入れ替わりは1周期目ではなく数周期かけて起きる**。
    // これは EMA の暖機であって、旧スコアのような構造的な不利ではない（時定数3分＝実時間で数分）。
    const ap = (id) => parseFloat(h.dom.getById(id).getAttribute('active-point'))
    // 🔴 **絶対値で判定しないこと。** 2026-08-04 に active-point の中身が
    //    「勢い（人/分）」から「推定同接（人）＝到着レート×min(W,経過分)」へ変わった。
    //    W は設定で動くので、167 や 150 のような固定値を書くと目盛りを変えるたびに落ちる。
    //    **初期値（開始からの平均で立ち上がった値）との比**で見れば、W が変わっても意味が保たれる。
    const base900 = ap('900'); const base901 = ap('901')
    let v900 = 30000; let v901 = 100

    // 🔴 **ハーネスが本当に時間を進めているか先に確かめる**（2026-08-11・doc/09 項目CQ）。
    //    `ageStorage` が `viewerSamples` の時刻を取り残していた時、推定同接から見ると
    //    1秒も経っておらず減衰が起きない。**実装が壊れていても下の検査が通ってしまう**ので、
    //    経過を作れていること自体をここで固定する。
    {
        const before = JSON.parse(globalThis.localStorage.getItem('programInfos'))
            .find((p) => p.id === 'lv900')
        h.ageStorage(60000)
        const after = JSON.parse(globalThis.localStorage.getItem('programInfos'))
            .find((p) => p.id === 'lv900')
        const bs = before && before.viewerSamples, as = after && after.viewerSamples
        check('AY 前提: ageStorage が来場者履歴の時刻も進める（進めないと減衰が起きない）',
            Array.isArray(bs) && Array.isArray(as) && bs.length === as.length
            && bs.every((s, i) => Math.abs((Number(s[0]) - Number(as[i][0])) - 60000) < 2),
            `履歴 ${bs ? bs.length : 0} 点。ここが落ちたら以降の AY は測定になっていない`)
    }
    // 🔴 **逆転までの周期数を 3 に固定しないこと**（2026-08-11・doc/09 項目CQ）。
    //    推定同接は「滞在時間 W で減衰する」モデルなので、**lv900 の 2833人 が 3分で消えることは
    //    原理的にありえない**（e^(-3/17) = 0.84 ＝ 3分では16%しか減らない）。
    //    3周期で逆転していたのは、観測前の到着を数え落としていた旧実装の副作用にすぎない
    //    ＝「山が過ぎた瞬間に過去の到着が丸ごと消える」（項目CO で直したはずの症状）。
    //
    //    見るべきは「**逆転するか**」と「**W で決まる時間内に逆転するか**」。実測 8分（W=17）。
    //    上限は W と結び付けておく（目盛りを変えても意味が保たれる。固定の分数は書かない）。
    const { defaultDwellMinutes } = await import('../src/config/constants.js')
    const LIMIT = Math.ceil(defaultDwellMinutes)   // 分＝周期数（1周期1分で回す）
    let flippedAt = null
    for (let cycle = 1; cycle <= LIMIT + 5; cycle++) {
        h.ageStorage(60000)
        v900 += 10; v901 += 300
        h.state.followPrograms = [
            apiProgram({ id: 'lv900', beginAtMs: NOW - (180 + cycle) * 60000, viewers: v900, comments: 0 }),
            apiProgram({ id: 'lv901', beginAtMs: NOW - (10 + cycle) * 60000, viewers: v901, comments: 0 }),
        ]
        await run()
        if (cycle === 1) {
            check('AY 1周期目から、静かになった方は下降・伸びている方は上昇',
                ap('900') < base900 && ap('901') > base901,
                `lv900 ${ap('900').toFixed(1)}（初期${base900.toFixed(1)}から下降中）`
                + ` / lv901 ${ap('901').toFixed(1)}（初期${base901.toFixed(1)}から上昇中）`)
        }
        if (flippedAt === null && ids() === '901,900') flippedAt = cycle
    }
    check('AY 🔴 長時間放送より、いま伸びている番組が上に来る',
        flippedAt !== null, `${flippedAt ?? '逆転しなかった'} 周期目 / ${ids()}`)
    check('AY 🔴 逆転が滞在時間の範囲で起きる（何十分も居座らない）',
        flippedAt !== null && flippedAt <= LIMIT, `${flippedAt} 周期目 / 上限 ${LIMIT}（W=${defaultDwellMinutes}分）`)
    // 「開始からの平均」に貼り付いていないこと。伸びている方は実レート側へ、
    // 静かになった方は下へ、はっきり動いているはず。
    check('AY 🔴 スコアが「開始からの平均」に貼り付かない',
        ap('901') > ap('900') && ap('900') < base900 * 0.6 && ap('901') > base901 * 3,
        `lv901=${ap('901').toFixed(1)}（初期${base901.toFixed(1)}の3倍超へ）`
        + ` / lv900=${ap('900').toFixed(1)}（初期${base900.toFixed(1)}の6割未満へ）`
        + ' ※旧スコア（開始からの平均）なら、どちらも初期値のまま動かず逆転しない')
    check('AY 第2キー data-begin-at が両方のカードに入っている',
        Number.isFinite(parseFloat(h.dom.getById('900').getAttribute('data-begin-at')))
        && Number.isFinite(parseFloat(h.dom.getById('901').getAttribute('data-begin-at'))),
        `lv900=${h.dom.getById('900').getAttribute('data-begin-at')} / lv901=${h.dom.getById('901').getAttribute('data-begin-at')}`)

    // ④ 数字が変わらない周期は順位も動かない（旧スコアは経過分の切り上がりだけで動いていた）
    const before = ids()
    h.ageStorage(60000)
    await run()
    check('AY 数字が変わらなければ順位も動かない（時間だけでは入れ替わらない）', ids() === before, ids())
    h.restore()
}

/**
 * BE: コメントは順位に**一切**影響しないこと（実描画経路）。
 *
 * 🔴 **かつては「弾幕補正で弾幕番組を沈める」検査だった。** 順位が推定同接へ移り（2026-08-04）、
 *    2026-08-13 に補正の計算ごと撤去したので、守るべき性質が変わった。
 *    今の不変条件は「補正が効くこと」ではなく**「コメントが順位へ入り込まないこと」**。
 * ⚠️ 「弾幕より本物が上」だけを見る形に戻さないこと。**コメントを完全に無視していても通る**ので、
 *    コメントが順位へ混ざり始めても気付けない。同じ番組でコメントだけ変えて確かめる。
 */
async function commentsDoNotAffectRanking() {
    const { buildRenderHarness, wireUpdateManager, apiProgram } = await import('./render-harness.mjs')
    console.log('=== BE コメントは順位に影響しない（実描画経路） ===')
    const NOW = Date.now()
    // lv910 = 来場者が伸びる番組（毎分 +200） / lv911 = 来場者はほぼ伸びずコメントだけ伸びる（+2 / +1000）
    const runWith = async (comments911) => {
        const h = buildRenderHarness({ programsSort: 'active' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.notifyRows = []
        let v910 = 10000, v911 = 150, c911 = comments911
        const feed = (cycle) => {
            h.state.followPrograms = [
                apiProgram({ id: 'lv910', beginAtMs: NOW - (60 + cycle) * 60000, viewers: v910, comments: 20000 }),
                apiProgram({ id: 'lv911', beginAtMs: NOW - (60 + cycle) * 60000, viewers: v911, comments: c911 }),
            ]
        }
        feed(0)
        await run()
        for (let cycle = 1; cycle <= 4; cycle++) {
            h.ageStorage(60000)
            v910 += 200; v911 += 2; c911 += comments911 > 0 ? 1000 : 0
            feed(cycle)
            await run()
        }
        const out = {
            ids: h.dom.ids().join(','),
            ap911: parseFloat(h.dom.getById('911').getAttribute('active-point')),
        }
        h.restore()
        return out
    }
    const many = await runWith(30000)
    check('BE （空振り防止）コメントだけ多い番組にも推定同接が出ている',
        Number.isFinite(many.ap911) && many.ap911 > 0, String(many.ap911))
    check('BE 🔴 コメントが多くても、来場者が伸びている番組が上に来る',
        many.ids === '910,911', `並び=${many.ids}`)

    // 🔴 **並び順だけでは足りない。** 「コメントを軽く見ている」だけでも順番は合うので、
    //    コメントだけを変えて**数字が1ミリも動かない**ことを見る。
    //
    // ⚠️ **描画経路を2回走らせて比べないこと**（2026-08-13 に踏んだ）。推定同接は
    //    `Date.now()` の関数なので、2回目は実時計が進んだぶんだけ末尾の桁が違う
    //    （実測: 39.7287 対 39.7287 で、目には同じでも 1e-9 では一致しない）。
    //    かといって時計を止めると `viewerSamples` の時刻まで潰れて推定が成立しない。
    //    **同じ `now` を渡せる式のほうで見る**のが正しい切り分け。
    const { estimateConcurrentViewers } = await import('../src/utils/momentum.js')
    const { defaultDwellMinutes } = await import('../src/config/constants.js')
    const T = NOW - 60 * 60000
    const samples = []
    for (let m = 0; m <= 60; m += 2) samples.push([T + m * 60000, 100 + 12 * m])
    const withComments = (comments) => ({
        providerType: 'user', viewers: 100 + 12 * 60, comments,
        viewerSamples: samples, onAirTime: { beginAt: new Date(T).toISOString() },
    })
    const noComment = estimateConcurrentViewers(withComments(0), NOW, defaultDwellMinutes)
    const heavy = estimateConcurrentViewers(withComments(9999999), NOW, defaultDwellMinutes)
    check('BE （空振り防止）比べる値そのものが出ている', noComment > 0, String(noComment))
    check('BE 🔴 コメント数を変えても推定同接は1ミリも変わらない（順位計算に入っていない）',
        noComment === heavy,
        `コメント0→${noComment} / コメント1000万→${heavy}`)
}

/**
 * BF-2: 番組が終了したかを**詳細APIに聞いて確かめてから**外す。
 *
 * 🔴 **この機能の失敗は「放送中の番組が黙って消える」で、エラーが一切出ない。**
 * よって「消えること」より**「消えてはいけない時に消えないこと」**のほうを厚く固定する。
 *
 * 🔴 **件数で守ろうとして3回失敗した歴史がある**（2026-08-01〜02）。
 *   - 「要求数ぴったり／実績値ちょうどの応答は疑う」→ 5件の応答が素通りして事故が起きた
 *   - 「フォローAPIより少なければ怪しい」→ 終了検知が常に止まる
 *   - 「notifybox が返した範囲より古い番組は触らない」→ **いちばん古い番組が永久に消えない**
 * **不在から終了を導くのをやめた**のが今の形。ここでは「導いていないこと」を固定する。
 */
async function programEndConfirmation() {
    const { buildRenderHarness, wireUpdateManager, apiProgram } = await import('./render-harness.mjs')
    console.log('=== BF-2 番組終了は詳細APIに聞いて確かめる ===')
    const NOW = Date.now()
    const h = buildRenderHarness({ programsSort: 'newest' })
    const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
    const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
    const ids = () => h.dom.ids().join(',')
    const has = (n) => ids().split(',').includes(String(n))
    const prog = (n, ageMin) => apiProgram({ id: `lv${n}`, beginAtMs: NOW - ageMin * 60000 })
    const row = (n) => ({ id: String(n), title: `t${n}`, community_name: `c${n}`, thumbnail_url: '', provider_type: 'community' })

    // ① 3番組。フォローAPI・notifybox の両方に居る
    h.state.followPrograms = [prog(700, 30), prog(701, 20), prog(702, 10)]
    h.state.notifyRows = [row(702), row(701), row(700)]
    await run()
    check('BF-2 前提: 3番組が並ぶ', ids() === '702,701,700', ids())

    // ② notifybox から消え、詳細APIも「終了した」と答える → 外す。
    //    **フォローAPI はまだ返し続けている**（これが直したい状況）
    h.state.notifyRows = [row(702), row(700)]
    h.state.endedIds = new Set(['701'])
    await run()
    check('BF-2 🔴 詳細APIが ended と答えたら、フォローAPIがまだ返していても外す',
        ids() === '702,700', ids() + '（フォローAPIは3件返し続けている）')

    // ③ 🔴 **ここが今の設計の肝。** notifybox から消えても、詳細APIが「放送中」と答えるなら残す。
    //    旧実装は notifybox の不在だけで消していたので、この状況で放送中の番組が消えていた。
    h.state.notifyRows = [row(702)]           // 700 も notifybox から消える
    h.state.endedIds = new Set(['701'])       // が、700 は放送中のまま
    await run()
    check('BF-2 🔴 notifybox から消えても、詳細APIが on_air なら消さない',
        has(700), ids() + '（700 は notifybox に居ないが放送中）')

    // ④ 詳細APIが答えない周期（通信断・JSONでない応答）は消さない。**判断材料が無い時は消さない。**
    //    ⚠️ **404 はここに含めないこと。** 404 は「その番組は存在しない」という答えであり、
    //       「答えが無い」ではない（⑩で別に固定している）。
    h.state.followPrograms = [prog(700, 30), prog(702, 10), prog(704, 5)]
    h.state.notifyRows = [row(702)]
    h.state.detailFails = true
    await run()
    check('BF-2 🔴 詳細APIが答えない周期は1件も消さない',
        has(700) && has(704), ids())
    h.state.detailFails = false

    // ⑤ notifybox の取得が失敗した周期は、新たな疑いを立てない（通信断で全消しが最悪の壊れ方）。
    //    ⚠️ ただし**既に確認済みの番組は消えたまま**にする。ここで戻すと、notifybox が不安定な間
    //       「終わった番組が出たり消えたり」を繰り返す。
    h.state.followPrograms = [prog(700, 30), prog(701, 20), prog(702, 10)]
    h.state.notifyRows = [row(702), row(700)]
    h.state.endedIds = new Set(['701'])
    await run()
    check('BF-2 前提: 701 を終了として外している', !has(701), ids())
    h.state.notifyFails = true
    await run()
    check('BF-2 🔴 notifybox が失敗した周期は、新たに消さない（700 が生きている）', has(700), ids())
    check('BF-2 🔴 確認済みの番組は notifybox の失敗では戻らない', !has(701), ids())
    h.state.notifyFails = false

    // ⑥ 🔴 **いちばん古い番組が終了しても消えること。**
    //
    //    2026-08-02 に実コードで再現したバグの再発防止。旧実装の条件4は
    //    「notifybox が返した中でいちばん古い番組より古い番組は触らない」だったため、
    //    **いちばん古い番組が終わると基準がそれより新しい番組へ繰り上がり、自分が自動的に
    //    範囲の外になって永久に消えなかった**（長時間放送の番組ほど当たる）。
    //    真ん中の番組で試すと通ってしまうので、**必ずいちばん古い番組で試すこと。**
    h.state.followPrograms = [prog(810, 180), prog(811, 120), prog(812, 60)]
    h.state.notifyRows = [row(812), row(811), row(810)]
    h.state.endedIds = new Set()
    await run()
    check('BF-2⑥ 前提: 3番組（810 がいちばん古い）', ids() === '812,811,810', ids())
    h.state.notifyRows = [row(812), row(811)]
    h.state.endedIds = new Set(['810'])
    await run()
    check('BF-2⑥ 🔴 いちばん古い番組が終了しても消える（範囲の外に逃げないこと）',
        !has(810), ids() + '（810 は3時間前開始でいちばん古い）')

    // ⑦ 🔴 **2026-08-01 の事故の再現。** notifybox が rows を無視して新しい順に5件しか返さない。
    //    旧実装は「返らなかった＝終了」と推測したので放送中の番組が大量に消えた。
    //    今は**全部に問い合わせて on_air が返る**ので、1件も消えない。
    //    ⚠️ 件数で守っていないことの証明でもある。5件は要求数にも実績値にも一致しない。
    const many = []
    const manyRows = []
    for (let i = 0; i < 21; i++) {
        many.push(prog(9000 + i, 200 - i * 5)) // 古い順に並ぶ（9000 がいちばん古い）
        manyRows.push(row(9000 + i))
    }
    h.state.followPrograms = many
    h.state.notifyRows = manyRows.slice().reverse() // notifybox は新しい順
    h.state.endedIds = new Set()
    await run()
    check('BF-2⑦ 前提: 21番組が並ぶ', ids().split(',').length === 21, `${ids().split(',').length}件`)
    // notifybox が新しい順に5件しか返さなくなる（rows が黙って無視された時の形）
    h.state.notifyRows = manyRows.slice().reverse().slice(0, 5)
    await run()
    check('BF-2⑦ 🔴 notifybox が5件しか返さなくても、放送中の番組は1件も消えない',
        ids().split(',').length === 21, `${ids().split(',').length}件 / ${ids()}`)
    // その状態で1件だけ本当に終了したら、その1件だけ消える
    h.state.endedIds = new Set(['9000']) // いちばん古い番組
    await run()
    check('BF-2⑦ 🔴 5件しか返らない状態でも、本当に終了した番組は消える',
        !has(9000) && ids().split(',').length === 20, `${ids().split(',').length}件`)

    // ⑧ 応答が空の周期でも、確認して初めて消える（空応答での全消しが最悪の壊れ方）
    h.state.followPrograms = [prog(820, 60), prog(821, 30)]
    h.state.notifyRows = [row(820), row(821)]
    h.state.endedIds = new Set()
    await run()
    check('BF-2⑧ 前提: 2番組が並ぶ', ids().split(',').length === 2, ids())
    h.state.notifyRows = []
    await run()
    check('BF-2⑧ 🔴 notifybox が空でも、詳細APIが on_air なら全部残る',
        has(820) && has(821), ids())

    // ⑨ 1周期の問い合わせ数に上限があること（notifybox が壊れた時の暴走止め）。
    //    上限を超えた分は次の周期に回るだけで、消えることはない。
    const { endCheckMaxPerCycle } = await import(new URL('../src/config/constants.js', import.meta.url).href)
    const lots = [], lotsRows = []
    for (let i = 0; i < endCheckMaxPerCycle + 10; i++) {
        lots.push(prog(8500 + i, 200 - i))
        lotsRows.push(row(8500 + i))
    }
    h.state.followPrograms = lots
    h.state.notifyRows = lotsRows.slice().reverse()
    h.state.endedIds = new Set()
    await run()
    h.state.notifyRows = []          // 全部が疑いになる
    h.state.calls.detail = 0
    await run()
    check(`BF-2⑨ 🔴 1周期の問い合わせは上限(${endCheckMaxPerCycle}件)まで`,
        h.state.calls.detail <= endCheckMaxPerCycle,
        `${h.state.calls.detail}件 問い合わせた（疑いは ${lots.length}件）`)
    check('BF-2⑨ 上限を超えても番組は消えない（次の周期に回るだけ）',
        ids().split(',').length === lots.length, `${ids().split(',').length}/${lots.length}件`)

    // ⑩ 🔴 **404 は「答えが無い」ではなく「その番組は存在しない」という答え**（2026-08-17）。
    //
    //    放送中の番組は必ず 200 を返す（同日実測: 放送中70件すべて 200／終了番組は2012年のものでも
    //    `ended` を返し続け、404 に化けない）。よって 404 なら放送していない。
    //    ⚠️ **通信断と混ぜないこと。** 実装が見ているのは応答JSONの `meta.status` で、
    //       ゲートウェイが返すHTMLの404は `.json()` が投げて metaStatus 0 になる（＝消さない）。
    //       ここを1つのスイッチで検査すると、その区別が壊れても気付けない。
    h.state.followPrograms = [prog(830, 60), prog(831, 30), prog(832, 10)]
    h.state.notifyRows = [row(830), row(831), row(832)]
    h.state.endedIds = new Set()
    h.state.notFoundIds = new Set()
    await run()
    check('BF-2⑩ 前提: 3番組が並ぶ', ids().split(',').length === 3, ids())
    h.state.notifyRows = [row(831), row(832)]     // 830 だけ notifybox から消える
    h.state.notFoundIds = new Set(['830'])        // 詳細APIは 404（終了と同時に削除された形）
    await run()
    check('BF-2⑩ 🔴 詳細APIが 404 なら消す（フォローAPIがまだ返していても）',
        !has(830), ids() + '（フォローAPIは3件返し続けている）')
    check('BF-2⑩ 404 の巻き添えで他の番組は消えない', has(831) && has(832), ids())

    // ⑪ 🔴 **全員404は信じない。** id の作り方やAPIのパスが変わると全部が揃って404になる。
    //    それを「全部終わった」と読むと**カードが一斉に消える**。失敗の方向は非対称なので疑う側へ倒す。
    //    ⚠️ **生き残る番組を1つ残すこと。** 全部消すと「放送中0件」の周期になり（今は全部のカードを外す・項目DJ-9）、
    //       **ガードを壊しても同じ結果になる**。
    //       2026-08-17 に実際この形で書いてしまい、ガードを外しても鳴らなかった。
    h.state.followPrograms = [prog(840, 60), prog(841, 40), prog(842, 20), prog(843, 10), prog(844, 5)]
    h.state.notifyRows = [row(840), row(841), row(842), row(843), row(844)]
    h.state.notFoundIds = new Set()
    await run()
    check('BF-2⑪ 前提: 5番組が並ぶ', ids().split(',').length === 5, ids())
    h.state.notifyRows = [row(844)]                                  // 844 以外の4件が疑いになり
    h.state.notFoundIds = new Set(['840', '841', '842', '843'])      // その4件が全部404
    await run()
    check('BF-2⑪ 🔴 疑いが全員404の周期は1件も消さない（こちらの故障を先に疑う）',
        ids().split(',').length === 5, `${ids().split(',').length}件 / ${ids()}`)

    // ⑪-2 ただし**3件未満では判定しない**。1〜2件だけ終わって消えるのは普通に起きるので、
    //      ここで疑うと「終わった番組が消えない」を作り込むことになる。
    //      ⚠️ **生き残る番組を1つ残すこと。** 全部消すと「放送中0件」の周期になり（今は全部のカードを外す・項目DJ-9）、
    //         ガードで消えたのか0件で消えたのかを判定できない。
    h.state.followPrograms = [prog(850, 60), prog(851, 30), prog(852, 10)]
    h.state.notifyRows = [row(850), row(851), row(852)]
    h.state.notFoundIds = new Set()
    await run()
    check('BF-2⑪-2 前提: 3番組が並ぶ', ids().split(',').length === 3, ids())
    h.state.notifyRows = [row(852)]                  // 疑いは 850 と 851 の2件だけ
    h.state.notFoundIds = new Set(['850', '851'])
    await run()
    check('BF-2⑪-2 🔴 疑いが2件なら、全員404でも消える（3件未満は「全員404」と見ない）',
        !has(850) && !has(851) && has(852), ids())

    // ⑫ 🔴 **想定外の応答を「終了」と読まないこと**（2026-08-17 のレビューで足した）。
    //    404 を削除の引き金にした以上、`meta.status` の解釈が緩いと想定外の応答で
    //    **放送中の番組が消える**。数値の 404 だけを採用していることを実際に作って確かめる。
    h.state.followPrograms = [prog(860, 60), prog(861, 40), prog(862, 10)]
    h.state.notifyRows = [row(860), row(861), row(862)]
    h.state.notFoundIds = new Set()
    h.state.detailRawById = new Map()
    await run()
    check('BF-2⑫ 前提: 3番組が並ぶ', ids().split(',').length === 3, ids())
    h.state.notifyRows = [row(862)]                  // 860 と 861 が疑いになる
    h.state.detailRawById = new Map([
        ['860', { meta: { status: '404' } }],        // 文字列の 404（想定外の形）
        ['861', { meta: { status: 200 } }],          // 200 なのに data が無い
    ])
    await run()
    check('BF-2⑫ 🔴 文字列の "404" は終了と読まない（数値だけ採用）',
        has(860), ids() + '（緩い変換だと消える）')
    check('BF-2⑫ 🔴 status 200 で data が無い応答も終了と読まない',
        has(861), ids())
    h.state.detailRawById = new Map()
    h.restore()
}

/**
 * CY: 番組カードの設定をひとまとめにする（2026-08-12・利用者指定）。
 *
 * 🔴 **まとめ直しで壊れるのは「保存」。** name / value が動くと、保存済みの設定に対応する
 *    ラジオが無くなり、その利用者は**設定を一切保存できなくなる**（項目BQ の罠）。
 *    見た目の話に見えて、いちばん危ないのはそこ。
 */
async function cardSettingsGroup() {
    console.log('=== CY 番組カードの設定（サブ項目化）===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const sb = rd('render/sidebar.js')
    const css = rd('styles/main.css').replace(/\/\*[\s\S]*?\*\//g, ' ')

    // グループの中身だけを取り出す（波括弧ではなく div の対応で数える）
    const start = sb.indexOf('<div class="opt-section opt-group">')
    check('CY （空振り防止）グループの枠がある', start >= 0)
    let depth = 0, end = -1
    for (let i = start; i >= 0 && i < sb.length;) {
        const open = sb.indexOf('<div', i)
        const close = sb.indexOf('</div>', i)
        if (close < 0) break
        if (open >= 0 && open < close) { depth++; i = open + 4 } else {
            depth--; i = close + 6
            if (depth === 0) { end = i; break }
        }
    }
    const group = start >= 0 && end > start ? sb.slice(start, end) : ''
    check('CY （空振り防止）グループの中身を取り出せている', group.length > 500, `${group.length} 文字`)

    // --- ① 4つが中に居て、外に残っていない ---
    const members = [
        ['カードの大きさ', 'name="cardSize"'],
        ['動くサムネ', 'name="animatedThumbnail"'],
        ['同時視聴者数', 'name="showViewerCount"'],
        ['経過時間', 'name="showElapsedTime"'],
    ]
    for (const [name, needle] of members) {
        check(`CY ${name}がグループの中にある`, group.includes(needle))
        const outside = sb.split(group).join('')
        check(`CY ${name}がグループの外に残っていない`, !outside.includes(needle))
    }
    // まとめる対象でないものを巻き込んでいないか
    for (const [name, needle] of [['表示順序', 'name="programsSort"'], ['自動更新', 'name="updateProgramsInterval"'],
        ['サイドバーの置き方', 'name="sidebarPlacement"'], ['テーマ', 'name="sidebarTheme"']]) {
        check(`CY 🔴 ${name}を巻き込んでいない`, !group.includes(needle))
    }

    // --- ② 🔴 name / value を動かしていない ---
    const values = {
        cardSize: ['small', 'medium', 'large'],
        animatedThumbnail: ['off', 'on'],
        showViewerCount: ['off', 'on'],
        showElapsedTime: ['off', 'on'],
    }
    const bad = []
    for (const [name, want] of Object.entries(values)) {
        const got = [...group.matchAll(new RegExp('name="' + name + '" value="([^"]+)"', 'g'))].map((m) => m[1])
        if (got.join(',') !== want.join(',')) bad.push(`${name}: ${got.join(',')} ≠ ${want.join(',')}`)
    }
    check('CY 🔴 name と value が従来どおり（変えると設定が保存できなくなる）',
        bad.length === 0, bad.join(' / ') || 'なし')

    // --- ③ 階層が見える形か ---
    check('CY サブ項目は opt-subsection', (group.match(/class="opt-subsection"/g) || []).length === 4,
        `${(group.match(/class="opt-subsection"/g) || []).length} 個`)
    check('CY サブ項目の見出しは opt-sublabel',
        (group.match(/class="opt-sublabel/g) || []).length === 4)
    check('CY グループの見出しは opt-label（サブ項目と別扱い）',
        /<div class="opt-label">番組カードの設定<\/div>/.test(group))
    // 🔴 ヘルプ付きは opt-title-with-help を保つこと。吹き出しはこれを基準に出る。
    const helpSubs = (group.match(/class="opt-sublabel opt-title-with-help"/g) || []).length
    check('CY 🔴 ヘルプ付きのサブ項目は opt-title-with-help を保っている',
        helpSubs === (group.match(/class="help-wrap"/g) || []).length,
        `見出し ${helpSubs} / ヘルプ ${(group.match(/class="help-wrap"/g) || []).length}`)

    // --- ④ CSS ---
    // 🔴 **吹き出しの大きさを見出しに引きずらせない**（利用者指定・2026-08-12「見づらい」）。
    //    em だと 見出し(0.9em) × 吹き出し(0.92em) で 2割以上縮む。px で固定する。
    check('CY 🔴 ヘルプの吹き出しは見出しの大きさに引きずられない',
        /\.help-tooltip\s*\{[^}]*font-size:\s*\d+px/.test(css)
        && !/\.help-tooltip\s*\{[^}]*font-size:\s*[\d.]+em/.test(css),
        'em で書くとサブ項目の中だけ小さくなる')
    check('CY サブ項目は一段下げてある',
        /\.opt-group \.opt-subsection\s*\{[^}]*padding-left/.test(css))
    // 🔴 **「小さく細く薄く」の3つとも見る**（利用者指定・2026-08-12「サブらしく差を付けて」）。
    //    どれか1つだけだと、直したつもりで見た目が変わらないことがある。
    const sizeOf = (sel) => {
        const esc = sel.split('.').join('\\.')
        const m = css.match(new RegExp(esc + '\\s*\\{([^}]*)\\}'))
        return m ? Number((m[1].match(/font-size:\s*([\d.]+)em/) || [])[1]) : NaN
    }
    const subSize = sizeOf('#optionContainer .opt-sublabel')
    const labelSize = sizeOf('#optionContainer .opt-label')
    check('CY （空振り防止）見出しの大きさを両方読めている',
        Number.isFinite(subSize) && Number.isFinite(labelSize), `sub=${subSize} / label=${labelSize}`)
    check('CY 🔴 サブ項目の見出しは枠の見出しより小さい',
        subSize < labelSize, `sub=${subSize}em / label=${labelSize}em`)
    check('CY 🔴 太字にしない（階層は大きさと太さで付ける）',
        /\.opt-sublabel\s*\{[^}]*font-weight:\s*normal/.test(css)
        && /\.opt-label\s*\{[^}]*font-weight:\s*bold/.test(css))
    // 🔴 **薄くして差を付けない**（2026-08-12・利用者「薄すぎます」）。読みにくくしてまで
    //    付ける差ではない。階層は大きさ・左の線・字下げで足りている。
    check('CY 🔴 サブ項目の文字を薄くしていない',
        !/\.opt-sublabel\s*\{[^}]*opacity:/.test(css),
        'opacity で薄くすると読めなくなる')
    // 🔴 ラベル左・ボタン右（利用者指定）。**狭い時は折り返すこと**（幅は 180px まで縮む）。
    check('CY 🔴 サブ項目はラベル左・ボタン右の1行',
        /\.opt-group \.opt-subsection\s*\{[^}]*display:\s*flex/.test(css)
        && /\.opt-group \.opt-subsection\s*\{[^}]*align-items:\s*center/.test(css))
    check('CY 🔴 狭くなったら折り返す（ボタンが潰れない）',
        /\.opt-group \.opt-subsection\s*\{[^}]*flex-wrap:\s*wrap/.test(css)
        && /\.opt-subsection \.opt-segment\s*\{[^}]*flex:\s*1 1 \d+px/.test(css))
    // 🔴 **4行でボタンの幅を揃える**（利用者指定・2026-08-13）。見出しの列幅が auto だと、
    //    見出しの長さぶんボタンの左端がずれ、右端だけ揃った不揃いな並びになる。
    //    実測（Chrome・サイドバー幅360px）: ボタン枠が 222 / 188 / 177 / 257px と 80px ばらついていた。
    //    列幅を固定すると4行とも 172px で揃う。
    const subLabelBasis = Number((css.match(/\.opt-sublabel\s*\{[^}]*flex:\s*0 0 (\d+)px/) || [])[1])
    check('CY 🔴 サブ項目のボタン幅が4行で揃う（見出しの列幅を固定してある）',
        Number.isFinite(subLabelBasis), 'flex: 0 0 auto に戻すと左端がラベルの長さでずれる')
    // ⚠️ 縮めると、いちばん長い見出しが2行になりうる（決めた時は「同時視聴者数 β版 ?」＝実測127px。β版の印は 2026-12-04 に外した）。
    check('CY 🔴 見出しの列幅はいちばん長い見出しが1行で入る',
        subLabelBasis >= 130, `${subLabelBasis}px（実測で必要なのは 127px）`)
    // 🔴 横並びにすると、ヘルプの吹き出しの基準がラベル（＝狭い）になってしまう。行に移す。
    check('CY 🔴 ヘルプの吹き出しは行の幅に合わせる',
        /\.opt-group \.opt-subsection\s*\{[^}]*position:\s*relative/.test(css)
        && /\.opt-subsection \.opt-title-with-help\s*\{[^}]*position:\s*static/.test(css),
        'ラベル基準だと吹き出しが縦に間延びする')
    check('CY 🔴 サブ項目はボタンも小さい（見出しだけ小さくても「サブ」に見えない）',
        /\.opt-subsection \.opt-segment label\s*\{[^}]*font-size/.test(css)
        && /\.opt-subsection \.opt-segment\s*\{[^}]*padding/.test(css))

    // 置き場所（利用者指定・2026-08-12: 自動移動の下）
    const orderOf = (needle) => sb.indexOf(needle)
    check('CY 🔴 グループは自動移動の下・サイドバーの置き方の上',
        orderOf('name="autoNextProgram"') < orderOf('opt-section opt-group')
        && orderOf('opt-section opt-group') < orderOf('name="sidebarPlacement"'),
        '自動移動→番組カードの設定→サイドバーの置き方 の順')
}

/**
 * CX: サムネ右下の経過時間（2026-08-12・利用者要望）。
 *
 * 🔴 失敗の仕方は「出っぱなし」と「止まったまま」の2つ。どちらも黙って起きる。
 */
async function elapsedTimeGroup() {
    console.log('=== CX サムネ右下の経過時間 ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const src = (f) => stripComments(rd(f))
    const {
        normalizeShowElapsedTime, isElapsedTimeVisible, applyShowElapsedTime,
        formatElapsed, SHOW_ELAPSED_CLASS,
    } = await import('../src/ui/elapsedTime.js')

    // --- ① 設定値の解釈 ---
    check('CX 既定は OFF（更新しただけで見た目が変わらない）',
        normalizeShowElapsedTime(undefined) === 'off')
    check('CX 🔴 知らない値は OFF に倒す',
        ['zzz', null, '', 'ON', 1, {}].every((v) => normalizeShowElapsedTime(v) === 'off'))
    check('CX on だけが on',
        isElapsedTimeVisible('on') === true && isElapsedTimeVisible('off') === false)

    // --- ② 文字列（分より細かくしない・未来は出さない） ---
    const NOW = 1700000000000
    const ago = (min) => NOW - min * 60000
    check('CX 1時間未満は「N分」', formatElapsed(ago(23), NOW) === '23分', formatElapsed(ago(23), NOW))
    check('CX 1時間以上は「N時間M分」',
        formatElapsed(ago(83), NOW) === '1時間23分', formatElapsed(ago(83), NOW))
    check('CX ちょうど1時間', formatElapsed(ago(60), NOW) === '1時間0分', formatElapsed(ago(60), NOW))
    check('CX 長時間放送も出せる', formatElapsed(ago(1563), NOW) === '26時間3分', formatElapsed(ago(1563), NOW))
    check('CX 始まった直後は 0分', formatElapsed(NOW - 5000, NOW) === '0分', formatElapsed(NOW - 5000, NOW))
    check('CX 🔴 開始が未来なら空（マイナスを出さない）',
        formatElapsed(NOW + 60000, NOW) === '', formatElapsed(NOW + 60000, NOW))
    check('CX 🔴 壊れた開始時刻では出さない',
        [undefined, null, 0, -1, NaN, 'x', {}].every((b) => formatElapsed(b, NOW) === ''))

    // --- ③ 印の向き（実際に呼ぶ） ---
    const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const classes = new Set()
    globalThis.document = {
        documentElement: {
            classList: {
                toggle: (n, force) => {
                    if (force === undefined) { classes.has(n) ? classes.delete(n) : classes.add(n); return classes.has(n) }
                    if (force) classes.add(n); else classes.delete(n)
                    return !!force
                },
            },
        },
    }
    let offHas, onHas, badHas
    try {
        applyShowElapsedTime('off'); offHas = classes.has(SHOW_ELAPSED_CLASS)
        applyShowElapsedTime('on'); onHas = classes.has(SHOW_ELAPSED_CLASS)
        applyShowElapsedTime('zzz'); badHas = classes.has(SHOW_ELAPSED_CLASS)
    } finally {
        if (savedDoc) Object.defineProperty(globalThis, 'document', savedDoc)
        else delete globalThis.document
    }
    check('CX 🔴 出す時だけ印が付く（壊れたら「出ない」側へ倒れる）',
        offHas === false && onHas === true && badHas === false,
        `off=${offHas} / on=${onHas} / 壊れた値=${badHas}`)
    check('CX 🔴 印を付けるのは <html>',
        /document\.documentElement\.classList\.toggle/.test(src('ui/elapsedTime.js'))
        && !/document\.body\b/.test(src('ui/elapsedTime.js')))

    // --- ③-1 数字が無い時の文言（利用者指定・2026-08-12:「—」→「計算中」）---
    //    ⚠️ 0 になるのは「推定できない」ではなく「ニコ生側の集計がまだ始まっていない」。
    //       待てば出るので、そう読める言葉にしてある。**実物のカードで確かめる。**
    {
        const { installMockDom } = await import('./mock-dom.mjs')
        const dom2 = installMockDom()
        try {
            const { makeProgramElement } = await import('../src/render/sidebar.js')
            const overlayText = (viewers) => makeProgramElement({
                id: 'lv9', title: 't', providerType: 'user',
                contentOwner: { id: 'u9', name: 'n', icon: 'https://icon/9.png' },
                thumbnailUrl: 'https://dlive.nicovideo.jp/live/9/screenshot/1.jpg',
                isMemberOnly: false, viewers,
                onAirTime: { beginAt: new Date(Date.now() - 60000).toISOString() },
            }, { loadingImageURL: 'l.gif', watchPageBaseUrl: 'https://live.nicovideo.jp/watch/' })
                .querySelector('.viewer_overlay').textContent
            const zero = overlayText(0)
            check('CX 🔴 数字が無い時は「計算中」（「—」ではない）',
                zero === '計算中', JSON.stringify(zero))
        } finally {
            dom2.restore()
        }
    }
    // --- ③-2 🔴 生成した直後のカードに入っているか（実物を作る） ---
    //    `applyRankAttributes` はカード生成の**先頭**で走るので、あとから append する
    //    バッジには何も書けない。生成時に自分で埋めないと、ticker（30秒）か次のリスト更新
    //    （最大120秒）まで空欄のまま出る。2026-08-12 に実際そうなって報告された。
    {
        const { installMockDom } = await import('./mock-dom.mjs')
        const dom = installMockDom()
        try {
            const { makeProgramElement } = await import('../src/render/sidebar.js')
            const card = makeProgramElement({
                id: 'lv1', title: 't', providerType: 'user',
                contentOwner: { id: 'u1', name: 'n', icon: 'https://icon/1.png' },
                thumbnailUrl: 'https://dlive.nicovideo.jp/live/1/screenshot/1.jpg',
                isMemberOnly: false,
                onAirTime: { beginAt: new Date(Date.now() - 23 * 60000).toISOString() },
            }, { loadingImageURL: 'l.gif', watchPageBaseUrl: 'https://live.nicovideo.jp/watch/' })
            const slot = card.querySelector('.elapsed_overlay')
            check('CX （空振り防止）生成したカードに枠がある', !!slot)
            check('CX 🔴 生成した直後から入っている（空欄のまま出さない）',
                !!slot && slot.textContent === '23分', slot ? JSON.stringify(slot.textContent) : 'なし')
        } finally {
            dom.restore()
        }
    }
    // --- ④ 両ページの配線（写し漏れ対策・doc/09 項目BN の型） ---
    const mainJs = src('main.js')
    const kickJs = src('kickPage.js')
    for (const [name, t] of [['ニコ生', mainJs], ['kick.com', kickJs]]) {
        check(`CX 🔴 ${name}ページが共有の反映を使う`, /applyShowElapsedTime\(/.test(t))
        check(`CX 🔴 ${name}ページが初期化と設定変更の両方で反映する`,
            (t.match(/applyShowElapsedTime\(/g) || []).length >= 2,
            `${(t.match(/applyShowElapsedTime\(/g) || []).length} 回`)
        check(`CX 🔴 ${name}ページが ticker を始める（止まったままにしない）`,
            /startElapsedTicker\(\)/.test(t))
    }

    // --- ⑤ 書き手は1つ／ticker は取得しない ---
    const sb = src('render/sidebar.js')
    check('CX 🔴 経過時間を書くのは1箇所だけ',
        (sb.match(/function writeElapsedLabel\(/g) || []).length === 1
        && (sb.match(/\.elapsed_overlay'\)/g) || []).length === 1,
        '書き手が増えると、描画と ticker で食い違う')
    const tickerBody = (sb.match(/export function startElapsedTicker\(\)[\s\S]*?\n\}/) || [''])[0]
    check('CX （空振り防止）ticker の本体を取り出せている', tickerBody.length > 100, `${tickerBody.length} 文字`)
    check('CX 🔴 ticker は取得も保存もしない（DOM の文字列だけ）',
        !/fetch\(|chrome\./.test(tickerBody))
    check('CX ticker は二重に張らない',
        /if \(elapsedTimer !== null\) return/.test(tickerBody))

    // --- ⑥ 設定 UI ---
    const shell = rd('render/sidebar.js')
    const optH = src('handlers/optionsHandler.js')
    check('CX 設定に「経過時間」がある', /name="showElapsedTime"/.test(shell))
    check('CX 選択肢は off / on の2つ',
        (shell.match(/name="showElapsedTime"/g) || []).length === 2
        && /id="showElapsedTimeOff" name="showElapsedTime" value="off"/.test(shell))
    check('CX 保存する',
        /input\[name="showElapsedTime"\]:checked/.test(optH)
        && /options\.showElapsedTime = showElapsedTimeElement\.value/.test(optH))
    check('CX 開いた時に選択状態を復元する', /updateCheckedState\('showElapsedTime'/.test(optH))
    const guard = (optH.match(/if \(![\s\S]{0,300}?\) \{\s*return;/) || [''])[0]
    check('CX 🔴 保存の必須ガードには入れない', !/showElapsedTime/.test(guard))
    const { optionKeys } = await import('../src/config/constants.js')
    check('CX optionKeys に載っている（載せないとこの設定だけ保存されない）',
        optionKeys.includes('showElapsedTime'))

    // --- ⑦ CSS ---
    const css = rd('styles/main.css').replace(/\/\*[\s\S]*?\*\//g, ' ')
    check('CX 🔴 CSS の既定は非表示',
        /\.elapsed_overlay\s*\{[^}]*display:\s*none/.test(css))
    check('CX 印が付いた時だけ出す',
        new RegExp('html\\.' + SHOW_ELAPSED_CLASS + '[^{]*\\.elapsed_overlay\\s*\\{[^}]*display:\\s*block').test(css))
    check('CX 🔴 サムネのリンクを塞がない（pointer-events: none）',
        /\.elapsed_overlay\s*\{[^}]*pointer-events:\s*none/.test(css))
    check('CX 中身が空なら枠も出さない',
        /\.elapsed_overlay:empty\s*\{[^}]*display:\s*none/.test(css))
    check('CX 同接（左上）と場所がぶつからない',
        /\.elapsed_overlay\s*\{[^}]*right:\s*4px[\s\S]*?bottom:\s*4px/.test(css))
}

/**
 * CW: 「よく見る順の履歴」のリセット（2026-08-12・利用者要望）。
 *
 * 🔴 **取り消せない操作。** 失敗の仕方は2通りあって、どちらも黙って起きる:
 *    ①押し間違いで全部消える ②消えたのに並びが古いまま（＝消えていないように見える）
 */
async function watchPointsResetGroup() {
    console.log('=== CW よく見る順の記録のリセット ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const sb = rd('render/sidebar.js')
    const oh = stripComments(rd('handlers/optionsHandler.js'))
    const wh = stripComments(rd('services/watchHistory.js'))

    // --- ① UI（設定の「履歴を見る」）---
    // 2026-12-20 に「履歴をリセット」（全部消す・2段階）から置き換えた（利用者判断・項目DN）。全部リセットは一覧の画面へ移した。
    check('CW 設定に「履歴を見る」のボタンがある（「履歴をリセット」は一覧の画面の「全部リセット」へ移した・項目DN）',
        /id="open_watch_history"/.test(sb) && !/id="reset_watch_points"/.test(sb))
    // 🔴 置き場所は「表示順序」の枠の中（利用者指定）。独立したセクションにしない。
    const sortSection = (sb.match(/表示順序[\s\S]*?name="programsSort" value="recommend"[\s\S]*?<\/div>\s*<\/div>/) || [''])[0]
    check('CW （空振り防止）表示順序の枠を取り出せている',
        /value="recommend"/.test(sortSection), sortSection.length + ' 文字')
    check('CW 🔴 「履歴を見る」は表示順序の枠の中にある',
        /id="open_watch_history"/.test(sortSection))
    // 🔴 **CSS で display を当てたら [hidden] の打ち消しも要る。**
    //    UA の `[hidden] { display: none }` はクラス指定より弱いので、クラス側の display が勝ち、
    //    **JS が hidden を立てても消えない。** 2026-08-12 に実際にそうなった（利用者報告
    //    「新着や人気順の時も消えません」）。同じ罠の注意書きは main.css の #kick_notice にもある。
    //    ⚠️ 新しいクラスでも自動で効くよう、**HTML から hidden 付きのクラスを集めて**総当たりする。
    const cssAll = cssRules(rd('styles/main.css'))
    const hiddenClasses = [...new Set(
        [...sb.matchAll(/class="([^"]*)"\s+hidden/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean),
    )]
    check('CW （空振り防止）hidden で出し入れするクラスを拾えている',
        hiddenClasses.length >= 2, hiddenClasses.join(', '))
    const missingHiddenRule = hiddenClasses.filter((cls) => {
        const setsDisplay = cssAll.some((r) => r.sel.includes('.' + cls)
            && !r.sel.includes('[hidden]') && /(^|[;\s])display\s*:/.test(r.body))
        if (!setsDisplay) return false
        return !cssAll.some((r) => r.sel.includes('.' + cls + '[hidden]') && /display\s*:\s*none/.test(r.body))
    })
    check('CW 🔴 display を当てたクラスには [hidden] の打ち消しがある',
        missingHiddenRule.length === 0,
        missingHiddenRule.map((c) => '.' + c).join(' / ') || 'なし')

    check('CW 🔴 よく見る順を選んだ時だけ出す',
        /class="opt-recommend-only" hidden/.test(sb)
        && /programsSort === 'recommend'/.test(oh)
        && /querySelectorAll\('\.opt-recommend-only'\)/.test(oh))
    check('CW 🔴 切り替えた時にも出し分けを更新する（保存だけして放置しない）',
        /name === 'programsSort'[\s\S]{0,300}?syncRecommendOnlySections\(\)/.test(oh))
    check('CW 🔴 type="button"（既定の submit だとフォームが送信されてしまう）',
        /<button type="button" id="open_watch_history"/.test(sb))
    const { optionKeys } = await import('../src/config/constants.js')
    check('CW 🔴 optionKeys に足していない（設定ではなく操作・履歴の名前も）',
        !optionKeys.some((k) => /watch|reset|history/i.test(k)), optionKeys.join(','))

    // --- ② 押すと SW に一覧を開かせる・全部消すと並べ替え直す ---
    const { installMockDom } = await import('./mock-dom.mjs')
    const dom = installMockDom()
    const savedChrome = globalThis.chrome
    const store = { watchCounts: { 'nico:1': { points: 5, lastAt: 1 }, 'nico:2': { points: 3, lastAt: 2 } } }
    let removed = 0
    const sent = []
    const listeners = []
    globalThis.chrome = {
        runtime: {
            id: 'test-extension-id', lastError: null, getURL: (p) => p,
            sendMessage: (msg, cb) => { sent.push(msg && msg.type); if (cb) cb() },
        },
        storage: {
            local: {
                get: async (k) => (k in store ? { [k]: store[k] } : {}),
                set: (o, cb) => { Object.assign(store, o); if (cb) cb() },
                remove: async (k) => {
                    removed++
                    // 本物はキーの配列も受け、削除でも onChanged を起こす（newValue は undefined）
                    const ch = {}
                    for (const x of [].concat(k)) { ch[x] = { oldValue: store[x] }; delete store[x] }
                    for (const fn of listeners) fn(ch, 'local')
                },
            },
            onChanged: { addListener: (fn) => listeners.push(fn) },
        },
    }
    try {
        const { recordWatch, getWatchPoints, startWatchHistorySync, clearWatchHistory } =
            await import('../src/services/watchHistory.js')
        const { setupOptionsHandler } = await import('../src/handlers/optionsHandler.js')

        // ⚠️ **まっさらを前提にしないこと。** watchHistory はモジュール内に状態を持ち、
        //    `loadWatchHistory` は `loaded` フラグで2回目以降を素通りする。前の検査群が
        //    読み込み済みなので、ここで storage を差し替えても反映されない（実際に踏んだ）。
        //    自分で分かっている値を足して、その値で判定する。
        await recordWatch('cw:1', 5)
        await recordWatch('cw:2', 3)
        check('CW （空振り防止）前提: 記録が入っている', getWatchPoints('cw:1') === 5, `cw:1=${getWatchPoints('cw:1')}`)

        // 消えた後に並べ替え直す経路（別タブと同じ道）が生きているか
        let reranked = 0
        startWatchHistorySync(() => { reranked++ })

        const btn = document.createElement('button')
        btn.id = 'open_watch_history'
        dom.root.appendChild(btn)
        setupOptionsHandler({}, () => { }, () => { })
        btn.fire('click')
        await new Promise((r) => setTimeout(r, 0))
        check('CW 🔴 「履歴を見る」は SW に一覧の画面を開かせる（watchHistory:open）',
            sent.includes('watchHistory:open'), sent.join(',') || '送っていない')
        check('CW 「履歴を見る」は何も消さない', removed === 0 && getWatchPoints('cw:1') === 5, `remove ${removed}回`)

        // 全部リセット（一覧の画面から呼ぶのと同じ関数）
        await clearWatchHistory()
        check('CW 全部リセットで消える', getWatchPoints('cw:1') === 0 && getWatchPoints('cw:2') === 0 && !('watchCounts' in store),
            `remove ${removed}回`)
        check('CW 🔴 消した後に並べ替え直す（storage.onChanged 経由・自分のタブでも走る）',
            reranked >= 1, `${reranked} 回`)
    } finally {
        globalThis.chrome = savedChrome
        dom.restore()
    }

    // --- ③ 道を2本にしない ---
    const hp = stripComments(rd('ui/historyPage.js'))
    check('CW 🔴 一覧の画面は並べ替えを呼ばず、storage を直接書かない（書き換えは watchHistory.js の関数だけ・別タブと同じ道）',
        !/rerank/i.test(hp) && !/chrome\.storage/.test(hp) && !/rerank/i.test(oh))
    check('CW 履歴を消す実装は1つだけ',
        (wh.match(/export (?:async )?function clearWatchHistory\b/g) || []).length === 1
        && !/storage\.local\.remove\('watchCounts'\)/.test(oh))
}

/**
 * DN: 視聴履歴の一覧の画面（history.html・2026-12-20 利用者依頼）。
 * 配信者ごとに点数を見せ、直し（直接入力と＋／−）、消す（1件・全部）。名前は点数とは別のキーに覚える。
 *
 * 🔴 守るもの: ①直しても他のタブが足した点を消さない（1件だけ読み直して書く）・最後に見た日時を変えない
 *    ②名前は履歴にある配信者だけ・点数のキーに書かない ③点数が変わっても並べ替えない・入力中の欄を上書きしない
 *    ④消すのは2段階 ⑤画面・ビルド・SW・設定のボタンがつながっている
 */
async function watchHistoryPageGroup() {
    console.log('=== DN 視聴履歴の一覧（配信者ごとに見る・直す・消す） ===')
    const { readFileSync, existsSync } = await import('fs')
    const rdApp = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8')
    const nap = (ms) => new Promise((r) => setTimeout(r, ms))
    const settle = async () => { for (let i = 0; i < 6; i++) await nap(0) }

    // --- ① 履歴の読み書き（services/watchHistory.js） ---
    const savedChrome = globalThis.chrome
    const store = {}
    const sets = []
    const gets = []
    const removes = []
    let failRemove = false
    const listeners = []
    const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
    const fireChanged = (changes) => { for (const fn of listeners.slice()) fn(changes, 'local') }
    globalThis.chrome = {
        runtime: { id: 'dn-test', lastError: null, getURL: (p) => p },
        storage: {
            local: {
                get: async (k) => { gets.push(k); return (typeof k === 'string' && k in store ? { [k]: clone(store[k]) } : {}) },
                set: async (o) => {
                    const ch = {}
                    for (const [k, v] of Object.entries(o)) { ch[k] = { oldValue: store[k], newValue: clone(v) }; store[k] = clone(v); sets.push(k) }
                    fireChanged(ch)
                },
                remove: async (k) => {
                    const ks = [].concat(k)
                    removes.push(ks.join('+'))
                    if (failRemove) throw new Error('remove failed')
                    const ch = {}
                    for (const x of ks) { ch[x] = { oldValue: store[x] }; delete store[x] }
                    fireChanged(ch)
                },
            },
            onChanged: { addListener: (fn) => listeners.push(fn) },
        },
    }
    let wh = null
    try {
        wh = await import('../src/services/watchHistory.js')
        await wh.recordWatch('dn:a', 5, 1000)
        await wh.recordWatch('dn:b', 3, 2000)
        // 別のタブが直前に足した・初めて見た（このタブの表は古い）
        store.watchCounts['dn:b'].points = 10
        store.watchCounts['dn:c'] = { points: 7, lastAt: 3000 }
        const okSet = await wh.setWatchPoints('dn:a', 42)
        check('DN 🔴 点数を直す: その1件だけ書く（別のタブが足した点を消さない）・最後に見た日時は変えない',
            okSet === true && store.watchCounts['dn:a'].points === 42 && store.watchCounts['dn:a'].lastAt === 1000
            && store.watchCounts['dn:b'].points === 10 && store.watchCounts['dn:c'].points === 7, JSON.stringify(store.watchCounts))
        store.watchCounts['dn:a'].points = 50 // 別のタブで見て増えた
        await wh.addWatchPoints('dn:a', 1)
        check('DN 🔴 ＋／−は書く直前の値に足す（別のタブの加点を取りこぼさない）', store.watchCounts['dn:a'].points === 51,
            String(store.watchCounts['dn:a'].points))
        await Promise.all([wh.addWatchPoints('dn:a', 1), wh.addWatchPoints('dn:a', 1), wh.addWatchPoints('dn:a', -1)])
        check('DN 連打は同じタブの中で1つずつ書く（1点も消えない）', store.watchCounts['dn:a'].points === 52,
            String(store.watchCounts['dn:a'].points))
        // 🔴 −は保存する側でも1点で止める（画面の判断は保存が戻る前の値＝素早く2回押す・2つのタブで押すと 0 になって消えていた）
        await wh.recordWatch('dn:m', 2, 4000)
        await Promise.all([wh.addWatchPoints('dn:m', -1), wh.addWatchPoints('dn:m', -1)])
        check('DN 🔴 −を素早く2回押しても1点で止まる（消えない）', !!store.watchCounts['dn:m'] && store.watchCounts['dn:m'].points === 1,
            JSON.stringify(store.watchCounts['dn:m']))
        sets.length = 0
        await wh.addWatchPoints('dn:m', -1)
        await wh.setWatchPoints('dn:m', 1)
        check('DN 点数が変わらない書き換えは書かない（全タブに変化の知らせを出さない）', sets.length === 0, sets.join(',') || 'なし')
        await wh.setWatchPoints('dn:m', 5)
        check('DN 直した時刻（editedAt）を残す・最後に見た日時はそのまま',
            (store.watchCounts['dn:m'] || {}).lastAt === 4000 && (store.watchCounts['dn:m'] || {}).editedAt > 4000, JSON.stringify(store.watchCounts['dn:m']))
        await wh.setWatchPoints('dn:a', 1e9)
        check('DN 点数の上限（打ち間違いで桁が増えても並びが壊れたままにならない）',
            store.watchCounts['dn:a'].points === wh.WATCH_POINTS_EDIT_MAX, String(store.watchCounts['dn:a'].points))
        check('DN 数字でなければ書かない',
            (await wh.setWatchPoints('dn:a', NaN)) === false && store.watchCounts['dn:a'].points === wh.WATCH_POINTS_EDIT_MAX)
        check('DN 履歴に無い配信者は作らない（別のタブで消された直後に直した時など）',
            (await wh.setWatchPoints('dn:zzz', 5)) === false && !('dn:zzz' in store.watchCounts))

        // 名前
        sets.length = 0
        wh.noteOwner('dn:nothere', { name: 'だれか' })
        wh.noteOwner('dn:b', { name: 'ビー' })
        wh.noteOwner('dn:b', { name: 'ビー' })
        await wh.flushOwners()
        check('DN 🔴 名前は履歴にある配信者だけ覚え、点数とは別のキーに書く（点数のキーに書くと全タブで並べ替え直しが走る）',
            !!store.watchOwners && (store.watchOwners['dn:b'] || {}).name === 'ビー' && !('dn:nothere' in store.watchOwners)
            && !sets.includes('watchCounts'), `${JSON.stringify(store.watchOwners)} / 書いた ${sets.join(',')}`)
        sets.length = 0
        wh.noteOwner('dn:b', { name: 'ビー' })
        await wh.flushOwners()
        check('DN 名前が変わっていなければ書かない（カードを描くたびに呼ばれる）', sets.length === 0, sets.join(',') || 'なし')
        wh.noteOwner('dn:b', { name: 'ビー2' })
        await wh.flushOwners()
        check('DN 名前が変われば書き直す', (store.watchOwners['dn:b'] || {}).name === 'ビー2')
        wh.noteOwner('dn:b', { icon: 'https://img.example/b.jpg' })
        await wh.flushOwners()
        wh.noteOwner('dn:b', { name: 'ビー2', icon: '' })
        await wh.flushOwners()
        wh.noteOwner('dn:b', { icon: 'http://img.example/insecure.jpg' })
        await wh.flushOwners()
        check('DN 🔴 アイコンも覚える・空の値では上書きしない（ミュートした配信者のカードはアイコンが空）・https だけ',
            (store.watchOwners['dn:b'] || {}).icon === 'https://img.example/b.jpg' && store.watchOwners['dn:b'].name === 'ビー2',
            JSON.stringify(store.watchOwners['dn:b']))
        // 2つの出どころが違うアイコンを出した時: 保存と同じに戻った観測が来たら、古い書き込み待ちを捨てる（最後の観測が勝つ）
        sets.length = 0
        wh.noteOwner('dn:b', { icon: 'https://img.example/other.jpg' })
        wh.noteOwner('dn:b', { icon: 'https://img.example/b.jpg' })
        await wh.flushOwners()
        check('DN 🔴 保存と同じに戻った観測が来たら、古い書き込み待ちを捨てる（交互に入れ替わらない）',
            sets.length === 0 && store.watchOwners['dn:b'].icon === 'https://img.example/b.jpg', `書いた ${sets.join(',') || 'なし'}`)
        // ⚠️ 名前の守りは2重（覚える時と書く時）。片方を壊してももう片方が働くので、それぞれの働きを数える
        gets.length = 0
        sets.length = 0
        wh.noteOwner('dn:nothere2', { name: 'だれか2' })
        wh.noteOwner('dn:b', { name: 'ビー2' })
        await wh.flushOwners()
        check('DN 🔴 履歴に無い配信者・同じ名前は、保存を読みにも行かない（カードを描くたびに呼ばれる）',
            gets.length === 0 && sets.length === 0, `読んだ ${gets.join(',') || 'なし'}・書いた ${sets.join(',') || 'なし'}`)
        // 別のタブが同じ名前を先に書いていた（このタブの表は古い）→ 書かない
        // （別のタブは名前だけ書き換え、アイコンはそのまま）
        store.watchOwners['dn:b'] = { name: 'ビー3', icon: 'https://img.example/b.jpg' }
        sets.length = 0
        wh.noteOwner('dn:b', { name: 'ビー3' })
        await wh.flushOwners()
        check('DN 保存の名前が既に同じなら書かない（別のタブが先に書いた時）', sets.length === 0, sets.join(',') || 'なし')
        // このタブでは履歴にあるが、別のタブで消された配信者 → 名前を書かない（書き込みも起きない）
        await wh.recordWatch('dn:gone2', 1)
        delete store.watchCounts['dn:gone2']
        sets.length = 0
        wh.noteOwner('dn:gone2', { name: '消えた人2' })
        await wh.flushOwners()
        check('DN 保存の履歴に無い配信者の名前は書かない（別のタブで消された直後）',
            sets.length === 0 && !('dn:gone2' in store.watchOwners), `書いた ${sets.join(',') || 'なし'}`)
        wh.noteOwner('dn:c', { name: 'シー' })
        await nap(1300)
        check('DN 名前は少し待ってまとめて書く（呼んだだけで書かれる）', (store.watchOwners['dn:c'] || {}).name === 'シー',
            JSON.stringify(store.watchOwners))
        await wh.setWatchPoints('dn:b', 0)
        check('DN 🔴 0 にするとその配信者の履歴を消す（名前も）',
            !('dn:b' in store.watchCounts) && !('dn:b' in store.watchOwners))
        await wh.removeWatchEntry('dn:c')
        check('DN リセット（1件）で消える・ほかは残る',
            !('dn:c' in store.watchCounts) && !('dn:c' in store.watchOwners) && ('dn:a' in store.watchCounts))
        // 履歴から落ちた配信者の名前は次の書き込みで捨てる
        store.watchOwners['dn:gone'] = { name: '消えた人', icon: '' }
        wh.noteOwner('dn:a', { name: 'エー' })
        await wh.flushOwners()
        check('DN 履歴から落ちた配信者の名前は捨てる（名前だけ増え続けない）',
            !('dn:gone' in store.watchOwners) && (store.watchOwners['dn:a'] || {}).name === 'エー')

        // カードを描く処理（両ページ・フォロー中もランキングも通る）から名前を覚える
        const { installMockDom } = await import('./mock-dom.mjs')
        const dom = installMockDom()
        try {
            await wh.recordWatch('nico:dn9', 2)
            const sbM = await import('../src/render/sidebar.js')
            const card = document.createElement('div')
            sbM.applyRankAttributes(card, { service: 'nico', contentOwner: { id: 'dn9', name: 'ナイン', icon: 'https://img.example/9.jpg' } })
            await wh.flushOwners()
            check('DN 🔴 カードを描く時に、履歴にある配信者の名前とアイコンを覚える（applyRankAttributes）',
                (store.watchOwners['nico:dn9'] || {}).name === 'ナイン' && store.watchOwners['nico:dn9'].icon === 'https://img.example/9.jpg',
                JSON.stringify(store.watchOwners))
            // 視聴ページの配信者（実物の形・2026-12-20 に本物の視聴ページで確かめた）
            const ed = document.createElement('script')
            ed.id = 'embedded-data'
            dom.root.appendChild(ed)
            ed.dataset.props = JSON.stringify({
                program: { supplier: { supplierType: 'user', name: 'うちゃん', pageUrl: 'http://www.nicovideo.jp/user/128121142', programProviderId: '128121142',
                    icons: { uri50x50: 'https://img.nicoprofile.nimg.jp/usericon/s/12812/128121142.jpg?1713596703', uri150x150: 'https://img.nicoprofile.nimg.jp/usericon/12812/128121142.jpg?1713596703' } } },
                socialGroup: { id: 'co0', name: '削除されたコミュニティ', type: 'community' },
            })
            const u = wh.currentOwnerOnNicoPage()
            ed.dataset.props = JSON.stringify({
                program: { supplier: { supplierType: 'channel', name: '株式会社ドワンゴ' } },
                socialGroup: { id: 'ch2646439', name: 'テレビ朝日（ニコニコ実況）', type: 'channel', thumbnailImageUrl: 'https://secure-dcdn.cdn.nimg.jp/comch/channel-icon/128x128/ch2646439.jpg?1700103630' },
            })
            const c = wh.currentOwnerOnNicoPage()
            check('DN 🔴 視聴ページの配信者の名前とアイコン: 素人は supplier.name と icons・チャンネルは socialGroup.name と thumbnailImageUrl（supplier は運営会社）',
                u.key === 'nico:128121142' && u.name === 'うちゃん' && c.key === 'nico:ch2646439' && c.name === 'テレビ朝日（ニコニコ実況）'
                && u.icon === 'https://img.nicoprofile.nimg.jp/usericon/12812/128121142.jpg?1713596703'
                && c.icon === 'https://secure-dcdn.cdn.nimg.jp/comch/channel-icon/128x128/ch2646439.jpg?1700103630'
                && wh.currentOwnerKeyOnNicoPage() === 'nico:ch2646439', `${JSON.stringify(u)} / ${JSON.stringify(c)}`)
        } finally {
            dom.restore()
        }

        // 一覧の行・配信者のページ
        const entries = await wh.readWatchHistoryEntries()
        const ea = entries.find((e) => e.key === 'dn:a')
        check('DN 一覧の行（今の保存の姿・名前つき）', !!ea && ea.name === 'エー' && ea.points === wh.WATCH_POINTS_EDIT_MAX,
            JSON.stringify(ea))
        check('DN 配信者のページ（素人・チャンネル・Kick・分からない）',
            wh.ownerPageUrlOf('nico:128121142') === 'https://www.nicovideo.jp/user/128121142'
            && wh.ownerPageUrlOf('nico:ch2646439') === 'https://ch.nicovideo.jp/ch2646439'
            && wh.ownerPageUrlOf('kick:someone') === 'https://kick.com/someone' && wh.ownerPageUrlOf('nico:co0') === '')
        removes.length = 0
        const cleared = await wh.clearWatchHistory()
        check('DN 🔴 全部リセットは名前も消す・2つのキーを1回で消す・消せたかを返す',
            cleared === true && !('watchCounts' in store) && !('watchOwners' in store) && removes.join('|') === 'watchCounts+watchOwners',
            `${removes.join('|')} / 残り ${Object.keys(store).join(',')}`)
        await wh.recordWatch('dn:z', 1)
        failRemove = true
        const notCleared = await wh.clearWatchHistory()
        failRemove = false
        check('DN 消せなかった時は false を返す（画面が「消せませんでした」を出す）', notCleared === false)
        // 上限（500人）を超えた時は、最後に見た・直した時刻の古い順に落とす（直した配信者を先に落とさない）
        {
            const { watchHistoryMaxOwners } = await import('../src/config/constants.js')
            const many = {}
            for (let i = 0; i < watchHistoryMaxOwners; i++) many['dn:cap' + i] = { points: 1, lastAt: 10000 + i }
            many['dn:cap0'] = { points: 99, lastAt: 1, editedAt: 999999 } // 見ていないが、最近直した
            store.watchCounts = many
            await wh.recordWatch('dn:capnew', 1, 2000000)
            check('DN 🔴 上限を超えた時、直した配信者を先に落とさない（直した時刻も「最後」として数える）',
                'dn:cap0' in store.watchCounts && !('dn:cap1' in store.watchCounts) && 'dn:capnew' in store.watchCounts
                && Object.keys(store.watchCounts).length === watchHistoryMaxOwners, `${Object.keys(store.watchCounts).length}人`)
        }
    } finally {
        globalThis.chrome = savedChrome
    }

    // --- ② 一覧の画面（ui/historyPage.js）を偽の DOM で動かす ---
    {
        const { installMockDom } = await import('./mock-dom.mjs')
        const hp = await import('../src/ui/historyPage.js')
        const dom = installMockDom()
        try {
            const mk = (tag, id) => { const e = document.createElement(tag); e.id = id; dom.root.appendChild(e); return e }
            const lead = mk('li', 'lead')
            const toolbar = mk('div', 'toolbar')
            const filter = mk('input', 'filter')
            const sf = mk('div', 'service_filter')
            for (const sv of hp.HISTORY_SERVICES) {
                const b = document.createElement('button')
                b.setAttribute('data-service', sv)
                const c = document.createElement('span')
                c.className = 'seg-count'
                b.appendChild(c)
                sf.appendChild(b)
            }
            const sortEl = mk('select', 'sort')
            const count = mk('span', 'count')
            const list = mk('div', 'list')
            const tbody = mk('div', 'rows')
            const empty = mk('div', 'empty')
            const noMatch = mk('p', 'no_match')
            const all = mk('button', 'reset_all')
            const statCount = mk('span', 'stat_count')
            const statTotal = mk('span', 'stat_total')
            const statTopName = mk('span', 'stat_top_name')
            const statTopAvatar = mk('span', 'stat_top_avatar')
            const NOW = Date.parse('2026-12-20T12:00:00')
            let data = [
                { key: 'nico:1', service: 'nico', id: '1', name: 'エー', icon: 'https://img.example/1.jpg', points: 5, lastAt: NOW - 3 * 3600e3, pageUrl: 'https://www.nicovideo.jp/user/1' },
                { key: 'kick:bee', service: 'kick', id: 'bee', name: '', icon: '', points: 9, lastAt: NOW - 2 * 86400e3, pageUrl: 'https://kick.com/bee' },
                { key: 'nico:ch2', service: 'nico', id: 'ch2', name: 'シー', icon: '', points: 1, lastAt: NOW - 20 * 60e3, pageUrl: 'https://ch.nicovideo.jp/ch2' },
            ]
            const calls = []
            let notify = null
            let failNext = false
            let clearFails = false
            // 書いたら保存の変化として知らせる（本物の storage.onChanged と同じ道）
            const apply = (fn) => { fn(); if (notify) notify() }
            const page = hp.createHistoryPage({
                doc: document,
                read: async () => data.map((e) => ({ ...e })),
                subscribe: (cb) => { notify = cb },
                setPoints: async (key, v) => {
                    calls.push(['set', key, v])
                    if (failNext) { failNext = false; return false }
                    apply(() => { data = v <= 0 ? data.filter((e) => e.key !== key) : data.map((e) => (e.key === key ? { ...e, points: v } : e)) })
                    return true
                },
                addPoints: async (key, d) => {
                    calls.push(['add', key, d])
                    apply(() => { data = data.map((e) => (e.key === key ? { ...e, points: e.points + d } : e)) })
                    return true
                },
                remove: async (key) => { calls.push(['remove', key]); apply(() => { data = data.filter((e) => e.key !== key) }); return true },
                clearAll: async () => { calls.push(['clear']); if (clearFails) return false; apply(() => { data = [] }); return true },
                rules: { intervalMin: 6, maxPerVisit: 10, maxPoints: 99999 },
                // 確認を戻すまでの時間。⚠️ 短くしないこと（確認の文言を見る前に、待ちの間に戻ってしまう＝実際に踏んだ）
                confirmMs: 400,
                now: () => NOW,
                relativeTickMs: 0, // 「3時間前」を進めるタイマーを張らない（張ると検査が終わらない）
            })
            await page.start()
            await settle()
            const rowOf = (key) => tbody.children.find((tr) => tr.getAttribute('data-key') === key)
            const q = (tr, cls) => tr.querySelector('.' + cls)
            const partsOf = (tr) => ({
                rank: q(tr, 'rank'), avatar: q(tr, 'avatar'), link: q(tr, 'owner-name'), badge: q(tr, 'service'), idEl: q(tr, 'owner-id'),
                meter: q(tr, 'meter-fill'), last: q(tr, 'last'), minus: q(tr, 'step-minus'), input: q(tr, 'points-input'), plus: q(tr, 'step-plus'), reset: q(tr, 'reset'),
            })
            check('DN 一覧: 開いた時は点数の多い順', page.visibleKeys().join(',') === 'kick:bee,nico:1,nico:ch2', page.visibleKeys().join(','))
            check('DN 説明文の数字は設定値から（6分ごと・見続けた分は1回の視聴で10点まで）',
                /見続けると6分ごとに1点増えます（見続けた分は1回の視聴で10点まで）/.test(lead.textContent), lead.textContent)
            const a = partsOf(rowOf('nico:1'))
            const b = partsOf(rowOf('kick:bee'))
            const c = partsOf(rowOf('nico:ch2'))
            check('DN 名前・サービス・配信者のページ・ID・点数',
                a.link.textContent === 'エー' && a.idEl.textContent === '1' && a.link.href === 'https://www.nicovideo.jp/user/1'
                && a.avatar.href === 'https://www.nicovideo.jp/user/1' && a.badge.textContent === 'ニコ生' && b.badge.textContent === 'Kick'
                && a.input.value === '5' && list.hidden === false && toolbar.hidden === false && count.textContent === '3人')
            check('DN 名前が分からない配信者は ID を名前の場所に出す', b.link.textContent === 'bee' && b.idEl.textContent === ''
                && rowOf('kick:bee').classList.contains('no-name'))
            check('DN 最後に見た日時は「◯前」（そのままの日時は添える）',
                a.last.textContent === '3時間前' && b.last.textContent === '2日前' && c.last.textContent === '20分前'
                && a.last.title === hp.formatLastAt(NOW - 3 * 3600e3), `${a.last.textContent} / ${b.last.textContent} / ${c.last.textContent}`)
            check('DN 順位（点数で決まる・1〜3位は色付き）',
                b.rank.textContent === '1' && b.rank.classList.contains('rank-1') && a.rank.textContent === '2' && a.rank.classList.contains('rank-2')
                && c.rank.textContent === '3' && c.rank.classList.contains('rank-3'), `${b.rank.textContent}/${a.rank.textContent}/${c.rank.textContent}`)
            check('DN 点数の棒（いちばん多い配信者を 100%）', b.meter.style.width === '100%' && a.meter.style.width === '56%' && c.meter.style.width === '11%',
                `${b.meter.style.width} / ${a.meter.style.width} / ${c.meter.style.width}`)
            const aImg = a.avatar.children[0]
            check('DN アイコン（無い時は頭文字）', aImg && aImg.tag === 'img' && aImg.src === 'https://img.example/1.jpg'
                && b.avatar.children[0] && b.avatar.children[0].textContent === 'B', `${aImg && aImg.tag} / ${b.avatar.children[0] && b.avatar.children[0].textContent}`)
            aImg.fire('error')
            check('DN アイコンが読めなければ頭文字に替える', a.avatar.children[0] && a.avatar.children[0].className === 'avatar-initial' && a.avatar.children[0].textContent === 'エ')
            check('DN 上のまとめ（配信者の数・点数の合計・いちばん見ている配信者）',
                statCount.textContent === '3' && statTotal.textContent === '15' && statTopName.textContent === 'bee'
                && statTopAvatar.children[0] && statTopAvatar.children[0].textContent === 'B',
                `${statCount.textContent} / ${statTotal.textContent} / ${statTopName.textContent}`)
            check('DN サービスごとの数（絞り込みのボタン）',
                sf.children[0].children[0].textContent === '3' && sf.children[1].children[0].textContent === '2' && sf.children[2].children[0].textContent === '1'
                && sf.children[0].classList.contains('is-active'))
            const trsBefore = tbody.children.slice()
            // ⚠️ 偽の DOM ではフォーカスが外れる様子が出ないので、差し替えた回数で見る
            let replaced = 0
            const realReplace = tbody.replaceChildren.bind(tbody)
            tbody.replaceChildren = (...n) => { replaced++; return realReplace(...n) }
            for (let i = 0; i < 5; i++) { a.plus.fire('click'); await settle() }
            check('DN ＋で1点ずつ増える', calls.filter((x) => x[0] === 'add' && x[1] === 'nico:1' && x[2] === 1).length === 5 && a.input.value === '10',
                a.input.value)
            check('DN 🔴 点数が変わっても並べ替えない（＋を押すたびに行が逃げない）・順位の数字と棒はその場で変わる',
                page.visibleKeys().join(',') === 'kick:bee,nico:1,nico:ch2' && a.rank.textContent === '1' && b.rank.textContent === '2'
                && a.meter.style.width === '100%' && b.meter.style.width === '90%', `${page.visibleKeys().join(',')} / 順位 ${a.rank.textContent}`)
            check('DN 🔴 並びが同じなら行を差し替えない（差し替えると入力中の欄のフォーカスが外れる）',
                replaced === 0 && tbody.children.length === trsBefore.length && tbody.children.every((tr, i) => tr === trsBefore[i]), `差し替え ${replaced} 回`)
            c.minus.fire('click')
            await settle()
            check('DN −は1点で止まる（押せない印・押しても書かない）・disabled にしない（キーボードの選択が外れる）',
                c.minus.getAttribute('aria-disabled') === 'true' && !c.minus.disabled && !calls.some((x) => x[0] === 'add' && x[1] === 'nico:ch2'))
            check('DN 🔴 点数の欄は数字専用の欄にしない（↓キー・ホイールで数字が変わり、0 で消えていた）', a.input.type === 'text' && a.input.inputMode === 'numeric')
            check('DN 読み上げでどの配信者のボタンか分かる', a.reset.getAttribute('aria-label') === 'エー の履歴を消す'
                && a.minus.getAttribute('aria-label') === 'エー の点数を1点減らす' && a.input.getAttribute('aria-label') === 'エー の点数')
            a.input.value = '25'
            a.input.fire('input')
            a.input.fire('change')
            await settle()
            check('DN 直接入力で直す（欄を離れた時）', calls.some((x) => x[0] === 'set' && x[1] === 'nico:1' && x[2] === 25) && a.input.value === '25')
            const nSet = () => calls.filter((x) => x[0] === 'set').length
            const n0 = nSet()
            a.input.fire('keydown', { key: 'Enter' })
            a.input.fire('change')
            await settle()
            check('DN 同じ値なら書かない（Enter と change で2回来る）', nSet() === n0, `${n0} → ${nSet()}`)
            a.input.value = 'abc'
            a.input.fire('input')
            a.input.fire('change')
            await settle()
            check('DN 数字でなければ元に戻して書かない', a.input.value === '25' && nSet() === n0, a.input.value)
            a.input.value = '30'
            a.input.fire('input')
            a.input.fire('keydown', { key: 'Enter' })
            await settle()
            check('DN Enter で確定する', calls.some((x) => x[0] === 'set' && x[2] === 30))
            a.input.value = '123456789'
            a.input.fire('input')
            a.input.fire('change')
            check('DN 上限を超えた値は上限にする・欄もその場で上限に直す', calls.some((x) => x[0] === 'set' && x[2] === 99999) && a.input.value === '99999', a.input.value)
            await settle()
            // 入力中は上書きしない
            document.activeElement = b.input
            b.input.value = '7'
            data = data.map((e) => (e.key === 'kick:bee' ? { ...e, points: 11 } : e))
            notify()
            await settle()
            check('DN 🔴 入力中の欄は上書きしない（別のタブの加点が来ても、打っている数字が消えない）', b.input.value === '7', b.input.value)
            document.activeElement = null
            notify()
            await settle()
            check('DN （空振り防止）入力を終えれば保存の値に戻る', b.input.value === '11', b.input.value)
            b.input.fire('keydown', { key: 'Escape' })
            // 🔴 打たずに Enter: 欄は古い数字のまま（選んでいる間は書き換えない）でも、確定しない（別のタブで増えた点を戻さない）
            document.activeElement = b.input
            data = data.map((e) => (e.key === 'kick:bee' ? { ...e, points: 12 } : e))
            notify()
            await settle()
            const nBefore = nSet()
            b.input.fire('keydown', { key: 'Enter' })
            b.input.fire('change')
            document.activeElement = null
            await settle()
            check('DN 🔴 打っていない欄で Enter を押しても確定しない（別のタブで増えた点を古い数字へ戻さない）', nSet() === nBefore && b.input.value === '12',
                `${nBefore} → ${nSet()} / ${b.input.value}`)
            failNext = true
            a.input.value = '3'
            a.input.fire('input')
            a.input.fire('change')
            await settle()
            check('DN 書けなかった時は保存の値に戻す', a.input.value === '99999', a.input.value)
            // 名前が後から入った（サイドバーに出た）→ 名前と頭文字が替わる
            data = data.map((e) => (e.key === 'kick:bee' ? { ...e, name: 'ビー' } : e))
            notify()
            await settle()
            check('DN 名前が後から入ると、名前と頭文字が替わる', b.link.textContent === 'ビー' && b.idEl.textContent === 'bee'
                && b.avatar.children[0] && b.avatar.children[0].textContent === 'ビ' && !rowOf('kick:bee').classList.contains('no-name'))
            // サービスで絞り込む
            sf.fire('click', { target: sf.children[2] })
            check('DN サービスで絞り込む（Kick）・選んでいる印（aria-pressed）', page.visibleKeys().join(',') === 'kick:bee' && count.textContent === '1 / 3人'
                && sf.children[2].classList.contains('is-active') && !sf.children[0].classList.contains('is-active')
                && sf.children[2].getAttribute('aria-pressed') === 'true' && sf.children[0].getAttribute('aria-pressed') === 'false', count.textContent)
            sf.fire('click', { target: sf.children[0] })
            check('DN 「すべて」に戻す', page.visibleKeys().length === 3)
            // リセット（1件）・確認への切り替えは押したその場で起きる（待たずに見る）
            c.reset.fire('click')
            check('DN 🔴 リセットの1回目では消えない（確認の文言・目立つ）',
                !calls.some((x) => x[0] === 'remove') && c.reset.textContent === '本当に消す' && c.reset.classList.contains('is-armed'),
                `${c.reset.textContent} / ${c.reset.className}`)
            await nap(500)
            check('DN 放っておくと確認が戻る', c.reset.textContent === 'リセット' && !c.reset.classList.contains('is-armed'))
            c.reset.fire('click')
            c.reset.fire('click')
            await settle()
            check('DN 2回目で消え、行も消える', calls.some((x) => x[0] === 'remove' && x[1] === 'nico:ch2') && !rowOf('nico:ch2'))
            a.input.value = '0'
            a.input.fire('input')
            a.input.fire('change')
            await settle()
            check('DN 0 を打つとその配信者の履歴を消す', calls.some((x) => x[0] === 'set' && x[1] === 'nico:1' && x[2] === 0) && !rowOf('nico:1'))
            // 入力中に別のタブで配信者が増えた
            document.activeElement = b.input
            b.input.value = '8'
            b.input.fire('input')
            const replacedBefore = replaced
            data.push({ key: 'nico:new', service: 'nico', id: 'new', name: 'ニュー', icon: '', points: 50, lastAt: NOW - 1000, pageUrl: '' })
            notify()
            await settle()
            check('DN 🔴 入力中に配信者が増えても行を差し替えない（新しい行は末尾・打っている数字は残る）',
                replaced === replacedBefore && page.visibleKeys().join(',') === 'kick:bee,nico:new' && b.input.value === '8',
                `差し替え ${replaced - replacedBefore} 回 / ${page.visibleKeys().join(',')} / ${b.input.value}`)
            b.input.fire('keydown', { key: 'Escape' })
            document.activeElement = null
            b.input.fire('blur')
            await nap(5)
            await settle()
            check('DN 配信者が増えたら並べ直して出す（入力中なら欄を離れた後）', page.visibleKeys()[0] === 'nico:new', page.visibleKeys().join(','))
            check('DN ページが分からない配信者はリンクにしない', !partsOf(rowOf('nico:new')).link.href && !partsOf(rowOf('nico:new')).avatar.href)
            sortEl.value = 'recent'
            sortEl.fire('change')
            check('DN 並びを選び直すと並べ替える（最後に見た順）', page.visibleKeys().join(',') === 'nico:new,kick:bee', page.visibleKeys().join(','))
            filter.value = 'ニュ'
            filter.fire('input')
            check('DN 絞り込み（名前・ID）と件数', page.visibleKeys().join(',') === 'nico:new' && count.textContent === '1 / 2人', count.textContent)
            filter.value = 'zzz'
            filter.fire('input')
            check('DN 一致しない時は知らせる', page.visibleKeys().length === 0 && noMatch.hidden === false)
            filter.value = ''
            filter.fire('input')
            all.fire('click')
            check('DN 🔴 全部リセットの1回目では消えない（何人ぶんか出す・目立つ）',
                !calls.some((x) => x[0] === 'clear') && all.textContent === '本当に消す（2人ぶん）' && all.classList.contains('is-armed'), all.textContent)
            all.fire('click')
            await settle()
            check('DN 2回目で全部消える・空の知らせ（一覧と絞り込みは隠す）', calls.some((x) => x[0] === 'clear') && empty.hidden === false
                && list.hidden === true && toolbar.hidden === true && all.textContent === '消しました' && statCount.textContent === '0', all.textContent)
            await nap(500)
            all.fire('click')
            check('DN 履歴が無い時の全部リセットは「履歴はまだありません」（消しに行かない）',
                all.textContent === '履歴はまだありません' && calls.filter((x) => x[0] === 'clear').length === 1, all.textContent)
            // 消せなかった時は「消せませんでした」
            data = [{ key: 'nico:9', service: 'nico', id: '9', name: 'ナイン', icon: '', points: 3, lastAt: NOW, pageUrl: '' }]
            await page.refresh(true)
            await nap(450)
            clearFails = true
            all.fire('click')
            all.fire('click')
            await settle()
            clearFails = false
            check('DN 🔴 全部リセットが消せなかった時は「消せませんでした」（以前は失敗しても「消しました」）', all.textContent === '消せませんでした' && data.length === 1, all.textContent)
        } finally {
            dom.restore()
        }
    }

    // --- ②b 名前とアイコンをニコ生に問い合わせる（ownerLookup.js・一覧を開いた時に自動・2026-12-20 利用者「自動にしてください」） ---
    {
        const ol = await import('../src/services/ownerLookup.js')
        // 実物の応答の形（2026-12-20 に取った・要る所だけ）
        const userRes = { meta: { status: 200 }, data: { programsList: [{
            programProvider: { type: 'COMMUNITY', name: 'うちゃん', programProviderId: { value: '128121142' },
                icons: { uri150x150: 'https://img.nicoprofile.nimg.jp/usericon/12812/128121142.jpg?1713596703', uri50x50: 'https://img.nicoprofile.nimg.jp/usericon/s/12812/128121142.jpg?1713596703' } },
            socialGroup: { socialGroupId: 'co0', name: '削除されたコミュニティ', thumbnail: 'https://secure-dcdn.cdn.nimg.jp/comch/community-icon/128x128/404.jpg' },
        }] } }
        const chRes = { meta: { status: 200 }, data: { programsList: [{
            programProvider: { type: 'CHANNEL', name: '株式会社ドワンゴ' },
            socialGroup: { socialGroupId: 'ch2646439', name: 'テレビ朝日（ニコニコ実況）', thumbnail: 'https://secure-dcdn.cdn.nimg.jp/comch/channel-icon/128x128/ch2646439.jpg?1700103630' },
        }] } }
        const emptyRes = { meta: { status: 200 }, data: { programsList: [] } }
        const tu = ol.lookupTargetOf('nico:128121142')
        const tc = ol.lookupTargetOf('nico:ch2646439')
        check('DN 問い合わせる配信者（ニコ生の素人・チャンネルだけ。Kick・形の違う ID は問い合わせない）',
            tu && tu.providerType === 'user' && tu.providerId === '128121142' && tc && tc.providerType === 'channel' && tc.providerId === 'ch2646439'
            && ol.lookupTargetOf('kick:xqc') === null && ol.lookupTargetOf('nico:co0') === null && ol.lookupTargetOf('nico:') === null)
        const u = ol.readOwnerFromBroadcastHistory(userRes, tu)
        const c = ol.readOwnerFromBroadcastHistory(chRes, tc)
        check('DN 🔴 応答の読み方: 素人は programProvider の名前とアイコン・チャンネルは socialGroup の名前とアイコン（programProvider は運営会社）',
            u.kind === 'ok' && u.name === 'うちゃん' && u.icon === 'https://img.nicoprofile.nimg.jp/usericon/12812/128121142.jpg?1713596703'
            && c.kind === 'ok' && c.name === 'テレビ朝日（ニコニコ実況）' && c.icon === 'https://secure-dcdn.cdn.nimg.jp/comch/channel-icon/128x128/ch2646439.jpg?1700103630',
            `${JSON.stringify(u)} / ${JSON.stringify(c)}`)
        const kinds = [
            ol.readOwnerFromBroadcastHistory(userRes, ol.lookupTargetOf('nico:5')).kind,
            ol.readOwnerFromBroadcastHistory(chRes, ol.lookupTargetOf('nico:ch1')).kind,
            ol.readOwnerFromBroadcastHistory(emptyRes, tu).kind,
            ol.readOwnerFromBroadcastHistory(null, tu).kind,
            ol.readOwnerFromBroadcastHistory({ meta: { status: 500 }, data: { programsList: [] } }, tu).kind,
            ol.readOwnerFromBroadcastHistory({ meta: { status: 200 }, data: { list: [] } }, tu).kind,
            ol.readOwnerFromBroadcastHistory({ meta: { status: 200 }, data: { programsList: [{ programProvider: { programProviderId: { value: '128121142' } } }] } }, tu).kind,
        ]
        check('DN 🔴 「配信が無い」と「形が思っていたのと違う」を分ける（ID 不一致・meta.status・項目名の変化・名前もアイコンも無い＝形の変化）',
            kinds.join(',') === 'shape,shape,none,shape,shape,shape,shape', kinds.join(','))
        const asked = []
        const fakeFetch = (body, status = 200) => async (url, init) => { asked.push({ url, init }); return { ok: status === 200, status, json: async () => body } }
        const r1 = await ol.lookupOwner('nico:128121142', fakeFetch(userRes))
        const { userBroadcastHistoryAPI } = await import('../src/config/constants.js')
        check('DN 🔴 問い合わせはログインの情報を送らない（credentials: omit）・送るのは配信者の ID だけ',
            r1.ok === true && r1.name === 'うちゃん' && asked[0].init && asked[0].init.credentials === 'omit' && !!asked[0].init.signal
            && asked[0].url === userBroadcastHistoryAPI + '?providerId=128121142&providerType=user&isIncludeNonPublic=false&offset=0&limit=1&withTotalCount=false',
            asked[0] && asked[0].url)
        const r2 = await ol.lookupOwner('nico:999', fakeFetch(emptyRes))
        const r3 = await ol.lookupOwner('nico:999', fakeFetch(null, 503))
        const r4 = await ol.lookupOwner('nico:999', async () => { throw new Error('offline') })
        const r5 = await ol.lookupOwner('kick:xqc', fakeFetch(userRes))
        const r6 = await ol.lookupOwner('nico:999', fakeFetch({ meta: { status: 200 }, data: {} }))
        // ⚠️ 返らない応答。時間切れが壊れていても検査ごと止まらないよう、こちらでも待ちに期限を付ける
        const r7 = await Promise.race([ol.lookupOwner('nico:999', () => new Promise(() => {}), 30), nap(500).then(() => ({ ok: false, reason: '返らない' }))])
        check('DN 取れなかった理由を分ける（配信が無い・応答の失敗・通信の失敗・問い合わせない配信者・形の変化・時間切れ）',
            r2.ok === false && r2.reason === 'none' && r3.reason === 'http' && r4.reason === 'network' && r5.reason === 'unsupported'
            && r6.reason === 'shape' && r7.reason === 'network', [r2, r3, r4, r5, r6, r7].map((r) => r.reason).join(','))

        // 書く（watchHistory.js の saveOwners）
        const savedChrome = globalThis.chrome
        const store = {
            watchCounts: { 'nico:1': { points: 3, lastAt: 1 }, 'nico:2': { points: 2, lastAt: 2 }, 'nico:3': { points: 1, lastAt: 3 } },
            watchOwners: { 'nico:2': { name: '前の名前', icon: 'https://img.example/2.jpg' } },
        }
        globalThis.chrome = {
            runtime: { id: 'dn-lookup', lastError: null, getURL: (p) => p },
            storage: { local: {
                get: async (k) => (typeof k === 'string' && k in store ? { [k]: JSON.parse(JSON.stringify(store[k])) } : {}),
                set: async (o) => { for (const [k, v] of Object.entries(o)) store[k] = JSON.parse(JSON.stringify(v)) },
                remove: async (k) => { delete store[k] },
            }, onChanged: { addListener: () => {} } },
        }
        try {
            const whL = await import('../src/services/watchHistory.js')
            await whL.saveOwners([
                ['nico:1', { name: 'いち', icon: 'https://img.example/1.jpg', lookedUpAt: 1000 }],
                ['nico:2', { name: '', icon: '', lookedUpAt: 2000 }],
                ['nico:notin', { name: '居ない人', icon: '', lookedUpAt: 3000 }],
                ['nico:3', { name: '', icon: '', lookedUpAt: 4000 }], // 配信が無い（名前もアイコンも無い・印だけ）
            ])
            check('DN 🔴 問い合わせた結果を書く: 取れた分・取れなかった印（lookedUpAt）・空の値では上書きしない・履歴に無い配信者は書かない',
                store.watchOwners['nico:1'].name === 'いち' && store.watchOwners['nico:1'].lookedUpAt === 1000
                && store.watchOwners['nico:2'].name === '前の名前' && store.watchOwners['nico:2'].icon === 'https://img.example/2.jpg'
                && store.watchOwners['nico:2'].lookedUpAt === 2000 && !('nico:notin' in store.watchOwners), JSON.stringify(store.watchOwners))
            const ents = whL.watchHistoryEntriesFrom(store.watchCounts, store.watchOwners)
            check('DN 一覧の行に問い合わせた時刻を持たせる（しばらく問い合わせないため）・名前もアイコンも無い配信者の印も残す',
                ents.find((e) => e.key === 'nico:2').lookedUpAt === 2000 && ents.find((e) => e.key === 'nico:1').name === 'いち'
                && ents.find((e) => e.key === 'nico:3').lookedUpAt === 4000, JSON.stringify(ents.find((e) => e.key === 'nico:3')))
        } finally {
            globalThis.chrome = savedChrome
        }

        // 一覧の画面: 開いた時に自動で問い合わせる
        const { installMockDom } = await import('./mock-dom.mjs')
        const hp = await import('../src/ui/historyPage.js')
        const dom = installMockDom()
        try {
            const mk = (tag, id) => { const e = document.createElement(tag); e.id = id; dom.root.appendChild(e); return e }
            for (const [tag, id] of [['li', 'lead'], ['div', 'toolbar'], ['div', 'list'], ['div', 'rows'], ['div', 'empty'], ['p', 'no_match'], ['span', 'count']]) mk(tag, id)
            const status = mk('p', 'fill_status')
            status.hidden = true
            const NOW = Date.parse('2026-12-20T12:00:00')
            const DAY = 86400e3
            let data = [
                { key: 'nico:10', service: 'nico', id: '10', name: '', icon: '', lookedUpAt: 0, points: 9, lastAt: NOW, pageUrl: '' },
                { key: 'nico:ch20', service: 'nico', id: 'ch20', name: '名前あり', icon: '', lookedUpAt: 0, points: 8, lastAt: NOW, pageUrl: '' },
                { key: 'nico:30', service: 'nico', id: '30', name: '', icon: '', lookedUpAt: NOW - 2 * DAY, points: 7, lastAt: NOW, pageUrl: '' },
                { key: 'nico:40', service: 'nico', id: '40', name: '', icon: '', lookedUpAt: NOW - 40 * DAY, points: 6, lastAt: NOW, pageUrl: '' },
                { key: 'nico:50', service: 'nico', id: '50', name: 'そろい', icon: 'https://img.example/50.jpg', lookedUpAt: 0, points: 5, lastAt: NOW, pageUrl: '' },
                { key: 'kick:xqc', service: 'kick', id: 'xqc', name: '', icon: '', lookedUpAt: 0, points: 4, lastAt: NOW, pageUrl: '' },
                { key: 'nico:60', service: 'nico', id: '60', name: '', icon: '', lookedUpAt: 0, points: 3, lastAt: NOW, pageUrl: '' },
            ]
            const lookups = []
            const saves = []
            let notify = null
            const answers = {
                'nico:10': { ok: true, name: 'じゅう', icon: 'https://img.example/10.jpg' },
                'nico:ch20': { ok: true, name: 'ちゃんねる', icon: 'https://img.example/ch20.jpg' },
                'nico:40': { ok: false, reason: 'none' },
                'nico:60': { ok: false, reason: 'network' },
            }
            let inFlight = 0
            let maxInFlight = 0
            const page = hp.createHistoryPage({
                doc: document,
                read: async () => data.map((e) => ({ ...e })),
                subscribe: (cb) => { notify = cb },
                setPoints: async () => true, addPoints: async () => true, remove: async () => true, clearAll: async () => {},
                rules: { intervalMin: 6, maxPerVisit: 10, maxPoints: 99999, lookupRetryMs: 30 * DAY },
                now: () => NOW,
                relativeTickMs: 0,
                lookupDelayMs: 0,
                statusHideMs: 0,
                canLookup: (key) => /^nico:(ch)?\d+$/.test(key),
                lookupOwner: async (key) => {
                    inFlight++
                    maxInFlight = Math.max(maxInFlight, inFlight)
                    lookups.push(key)
                    await nap(1)
                    inFlight--
                    return answers[key] || { ok: false, reason: 'http' }
                },
                saveOwners: async (list) => {
                    saves.push(...list)
                    data = data.map((e) => {
                        const hit = list.find(([k]) => k === e.key)
                        if (!hit) return e
                        const v = hit[1]
                        return { ...e, name: v.name || e.name, icon: v.icon || e.icon, lookedUpAt: Math.max(e.lookedUpAt, v.lookedUpAt || 0) }
                    })
                    if (notify) notify()
                },
            })
            await page.start()
            const t0 = Date.now()
            while (!/取得しました/.test(status.textContent) && Date.now() - t0 < 3000) await nap(5)
            await settle()
            check('DN 🔴 開いた時に、名前かアイコンが無いニコ生の配信者だけ問い合わせる（そろっている・Kick・しばらく前に取れなかった配信者は除く）',
                lookups.join(',') === 'nico:10,nico:ch20,nico:40,nico:60', lookups.join(','))
            check('DN 1人ずつ問い合わせる（同時に投げない）', maxInFlight === 1, `同時 ${maxInFlight}`)
            const savedKeys = saves.map(([k]) => k).join(',')
            check('DN 取れた分と「配信が無い」の印を書き、その時だけの失敗（通信）は書かない（次に開いた時にまた問い合わせる）',
                savedKeys === 'nico:10,nico:ch20,nico:40' && saves.find(([k]) => k === 'nico:40')[1].lookedUpAt === NOW
                && saves.find(([k]) => k === 'nico:10')[1].name === 'じゅう', savedKeys)
            const rowOf = (key) => dom.getById('rows').children.find((tr) => tr.getAttribute('data-key') === key)
            check('DN 書いた結果は画面に入る（保存の変化から）',
                rowOf('nico:10').querySelector('.owner-name').textContent === 'じゅう' && rowOf('nico:ch20').querySelector('.avatar').children[0].tag === 'img')
            check('DN 進み具合と結果を知らせる', status.hidden === false && status.textContent === '名前とアイコンを取得しました（2人・取得できなかった配信者 2人）',
                status.textContent)
            lookups.length = 0
            await page.fillMissingOwners()
            check('DN もう一度開いても、取れた配信者・取れなかった配信者（配信が無い）は問い合わせない（その時だけの失敗は問い合わせ直す）',
                lookups.join(',') === 'nico:60', lookups.join(','))
            check('DN 取得中は読み上げを控えさせ、終われば戻す（aria-busy）', status.getAttribute('aria-busy') === 'false')

            // 🔴 問い合わせられない状態が続けば止める（開くたびに全員へ問い合わせ続けない）・途中で消した配信者には問い合わせない・名前順は取れた後に並べ直す
            const mkData = (n) => Array.from({ length: n }, (_, i) => ({ key: 'nico:' + (100 + i), service: 'nico', id: String(100 + i), name: '', icon: '', lookedUpAt: 0, points: 10 - i, lastAt: NOW, pageUrl: '' }))
            const runPage = async (rows, lookupImpl, opts = {}) => {
                let d = rows
                let nf = null
                const asked2 = []
                const p = hp.createHistoryPage({
                    doc: document,
                    read: async () => d.map((e) => ({ ...e })),
                    subscribe: (cb) => { nf = cb },
                    setPoints: async () => true, addPoints: async () => true, remove: async () => true, clearAll: async () => true,
                    rules: { intervalMin: 6, maxPerVisit: 10, maxPoints: 99999, lookupRetryMs: 30 * DAY },
                    now: () => NOW, relativeTickMs: 0, lookupDelayMs: 0, statusHideMs: 0,
                    canLookup: () => true,
                    lookupOwner: async (key) => { asked2.push(key); await nap(1); return lookupImpl(key, { drop: (k) => { d = d.filter((e) => e.key !== k); if (nf) nf() } }) },
                    saveOwners: async (list) => {
                        d = d.map((e) => { const hit = list.find(([k]) => k === e.key); return hit ? { ...e, name: hit[1].name || e.name, icon: hit[1].icon || e.icon, lookedUpAt: hit[1].lookedUpAt || e.lookedUpAt } : e })
                        if (nf) nf()
                    },
                })
                status.textContent = ''
                await p.start()
                if (opts.afterStart) opts.afterStart()
                const t1 = Date.now()
                while (!/取得し|取得でき/.test(status.textContent) && Date.now() - t1 < 3000) await nap(5)
                await settle()
                return { asked: asked2, text: status.textContent, page: p }
            }
            const stop = await runPage(mkData(6), () => ({ ok: false, reason: 'network' }))
            check('DN 🔴 問い合わせられない状態が3回続いたら止める（開くたびに全員へ問い合わせ続けない）・そう知らせる',
                stop.asked.length === 3 && stop.text === '名前とアイコンを取得できませんでした（ニコ生に問い合わせられませんでした）。次に開いた時にもう一度試します。',
                `${stop.asked.length}人 / ${stop.text}`)
            const none = await runPage(mkData(2), () => ({ ok: false, reason: 'none' }))
            check('DN 1人も取れなかった時は「取得できませんでした」', none.text === '名前とアイコンを取得できませんでした（2人）', none.text)
            const skip = await runPage(mkData(4), (key, ctl) => { if (key === 'nico:100') ctl.drop('nico:102'); return { ok: true, name: 'n' + key, icon: '' } })
            check('DN 🔴 取得の途中で消した配信者には問い合わせない', skip.asked.join(',') === 'nico:100,nico:101,nico:103', skip.asked.join(','))
            const names = { 'nico:100': 'さ', 'nico:101': 'あ', 'nico:102': 'か' }
            const sortSel = mk('select', 'sort')
            const byName = await runPage(mkData(3), (key) => ({ ok: true, name: names[key], icon: '' }), {
                afterStart: () => { sortSel.value = 'name'; sortSel.fire('change') },
            })
            await nap(10)
            await settle()
            check('DN 名前順にしていたら、名前が入った後に並べ直す', byName.page.visibleKeys().join(',') === 'nico:101,nico:102,nico:100', byName.page.visibleKeys().join(','))
        } finally {
            dom.restore()
        }
    }

    // --- ③ つながり（画面・ビルド・SW・設定のボタン・視聴ページ） ---
    const html = rdApp('static/history.html')
    const ids = ['lead', 'toolbar', 'filter', 'service_filter', 'sort', 'count', 'list', 'rows', 'empty', 'no_match', 'reset_all',
        'stat_count', 'stat_total', 'stat_top_name', 'stat_top_avatar', 'fill_status']
    const { HISTORY_SORTS, HISTORY_SERVICES } = await import('../src/ui/historyPage.js')
    check('DN 画面に部品がそろっている（history.html・並びの選択肢は HISTORY_SORTS）',
        ids.every((id) => html.includes(`id="${id}"`)) && HISTORY_SORTS.every((v) => html.includes(`<option value="${v}">`))
        && HISTORY_SERVICES.every((v) => html.includes(`data-service="${v}"`)) && (html.match(/class="seg-count"/g) || []).length === HISTORY_SERVICES.length
        && html.includes('<script src="history.js"></script>') && html.includes('<link rel="stylesheet" href="history.css">'),
        ids.filter((id) => !html.includes(`id="${id}"`)).join(',') || 'そろっている')
    check('DN 画面の CSS は [hidden] を打ち消されない（display を当てた要素も隠れる）',
        /\[hidden\]\s*\{\s*display:\s*none !important;/.test(rdApp('static/history.css')))
    const pkg = JSON.parse(rdApp('package.json'))
    const vh = rdApp('vite.history.config.js')
    check('DN 🔴 ビルドで画面の JS を作る（3本目・history.js）',
        /vite build --config vite\.history\.config\.js/.test(pkg.scripts.build) && /history: resolve\(__dirname, 'src\/historyPageMain\.js'\)/.test(vh)
        && /emptyOutDir: false/.test(vh) && /entryFileNames: '\[name\]\.js'/.test(vh) && existsSync(new URL('../src/historyPageMain.js', import.meta.url)))
    const main = stripComments(rdApp('src/historyPageMain.js'))
    check('DN 🔴 画面の書き換えは watchHistory.js の関数・変化は履歴のキーだけ待つ',
        /setPoints: setWatchPoints,/.test(main) && /addPoints: addWatchPoints,/.test(main) && /remove: removeWatchEntry,/.test(main)
        && /clearAll: clearWatchHistory,/.test(main) && /read: readWatchHistoryEntries,/.test(main)
        && /WATCH_HISTORY_STORAGE_KEYS\.some\(\(k\) => changes\[k\]\)/.test(main))
    const sw = stripComments(rdApp('static/sw.js'))
    check('DN 🔴 SW が一覧の画面を新しいタブで開く（watchHistory:open）',
        /msg\.type === 'watchHistory:open'/.test(sw) && /url: chrome\.runtime\.getURL\('history\.html'\)/.test(sw) && /chrome\.tabs\.create\(opts\)/.test(sw))
    const mainJs = stripComments(rdApp('src/main.js'))
    check('DN 🔴 ニコ生の視聴ページは見た時に名前とアイコンも覚える（数えなかった時も・履歴にあれば）',
        /const owner = currentOwnerOnNicoPage\(\)/.test(mainJs) && /await recordWatch\(owner\.key\)\s*\n\s*\}\s*\n\s*noteOwner\(owner\.key, owner\)/.test(mainJs)
        && /startDwellPoints\(owner\.key\)/.test(mainJs))
    const shell = rdApp('src/render/sidebar.js')
    check('DN 設定の「履歴を見る」の説明文',
        shell.includes('よく見る順で使う視聴履歴を、配信者ごとに見たり、点数を直したり、消したりできます（別のタブで開きます）。'))
    {
        const c2 = await import('../src/config/constants.js')
        check('DN 🔴 一覧の画面は名前とアイコンを自動で問い合わせる（ownerLookup・間隔・しばらく問い合わせない期間）',
            /lookupOwner: \(key\) => lookupOwner\(key\),/.test(main) && /canLookup: \(key\) => !!lookupTargetOf\(key\),/.test(main)
            && /saveOwners,/.test(main) && /lookupDelayMs: ownerLookupDelayMs,/.test(main) && /lookupRetryMs: ownerLookupRetryMs,/.test(main)
            && c2.userBroadcastHistoryAPI === 'https://live.nicovideo.jp/front/api/v2/user-broadcast-history'
            && c2.ownerLookupDelayMs >= 300 && c2.ownerLookupRetryMs === 30 * 24 * 60 * 60 * 1000)
        check('DN 🔴 説明文: 送らないのは点数・一覧を開くと履歴にある配信者の ID を問い合わせ、アイコンをニコ生と Kick から読み込む（「どの配信者を見たかは送らない」は言い過ぎだった）',
            shell.includes('点数は端末の中にだけ保存していて、どこにも送信していません。一覧を開くと、名前とアイコンを出すために、履歴にある配信者の ID をニコ生に問い合わせ、アイコンの画像をニコ生と Kick から読み込みます。')
            && html.includes('履歴にある配信者の ID をニコ生に問い合わせて取得します（ログインの情報は送りません）')
            && html.includes('アイコンの画像は、ニコ生と Kick から読み込みます。')
            && html.includes('点数は端末の中にだけ保存していて、どこにも送信していません。')
            && !shell.includes('どの配信者をどれだけ見たかは端末の中にだけ保存していて') && !html.includes('配信者の ID だけを問い合わせ'))
        check('DN 視聴ページで見ている配信者の名前とアイコンは待たずに書く（1秒以内に離れると書き漏れていた）',
            /noteOwner\(owner\.key, owner\)\s*\n\s*flushOwners\(\)/.test(stripComments(rdApp('src/main.js'))))
        check('DN 押せないボタンは disabled でなく印で薄くする（CSS）', /\.step\[aria-disabled="true"\]\s*\{[^}]*opacity/.test(rdApp('static/history.css')))
        // フォロー中のチャンネル・公式番組のカードの名前はチャンネル名
        {
            const { mapApiProgramToInfo } = await import('../src/services/followPageSource.js')
            const chInfo = mapApiProgramToInfo({ id: 'lv1', providerType: 'channel', title: 't', programProvider: { name: '株式会社ドワンゴ', icon: '', iconSmall: '' },
                socialGroup: { id: 'ch1', name: 'NHKちゃんねる', thumbnailUrl: 'https://secure-dcdn.cdn.nimg.jp/comch/channel-icon/128x128/ch1.jpg' }, statistics: {}, beginAt: Date.now() })
            const usInfo = mapApiProgramToInfo({ id: 'lv2', providerType: 'community', title: 't', programProvider: { id: '5', name: 'ユーザー', icon: 'https://img.nicoprofile.nimg.jp/usericon/0/5.jpg' },
                statistics: {}, beginAt: Date.now() })
            check('DN 🔴 フォロー中のチャンネル・公式番組のカードの名前はチャンネル名（運営会社にしない）・素人番組は配信者名',
                chInfo && chInfo.contentOwner.name === 'NHKちゃんねる' && chInfo.contentOwner.id === 'ch1' && usInfo && usInfo.contentOwner.name === 'ユーザー',
                `${chInfo && chInfo.contentOwner.name} / ${usInfo && usInfo.contentOwner.name}`)
        }
    }
    const whSrc = stripComments(rdApp('src/services/watchHistory.js'))
    check('DN 🔴 名前・アイコンだけの変化では並べ替え直さない（並びに関係しない）',
        /if \(changes\[OWNERS_KEY\]\) owners = parseOwners\(changes\[OWNERS_KEY\]\.newValue\)\s*\n\s*if \(!changes\[STORE_KEY\]\) return/.test(whSrc))
}

/**
 * CV: 汚染画像を動くサムネへ渡さない（2026-08-12・利用者報告の警告が発端）。
 *
 * 症状: 「⚠️ 動くサムネ: CORS汚染で解析不可」がコンソールに出て、そのページでは以後コマ化が止まる。
 *
 * 原因: kick.com の画像中継（imageProxy）が失敗した時、**素のURLで読み直して表示を守る**道がある。
 * そこで読んだ画像には `crossOrigin` が付いていない＝汚染画像なのに、`feeding`（機能がONか）
 * だけを見て②へ渡していた。②は共有 canvas に描くので、**1回で canvas ごと永久に汚れる。**
 *
 * 🔴 **`feeding`（ONか）と「その読み方が安全か」は別の話。** ここを混ぜたのが欠陥だった。
 */
async function taintedFrameNotFed() {
    console.log('=== CV 汚染画像を動くサムネへ渡さない ===')
    const { installMockDom } = await import('./mock-dom.mjs')
    const sb = await import('../src/render/sidebar.js')

    const dom = installMockDom()
    const saved = { fail: globalThis.__mockImageFail }
    try {
        const container = dom.getById('liveProgramContainer')
        const card = sb.makeProgramElement({
            id: 'lv1', title: 't', providerType: 'user',
            contentOwner: { id: 'u1', name: 'n', icon: 'https://icon/1.png' },
            liveScreenshotThumbnailUrls: { middle: 'https://dlive.nicovideo.jp/live/1/screenshot/1.jpg' },
            thumbnailUrl: 'https://dlive.nicovideo.jp/live/1/screenshot/1.jpg',
            isMemberOnly: false, onAirTime: { beginAt: new Date().toISOString() },
        }, { loadingImageURL: 'l.gif', watchPageBaseUrl: 'https://live.nicovideo.jp/watch/' })
        container.appendChild(card)
        // 前からあるカードとして扱う（作ったばかりのカードは TTL の間は取り直さない・makeProgramElement の freshAt）
        delete card.querySelector('.program_thumbnail_img').dataset.freshAt

        const infos = [{
            id: 'lv1', providerType: 'user',
            liveScreenshotThumbnailUrls: { middle: 'https://dlive.nicovideo.jp/live/1/screenshot/1.jpg' },
        }]

        const run = (proxyFetch) => new Promise((resolve) => {
            const fed = []
            sb.setAnimThumbnailFeed({
                isEnabled: () => true,
                ingest: (id, img) => { fed.push({ id, crossOrigin: img.crossOrigin, src: img.src }); return Promise.resolve(null) },
            })
            sb.setThumbnailImageProxy(proxyFetch === null ? null : {
                shouldUse: () => true,
                fetch: proxyFetch,
            })
            sb.updateThumbnailsFromStorage(infos, { force: true, onSettled: () => resolve(fed) })
        })

        // ① 中継が data URL を返せた → 汚染しないので給餌してよい
        const okFed = await run(async () => 'data:image/jpeg;base64,AAAA')
        check('CV 中継が成功したら給餌する（コマ化が止まらない）',
            okFed.length === 1 && okFed[0].src.startsWith('data:'),
            JSON.stringify(okFed))

        // ② 🔴 中継が null を返した → 素のURLへ倒れる。**渡してはいけない**
        const nullFed = await run(async () => null)
        check('CV 🔴 中継が空を返した時は給餌しない（素のURLは canvas を汚す）',
            nullFed.length === 0, JSON.stringify(nullFed))

        // ③ 🔴 中継が失敗（reject）した時も同じ
        const rejFed = await run(async () => { throw new Error('sw down') })
        check('CV 🔴 中継が失敗した時も給餌しない',
            rejFed.length === 0, JSON.stringify(rejFed))

        // ④ 中継そのものが無い（ニコ生ページ）→ crossOrigin で読むので給餌してよい
        const directFed = await run(null)
        check('CV 中継が無い時は crossOrigin で読んで給餌する（ニコ生ページ）',
            directFed.length === 1 && directFed[0].crossOrigin === 'anonymous',
            JSON.stringify(directFed))
    } finally {
        sb.setAnimThumbnailFeed(null)
        sb.setThumbnailImageProxy(null)
        globalThis.__mockImageFail = saved.fail
        dom.restore()
    }

    // 汚れた canvas を抱え込まないこと（原因が直っても例外が出続けるのを防ぐ）
    const { readFileSync } = await import('fs')
    const at = stripComments(readFileSync(new URL('../src/render/animatedThumbnail.js', import.meta.url), 'utf8'))
    check('CV 🔴 汚染したら共有 canvas を捨てる',
        /catch[\s\S]{0,200}?sigCanvas = null[\s\S]{0,80}?sigCtx = null/.test(at),
        '使い回しの canvas は一度汚れると永久に汚れたまま')
}

/**
 * CT: 来場者数を live2 から取る（2026-08-12）。
 *
 * 実測（利用者の実機・15秒ごと）: 一覧APIは live2 より **30〜45秒遅く**、しかも
 * **約60秒に1回しか動かない**（1,1,11,11,11,11,16,16 と階段状。live2 は 11,13,14,16,18,20,21）。
 * 推定同接は来場者の**増分**から計算するので、粒度が効く。
 *
 * 🔴 **ここの失敗は「数字が少し古い」で、エラーが出ない。** よって
 *    「取れた時に新しくなること」より**「取れない時に壊れないこと」**を厚く固定する。
 */
async function liveStatisticsGroup() {
    console.log('=== CT 来場者数を live2 から取る ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8')
    const src = (f) => stripComments(readFileSync(new URL('../src/' + f, import.meta.url), 'utf8'))
    const { applyLiveStatistics, normalizeLiveStatistics, liveStatisticsUrl } =
        await import('../src/services/liveStatistics.js')
    const { liveStatisticsApi, liveStatisticsMaxConcurrent } = await import('../src/config/constants.js')

    // --- ① 混ぜ方（唯一の判断） ---
    const prog = (id, w, c) => ({ id, statistics: { watchCount: w, commentCount: c } })
    let ps = [prog('lv1', 1, 0), prog('lv2', 5, 2)]
    await applyLiveStatistics(ps, async () => new Map([['lv1', { watchCount: 11, commentCount: 3 }]]))
    check('CT 新しい値で上書きする', ps[0].statistics.watchCount === 11 && ps[0].statistics.commentCount === 3,
        JSON.stringify(ps[0].statistics))
    check('CT 取れなかった番組は一覧APIの値のまま', ps[1].statistics.watchCount === 5)

    // 🔴 下げない。取れた周期と取れない周期が混ざると値が行き来し、増分が壊れる。
    ps = [prog('lv1', 30, 10)]
    await applyLiveStatistics(ps, async () => new Map([['lv1', { watchCount: 7, commentCount: 1 }]]))
    check('CT 🔴 小さくしない（増分が「誰も来ていない」に化けない）',
        ps[0].statistics.watchCount === 30 && ps[0].statistics.commentCount === 10,
        JSON.stringify(ps[0].statistics))

    // 取得が失敗しても投げない・壊さない
    for (const [name, getter] of [
        ['例外', async () => { throw new Error('boom') }],
        ['null', async () => null],
        ['Map でない', async () => ({ lv1: { watchCount: 99 } })],
    ]) {
        ps = [prog('lv1', 4, 1)]
        let threw = false
        try { await applyLiveStatistics(ps, getter) } catch (e) { threw = true }
        check(`CT 取得が「${name}」でも投げず、値も変えない`,
            !threw && ps[0].statistics.watchCount === 4, `threw=${threw} / ${ps[0].statistics.watchCount}`)
    }
    ps = [prog('lv1', 4, 1)]
    await applyLiveStatistics(ps, async () => new Map([['lv1', null]]))
    check('CT 1件だけ欠けても他を壊さない', ps[0].statistics.watchCount === 4)

    // statistics が無い形でも落ちない（フォローAPIの応答が想定外だった時）
    const noStats = [{ id: 'lv1' }]
    await applyLiveStatistics(noStats, async () => new Map([['lv1', { watchCount: 8, commentCount: 2 }]]))
    check('CT statistics が無くても入れられる', noStats[0].statistics.watchCount === 8)

    // lv 以外は問い合わせない（中継に任意のIDを渡さない）
    let asked = null
    await applyLiveStatistics([{ id: 'kick:foo' }, prog('lv9', 1, 1)], async (ids) => { asked = ids; return new Map() })
    check('CT 🔴 lv 形式だけを問い合わせる', Array.isArray(asked) && asked.join(',') === 'lv9', String(asked))

    // --- ② 応答の正規化（壊れた値で上書きしない） ---
    check('CT 正しい応答を読める',
        JSON.stringify(normalizeLiveStatistics({ data: { watchCount: 3552, commentCount: 995 } }))
        === JSON.stringify({ watchCount: 3552, commentCount: 995 }))
    for (const bad of [null, {}, { data: null }, { data: {} }, { data: { watchCount: -1 } },
        { data: { watchCount: 'x' } }, { meta: { status: 401 } }]) {
        if (normalizeLiveStatistics(bad) !== null) {
            check('CT 🔴 壊れた応答は採らない', false, JSON.stringify(bad)); break
        }
    }
    check('CT 🔴 壊れた応答は採らない',
        [null, {}, { data: null }, { data: {} }, { data: { watchCount: -1 } }, { data: { watchCount: 'x' } }]
            .every((b) => normalizeLiveStatistics(b) === null))
    check('CT commentCount が無ければ 0 にする（watchCount は捨てない）',
        (normalizeLiveStatistics({ data: { watchCount: 5 } }) || {}).commentCount === 0)

    // --- ③ 両ページが同じ混ぜ方を通る（写し漏れ対策・doc/09 項目BN の型） ---
    const fps = src('services/followPageSource.js')
    const kick = src('kickPage.js')
    check('CT 🔴 ニコ生ページが applyLiveStatistics を通る', /applyLiveStatistics\(/.test(fps))
    check('CT 🔴 kick.com ページも applyLiveStatistics を通る', /applyLiveStatistics\(/.test(kick))
    check('CT 🔴 混ぜ方の実装は1つだけ（各ページが自前で上書きしない）',
        (src('services/liveStatistics.js').match(/export async function applyLiveStatistics/g) || []).length === 1
        && !/statistics\.watchCount\s*=/.test(fps) && !/statistics\.watchCount\s*=/.test(kick))
    // 🔴 写像より前に入れること。後だと programInfo に反映されない。
    check('CT 🔴 写像（mapApiProgramToInfo）より前に入れる',
        fps.indexOf('applyLiveStatistics(') < fps.indexOf('all.map(mapApiProgramToInfo)')
        && kick.indexOf('applyLiveStatistics(') < kick.indexOf('mapApiProgramToInfo(p)'))
    check('CT kick.com は SW 経由で取る（CORS が live.nicovideo.jp にしか開いていない）',
        /nico:statistics/.test(kick) && !/live2\.nicovideo\.jp/.test(kick))

    // --- ④ バンドル外（static/sw.js）との二重管理を縛る ---
    const sw = stripComments(rd('static/sw.js'))
    const opt = stripComments(rd('static/options.js'))
    check('CT 🔴 SW の live2 URL が constants と一致',
        sw.includes(`'${liveStatisticsApi}'`), `constants=${liveStatisticsApi}`)
    const swCap = Number((sw.match(/LIVE2_MAX_CONCURRENT = (\d+)/) || [])[1])
    check('CT 🔴 SW の同時数が constants と一致',
        swCap === liveStatisticsMaxConcurrent, `sw=${swCap} / constants=${liveStatisticsMaxConcurrent}`)
    check('CT URL の組み立てが揃っている',
        liveStatisticsUrl('lv1') === `${liveStatisticsApi}/lv1/statistics`, liveStatisticsUrl('lv1'))

    // 🔴 いちばん危ない罠: 確認用の集合に origin を足すと、許可済みの利用者が全員 false になる
    // ⚠️ **正規表現でオブジェクトの中身を切り出さないこと。** `[\s\S]*?` は閉じ括弧を越えて
    //    後続の `live2` まで届いてしまい、「入っていない」のに入っている判定になる（実際に踏んだ）。
    //    波括弧を数えて中身だけを取る。
    const objectLiteral = (text, name) => {
        const i = text.indexOf('const ' + name + ' = {')
        if (i < 0) return ''
        const open = text.indexOf('{', i)
        let depth = 0
        for (let j = open; j < text.length; j++) {
            if (text[j] === '{') depth++
            else if (text[j] === '}') { depth--; if (depth === 0) return text.slice(open + 1, j) }
        }
        return ''
    }
    for (const [name, text] of [['SW', sw], ['options', opt]]) {
        const body = objectLiteral(text, 'KICK_PERMISSIONS')
        check(`CT （空振り防止）${name}: KICK_PERMISSIONS の中身を取り出せている`,
            body.includes('kick.com'), body.slice(0, 60).replace(/\s+/g, ' '))
        check(`CT 🔴 ${name}: 確認用の KICK_PERMISSIONS に live2 を足していない`,
            !!body && !body.includes('live2'),
            '足すと既存の Kick 利用者が「未許可」になって連携ごと止まる')
    }
    check('CT 🔴 options: 確認・削除は KICK_PERMISSIONS のまま',
        /permissions\.contains\(KICK_PERMISSIONS/.test(opt) && /permissions\.remove\(KICK_PERMISSIONS/.test(opt))
    // ⚠️ 要求用の集合は EXTRA_ORIGINS（後から足した origin の一覧）を展開する形（doc/09 項目DE）。
    //    中身の突き合わせ（SW と options で一致・確認用に混ざっていない）は検査 DE が実際に動かして見る。
    const reqBody = (text) => objectLiteral(text, 'KICK_REQUEST_PERMISSIONS')
    check('CT 🔴 options: 要求だけ live2 込みの集合を使う',
        /permissions\.request\(KICK_REQUEST_PERMISSIONS/.test(opt)
        && /\.\.\.EXTRA_ORIGINS/.test(reqBody(opt))
        && /const EXTRA_ORIGINS = \[[^\]]*live2\.nicovideo\.jp[^\]]*\]/.test(opt), reqBody(opt).replace(/\s+/g, ' '))
    check('CT 🔴 SW も要求用の集合を別に持つ',
        /\.\.\.EXTRA_ORIGINS/.test(reqBody(sw)) && /const EXTRA_ORIGINS = \[[^\]]*LIVE2_ORIGIN[^\]]*\]/.test(sw),
        reqBody(sw).replace(/\s+/g, ' '))
    check('CT 🔴 SW: live2 の許可は別に確かめる（Kick の確認に混ぜない）',
        /function hasLive2Permission\(\)/.test(sw)
        && /hasLive2Permission\(\)\)\) return \{ ok: false, reason: 'no-permission' \}/.test(sw))
    check('CT 🔴 SW: 中継は lv 番号だけ受け取り、URL は自分で組む',
        /\/\^lv\\d\+\$\/\.test\(id\)/.test(sw) && /`\$\{LIVE2_STATISTICS_API\}\/\$\{id\}\/statistics`/.test(sw),
        '任意のURLを取れる中継にすると、ページ側から拡張の権限を借りて何でも読める')
    const mf = JSON.parse(rd('manifest.json'))
    check('CT manifest に live2 がある（optional のまま）',
        (mf.optional_host_permissions || []).includes('https://live2.nicovideo.jp/*')
        && !(mf.host_permissions || []).length,
        '必須にすると更新で既存ユーザーの拡張が無効化される')
}

/**
 * CS: 自動移動で離れた番組を、飛び先で即座にリストから外す（2026-08-12）。
 *
 * 【なぜ要るか】終了検知は「一覧APIに載っていない番組を詳細APIに聞く」形なので、
 * 一覧APIがまだ載せている間は**疑いにすらならない**。実測（2026-08-12）では、
 * 番組が ended になった時点で一覧APIはまだ載せており、消えるのはその後（0〜30秒）。
 * 自動移動が一覧を取りに行くのは終了の約15〜20秒後で、**窓が重なる**。
 *
 * 🔴 **これは推測での削除ではない。** 自動移動はその番組の終了を自分で見ており、
 *    それが移動のきっかけである。ページを移ると記憶が消えるので持ち越すだけ。
 */
async function endedByAutoNextGroup() {
    const { buildRenderHarness, wireUpdateManager, apiProgram } = await import('./render-harness.mjs')
    console.log('=== CS 自動移動で離れた番組を飛び先で外す ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const st = stripComments(rd('services/status.js'))
    const anm = stripComments(rd('managers/AutoNextManager.js'))
    const umSrc = stripComments(rd('managers/UpdateManager.js'))
    const kickJs = stripComments(rd('kickPage.js'))

    // --- ① 印の読み書き（実コードを動かす） ---
    const savedChrome = globalThis.chrome
    const store = {}
    // 🔴 **storage の読みを「次のタイマーまで返らない」形にしてある。**
    //    即座に解決するスタブだと、`await this._endedSeeded` を消しても種蒔きがたまたま
    //    間に合ってしまい、**順序を壊しても振る舞いの検査が通る**（実際そうなっていた）。
    //    本物の chrome.storage は必ず1往復するので、こちらのほうが実態に近い。
    globalThis.chrome = {
        runtime: { id: 'test-extension-id', lastError: null, getURL: (p) => p },
        storage: {
            local: {
                get: (k) => new Promise((res) => setTimeout(() => res(k in store ? { [k]: store[k] } : {}), 5)),
                set: (o) => { Object.assign(store, o) },
                remove: (k) => { delete store[k] },
            },
            onChanged: { addListener() { } },
        },
    }
    const savedSession = globalThis.sessionStorage
    globalThis.sessionStorage = { setItem() { }, getItem: () => null, removeItem() { } }
    let seededOk = false
    try {
        const { markAutoNextHop, takeEndedByAutoNext } = await import('../src/services/status.js')

        markAutoNextHop('nico:lv900', 'nico:lv800')
        check('CS 印は hop とは別のキーに置く（hop は別用途で1回で消費される）',
            !!store.autoNextEnded && store.autoNextEnded.id === 'lv800',
            JSON.stringify(store.autoNextEnded))
        check('CS 受け取れる', (await takeEndedByAutoNext()) === 'lv800')
        check('CS 🔴 読んだら消える（あとで自分で開き直した時に効かせない）',
            (await takeEndedByAutoNext()) === '' && !('autoNextEnded' in store))

        // Kick から離れた場合は印を置かない（Kick は自分のリストで終了を判定できる）
        markAutoNextHop('nico:lv901', 'kick:someone')
        check('CS 🔴 Kick から離れた時は印を置かない（lv しか扱わない）',
            !('autoNextEnded' in store), JSON.stringify(store.autoNextEnded))

        // 期限切れは無視する
        store.autoNextEnded = { id: 'lv700', at: Date.now() - 10 * 60 * 1000 }
        check('CS 期限切れの印は使わない', (await takeEndedByAutoNext()) === '')

        // 壊れた値で番組を消さない
        for (const bad of [{ id: 'lv1' }, { id: 123, at: Date.now() }, { at: Date.now() }, null, 'lv1']) {
            store.autoNextEnded = bad
            if ((await takeEndedByAutoNext()) !== '') { seededOk = true; break }
        }
        check('CS 壊れた印では消さない', !seededOk)

        // --- ② 実際に外れるか（本物の updateSidebar を回す） ---
        store.autoNextEnded = { id: 'lv801', at: Date.now() }
        const NOW = Date.now()
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        const ids = () => h.dom.ids().join(',')
        const prog = (n, ageMin) => apiProgram({ id: `lv${n}`, beginAtMs: NOW - ageMin * 60000 })
        const row = (n) => ({ id: String(n), title: `t${n}`, community_name: `c${n}`, thumbnail_url: '', provider_type: 'community' })

        // 🔴 **一覧APIも notifybox もまだ「放送中」として返している状態を作る。**
        //    これが実測した窓そのもので、従来はここでカードが残っていた。
        h.state.followPrograms = [prog(800, 30), prog(801, 20), prog(802, 10)]
        h.state.notifyRows = [row(802), row(801), row(800)]
        h.state.endedIds = new Set()   // 詳細APIも「放送中」と答える
        h.state.calls.detail = 0
        await run()
        check('CS 🔴 一覧も notifybox も返し続けていても、離れた番組は出ない',
            ids() === '802,800', ids() + '（lv801 が消えていること）')
        check('CS 🔴 そのために詳細APIを叩いていない（聞くまでもなく知っている）',
            h.state.calls.detail === 0, `詳細API ${h.state.calls.detail} 回`)

        // 印が無ければ従来どおり（放送中の番組を消さない）
        const h2 = buildRenderHarness({ programsSort: 'newest' })
        const w2 = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h2)
        h2.state.followPrograms = [prog(810, 30), prog(811, 20)]
        h2.state.notifyRows = [row(811), row(810)]
        h2.state.endedIds = new Set()
        const s2 = await w2.um.updateSidebar(); if (s2) w2.loadingManager.finishSession(s2)
        check('CS 印が無ければ1件も消えない（従来どおり）',
            h2.dom.ids().join(',') === '811,810', h2.dom.ids().join(','))
        h2.restore()
        h.restore()
    } finally {
        globalThis.chrome = savedChrome
        if (savedSession === undefined) delete globalThis.sessionStorage
        else globalThis.sessionStorage = savedSession
    }

    // --- ③ 呼び忘れ・写し漏れの防止 ---
    // ⚠️ **正規表現で引数を数えないこと。** 実引数が `watchTargetIdOf(nextHref)` のように
    //    入れ子の括弧を含むので、`[^)]*` 系はどう書いても嘘になる。括弧の深さを数える。
    const callArgs = (src, fnName) => {
        const out = []
        const needle = fnName + '('
        for (let i = src.indexOf(needle); i >= 0; i = src.indexOf(needle, i + 1)) {
            let depth = 0, commas = 0
            for (let j = i + needle.length - 1; j < src.length; j++) {
                const c = src[j]
                if (c === '(') depth++
                else if (c === ')') { depth--; if (depth === 0) { out.push(commas + 1); break } }
                else if (c === ',' && depth === 1) commas++
            }
        }
        return out
    }
    const hopCalls = callArgs(anm, 'markAutoNextHop')
    check('CS （空振り防止）呼び出しを拾えている', hopCalls.length === 2, `${hopCalls.length} 箇所`)
    check('CS 🔴 飛び先と「離れた番組」を1回の呼び出しで書く（片方だけ忘れられない）',
        hopCalls.length === 2 && hopCalls.every((n) => n === 2),
        `引数の数: ${hopCalls.join(' / ')}。1つの呼び出しが残るとその経路だけカードが残る`)
    check('CS 🔴 種蒔きを待ってから終了判断する（初回に間に合わせる）',
        /_dropEndedPrograms\([^)]*\)\s*\{\s*await this\._endedSeeded/.test(umSrc),
        'await が無いと、自動移動の直後という肝心の1回目で間に合わない')
    // ⚠️ **文字数で窓を切らないこと**（doc/09 項目CI）。中身が1行増えただけで嘘のNGが出る。
    //    波括弧を数えて本体を取り出し、「丸ごと try で包まれているか」を性質として見る。
    const bodyOf = (src, sig) => {
        const i = src.indexOf(sig)
        if (i < 0) return ''
        const open = src.indexOf('{', i)
        if (open < 0) return ''
        let depth = 0
        for (let j = open; j < src.length; j++) {
            if (src[j] === '{') depth++
            else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(open + 1, j) }
        }
        return ''
    }
    // ⚠️ 定義で探すこと。`_seedEndedFromAutoNext()` だけだと**コンストラクタの呼び出し側**に
    //    先に当たり、まったく別の波括弧を本体として取り出してしまう（実際に踏んだ）。
    const seedBody = bodyOf(umSrc, 'async _seedEndedFromAutoNext()')
    check('CS （空振り防止）種蒔きの本体を取り出せている', seedBody.trim().length > 20,
        `${seedBody.trim().length} 文字`)
    check('CS 🔴 種蒔きは throw しない（約束を持ち回るため）',
        /^\s*try\s*\{/.test(seedBody) && /\}\s*catch/.test(seedBody),
        '本体まるごとを try で包むこと。reject すると確認の入口で例外になる')
    check('CS 🔴 kick.com ページも同じ印を読む（片方だけにしない）',
        /takeEndedByAutoNext\(\)/.test(kickJs) && /dropEndedByAutoNext\(/.test(kickJs))
    // ⚠️ **ファイル全体で位置を比べないこと。** `startTimer()` は関数の定義が先に出てくるので、
    //    素直に indexOf すると常に「呼び出しより前」になって合格してしまう。init の中だけで見る。
    const initBody = kickJs.slice(kickJs.indexOf('async function init()'))
    const iTake = initBody.indexOf('endedByAutoNextId = await takeEndedByAutoNext()')
    const iTimer = initBody.indexOf('\n    startTimer()')
    check('CS （空振り防止）init の中で両方を見つけられている', iTake >= 0 && iTimer >= 0,
        `受け取り ${iTake} / 取得開始 ${iTimer}`)
    check('CS 🔴 kick.com は取得を始める前に読む',
        iTake >= 0 && iTimer >= 0 && iTake < iTimer,
        '後だと1回目の取得に間に合わない')
    check('CS kick.com 側は期限を切ってある（notifybox の鳴る罠が無いため）',
        /endedByAutoNextUntil/.test(kickJs) && /Date\.now\(\) > endedByAutoNextUntil/.test(kickJs))
    // 誤って消した時の受け皿が生きていること。判断は両ページ共有の部品にある（doc/09 項目DE）。
    const endedSrc = stripComments(readFileSync(new URL('../src/services/endedPrograms.js', import.meta.url), 'utf8'))
    check('CS 誤りの受け皿は残っている（notifybox に戻れば印を落として警告）',
        /this\.confirmed\.delete\(id\)/.test(endedSrc) && /warnNotifyboxResurrection\(id\)/.test(endedSrc))
    check('CS 印の期限は hop の印と同じ定数を使う（別々に持たない）',
        /Date\.now\(\) - mark\.at > AUTO_NEXT_HOP_VALID_MS/.test(st))
}

/**
 * BI-3: 番組終了の再検知で、リストを何度も取り直さないこと。
 *
 * 🔴 **終了ガイドが出ている間、検知は20秒ごとに再発火する。**
 * 毎回リストを取り直すと、**移動先が見つからないページで取得が止まらない**
 * （移動先が決まらないと `scheduled` が立たず、多重進入ガードにも掛からない）。
 * 実測（2026-08-02・DOM変異を45秒で900回発火）: 通常 6回/分・最悪 66回/分が延々と続いた。
 * 暴走ではない（回数は変異ではなく時間で決まる）が、常設ループの3倍が止まらない。
 *
 * ここでは実物の `observeProgramEnd` と `AutoNextManager` を動かし、
 * **時計を進めて**スロットルの窓を越えさせ、取り直しが1回だけであることを見る。
 * （実時間で待つと1項目に20秒かかるため、`Date.now` を差し替えて即座に進める）
 */
async function endedRecheckDoesNotRefetch() {
    console.log('=== BI-3 終了の再検知でリストを取り直し続けないこと ===')

    // --- 最小限の DOM/環境スタブ（この項目専用。他の項目の mock-dom とは別物）---
    const saved = {
        document: globalThis.document, location: globalThis.location,
        MutationObserver: globalThis.MutationObserver, now: Date.now,
        sessionStorage: globalThis.sessionStorage,
    }
    let mutationCallbacks = []
    globalThis.MutationObserver = class {
        constructor(cb) { this.cb = cb }
        observe() { mutationCallbacks.push(this.cb) }
        disconnect() { mutationCallbacks = mutationCallbacks.filter((c) => c !== this.cb) }
    }
    const fire = () => { for (const cb of mutationCallbacks.slice()) cb() }

    // 終了ガイドが出ている状態。中身は実装が見る2つ（announcement / next-action-area）を持たせる。
    let guidePresent = true
    const guideEl = {
        querySelector: (sel) => ((sel.includes('announcement') || sel.includes('next-action-area')) ? {} : null),
        querySelectorAll: () => [],
    }
    globalThis.document = {
        body: {},
        getElementById: () => null,
        querySelector: (sel) => ((String(sel).includes('program-end-guide') && guidePresent) ? guideEl : null),
        querySelectorAll: () => [],   // 移動先の候補は無い＝`scheduled` が立たない経路
        hidden: false,
    }
    globalThis.location = { href: 'https://live.nicovideo.jp/watch/lv1', pathname: '/watch/lv1' }
    globalThis.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }

    // 時計を差し替えてスロットルの窓（20秒）を跨がせる
    let clock = saved.now()
    Date.now = () => clock
    const advance = (ms) => { clock += ms }

    try {
        const { AutoNextManager } = await import(`${SRC}managers/AutoNextManager.js`)
        const appState = new AppState()
        const anm = new AutoNextManager(appState, {}, {})

        let refetches = 0
        anm.startWatcher(async () => { refetches++ })   // startWatcher 内で即時1回チェックされる

        // 変異を大量に起こしても、スロットルの窓の中では再検知しない
        for (let i = 0; i < 50; i++) fire()
        check('BI-3 前提: 終了を検知してリストを1回取り直す', refetches === 1, `${refetches} 回`)

        // 窓を越えさせて再検知させる。**ここで取り直してはいけない。**
        for (let round = 0; round < 5; round++) {
            advance(21000)
            fire()
            await new Promise((r) => setTimeout(r, 0)) // コールバックの await を進める
        }
        check('BI-3 🔴 2回目以降の再検知ではリストを取り直さない（20秒ごとの取得が止まらない形にしない）',
            refetches === 1, `窓を5回跨いで ${refetches} 回`)

        // ガイドが消えて再び出た＝別の番組が終わった。この時は取り直してよい（再武装）。
        guidePresent = false
        advance(21000)
        fire()
        guidePresent = true
        advance(21000)
        fire()
        await new Promise((r) => setTimeout(r, 0))
        check('BI-3 ガイドが消えて再び出たら、また取り直す（再武装が効いている）',
            refetches === 2, `${refetches} 回`)

        anm.stopWatcher()
    } finally {
        Date.now = saved.now
        globalThis.document = saved.document
        globalThis.location = saved.location
        globalThis.MutationObserver = saved.MutationObserver
        globalThis.sessionStorage = saved.sessionStorage
    }
}

/**
 * AW: 固定画像運用の番組から flippedListingThumbnail でライブスクショを回収できるか。
 *
 * 回収できないと、その番組は毎サイクル「詳細APIで番組ごとに問い合わせ」に回る（実測で user の約1/3）。
 * しかもリスト描画はその応答を待つので、更新が丸ごと遅くなる。
 */
async function flippedThumb() {
    console.log('=== AW 固定画像の番組からライブスクショを回収する（flippedListingThumbnail） ===')
    const { mapApiProgramToInfo, isLiveScreenshotUrl } = await import(
        new URL('../src/services/followPageSource.js', import.meta.url).href)
    const FIXED = 'https://listing-thumbnail.live.nicovideo.jp?image=prod-lv1/thumbnail_1774977137608.png&w=352&h=198'
    const SHOT = 'https://asset2.dlive.nicovideo.jp/915e/abc/screenshot/123/thumbnail-352x198/screenshot.jpg'
    // 実測22件中2件はこの形（プロキシに包まれたスクショ）。判定を通さないのが正解
    const WRAPPED = 'https://listing-thumbnail.live.nicovideo.jp/?url=' + encodeURIComponent(SHOT)
    const base = { id: 'lv1', title: 't', providerType: 'community', programProvider: { id: '1', name: 'n' }, statistics: {}, beginAt: Date.now() }

    const fixedOnly = mapApiProgramToInfo({ ...base, listingThumbnail: FIXED })
    check('AW 固定画像だけの番組はライブサムネ空のまま（詳細APIの補完に回す）',
        fixedOnly.thumbnailUrl === '' && !fixedOnly.liveScreenshotThumbnailUrls, fixedOnly.thumbnailUrl)

    const withFlipped = mapApiProgramToInfo({ ...base, listingThumbnail: FIXED, flippedListingThumbnail: SHOT })
    check('AW 🔴 flippedListingThumbnail からライブスクショを回収する',
        withFlipped.thumbnailUrl === SHOT, withFlipped.thumbnailUrl)
    check('AW 回収したURLは定期更新の対象にも入る（liveScreenshotThumbnailUrls）',
        withFlipped.liveScreenshotThumbnailUrls && withFlipped.liveScreenshotThumbnailUrls.middle === SHOT)

    // 🔴 **2026-08-17（項目DB）で方針が変わった箇所。**
    //    包まれた形は「一律で捨てる」から「**解いて、同じ判定にかける**」になった。
    //    判定そのものは緩めていないので、項目AA の事故（チャンネルアイコンをライブサムネ扱い）は
    //    起きない。**両方を並べて固定する**（片方だけだと、緩めても厳しくしても素通りする）。
    const WRAPPED_ICON = 'https://listing-thumbnail.live.nicovideo.jp/?url='
        + encodeURIComponent('https://img.cdn.nimg.jp/s/nicochannel/live/2633237/6920d4d3.jpg/128x128l_FFFFFF.jpg')
    const wrapped = mapApiProgramToInfo({ ...base, listingThumbnail: FIXED, flippedListingThumbnail: WRAPPED })
    check('AW 🔴 包まれた形は解いて採用する（縦型はこの形でしか来ない・項目DB）',
        wrapped.thumbnailUrl === SHOT && !isLiveScreenshotUrl(WRAPPED),
        `${wrapped.thumbnailUrl}（包み自体は今も live 判定を通らない）`)
    const wrappedIcon = mapApiProgramToInfo({ ...base, listingThumbnail: FIXED, flippedListingThumbnail: WRAPPED_ICON })
    check('AW 🔴 解いた中身がスクショでなければ採用しない（項目AA の事故を避ける）',
        wrappedIcon.thumbnailUrl === '' && !wrappedIcon.liveScreenshotThumbnailUrls,
        wrappedIcon.thumbnailUrl)

    const normal = mapApiProgramToInfo({ ...base, listingThumbnail: SHOT, flippedListingThumbnail: FIXED })
    check('AW listingThumbnail がスクショなら従来どおりそれを使う（flipped に引きずられない）',
        normal.thumbnailUrl === SHOT, normal.thumbnailUrl)

    const ch = mapApiProgramToInfo({ ...base, providerType: 'channel', listingThumbnail: FIXED, flippedListingThumbnail: SHOT })
    check('AW channel の表示サムネは従来どおり listingThumbnail（ライブサムネは提供されない前提）',
        ch.thumbnailUrl === FIXED && !ch.liveScreenshotThumbnailUrls, ch.thumbnailUrl)
}

/**
 * BK: 固定画像の警告（鳴る罠）が、正常な応答で鳴らないこと。
 *
 * 【なぜ要るか】旧条件は「回収できた数が0なら鳴らす」だった。実測（2026-08-02・公開の recent 版で
 * user 70件）では固定画像19件のうち**2件は listingThumbnail 自体が包まれたスクショ**で、
 * その形の時 API は flippedListingThumbnail を返さない＝**回収するものが無いのが正常**。
 * リストにその形が1件しか無い回は必ず鳴っていた（利用者のコンソールで実際に発生）。
 *
 * 【空振り防止】「鳴らない」だけを並べると、罠を丸ごと消しても全部通る。
 * **鳴るべき2つの壊れ方（フィールド消失・形の変化）で実際に鳴ること**を同じ土台で確かめる。
 */
async function flippedTrap() {
    console.log('=== BK 固定画像の警告が誤報しない／壊れた時は鳴る ===')
    const SHOT = 'https://asset2.dlive.nicovideo.jp/915e/abc/screenshot/123/thumbnail-352x198/screenshot.jpg'
    const FIXED = 'https://listing-thumbnail.live.nicovideo.jp?image=prod-lv1/thumbnail_1.png&w=352&h=198'
    // 包まれた形。**中身がスクショなら 2026-08-17 以降は回収できる**（項目DB）。
    const WRAPPED = 'https://listing-thumbnail.live.nicovideo.jp/?url=' + encodeURIComponent(SHOT)
    // 包みの中身がスクショでない形＝**本当に回収できない**。罠が鳴るべき側の代表（実測にあった形）。
    const WRAPPED_ICON = 'https://listing-thumbnail.live.nicovideo.jp/?url='
        + encodeURIComponent('https://img.cdn.nimg.jp/s/nicochannel/live/2633237/6920d4d3.jpg/128x128l_FFFFFF.jpg')
    let seq = 0
    const prog = (extra) => ({
        id: `lv${++seq}`, title: 't', providerType: 'community', liveCycle: 'ON_AIR',
        programProvider: { id: String(seq), name: 'n' }, statistics: {}, beginAt: Date.now(), ...extra,
    })

    // 応答だけ差し替えて**本物の fetchFollowedProgramsViaPage** を走らせ、console.warn を拾う。
    // 罠は1回で打ち止めるモジュール変数なので、シナリオごとに import を作り直す。
    let tag = 0
    const warnsFor = async (programs) => {
        const realFetch = globalThis.fetch, realWarn = console.warn, realErr = console.error
        const warns = []
        console.warn = (...a) => warns.push(a.map((x) => (Array.isArray(x) ? x.join(',') : String(x))).join(' '))
        console.error = () => {} // 詳細API補完の失敗ログは本題ではないので伏せる
        globalThis.fetch = async (url) => String(url).includes('/front/api/pages/follow/v1/programs')
            ? { ok: true, status: 200, json: async () => ({ data: { programs, total: programs.length } }) }
            : { ok: false, status: 404, json: async () => ({}) }
        try {
            const mod = await import(new URL(`../src/services/followPageSource.js?trap=${++tag}`, import.meta.url).href)
            await mod.fetchFollowedProgramsViaPage()
        } finally {
            globalThis.fetch = realFetch; console.warn = realWarn; console.error = realErr
        }
        return warns.filter((w) => w.includes('[followApi]'))
    }

    // ① 利用者のコンソールで実際に鳴った形。これが本命の回帰テスト
    const one = await warnsFor([prog({ listingThumbnail: SHOT }), prog({ listingThumbnail: WRAPPED })])
    check('BK 🔴 包まれた固定画像が1件だけの回で鳴らない（利用者が踏んだ誤報）',
        one.length === 0, one[0] ? one[0].slice(0, 100) : '無言')

    // ② 今日の実データ相当（回収できる番組と、できない包まれた番組が混在）
    const mixed = await warnsFor([
        ...Array.from({ length: 5 }, () => prog({ listingThumbnail: FIXED, flippedListingThumbnail: SHOT })),
        ...Array.from({ length: 2 }, () => prog({ listingThumbnail: WRAPPED })),
        prog({ listingThumbnail: SHOT }),
    ])
    check('BK 回収できている回は無言（実測 17/19 が回収できる形）', mixed.length === 0,
        mixed[0] ? mixed[0].slice(0, 100) : '無言')

    // ③ 母数が少なく全部が包まれた形 → 偶然と区別できないので黙る
    const few = await warnsFor(Array.from({ length: 3 }, () => prog({ listingThumbnail: WRAPPED })))
    check('BK 母数が少ない回（3件）は黙る', few.length === 0, few[0] ? few[0].slice(0, 100) : '無言')

    // ④ 壊れ方その1: フィールドごと消えた（固定画像が10件あるのに誰も flipped を持たない）
    const gone = await warnsFor(Array.from({ length: 10 }, () => prog({ listingThumbnail: FIXED })))
    check('BK 🔴 flipped がフィールドごと消えたら鳴る', gone.length === 1,
        gone[0] ? gone[0].slice(0, 90) : '鳴らなかった')

    // ⑤ flipped が包まれた形で来る番組が1件だけ → これも偶然ありうるので黙る
    //    （doc/09 項目AW の実測 2026-07-31 では 22件中2件がこの形だった）
    const oneWrappedFlip = await warnsFor([
        prog({ listingThumbnail: FIXED, flippedListingThumbnail: WRAPPED }),
        prog({ listingThumbnail: SHOT }),
    ])
    check('BK flipped が包まれた形の番組が1件だけの回も黙る', oneWrappedFlip.length === 0,
        oneWrappedFlip[0] ? oneWrappedFlip[0].slice(0, 100) : '無言')

    // ⑥ 壊れ方その2: flipped は来るが全部が採用できない形になった（母数あり）
    // ⚠️ **2026-08-17（項目DB）で土台を替えた。** 包まれたスクショは解いて採用するようになったので、
    //    「採用できない形」の代表は **包みの中身がスクショでないもの**になった。
    //    ここを WRAPPED（中身がスクショ）のままにすると全件回収できてしまい、
    //    **罠が鳴らないのに合格する空振り検査**になる。
    const changed = await warnsFor(Array.from({ length: 3 }, () =>
        prog({ listingThumbnail: FIXED, flippedListingThumbnail: WRAPPED_ICON })))
    check('BK 🔴 flipped の形が変わったら鳴る', changed.length === 1,
        changed[0] ? changed[0].slice(0, 90) : '鳴らなかった')

    // ⑦ 逆に、包まれたスクショなら回収できるので鳴らない（項目DB が効いていることの裏取り）
    const wrappedOk = await warnsFor(Array.from({ length: 3 }, () =>
        prog({ listingThumbnail: FIXED, flippedListingThumbnail: WRAPPED })))
    check('BK 包まれたスクショは回収できるので鳴らない（項目DB）', wrappedOk.length === 0,
        wrappedOk[0] ? wrappedOk[0].slice(0, 100) : '無言')
}

/**
 * R-3(A): 2つの取得元の和集合が正しく作られるか。
 *
 * notifybox は「早さ」担当（user番組の新着検知が 20〜101秒 速い）、
 * フォローAPI は詳細・並び順・100件超の担当。旧実装は notifybox を絞り込みに使っていたため
 * 表示が100件で頭打ちだった。和集合にして両方の利点を取る。
 */
async function r3merge() {
    const { um } = build(60, 0)
    const iso = (ms) => new Date(ms).toISOString()
    const t = Date.now()

    const follow = [
        { id: 'lv100', title: 'F古い', onAirTime: { beginAt: iso(t - 300000) }, viewers: 1, comments: 0 },
        { id: 'lv101', title: 'F新しい', onAirTime: { beginAt: iso(t - 60000) }, viewers: 2, comments: 0 },
    ]
    const notify = [
        { id: '999', title: 'たった今始まった' },  // フォローAPIがまだ拾えていない新着
        { id: '101', title: 'F新しい' },           // 重複（フォローAPI側が正）
    ]

    // --- 和集合になるか ---
    let m = um._mergeSources(notify, follow)
    check('R-3A 両方の番組が漏れなく含まれる', m.length === 3,
        `${m.length} 件: ${m.map((x) => x.id).join(', ')}`)
    check('R-3A 重複した番組はフォローAPI側の実データを使う',
        m.find((x) => x.id === 'lv101')?.viewers === 2, '視聴者数が保持されている')

    // --- notifybox にしか無い新着が先頭に来るか ---
    const ordered = um._orderByBeginAtDesc(m)
    check('R-3A notifybox にしか無い新着が新着順の先頭に来る', ordered[0].id === 'lv999',
        `並び: ${ordered.map((x) => x.id).join(' → ')}`)

    // --- 片方が失敗しても描画できるか ---
    check('R-3A notifybox が失敗してもフォローAPIだけで描画できる',
        um._mergeSources(false, follow).length === 2)
    const onlyNotify = um._mergeSources(notify, null)
    check('R-3A フォローAPIが失敗しても notifybox だけで描画できる', onlyNotify.length === 2,
        `${onlyNotify.length} 件`)
    check('R-3A 詳細が無い番組もタイトルは出る',
        onlyNotify.every((x) => x.title && x.id.startsWith('lv')),
        onlyNotify.map((x) => `${x.id}:${x.title}`).join(', '))

    // --- 項目AT: notifybox の行を id と title だけに削らない ---
    // フォローAPIが同じ番組を拾うまでの 20〜101秒＋1周期、ここで捨てた情報がそのまま
    // 「配信者名不明・アイコンなし・ローディング画像」として画面に出る。
    const userRow = {
        id: '880', title: 'ユーザー生放送', community_name: '速報の配信者', provider_type: 'community',
        thumbnail_url: 'https://secure-dcdn.cdn.nimg.jp/nicoaccount/usericon/5255/52553742.jpg?1673509950',
    }
    const chRow = {
        id: '881', title: 'チャンネル番組', community_name: 'チャンネルX', provider_type: 'official',
        thumbnail_url: 'https://secure-dcdn.cdn.nimg.jp/comch/channel-icon/128x128/ch2607134.jpg?1680231845',
    }
    const rich = um._mergeSources([userRow, chRow], [])
    const u880 = rich.find((x) => x.id === 'lv880')
    const c881 = rich.find((x) => x.id === 'lv881')
    check('AT notifybox の配信者名(community_name)を捨てない',
        u880?.contentOwner?.name === '速報の配信者', `"${u880?.contentOwner?.name}"`)
    check('AT notifybox のアイコン(thumbnail_url)を捨てない',
        (u880?.contentOwner?.icon || '').includes('usericon'), u880?.contentOwner?.icon)
    check('AT アイコンURLから配信者IDを復元する（投稿者ページへのリンク用）',
        u880?.contentOwner?.id === '52553742', `"${u880?.contentOwner?.id}"`)
    check('AT 🔴 アイコンを thumbnailUrl に入れない（アイコンをライブサムネとして20秒ごとに取り直す事故の防止・項目AA）',
        u880?.thumbnailUrl === '', `thumbnailUrl="${u880?.thumbnailUrl}"`)
    check('AT notifybox の provider_type を反映する（official → channel）',
        c881?.providerType === 'channel', c881?.providerType)
    check('AT チャンネルアイコンURLからはチャンネルIDを復元する',
        c881?.contentOwner?.id === 'ch2607134', `"${c881?.contentOwner?.id}"`)
    check('AT 想定外の行でも落ちない（欠損は空で埋める）',
        um._mergeSources([{ id: '882', title: 'x' }], [])
            .find((x) => x.id === 'lv882')?.contentOwner?.name === '')

    // --- 並びの安定性（同時刻は lv番号降順で決定的） ---
    const same = [
        { id: 'lv200', title: 'a', onAirTime: { beginAt: iso(t) } },
        { id: 'lv300', title: 'b', onAirTime: { beginAt: iso(t) } },
    ]
    const o1 = um._orderByBeginAtDesc(same).map((x) => x.id).join()
    const o2 = um._orderByBeginAtDesc([...same].reverse()).map((x) => x.id).join()
    check('R-3A 同時刻の並びが入力順に依存せず安定している', o1 === o2 && o1 === 'lv300,lv200',
        `${o1} / ${o2}`)
}

/**
 * R-1 追加: 素通りする回でも tick が暴走しないこと。
 *
 * サイドバーを閉じている／背景タブの間、_thumbDueAt の期限は過去のまま残る。
 * 素通り後の再スケジュールを「いちばん早い期限まで」で計算すると 0ms になり、
 * **0ms 再スケジュールの無限ループ**になってCPUを焼く（R-1 実装時に実際に作り込んだ）。
 * 更新回数だけを数えるテストでは検出できない（更新は0回のまま暴走する）ので、
 * ここでは tick の発火回数そのものを数える。
 */
async function r1NoSpin() {
    const cycleSec = 1
    const { appState, um } = build(60, 0)
    um.options.updateThumbnailInterval = cycleSec
    appState.sidebar.isOpen = true

    // ⚠️ style を持たせること。本物の要素には必ずあり、setProgramContainerWidth が
    //    カードの拡縮倍率（--nns-card-scale）をここへ書く。無いと描画系の検査が丸ごと落ちる。
    const container = { id: 'liveProgramContainer', children: [], style: mockStyle(), contains: (el) => container.children.includes(el) }
    const els = [{ id: '2001' }, { id: '2002' }]
    container.children = els
    globalThis.document.getElementById = (q) =>
        q === 'liveProgramContainer' ? container : (els.find((e) => e.id === q) || null)

    let ticks = 0
    um._fetchLiveThumbIfPendingYoung = async () => {}
    um._updateOneThumbnailAndWait = async () => { await sleep(50) }
    const orig = um._thumbTick.bind(um)
    um._thumbTick = async () => { ticks++; return orig() }

    um.startThumbnailLoop()
    await sleep(cycleSec * 1000 * 2.5)      // 期限が過ぎるまで動かす

    // --- 閉じている間 ---
    appState.sidebar.isOpen = false
    ticks = 0
    await sleep(2000)
    const closedTicks = ticks
    check('R-1 閉じている間に tick が暴走しない', closedTicks <= 6,
        `2秒間の tick 発火 ${closedTicks} 回（1秒周期なので数回が正常。数百〜数千なら0ms暴走）`)

    // --- 背景タブの間 ---
    appState.sidebar.isOpen = true
    globalThis.document.hidden = true
    await sleep(cycleSec * 1000 * 1.5)
    ticks = 0
    await sleep(2000)
    const hiddenTicks = ticks
    globalThis.document.hidden = false
    check('R-1 背景タブの間に tick が暴走しない', hiddenTicks <= 6,
        `2秒間の tick 発火 ${hiddenTicks} 回`)

    // --- 停止判定で busy が立ちっぱなしにならないか ---
    um.destroyThumbnailLoop()
    check('R-1 破棄後に再入ガードが立ちっぱなしにならない', um._thumbTickBusy !== true,
        `_thumbTickBusy=${um._thumbTickBusy}`)

    // 破棄後に開き直して復活できること（busy が残っていると復活しない）
    appState.sidebar.isOpen = true
    let updated = 0
    um._updateOneThumbnailAndWait = async () => { updated++; await sleep(20) }
    um.startThumbnailLoop()
    await sleep(cycleSec * 1000 * 2.5 + 300)
    um.destroyThumbnailLoop()
    check('R-1 破棄→開き直しでサムネ更新が復活する', updated >= 1, `復活後 ${updated} 回`)
}

/**
 * R-7: 状態の置き場所の原則が守られていることの検証（doc/02 設計原則①）。
 *
 * - AppState に読み手ゼロのフィールドを増やしていないか
 * - 更新ループ2本が AppState.timers に載っていないか（載せると外部から殺される）
 * - 自動移動の状態が「タイマーだけ殺される」形になっていないか
 */
async function r7() {
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const all = ['main.js', 'core/AppState.js', 'managers/UpdateManager.js', 'managers/LoadingManager.js',
        'managers/AutoNextManager.js', 'render/sidebar.js', 'render/animatedThumbnail.js',
        'ui/sidebarControl.js', 'ui/layout.js', 'handlers/optionsHandler.js', 'services/storage.js',
        'services/status.js', 'services/api.js', 'services/followPageSource.js'].map(rd).join('\n')

    // --- AppState.timers に更新ループを載せていないか ---
    const st = rd('core/AppState.js')
    const timersBlock = st.slice(st.indexOf('this.timers = {'), st.indexOf('};', st.indexOf('this.timers = {')))
    check('R-7 AppState.timers に更新ループ2本が載っていない',
        !/sidebar|thumbnail/.test(timersBlock),
        'timers のキー: ' + (timersBlock.match(/^\s*(\w+):/gm) || []).map((x) => x.trim()).join(' '))

    // --- 死にフィールドを復活させていないか ---
    const dead = ['isUpdating', 'pending:', 'config = {', 'this.elements =']
    const revived = dead.filter((d) => st.includes(d))
    check('R-7 削除した読み手ゼロのフィールドが復活していない', revived.length === 0,
        revived.length ? '復活: ' + revived.join(', ') : 'なし')

    // --- AppState の全フィールドに読み手がいるか ---
    // ⚠️ observers / timers / handlers は setObserver('resizeSidebar', ...) のように
    // **文字列キー**でしか触られない。ドットアクセスだけを数えると誤検出する。
    // （裏を返すと、これらは文字列を打ち間違えても AppState 側の `name in this.xxx` で
    //   無言で捨てられ、エラーにならない。増やす時は注意すること）
    // 判定は「宣言行以外にどこかで参照されているか」。
    // 触られ方は3通りあり、どれも正しい:
    //   1. 外からドットで   （例: appState.sidebar.isOpen）
    //   2. 外から文字列キーで（例: setObserver('resizeSidebar', ...)。読むのは cleanup の keys ループ）
    //   3. AppState.js 内のメソッド経由のみ（例: loading.updateSession は isLoading() などに閉じている）
    // したがって「宣言行を除いて1回も現れない」ものだけを死にフィールドとする。
    const declLine = (f) => new RegExp('^\\s+' + f + ':', 'm')
    const fields = [...st.matchAll(/^\s{12}(\w+):/gm)].map((m) => m[1])
    const unread = fields.filter((f) => {
        const inSelf = st.split('\n').filter((l) => l.includes(f) && !declLine(f).test(l)).length
        const dot = (all.match(new RegExp('\\.' + f + '\\b', 'g')) || []).length
        const str = (all.match(new RegExp("['\"]" + f + "['\"]", 'g')) || []).length
        return inSelf === 0 && dot === 0 && str === 0
    })
    check('R-7 AppState に宣言だけの死にフィールドが無い', unread.length === 0,
        unread.length ? '疑わしい: ' + unread.join(', ') : `${fields.length} フィールドすべてに参照あり`)

    // --- 更新ループの破棄が cleanup から呼ばれているか ---
    const mainSrc = rd('main.js')
    check('R-7 更新ループ2本の破棄が cleanup から呼ばれている',
        /destroySidebarLoop\(\)/.test(mainSrc) && /destroyThumbnailLoop\(\)/.test(mainSrc))

    // --- 破棄が片道になっていないか（再武装の入口があるか） ---
    const um = rd('managers/UpdateManager.js')
    const resetFn = um.slice(um.indexOf('resetSidebarSchedule() {'), um.indexOf('resetSidebarSchedule() {') + 600)
    const loopR7 = rd('services/thumbLoop.js') // サムネのループは共通の部品へ移した（2026-12-02）
    const refreshFn = loopR7.slice(loopR7.indexOf('_refreshThumbSchedule() {'), loopR7.indexOf('_deferThumbsForManualUpdate() {'))
    check('R-7 サイドバーループに再武装の入口がある', /_sidebarLoopStopped/.test(resetFn))
    check('R-7 サムネループにも再武装の入口がある', /_thumbLoopStopped/.test(refreshFn))

    // --- 閉パスが自動移動に触っていないか（項目AX で「閉じても止めない」へ変更した） ---
    // 旧: 閉じると cancelScheduledNavigation で取り消していた。その時の不変条件は
    //     「タイマーだけ殺すな（scheduled が残ると以後動かない＝項目AF）」だった。
    // 今: そもそも触らないのが正。**うっかり clearTimer('autoNext') を書き戻すと項目AF が再発する**ので、
    //     触っていないこと自体を機械で見る。終端は実際の文字列でアンカーする（固定幅で切らない）。
    const openFnStart = mainSrc.indexOf('async function handleSidebarOpenStateChange(open)')
    const openFn = mainSrc.slice(openFnStart, mainSrc.indexOf('\n}', mainSrc.indexOf('// else: 閉じた時にすることは無い', openFnStart)))
    check('R-7 閉パスが自動移動のカウントダウンに触らない（閉じても止めない）',
        !/clearTimer\(['"]autoNext['"]\)/.test(openFn) && !/cancelScheduledNavigation/.test(openFn),
        'タイマーだけ clearTimer すると scheduled が残り、以後そのページで自動移動が動かなくなる（項目AF）')
    check('R-7 閉パスの中身が空（閉じて止めるものはループ側の素通りに一本化）',
        /else: 閉じた時にすることは無い/.test(openFn))

    // --- 停止経路（stopWatcher）は3点セットで戻すか ---
    const anm = rd('managers/AutoNextManager.js')
    const stopFn = anm.slice(anm.indexOf('stopWatcher() {'), anm.indexOf('\n    }', anm.indexOf('stopWatcher() {')))
    check('R-7 監視停止はタイマー・フラグ・モーダルの3点を戻す',
        /_clearAutoNextTimer\(\)/.test(stopFn) && /hideModal\(\)/.test(stopFn) && /scheduled = false/.test(stopFn))

    // --- カウントダウンが「期限」で持たれているか（裏タブの間引き対策） ---
    const schedFn = anm.slice(anm.indexOf('scheduleNavigation(nextHref, preview) {'), anm.indexOf('startWatcher('))
    check('R-7 カウントダウンが期限(Date.now)で計算されている（1秒ずつ引き算しない）',
        /deadlineAt/.test(schedFn) && /Date\.now\(\)/.test(schedFn) && !/remaining -= 1/.test(schedFn),
        '引き算方式だと裏タブの間引き（1分に1回）で10秒が最大10分に化ける')
}

/**
 * R-4: ローディングセッションを「奪えない」構造にしたことの検証（doc/09 項目AG）。
 *
 * 旧実装は startSession が前のセッションを finish せずに黙って上書きしていた。
 * 後から来た者が持ち主からロックを奪い、それを閉じると持ち主がまだ実行中なのに
 * isLoading() が false へ落ちて「押せるのに無反応」になる。
 * IDスコープや相乗り判定は後付けの防御で、奪える構造がある限り同種の問題は出続けた。
 */
async function r4() {
    const { appState, loadingManager: lm } = build(60, 0)

    // --- 奪えないこと ---
    const a = lm.startSession()
    check('R-4 最初の開始でIDが返る', typeof a === 'string' && a.length > 0)
    const b = lm.startSession()
    check('R-4 動いている間の開始は null を返す（奪わない）', b === null, `2回目の戻り値: ${b}`)
    check('R-4 持ち主のIDが保持されている', lm.getCurrentSessionId() === a)
    check('R-4 施錠されたまま', appState.isLoading() === true)

    // --- 相乗り側が閉じられないこと ---
    await lm.finishSessionWithMinDuration(0, b)   // b は null＝相乗り。閉じてはいけない
    check('R-4 相乗り側が finish しても施錠は解けない', appState.isLoading() === true,
        `isLoading=${appState.isLoading()}`)

    // --- 持ち主だけが閉じられること ---
    await lm.finishSessionWithMinDuration(0, a)
    check('R-4 持ち主が finish すると施錠が解ける', appState.isLoading() === false)
    check('R-4 解けた後は新しく開始できる', typeof lm.startSession() === 'string')
    await lm.finishSessionWithMinDuration(0, lm.getCurrentSessionId())

    // --- 他人のIDでは閉じられないこと（IDスコープの二重防御） ---
    const c = lm.startSession()
    await lm.finishSessionWithMinDuration(0, 'update_999_bogus')
    check('R-4 他人のIDでは閉じられない', appState.isLoading() === true)
    await lm.finishSessionWithMinDuration(0, c)

    // --- updateSidebar が相乗り時に null を返すこと ---
    const { um: um2, loadingManager: lm2 } = build(60, 0)
    const own = lm2.startSession()          // 先に誰かが持っている状態を作る
    const joined = await um2.updateSidebar() // 実物ではなく差し替え版だが startSession の挙動は同じ
    check('R-4 先客がいる時 updateSidebar は null を返す（＝finish してはいけない合図）',
        joined === null, `戻り値: ${joined}`)
    await lm2.finishSessionWithMinDuration(0, own)

    // --- 構造の保証: 上書きを復活させていないか ---
    const { readFileSync } = await import('fs')
    const src = readFileSync(new URL('../src/managers/LoadingManager.js', import.meta.url), 'utf8')
    const startFn = src.slice(src.indexOf('startSession() {'), src.indexOf('startSession() {') + 400)
    check('R-4 startSession の先頭に「奪わない」ガードがある',
        /if \(this\.currentUpdateSessionId\) return null/.test(startFn),
        'これが消えると上書きが復活し、押せるのに無反応が再発する')
}

/**
 * BJ-static: サムネのクロスフェード用レイヤーが番組リンクを塞いでいないこと。
 *
 * `.thumb_fade_layer` はサムネ枠を全面に覆う `<img>` で、ベースサムネは `<a>` の**中**にある。
 * `pointer-events: none` が抜けると**透明なまま常時**クリックを吸うので、番組カードが押せなくなる
 * （opacity:0 でもヒットテストには残る＝フェード中だけの問題ではない）。
 *
 * 実挙動は `verify:e2e`（項目BJ）が elementFromPoint で見ているが、そちらは約8分かかる。
 * 一番痛い1点だけはここで即座に落とせるようにしておく。
 */
async function fadeLayerStatic() {
    const { readFileSync } = await import('fs')
    const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8')

    // ルール本体を切り出す（見つからない＝レイヤーごと消えた or 改名された、も検出したい）
    const at = css.indexOf('.thumb_fade_layer {')
    const rule = at >= 0 ? css.slice(at, css.indexOf('}', at)) : ''
    check('BJ-static .thumb_fade_layer のCSSルールがある', rule.length > 0,
        at >= 0 ? `${rule.length} 文字` : '⚠ ルールが見つからない（改名したなら本検査も直すこと）')
    check('BJ-static 🔴 覆いが pointer-events:none（番組リンクを塞がない）',
        /pointer-events\s*:\s*none/.test(rule),
        rule ? '' : '（ルールが取れていないので判定不能）')
    // 位置指定ありで z-index を持たない＝ベースサムネの上・動くサムネのオーバーレイ(z-index:1)の下。
    // z-index を足すと重なり順がDOM順や値に依存し、ホバーアニメを覆い隠しうる。
    check('BJ-static 覆いに z-index を足していない（動くサムネの下に留まる）',
        rule.length > 0 && !/z-index/.test(rule),
        /z-index/.test(rule) ? '⚠ z-index が入った。.anim_thumb_overlay(z-index:1) との上下を再確認すること' : '')

    // 逆向き（新しい絵を上でフェードイン→baseへ確定）へ作り替えられていないこと。
    // 確定処理が走らないと古い絵が残る＝更新が止まって見えるので、向きは設計上の要。
    const sb = readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8')
    const fn = sb.slice(sb.indexOf('function crossfadeThumbnail'), sb.indexOf('\n}', sb.indexOf('function crossfadeThumbnail')))
    check('BJ-static 覆いに載せるのは「古い絵」・base へ入れるのが「新しい絵」',
        /layer\.src\s*=\s*prev/.test(fn) && /img\.src\s*=\s*next/.test(fn),
        fn.length ? '' : '⚠ crossfadeThumbnail を特定できなかった')
    check('BJ-static 覆いを外す蹴り出しタイマーがある（decode が返らなくても固まらない）',
        /setTimeout\(fadeOut/.test(fn))
}

/**
 * R-5: 実行可否ポリシーが表どおりに実装されていることの検証（UpdateManager 冒頭の表）。
 *
 * 「今この処理をしてよいか」の判定は、どこで何を見るかが**意図的に違う**。
 * 同じ判定に見えるので取り違えやすく、実際に説明を誤ったことがある。表を機械で守らせる。
 */
async function r5() {
    const { readFileSync } = await import('fs')
    const um = readFileSync(new URL('../src/managers/UpdateManager.js', import.meta.url), 'utf8')
    // ⚠️ 固定幅で切らないこと。コメントを足しただけで判定対象が窓から押し出され、
    //    「実装は正しいのにNG」になる（この罠を4回踏んだ）。終端は実際の内容で指定する。
    const body = (start, endAnchor) => {
        const i = um.indexOf(start)
        if (i < 0) return ''
        const j = endAnchor ? um.indexOf(endAnchor, i) : -1
        return um.slice(i, j > i ? j : i + 2500)
    }

    // --- 生の判定が直書きされていないか（述語の定義を除く） ---
    // ⚠️ コメント行は数えない。ポリシー表そのものが「document.hidden を直書きするな」と
    //    書いているため、素朴に数えると表の記述を違反として数えてしまう。
    const code = um.split('\n')
        .filter((l) => { const t = l.trim(); return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) })
        .join('\n')
    const rawCount = (re) => [...code.matchAll(re)].length
    check('R-5 document.hidden の直書きは述語の定義1箇所だけ',
        rawCount(/document\.hidden/g) === 1, `${rawCount(/document\.hidden/g)} 箇所`)
    check('R-5 appState.sidebar.isOpen の直書きは述語の定義1箇所だけ',
        rawCount(/appState\.sidebar\.isOpen/g) === 1, `${rawCount(/appState\.sidebar\.isOpen/g)} 箇所`)
    check('R-5 appState.isLoading() の直書きは述語の定義1箇所だけ',
        rawCount(/appState\.isLoading\(\)/g) === 1, `${rawCount(/appState\.isLoading\(\)/g)} 箇所`)

    // --- 表のとおりか ---
    // ⚠️ 終わりは「次のメソッド」（2026-12-04 のレビュー）。以前の終わり（async _thumbTick()）はループを thumbLoop.js へ移した時に
    //    UpdateManager から無くなり、固定幅（2500字）に落ちて performManualUpdate の頭まで読んでいた。
    const sidebarTick = body('async _sidebarTick()', 'async performManualUpdate()')
    check('R-5 （空振り防止）リスト更新の tick を次のメソッドの手前で切り出せている',
        um.indexOf('async performManualUpdate()') > um.indexOf('async _sidebarTick()') && sidebarTick.length > 300
        && !/performManualUpdate/.test(sidebarTick.replace('async _sidebarTick()', '')), `${sidebarTick.length} 文字`)
    // 2026-12-02: サムネのループは services/thumbLoop.js の1つ（kick.com と共通）へ移した。tick はそちらを見る。
    const loopR5 = readFileSync(new URL('../src/services/thumbLoop.js', import.meta.url), 'utf8')
    const thumbTick = loopR5.slice(loopR5.indexOf('async _thumbTick()'), loopR5.indexOf('_updateOneThumbnailAndWait(id) {'))
    check('R-5 （空振り防止）サムネの tick を共通のループから取り出せている', thumbTick.length > 500, `${thumbTick.length} 文字`)
    const updThumb = body('updateThumbnail(force, onComplete', 'updateThumbnailsFromStorage(programInfos')

    check('R-5 リスト更新は「閉じているか」を見る', /_isSidebarOpen\(\)/.test(sidebarTick))
    check('R-5 リスト更新は「別の更新中か」を見る', /_isUpdateInFlight\(\)/.test(sidebarTick))
    check('R-5 🔴 リスト更新は背景タブを見ない（655df9c の意図的決定）',
        !/_isBackgroundTab\(\)/.test(sidebarTick),
        'ここに可視判定を足すと仕様変更。裏タブでもリストを取り続けるのが仕様')

    check('R-5 サムネ更新は「閉じているか」を見る', /_isSidebarOpen\(\)/.test(thumbTick))
    check('R-5 サムネ更新は背景タブを見る（rAF が止まるため）', /_isBackgroundTab\(\)/.test(thumbTick))

    check('R-5 サムネ反映は背景タブを見る（完了通知が来ないため）', /_isBackgroundTab\(\)/.test(updThumb))
    check('R-5 サムネ反映は DOM差し替え中を見る', /isInserting/.test(updThumb))

    // --- ポリシー表そのものが残っているか（消されると意図が失われる） ---
    check('R-5 実行可否ポリシーの表がコードに残っている',
        um.includes('実行可否ポリシー') && um.includes('リスト更新だけが背景タブを見ない'),
        '表が消えると「なぜ違うのか」が失われ、また取り違える')
}

/**
 * FLIP: 定期更新で順位が入れ替わった時だけスライドさせる（doc/09 項目AI）。
 *
 * 入れ替わり自体は FLIP の有無に関係なく起きている。FLIP は動きを足すのではなく、
 * 既に起きている瞬間移動を目で追える形にするだけ。
 */
async function flip() {
    const { readFileSync } = await import('fs')
    const um = readFileSync(new URL('../src/managers/UpdateManager.js', import.meta.url), 'utf8')
    const sb = readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8')
    const mainSrc = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')

    // --- 定期更新の組み替えが FLIP を通っているか ---
    // ⚠️ **固定幅で切らないこと。** 以前は +2200文字で切っており、この区間に数行足しただけで
    //    sortProgramsInContainer( が窓の外へ押し出され、実装は正しいのに NG が出た（4回目の再発）。
    //    終端は実際に存在する文字列でアンカーする。
    const branchStart = um.indexOf('if (structuralChange) {')
    const branch = um.slice(branchStart, um.indexOf('// else: その場更新のみ', branchStart))
    check('FLIP 定期更新の組み替えが flipReorder を通る', /flipReorder\(/.test(branch))
    check('FLIP replaceChildren と sort が flipReorder の中にある',
        branch.indexOf('flipReorder(') < branch.indexOf('replaceChildren(') &&
        branch.indexOf('flipReorder(') < branch.indexOf('sortProgramsInContainer('),
        '外に出ると First/Last の実測が噛み合わない')

    // --- 並べ替えが同期のままか（await/rAF を挟んでいないか） ---
    const cb = branch.slice(branch.indexOf('flipReorder('), branch.indexOf('reorderFlipDurationMs'))
    check('FLIP 並べ替えのコールバックが同期のまま',
        !/await |requestAnimationFrame|setTimeout|\.then\(/.test(cb),
        'ここに非同期を挟むと isInserting が生き返り、サムネが「更新0回・エラー0件」で止まる')

    // --- 設定変更の経路は通っていないこと ---
    const wrapper = mainSrc.slice(mainSrc.indexOf('function sortPrograms('), mainSrc.indexOf('function sortPrograms(') + 300)
    check('FLIP 設定で並び順を変えた時は通さない（ユーザー自身の操作なので瞬時でよい）',
        !/flipReorder/.test(wrapper), wrapper.trim().split('\n')[0])

    // --- flipReorder 本体の性質 ---
    // ここも終端アンカー方式（次の export まで）。固定幅にすると同じ罠を踏む。
    const frStart = sb.indexOf('export function flipReorder')
    const fr = sb.slice(frStart, sb.indexOf('export function buildSidebarShell', frStart))
    check('FLIP 移動量0の要素はスキップする', /dx === 0 && dy === 0/.test(fr))
    check('FLIP First が取れない要素（新規カード）はスキップする', /if \(!first\) return/.test(fr),
        '初回描画は既存カードが無いので自動的にアニメ無しになる')
    check('FLIP 終了後にインラインスタイルを消す', /style\.transform = ''/.test(fr) && /setTimeout/.test(fr))

    // --- 時間が定数化されているか ---
    const c = await import(new URL('../src/config/constants.js', import.meta.url).href)
    check('FLIP アニメ時間が定数化されている（0で実質無効にできる）',
        Number.isFinite(c.reorderFlipDurationMs) && c.reorderFlipDurationMs >= 0,
        `reorderFlipDurationMs=${c.reorderFlipDurationMs}ms`)
}

/**
 * 他タブで設定を変えた時に、このタブが追随するか（doc/09 項目AJ）。
 * optionsHandler の change リスナは変更したタブでしか発火しない。
 * storage.onChanged が他タブ由来の変更を受け取る唯一の経路。
 */
async function crossTab() {
    const { readFileSync } = await import('fs')
    const mainSrc = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
    const i = mainSrc.indexOf('if (changes.programsSort)')
    const blk = mainSrc.slice(i, i + 900)
    check('他タブで並び順を変えたらこのタブも並べ替える', blk.includes('sortPrograms('),
        '値を入れるだけだと古い順序のまま残る')
    // ⚠️ needsRestart は宣言(435行付近)と使用(487行付近)が50行以上離れている。
    //    先頭からの固定幅で切ると使用箇所に届かず「実装は正しいのにNG」になる（実際に踏んだ）。
    const iv = mainSrc.slice(mainSrc.lastIndexOf('needsRestart'), mainSrc.lastIndexOf('needsRestart') + 300)
    check('他タブで更新間隔を変えたらこのタブも位相を置き直す', iv.includes('resetSidebarSchedule()'),
        iv.split('\n').slice(0, 2).join(' / ').trim())
    check('他タブでテーマを変えたらこのタブも適用する',
        mainSrc.includes('changes.sidebarTheme') && mainSrc.includes('applyTheme('))
}

/**
 * 既存カードのその場更新が「後から埋まった情報」を反映するか（doc/09 項目AK）。
 *
 * フォローAPIは channel の programProvider を返さないので、配信者名/アイコンは
 * fillMissingDetails が詳細APIで後から埋める。生成時サムネが空の番組も同様。
 * その場更新がそれらを反映しないと、カードは生成時のまま固定される。
 */
async function inPlaceUpdate() {
    const sb = await import(`${SRC}render/sidebar.js`)

    // 最小限の要素モック（querySelector / insertBefore / 属性）
    const mkEl = (cls) => {
        const el = {
            // style は素の {} にしないこと。本物は `setProperty` を持つので、
            // 実装が CSS 変数を書いた瞬間に落ちる（2026-08-07・カードの拡縮で実際に落ちた）。
            // dataset と同じ話で、実装の正否と無関係な NG が13件出た。
            className: cls || '', children: [], attrs: {}, style: mockStyle(),
            // 本物の要素は必ず dataset を持つ。省くと「実装が dataset を読んだ瞬間に落ちる」
            // 検証になり、実装の正否と無関係な NG が出る（doc/09 項目AR）。
            dataset: {},
            textContent: '', title: '', _src: '', _href: '',
            get src() { return this.attrs.src || '' }, set src(v) { this.attrs.src = v },
            get href() { return this.attrs.href || '' }, set href(v) { this.attrs.href = v },
            getAttribute(k) { return this.attrs[k] ?? null },
            setAttribute(k, v) { this.attrs[k] = String(v) },
            appendChild(c) { this.children.push(c); c.parentElement = this; return c },
            insertBefore(c, ref) { const i = ref ? this.children.indexOf(ref) : 0; this.children.splice(i < 0 ? 0 : i, 0, c); c.parentElement = this; return c },
            get firstChild() { return this.children[0] || null },
            querySelector(sel) {
                const want = sel.replace(/^\./, '').split(' ').pop().replace(/^\./, '')
                const walk = (n) => {
                    for (const c of n.children) {
                        if ((c.className || '').split(' ').includes(want) || c.tag === want) return c
                        const r = walk(c); if (r) return r
                    }
                    return null
                }
                return walk(this)
            },
        }
        return el
    }
    globalThis.document.createElement = (tag) => { const e = mkEl(''); e.tag = tag; return e }

    // 生成時: 配信者名もアイコンもサムネURLも無い状態のカードを手で組む
    const card = mkEl('program_container')
    const provider = mkEl('provider')
    const name = mkEl('provider_name'); name.textContent = '配信者名不明'
    provider.appendChild(name)
    card.appendChild(provider)
    const thumb = mkEl('program_thumbnail')
    const a = mkEl(''); a.tag = 'a'
    const img = mkEl('program_thumbnail_img'); img.setAttribute('data-src', '')
    // 生成時にサムネURLが無かったカードは makeProgramElement が thumbLive='0' を書く。
    // ここを省くと「未設定＝ライブ表示中」と解釈され、実物と違う前提の検証になる。
    img.dataset.thumbLive = '0'
    a.appendChild(img); thumb.appendChild(a); card.appendChild(thumb)
    const title = mkEl('program_title'); title.textContent = '旧タイトル'; card.appendChild(title)

    // 後から詳細が埋まった programInfo を反映
    sb.applyProgramInfoToCard(card, {
        id: 'lv555', title: '新タイトル', providerType: 'channel',
        contentOwner: { id: 'ch99', name: '公式チャンネル', icon: 'https://x/icon.png' },
        thumbnailUrl: 'https://dlive.nicovideo.jp/s.jpg',
        viewers: 1, comments: 1, onAirTime: { beginAt: new Date().toISOString() },
    })

    check('AK 後から埋まった配信者名が反映される', name.textContent === '公式チャンネル',
        `"${name.textContent}"`)
    const iconImg = provider.children.find((c) => c.tag === 'img' || (c.children[0] && c.children[0].tag === 'img'))
    check('AK 生成時に無かったアイコンが後から挿入される', !!iconImg,
        iconImg ? '挿入された' : 'provider の子: ' + provider.children.map((c) => c.tag || c.className).join(','))
    check('AK アイコンは配信者名より前に入る', provider.children[0] !== name)
    check('AK 空だった data-src が実URLに更新される',
        img.getAttribute('data-src') === 'https://dlive.nicovideo.jp/s.jpg',
        `data-src="${img.getAttribute('data-src')}"`)
    check('AK タイトルも更新される', title.textContent === '新タイトル')
    // 🔴 かつては「表示中の画像(src)は触らない（差し替えはループの仕事）」だった。その結果、表示経路が
    // ループ1本しか無くなり「更新ボタンでは出ないがページ再読込では出る」を3回生んだ（項目BB）。
    check('AK まだ絵を出せていないカードには既知のURLを直接出す（項目BB で経路を2本にした）',
        img.attrs.src === 'https://dlive.nicovideo.jp/s.jpg', `src="${img.attrs.src || ''}"`)

    // 逆側: 既にライブサムネを出しているカードは直接表示で上書きしない（②のコマを守る）
    const shown = mkEl('program_thumbnail_img')
    shown.src = 'blob:frame'
    shown.dataset.thumbLive = '1'
    const card2 = mkEl('program_container')
    const thumb2 = mkEl('program_thumbnail'); thumb2.appendChild(shown); card2.appendChild(thumb2)
    sb.applyProgramInfoToCard(card2, {
        id: 'lv556', title: 't', providerType: 'user',
        contentOwner: {}, thumbnailUrl: 'https://dlive.nicovideo.jp/other.jpg',
        onAirTime: { beginAt: new Date().toISOString() },
    })
    check('AK ライブサムネ表示中のカードは直接表示で上書きしない', shown.src === 'blob:frame', shown.src)

    // 2回目の適用で重複挿入しないこと
    const before = provider.children.length
    sb.applyProgramInfoToCard(card, {
        id: 'lv555', title: '新タイトル', providerType: 'channel',
        contentOwner: { id: 'ch99', name: '公式チャンネル', icon: 'https://x/icon.png' },
        thumbnailUrl: 'https://dlive.nicovideo.jp/s.jpg',
        viewers: 1, comments: 1, onAirTime: { beginAt: new Date().toISOString() },
    })
    check('AK 2回適用してもアイコンが増殖しない', provider.children.length === before,
        `${before} → ${provider.children.length}`)

    // 導出が1箇所に集約されているか（同じ事実を2箇所に置かない）
    const { readFileSync } = await import('fs')
    const src = readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8')
    // ⚠️ コメント行は数えない。説明文が同じ語を含むため、素朴に数えると自分の説明を
    //    違反として数えてしまう（R-5 でも同じ罠を踏んだ）。
    const codeOnly = src.split('\n')
        .filter((l) => { const t = l.trim(); return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) })
        .join('\n')
    const derivations = (codeOnly.match(/配信者名不明/g) || []).length
    check('AK 配信者名のフォールバックが deriveCardFields に集約されている', derivations === 1,
        `コード中の出現 ${derivations} 箇所（deriveCardFields の1箇所だけが正常）`)
    const applyFn = src.slice(src.indexOf('export function applyProgramInfoToCard'),
        src.indexOf('export function makeProgramElement'))
    check('AK その場更新も deriveCardFields を通す（導出を二重に書かない）',
        /deriveCardFields\(/.test(applyFn))
}

/**
 * 描画が同期のままであることの保証（doc/09 項目AL）。
 *
 * isInserting=true 〜 false の区間に await が入ると、updateThumbnail の早期returnが
 * 到達可能になる。その分岐は onComplete を呼んで「完了した」と嘘をつくため、
 * サムネが「更新0回・エラー0件」で静かに止まる。区間を機械で守る。
 */
/**
 * BM. 同じ番組が続いている間、カードの DOM 要素が**使い回されている**か。
 *
 * 既存カードを引き当てる鍵（Map のキー）と、カードの DOM id がずれると、
 * 引き当てに毎回失敗して**毎周期カードを作り直す**。作り直すと画像も読み直され、
 * リスト全体が一瞬チラつく。例外もログも出ず、見た目も一応正しいので気付けない。
 *
 * 2026-08-04 に kick.com ページで実際に発生。ニコ生の番組は `lv123` で来るのに
 * カードの DOM id は `123` なので、生の `data.id` で引いていた側が全滅していた
 * （35枚中23枚＝ニコ生の全件が毎周期「新規」）。
 *
 * 🔴 **数ではなく「同じオブジェクトか」で見ること。** 件数だけ数えても、作り直しは
 *    件数が変わらないので素通りする（この事故がまさにそれだった）。
 */
async function cardIdentity() {
    const { buildRenderHarness, wireUpdateManager, apiProgram } = await import('./render-harness.mjs')
    console.log('=== BM カードを毎周期作り直していないか ===')
    const T = Date.now() - 600000

    // --- 実挙動: 同じ番組で2周させて、要素が同一オブジェクトのままか ---
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.notifyRows = []
        h.state.followPrograms = [
            apiProgram({ id: 'lv701', beginAtMs: T }),
            apiProgram({ id: 'lv702', beginAtMs: T - 1000 }),
        ]
        await run()
        const first = ['701', '702'].map((id) => h.dom.getById(id))
        check('BM カードが立っている（この検査自体が空振りしていない）',
            first.every(Boolean), first.map((e) => (e ? e.id : 'なし')).join(','))

        await run()
        const second = ['701', '702'].map((id) => h.dom.getById(id))
        const reused = first.every((el, i) => el && second[i] === el)
        check('BM 🔴 番組が変わらなければカードの要素は使い回される（作り直さない）',
            reused,
            reused ? '2周とも同一オブジェクト'
                : '作り直されている。引き当ての鍵とカードの DOM id がずれていないか（cardIdOf）')
        h.restore()
    }

    // --- 鍵の作り方が1箇所に閉じているか ---
    {
        const { readFileSync } = await import('fs')
        const sb = readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8')
        check('BM カードidの正規化は sidebar.js の cardIdOf が唯一の定義',
            (sb.match(/export function cardIdOf\(/g) || []).length === 1)

        // 引き当ての鍵が cardIdOf 由来か。両ページとも「Map を作る」〜「Map を引く」の間に
        // cardIdOf の呼び出しが無ければ、生の id で引いている疑いがある。
        for (const [name, rel] of [['ニコ生', '../src/managers/UpdateManager.js'], ['kick.com', '../src/kickPage.js']]) {
            const t = stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'))
            const a = t.indexOf('existingMap = new Map(')
            const b = t.indexOf('existingMap.get(', a)
            const seg = a >= 0 && b > a ? t.slice(a, b) : ''
            check(`BM ${name}ページの引き当ての鍵は cardIdOf から作る`,
                seg.length > 0 && seg.includes('cardIdOf('),
                seg.length === 0 ? '引き当ての区間を特定できない（構造が変わった？）'
                    : '生の data.id で引くと lv 付きの番組を毎回取りこぼす')
        }
    }
}

/**
 * BN. ニコ生ページと kick.com ページで**同じ仕様**になっているか。
 *
 * サイドバーの中身は両ページで同一、というのが利用者の要求（2026-08-04）。
 * 同じことを2箇所に書くと片方だけ直して食い違うので、共有できるものは共有し、
 * 「共有されているか」を機械で見る。
 *
 * 実際に kick.com 側だけ抜けていたもの:
 *   更新ボタンのローディング / 境界線ドラッグでの幅変更 / 開いた時の矢印の向き /
 *   「自動で開く=ON」/ Esc で設定を閉じる / 取得失敗の案内表示
 */
/**
 * CQ: 推定同接（doc/09 項目CQ）。**実コードを回して数字で確かめる。**
 *
 * 🔴 いちばん大事な不変条件は「**同じ番組なら、サイドバーが何分見ていても同じ数字**」。
 *    ここが崩れると、表示は「観測時間」を測っていることになり、W の校正が永久に収束しない。
 */
async function concurrentEstimate() {
    console.log('=== CQ 推定同接 ===')
    const { upsertProgramInfos } = await import('../src/services/storage.js')
    const { estimateConcurrentViewers } = await import('../src/utils/momentum.js')
    const { viewerSampleMinGapMs, viewerSampleStaleGraceMs } = await import('../src/config/constants.js')

    const MIN = 60000
    const T0 = 1_700_000_000_000

    /**
     * 番組を1本まわす。`cumAt(観測分)` が累計来場者、null なら取得失敗（その周期は書かない）。
     * @returns {{shown:number[], last:object}} 周期ごとの表示値
     */
    function run({ cumAt, startElapsedMin, obsMin, intervalSec = 30, W = 17 }) {
        globalThis.localStorage.setItem('programInfos', '[]')
        const beginAt = new Date(T0 - startElapsedMin * MIN).toISOString()
        const shown = []
        let info = null
        for (let i = 0; i * intervalSec <= obsMin * 60; i++) {
            const now = T0 + i * intervalSec * 1000
            const cum = cumAt((i * intervalSec) / 60)
            if (cum !== null) {
                info = { id: 'lv1', viewers: cum, comments: 0, onAirTime: { beginAt }, _source: 'followApi' }
                const real = Date.now
                Date.now = () => now
                try { upsertProgramInfos([info]) } finally { Date.now = real }
            }
            if (info) shown.push(estimateConcurrentViewers(info, now, W))
        }
        return { shown, last: info }
    }

    // --- 1. 観測時間で値が変わらないこと（本命） ---
    // 毎分5人・W=17 → 真値 85。開始から120分たっている番組を、2分見た時と120分見た時で比べる。
    const steady = (obs) => run({
        cumAt: (m) => 600 + Math.round(m * 5), startElapsedMin: 120, obsMin: obs,
    }).shown.slice(-1)[0]
    const short = steady(2)
    const long = steady(120)
    check('CQ 🔴 観測2分でも120分でも同じ値になる',
        Math.abs(short - long) / long < 0.1, `2分=${short.toFixed(0)} / 120分=${long.toFixed(0)}`)
    check('CQ 🔴 定常番組は「到着レート×W」に一致する（真値85）',
        Math.abs(long - 85) / 85 < 0.1, `${long.toFixed(1)}`)
    check('CQ 観測を始めた直後から真値に近い',
        Math.abs(short - 85) / 85 < 0.1, `${short.toFixed(1)}。旧実装はここが 16 だった`)

    // --- 2. 静かな番組が 0（画面では「計算中」）にならないこと ---
    const quiet = run({ cumAt: () => 500, startElapsedMin: 60, obsMin: 60 })
    check('CQ 🔴 新規が来ない番組でも 0 にならない（「計算中」のまま止まらない）',
        quiet.shown.every((v) => v > 0),
        `最小 ${Math.min(...quiet.shown).toFixed(1)}。0 になると画面は「計算中」`)
    check('CQ ただし新規が来なければ数字は減っていく',
        quiet.shown[quiet.shown.length - 1] < quiet.shown[0] * 0.6,
        `${quiet.shown[0].toFixed(0)} → ${quiet.shown[quiet.shown.length - 1].toFixed(0)}`)

    // --- 3. 段差が無いこと（旧実装は経過が W をまたぐ瞬間に 300→186 と落ちた） ---
    const young = run({ cumAt: (m) => Math.round((5 + m) * 20), startElapsedMin: 5, obsMin: 40 })
    let worstJump = 0
    for (let i = 1; i < young.shown.length; i++) {
        const a = young.shown[i - 1], b = young.shown[i]
        if (a > 0) worstJump = Math.max(worstJump, Math.abs(b - a) / a)
    }
    check('CQ 🔴 経過が W をまたいでも段差ができない', worstJump < 0.15,
        `1周期の最大変化 ${(worstJump * 100).toFixed(1)}%`)

    // --- 4. 累計来場者を超えないこと ---
    const burst = run({ cumAt: (m) => (m < 2 ? 200 : 205), startElapsedMin: 3, obsMin: 30 })
    check('CQ 🔴 推定が累計来場者を超えない',
        burst.shown.every((v) => v <= 205 + 1e-9), `最大 ${Math.max(...burst.shown).toFixed(1)} / 累計 205`)

    // --- 5. 通信が切れている間に値が溶けないこと ---
    const cut = run({
        cumAt: (m) => (m < 20 ? 600 + Math.round(m * 5) : null),
        startElapsedMin: 120, obsMin: 90, intervalSec: 120,
    })
    const tail = cut.shown.slice(-10)
    check('CQ 🔴 取得できない間は値が減り続けない（猶予後に凍る）',
        Math.abs(Math.max(...tail) - Math.min(...tail)) < 0.5,
        `最後の10周期: ${Math.min(...tail).toFixed(1)}〜${Math.max(...tail).toFixed(1)}`)
    check('CQ 凍る前に猶予がある（正常な間隔では凍らない）',
        viewerSampleStaleGraceMs > 120000, `${viewerSampleStaleGraceMs / 1000}秒 > 最長間隔120秒`)

    // --- 6. 履歴の持ち方（可動点） ---
    const rec = JSON.parse(globalThis.localStorage.getItem('programInfos'))[0]
    const s = rec.viewerSamples
    check('CQ 履歴を持っている', Array.isArray(s) && s.length >= 3, `${s ? s.length : 0} 点`)
    // 🔴 確定点は間隔ちょうどで並ぶこと。詰まると 170分ぶんが上限（90点）に収まらない。
    let tooClose = 0
    for (let i = 1; i < s.length - 1; i++) if (s[i][0] - s[i - 1][0] < viewerSampleMinGapMs) tooClose++
    check('CQ 確定点の間隔が詰まっていない', tooClose === 0,
        `${tooClose} 箇所。詰まると古い点から捨てられ、観測前の補正が効かなくなる`)

    const q = run({ cumAt: (m) => 100 + Math.round(m * 3), startElapsedMin: 30, obsMin: 10 })
    const qs = JSON.parse(globalThis.localStorage.getItem('programInfos'))[0].viewerSamples
    const lastT = qs[qs.length - 1][0]
    const lastCum = qs[qs.length - 1][1]
    check('CQ 🔴 末尾は可動点（時刻も値も最新）', lastCum === q.last.viewers,
        `末尾=${lastCum} / 今の累計=${q.last.viewers}。時刻を据え置くと直近の到着が数え落ちる`)
    check('CQ 末尾の時刻も進んでいる', lastT === T0 + 10 * MIN, `${(lastT - T0) / MIN} 分`)

    // --- 7. Kick は実測値をそのまま返す（推定に巻き込まない） ---
    check('CQ Kick は平滑化済みの実測値をそのまま返す',
        estimateConcurrentViewers({ service: 'kick', concurrentViewersSmoothed: 1234, viewers: 0 }, T0, 17) === 1234)
    check('CQ Kick は平滑化前しか無ければそれを返す',
        estimateConcurrentViewers({ service: 'kick', concurrentViewers: 77 }, T0, 17) === 77)

    // --- 8. 壊れた入力で NaN を出さない ---
    for (const [name, bad] of [
        ['空', {}],
        ['来場者が文字列', { viewers: 'ほげ', onAirTime: { beginAt: new Date(T0).toISOString() } }],
        ['開始時刻が無い', { viewers: 100 }],
        ['履歴が壊れている', { viewers: 100, viewerSamples: [null, [NaN, 1], 'x'] }],
    ]) {
        const v = estimateConcurrentViewers(bad, T0, 17)
        check(`CQ 壊れた入力（${name}）で NaN を返さない`, Number.isFinite(v) && v >= 0, `${v}`)
    }
    check('CQ W が 0 や負でも壊れない',
        Number.isFinite(estimateConcurrentViewers({ viewers: 10 }, T0, 0)))
}

/**
 * DB: 包まれたサムネURLを解く（doc/09 項目DB・2026-08-17 利用者報告）。
 *
 * 🔴 **症状は「kick.com でニコ生の縦型配信だけサムネが配信者アイコンのまま」。**
 *    ホバーすると過去のコマだけがアニメーションする（コマは SW の IndexedDB にあり、
 *    ニコ生ページで貯めた分が kick.com でも再生されるため）。
 *
 * 🔴 **原因は kick.com に補完が無いこと。** `fillMissingDetails` の呼び出しは
 *    `fetchFollowedProgramsViaPage` の1箇所だけ＝ニコ生ページ専用。kick.com は
 *    SW から生データを受け取って `mapApiProgramToInfo` に通すだけなので、
 *    **縦型（＝必ず包まれて来る）が永久に空のまま**だった（項目BN の型の再発）。
 *
 * ⚠️ **判定を緩めて直したのではない。** 包みを解いてから同じ `isLiveScreenshotUrl` にかける。
 *    ここを「ホストで通す」に緩めると項目AA の事故（チャンネルアイコンをライブサムネ扱い）になる。
 */
async function unwrapWrappedThumbnail() {
    console.log('=== DB 包まれたサムネURLを解く ===')
    const { isLiveScreenshotUrl, unwrapListingThumbnail, pickLiveScreenshot, mapApiProgramToInfo }
        = await import('../src/services/followPageSource.js')

    // 実測値をそのまま使う（2026-08-17・公開の recent 版）。
    const WRAPPED_SHOT = 'https://listing-thumbnail.live.nicovideo.jp/?url=https%3A%2F%2Fasset2.dlive.nicovideo.jp%2F5810%2F6a82fffa92be5475c992180b%2Fscreenshot%2F12%2Fthumbnail-360x640%2Fscreenshot.jpg'
    const INNER_SHOT = 'https://asset2.dlive.nicovideo.jp/5810/6a82fffa92be5475c992180b/screenshot/12/thumbnail-360x640/screenshot.jpg'
    // 🔴 **これが在るから「ホストで通す」ではいけない。** 同じ包みでチャンネルアイコンが来る。
    const WRAPPED_ICON = 'https://listing-thumbnail.live.nicovideo.jp/?url=https%3A%2F%2Fimg.cdn.nimg.jp%2Fs%2Fnicochannel%2Flive%2F2633237%2F6920d4d3.jpg%2F128x128l_FFFFFF.jpg'
    const FIXED_IMAGE = 'https://listing-thumbnail.live.nicovideo.jp?image=prod-lv351199224/thumbnail_1781890843095.png&w=352&h=198&v=1'
    const PLAIN_SHOT = 'https://asset2.dlive.nicovideo.jp/c313/6a83011d/screenshot/123/thumbnail-352x198/screenshot.jpg'

    check('DB 包みから中身を取り出せる', unwrapListingThumbnail(WRAPPED_SHOT) === INNER_SHOT,
        unwrapListingThumbnail(WRAPPED_SHOT))
    check('DB 包みでないURLからは何も取り出さない',
        unwrapListingThumbnail(PLAIN_SHOT) === '' && unwrapListingThumbnail('') === ''
        && unwrapListingThumbnail(null) === '')
    check('DB `?image=` の形は取り出せない（中身がURLではない）',
        unwrapListingThumbnail(FIXED_IMAGE) === '', unwrapListingThumbnail(FIXED_IMAGE))
    check('DB 壊れたURLでも投げない', unwrapListingThumbnail('not a url') === '')
    // 🔴 ホスト名は完全一致で見る（部分一致は項目CB の誤爆と同じ）。
    check('DB 🔴 似たホスト名を包み扱いしない',
        unwrapListingThumbnail('https://evil-listing-thumbnail.live.nicovideo.jp.example.com/?url=https%3A%2F%2Fa.jp%2Fscreenshot%2Fx.jpg') === '')

    check('DB 🔴 包みを解いた結果がスクショなら採用する（縦型がここで救われる）',
        pickLiveScreenshot(WRAPPED_SHOT) === INNER_SHOT, pickLiveScreenshot(WRAPPED_SHOT))
    check('DB 🔴 包みを解いた結果がチャンネルアイコンなら採用しない（項目AA の再発防止）',
        pickLiveScreenshot(WRAPPED_ICON) === '', pickLiveScreenshot(WRAPPED_ICON))
    check('DB 素のスクショは今までどおり採用する', pickLiveScreenshot(PLAIN_SHOT) === PLAIN_SHOT)
    check('DB 固定画像は採用しない', pickLiveScreenshot(FIXED_IMAGE) === '')
    check('DB 先に見つかった方を採る（listing → flipped の順）',
        pickLiveScreenshot(PLAIN_SHOT, WRAPPED_SHOT) === PLAIN_SHOT)
    check('DB listing が駄目なら flipped の包みも解く',
        pickLiveScreenshot(FIXED_IMAGE, WRAPPED_SHOT) === INNER_SHOT)

    // 写像まで通す。**縦型が空にならないこと**が本題。
    const vertical = mapApiProgramToInfo({
        id: 'lv1', title: 't', providerType: 'community', programProvider: { id: '1', name: 'n' },
        statistics: {}, beginAt: Date.now(), listingThumbnail: WRAPPED_SHOT,
    })
    check('DB 🔴 縦型（包まれたスクショ）で thumbnailUrl が空にならない',
        vertical.thumbnailUrl === INNER_SHOT, vertical.thumbnailUrl || '(空)')
    check('DB 🔴 定期更新の対象にもなる（20秒ごとに取り直す）',
        vertical.liveScreenshotThumbnailUrls && vertical.liveScreenshotThumbnailUrls.middle === INNER_SHOT)

    const chan = mapApiProgramToInfo({
        id: 'lv2', title: 't', providerType: 'channel', socialGroup: { id: 'ch1', name: 'c' },
        statistics: {}, beginAt: Date.now(), listingThumbnail: WRAPPED_ICON,
    })
    check('DB 🔴 チャンネルの包まれたアイコンをライブサムネにしない',
        !chan.liveScreenshotThumbnailUrls && !chan.large1280x720ThumbnailUrl,
        JSON.stringify({ ss: chan.liveScreenshotThumbnailUrls, lg: chan.large1280x720ThumbnailUrl }))

    // 🔴 **両ページが同じ写像を通ること。** ここが分かれると kick.com だけまた抜ける（項目BN）。
    const { readFileSync } = await import('fs')
    const rd = (f) => stripComments(readFileSync(new URL('../src/' + f, import.meta.url), 'utf8'))
    for (const [page, file] of [['ニコ生', 'services/followPageSource.js'], ['kick.com', 'kickPage.js']]) {
        check(`DB 🔴 ${page}側が mapApiProgramToInfo を通る`, /mapApiProgramToInfo\(/.test(rd(file)))
    }
    check('DB 🔴 採用の判定は1箇所だけ（書き手を2人にしない）',
        (rd('services/followPageSource.js').match(/isLiveScreenshotUrl\(c\)/g) || []).length === 1)
}

/**
 * DI: kick.com のサイドバーの見た目をニコ生ページと揃える（2026-12-02・利用者報告「吹き出しの幅などが違う」）。
 *
 * サイドバーの CSS は書体・行の高さ・box-sizing などを自分では決めず、置かれたページの値を受け継ぐ。
 * kick.com では Tailwind の土台を受けて、202要素で約700件の違いがあった（scripts/compare-sidebar-styles.mjs で実測）。
 * kickPage.css の2つの指定（`:where` で包んだ打ち消し）で0件になった。ここではその指定が残っていることを縛る。
 * ⚠️ 本物の見た目の比較は本物のサイトが要るので、ここでは行わない（手で走らせる道具: scripts/compare-sidebar-styles.mjs）。
 */
async function kickStyleParityGroup() {
    console.log('=== DI kick.com のサイドバーの見た目をニコ生ページと揃える ===')
    const { readFileSync } = await import('fs')
    const css = stripCssComments(readFileSync(new URL('../src/styles/kickPage.css', import.meta.url), 'utf8'))
    const mainCss = stripCssComments(readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8'))
    // 2026-12-02 のレビュー: 自動移動のモーダル（body 直下＝箱の外）も同じ打ち消しの対象にした
    const rootRule = (css.match(/:where\(#niconamasidebar-kick-root, #auto_next_modal\)\s*\{([^}]*)\}/) || [])[1] || ''
    const descRule = (css.match(/:where\(#niconamasidebar-kick-root, #auto_next_modal\)\s*:where\(\*,\s*\*::before,\s*\*::after\)\s*\{([^}]*)\}/) || [])[1] || ''
    check('DI 🔴 箱そのものの書体・行の高さ・文字色をブラウザの既定に戻す（ニコ生ページで受け継ぐ値と同じ）',
        /font:\s*initial/.test(rootRule) && /color:\s*initial/.test(rootRule) && /-webkit-font-smoothing:\s*auto/.test(rootRule),
        rootRule.replace(/\s+/g, ' ').slice(0, 120) || '見つからない')
    check('DI 🔴 中の全要素は Kick の土台を打ち消してブラウザの既定に戻す（all: revert）',
        /all:\s*revert/.test(descRule), descRule.replace(/\s+/g, ' ') || '見つからない')
    // 打ち消しの指定（all: revert / font: initial を含むブロック）の選択子が、全部 :where で始まること
    const blocks = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }))
    const resetBlocks = blocks.filter((b) => /all:\s*revert|font:\s*initial/.test(b.body))
    // 括弧の外のカンマだけで区切る（`:where(*, *::before)` の中のカンマで切らない）
    const splitTop = (sel) => {
        const out = []; let depth = 0; let cur = ''
        for (const ch of sel) {
            if (ch === '(') depth++
            if (ch === ')') depth--
            if (ch === ',' && depth === 0) { out.push(cur); cur = '' } else cur += ch
        }
        out.push(cur)
        return out.map((s) => s.trim())
    }
    check('DI （空振り防止）打ち消しの指定を2つ拾えている', resetBlocks.length === 2, resetBlocks.map((b) => b.sel).join(' / '))
    check('DI 🔴 打ち消しは :where で包む（詳細度 0＝こちらが明示した指定には必ず負ける）',
        resetBlocks.every((b) => splitTop(b.sel).every((s) => s.startsWith(':where(#niconamasidebar-kick-root, #auto_next_modal)')
            && !/#niconamasidebar-kick-root|#auto_next_modal/.test(s.replace(/^:where\(#niconamasidebar-kick-root, #auto_next_modal\)/, '')))),
        resetBlocks.map((b) => b.sel).join(' / '))
    check('DI 🔴 自動移動のモーダルの外枠も Kick の土台（box-sizing・枠線）を戻す',
        /:where\(#auto_next_modal\)\s*\{[^}]*box-sizing:\s*content-box[^}]*border:\s*0 none/.test(css),
        'モーダルは箱の外（body 直下）なので、以前はニコ生ページと81か所違っていた')
    check('DI 🔴 打ち消しはニコ生ページの CSS に入れない（ニコ生ページは元からブラウザの既定値）',
        !/all:\s*revert/.test(mainCss) && !/font:\s*initial/.test(mainCss))
    // 🔴 中の全要素へ max-width を書かない（吹き出しの 260px などを消していた・利用者報告「幅が違う」）
    const allDescMaxWidth = blocks.filter((b) => /max-width/.test(b.body)
        && b.sel.split(',').some((s) => /#niconamasidebar-kick-root\s+\*\s*$/.test(s.trim())))
    check('DI 🔴 kick.com の箱の中の全要素へ max-width を書かない（こちらが付けた最大幅まで消える）',
        allDescMaxWidth.length === 0, allDescMaxWidth.map((b) => b.sel).join(' / '))
}

/**
 * DM: ニコ生公式のランキングのタブ（2026-12-20・利用者依頼「フォロー中の番組とタブで分けたい」）。
 *
 * 一覧は https://live.nicovideo.jp/ranking の HTML に埋め込まれている（API は無い）。読み方は services/rankingSource.js、
 * タブ・取得・描画は ui/rankingTab.js の1つで、両ページは口だけを渡す。ここでは
 *   (1) 読み方（実物と同じ形の材料で）  (2) タブの部品を偽の DOM で実際に動かす  (3) 両ページの配線
 * を縛る。⚠️ 材料の項目名は 2026-12-20 に取った実物のまま（変えると実物と違う形で通る）。
 */
async function rankingGroup() {
    console.log('=== DM ランキングのタブ ===')
    const { readFileSync } = await import('fs')
    const rs = await import('../src/services/rankingSource.js')
    const nap = (ms) => new Promise((r) => setTimeout(r, ms))
    // ⚠️ 取得の待ちは**全部期限付き**にすること。返らない形に壊すと、検査ごと止まって結果が出なかった（変異検査で「途中で終わった」）。
    const settle = (p, ms = 500) => Promise.race([Promise.resolve(p).then(() => 'done'), nap(ms).then(() => 'timeout')])
    const userSeed = (n, extra = {}) => ({ type: 'seed', value: {
        title: `ユーザー${n}`, listingThumbnail: `https://asset2.dlive.nicovideo.jp/5e22/${n}/screenshot/123/thumbnail-352x198/screenshot.jpg`,
        watchPageUrl: `https://live.nicovideo.jp/watch/lv35205${n}?ref=RankingPage-UserProgramListSection-ProgramCard&provider_type=community`,
        providerType: 'community', isFollowerOnly: false, isSensitive: false, nicoliveProgramId: `lv35205${n}`, payment: false,
        beginTime: 1797743005, endTime: 1797750205, openTime: null, status: 'ON_AIR',
        timeshift: { isPlayable: false, isReservable: true }, nicoad: { totalPoint: 381300, userName: '', userIcon: '', decoration: 'normal' },
        supplier: { name: `配信者${n}`, programProviderId: `1281${n}`, icons: { uri150x150: `https://img.nicoprofile.nimg.jp/usericon/1281/1281${n}.jpg` } },
        statistics: { watchCount: 8436, commentCount: 39162, timeshiftReservationCount: 6 }, ...extra,
    } })
    const channelSeed = (n, extra = {}) => ({ type: 'seed', value: {
        title: `公式${n}`, listingThumbnail: `https://listing-thumbnail.live.nicovideo.jp?image=prod-lv3520${n}/thumbnail_1.jpg&w=352&h=198&v=1`,
        watchPageUrl: `https://live.nicovideo.jp/watch/lv3520${n}?ref=RankingPage-OfficialAndChannelProgramListSection-ProgramCard&provider_type=official_and_channel`,
        providerType: 'channel', isFollowerOnly: false, isSensitive: false, nicoliveProgramId: `lv3520${n}`, beginTime: 1797699600, status: 'ON_AIR',
        socialGroup: { id: `ch26${n}`, name: `チャンネル${n}`, thumbnailUrl: `https://secure-dcdn.cdn.nimg.jp/comch/channel-icon/128x128/ch26${n}.jpg` },
        // 実測: 公式・チャンネルの番組にも supplier があり、中身は運営会社
        supplier: { name: '株式会社ドワンゴ' },
        statistics: { watchCount: 10751, commentCount: 29444 }, ...extra,
    } })
    // 実物と同じ書き方（&quot; &amp; &#x27;）で属性へ埋める
    const encode = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;')
    const page = (props) => `<!doctype html><html><head><title>ランキング - ニコニコ生放送</title></head><body><script id="embedded-data" data-props="${encode(JSON.stringify(props))}"></script></body></html>`
    const props = (over = {}) => ({
        user: { isLoggedIn: false, allowSensitiveContents: false }, userMute: { targets: [] },
        ranking: { statusCategory: 'onair', todayBaseMs: 1797699600000,
            userPrograms: [userSeed(1), userSeed(2), userSeed(3, { isSensitive: true })], officialAndChannelPrograms: [channelSeed(1)] },
        ...over,
    })
    // 配信者が固定画像を設定している番組（実測: ユーザー番組50件中9件）。listingThumbnail は固定画像、ライブスクショは flipped に入る
    const fixedImageSeed = (n) => userSeed(n, {
        listingThumbnail: `https://listing-thumbnail.live.nicovideo.jp?image=prod-lv35205${n}/thumbnail_1797.jpg&w=352&h=198&v=1797`,
        flippedListingThumbnail: `https://asset2.dlive.nicovideo.jp/4723/${n}/screenshot/123/thumbnail-352x198/screenshot.jpg`,
    })
    const parse = (p) => rs.parseRankingHtml(page(p))

    // --- (1) 読み方 ---
    let r = parse(props())
    check('DM （空振り防止）読める（ユーザー番組3件・公式番組1件）', r.ok && r.user.length === 3 && r.official.length === 1, JSON.stringify(r).slice(0, 120))
    const u1 = r.user[0] || {}
    check('DM 番組の形はフォローAPIと同じ変換（id・配信者・来場者・コメント）',
        u1.id === 'lv352051' && u1.providerType === 'user' && u1.contentOwner && u1.contentOwner.name === '配信者1'
        && u1.contentOwner.id === '12811' && /usericon/.test(u1.contentOwner.icon) && u1.viewers === 8436 && u1.comments === 39162,
        JSON.stringify(u1).slice(0, 200))
    check('DM 🔴 開始時刻はランキングの秒をミリ秒に直す（そのまま使うと1970年になる）',
        !!u1.onAirTime && u1.onAirTime.beginAt === new Date(1797743005 * 1000).toISOString(), u1.onAirTime && u1.onAirTime.beginAt)
    check('DM ユーザー番組のサムネはライブスクショ（サムネの定期更新の対象）',
        !!(u1.liveScreenshotThumbnailUrls && /\/screenshot\//.test(u1.liveScreenshotThumbnailUrls.middle)))
    {
        const fr = parse(props({ ranking: { userPrograms: [fixedImageSeed(7)], officialAndChannelPrograms: [] } }))
        const f7 = (fr.ok && fr.user[0]) || {}
        check('DM 🔴 固定画像を設定している配信者の番組も、flipped のライブスクショを使う（配信者アイコンのままにしない）',
            !!(f7.liveScreenshotThumbnailUrls && /\/screenshot\//.test(f7.liveScreenshotThumbnailUrls.middle)) && /\/screenshot\//.test(f7.thumbnailUrl || ''),
            JSON.stringify(f7.liveScreenshotThumbnailUrls))
    }
    check('DM 順位は並びの位置・出どころはランキング', r.user.map((p) => p.rank).join(',') === '1,2,3' && u1._source === 'ranking')
    const c1 = r.official[0] || {}
    check('DM 🔴 公式・チャンネルの番組はチャンネルを配信者として出す（supplier の運営会社にしない）',
        c1.contentOwner && c1.contentOwner.name === 'チャンネル1' && c1.contentOwner.id === 'ch261' && c1.providerType === 'channel',
        JSON.stringify(c1.contentOwner))
    const s3 = r.user[2] || {}
    check('DM 🔴 センシティブな番組は、表示を許可していなければ絵を隠し、定期更新の対象からも外す（サイトと同じ）',
        s3.masked === 'sensitive' && !s3.liveScreenshotThumbnailUrls && s3.thumbnailUrl === '', JSON.stringify(s3).slice(0, 160))
    r = parse(props({ user: { allowSensitiveContents: true } }))
    check('DM 表示を許可していればセンシティブでも隠さない', r.user[2].masked === '' && !!r.user[2].liveScreenshotThumbnailUrls)
    r = parse(props({ userMute: { targets: ['12812', 'ch261'] } }))
    check('DM 🔴 ミュートした配信者は絵とアイコンを隠す（ユーザー番組は programProviderId・公式はチャンネルの id で照合）',
        r.user[1].masked === 'muted' && r.user[1].contentOwner.icon === '' && r.official[0].masked === 'muted' && r.user[0].masked === '',
        `${r.user[1].masked} / ${r.official[0].masked} / ${r.user[0].masked}`)
    check('DM 🔴 埋め込みが無いページ（メンテナンス等）は失敗（0件にしない）', rs.parseRankingHtml('<html><body>メンテナンス中</body></html>').ok === false)
    check('DM 🔴 一覧が無い形は失敗（0件にしない）', parse({ ranking: { statusCategory: 'onair' } }).ok === false)
    check('DM 壊れた JSON は失敗', rs.parseRankingHtml('<script id="embedded-data" data-props="{&quot;ranking"></script>').ok === false)
    r = parse(props({ ranking: { userPrograms: [userSeed(1), { type: 'skeleton' }, userSeed(3)], officialAndChannelPrograms: [] } }))
    check('DM 形の違う1件は飛ばし、順位はサイトの並びのまま', r.ok && r.user.map((p) => p.rank).join(',') === '1,3', r.ok && r.user.map((p) => p.rank).join(','))
    r = parse(props({ ranking: { userPrograms: [userSeed(1, { title: "It's \"A\" & B" })], officialAndChannelPrograms: [] } }))
    check('DM 属性の文字参照（&#x27; &quot; &amp;）を戻す', r.ok && r.user[0].title === "It's \"A\" & B", r.ok && r.user[0].title)

    let asked = null
    const viaPage = await rs.fetchRankingViaPage(async (url, init) => { asked = { url, init }; return { ok: true, status: 200, text: async () => page(props()) } })
    check('DM ニコ生ページはランキングのページを cookie 付き・キャッシュ無しで取る（ログインしていればその人の設定が入る）',
        viaPage.ok && asked.url === 'https://live.nicovideo.jp/ranking' && asked.init.credentials === 'include' && asked.init.cache === 'no-store',
        JSON.stringify(asked))
    check('DM 取得の失敗（HTTP・通信）は失敗として返す',
        (await rs.fetchRankingViaPage(async () => ({ ok: false, status: 503 }))).ok === false
        && (await rs.fetchRankingViaPage(async () => { throw new Error('down') })).ok === false)
    const { rankingPageUrl } = await import('../src/config/constants.js')
    const swSrc = stripComments(readFileSync(new URL('../static/sw.js', import.meta.url), 'utf8'))
    const fnBodyOf = (src, header) => {
        const i = src.indexOf(header)
        if (i < 0) return ''
        const m = /\r?\n\}\r?\n/.exec(src.slice(i))
        return m ? src.slice(i, i + m.index + m[0].length) : ''
    }
    const swRank = fnBodyOf(swSrc, 'async function fetchNicoRanking()')
    check('DM SW のランキングの URL は constants と同じ値', swSrc.includes(`const NICO_RANKING_URL = '${rankingPageUrl}'`), rankingPageUrl)
    check('DM 🔴 SW は Kick 連携の許可がある時だけ cookie 付きで取り、HTML をそのまま返す（読み方を写さない）',
        /if \(!\(await hasKickPermission\(\)\)\) return \{ ok: false, reason: 'no-permission' \}/.test(swRank)
        && /fetch\(NICO_RANKING_URL, \{ credentials: 'include', cache: 'no-store' \}\)/.test(swRank)
        && /return \{ ok: true, html: await res\.text\(\) \}/.test(swRank)
        && /msg\.type === 'nico:ranking'/.test(swSrc) && !/embedded-data/.test(swSrc))

    // --- (2) タブの部品を偽の DOM で動かす ---
    {
        const { installMockDom } = await import('./mock-dom.mjs')
        const rt = await import('../src/ui/rankingTab.js')
        const dom = installMockDom()
        try {
            const el = (tag, cls, id) => { const e = document.createElement(tag); if (cls) e.className = cls; if (id) e.id = id; return e }
            // 印を付ける先は #sidebar_container（見出しのタブと本文の器を両方含む）
            const body = el('div', '', 'sidebar_container')
            body.setAttribute('data-main-tab', 'follow')
            const mainTabs = el('div', 'main_tabs', 'mainTabs')
            const btnFollow = el('button', 'main_tab is-active'); btnFollow.dataset.mainTab = 'follow'
            const btnRanking = el('button', 'main_tab'); btnRanking.dataset.mainTab = 'ranking'
            mainTabs.appendChild(btnFollow); mainTabs.appendChild(btnRanking)
            const kindTabs = el('div', 'service_tabs', 'rankingKindTabs')
            const btnUser = el('button', 'service_tab is-active'); btnUser.dataset.rankingKind = 'user'
            const btnOfficial = el('button', 'service_tab'); btnOfficial.dataset.rankingKind = 'official'
            kindTabs.appendChild(btnUser); kindTabs.appendChild(btnOfficial)
            const err = el('div', '', 'ranking_error'); err.hidden = true
            const rc = el('div', '', 'rankingProgramContainer')
            // 設定を開いている本文（タブは見出しにあるので、設定の間も押せる）
            const sbody = el('div', 'sidebar_body show-settings')
            for (const x of [mainTabs, kindTabs, err, rc, sbody]) body.appendChild(x)
            dom.root.appendChild(body)
            // フォロー中の器に、ランキング1位と同じ番組（lv352051）のカード
            const followed = el('div', 'program_container', '352051')
            dom.container.appendChild(followed)

            const parsed = parse(props())
            let fetches = 0
            let fetchImpl = async () => parsed
            let resyncs = 0
            let manualAfter = 0
            const saved = {}
            const loading = []
            const tab = rt.createRankingTab({
                fetchRanking: () => { fetches++; return fetchImpl() },
                loadingImageURL: 'l.gif',
                intervalMs: () => null,
                canFetch: () => true,
                setLoading: (on) => loading.push(on),
                onContainerChange: () => { resyncs++ },
                applyCardWidth: () => {},
                saveMainTab: (t) => { saved.main = t },
                saveKind: (k) => { saved.kind = k },
                afterManualRefresh: () => { manualAfter++ },
                timeoutMs: 80,
            })
            tab.setState({ main: 'nope', kind: 'nope' })
            tab.attach()
            check('DM 知らない保存値は使わない（既定のフォロー中）', !tab.isActive() && body.getAttribute('data-main-tab') === 'follow')

            const settingsBefore = sbody.classList.contains('show-settings')
            mainTabs.fire('click', { target: btnRanking })
            check('DM 🔴 見出しのタブを押したら設定を閉じる（閉じないと下線だけ動いて画面は設定のまま）',
                settingsBefore && !sbody.classList.contains('show-settings'))
            // ⚠️ ここで自分から refresh を呼ばないこと（呼ぶと「開いても取りに行かない」形でも通った）。取得の約束が済むのを待つだけ。
            await nap(10)
            const ids = rc.children.map((x) => x.id)
            check('DM 🔴 ランキングを開くと取りに行き、出し分けの印を付け、選んだタブを保存する',
                tab.isActive() && body.getAttribute('data-main-tab') === 'ranking' && saved.main === 'ranking' && fetches === 1
                && btnRanking.classList.contains('is-active') && !btnFollow.classList.contains('is-active'),
                `${body.getAttribute('data-main-tab')} / 保存 ${saved.main} / 取得 ${fetches}`)
            check('DM 🔴 ランキングのカードの id は r＋番組番号（フォロー中のカードと同じ id にしない）',
                ids.join(',') === 'r352051,r352052,r352053' && dom.getById('352051') === followed, ids.join(','))
            // ⚠️ カードが無い形に壊した時も「不合格」と数える（例外で検査ごと止まると結果が出ない）
            const first = rc.children[0] || null
            const textOf = (card, sel) => { const x = card && card.querySelector(sel); return x ? x.textContent : null }
            check('DM カードに順位・来場者数とコメント数',
                !!first && first.getAttribute('data-rank') === '1' && textOf(first, '.rank_badge') === '1'
                && textOf(first, '.ranking_stats') === '来場 8,436・コメ 39,162', String(textOf(first, '.ranking_stats')))
            check('DM 「フォロー中」の印は付けない（利用者「不要です」2026-12-20）',
                rc.children.length > 0 && rc.children.every((x) => !x.querySelector('.followed_mark')))
            const third = rc.children[2] || null
            check('DM 🔴 センシティブな番組は絵を隠す印と説明',
                !!third && third.getAttribute('data-masked') === 'sensitive' && textOf(third, '.masked_label') === 'センシティブな番組')
            check('DM サムネの更新に渡す番組の id はカードの id', tab.thumbInfos().map((p) => p.id).join(',') === 'r352051,r352052,r352053')
            check('DM 器が変わったらサムネのループに知らせる', resyncs >= 2, `${resyncs} 回`)

            kindTabs.fire('click', { target: btnOfficial })
            await nap(10) // 取り直す形なら、ここまでに取得が始まる（取得は次の順番で始まる）
            check('DM 種類の切り替えは取り直さず、覚えている一覧で描き直して保存する',
                rc.children.map((x) => x.id).join(',') === 'r35201' && fetches === 1 && saved.kind === 'official'
                && btnOfficial.classList.contains('is-active'), `${rc.children.map((x) => x.id).join(',')} / 取得 ${fetches}`)
            kindTabs.fire('click', { target: btnUser })

            // 重ねない
            let release = null
            fetchImpl = () => new Promise((res) => { release = () => res(parsed) })
            const p1 = tab.refresh()
            const p2 = tab.refresh()
            await nap(0) // 取得は次の順番で始まる
            check('DM 🔴 取得は重ねない（走っていればその約束を返す）', fetches === 2 && p1 === p2, `取得 ${fetches}`)
            if (release) release()
            await settle(p1)
            // 失敗しても前の一覧を出したまま
            fetchImpl = async () => ({ ok: false, reason: 'http' })
            await settle(tab.refresh())
            // 2026-12-20 の2回目のレビュー: 前は「前の一覧がある間は知らせない」で、メンテナンス中などは古い順位のまま何も出なかった
            check('DM 🔴 取得に失敗しても前の一覧を出したまま（点滅させない）・上に「更新できませんでした」と知らせる',
                rc.children.length === 3 && err.hidden === false && err.textContent === rt.RANKING_ERROR_TEXTS.stale, `${err.hidden} / ${err.textContent}`)
            fetchImpl = async () => parsed
            await settle(tab.refresh())
            check('DM 次に取れたら知らせを消す', err.hidden === true)
            // 返らない取得は見捨てる
            fetchImpl = () => new Promise(() => {})
            const hang = await settle(tab.refresh())
            check('DM 🔴 返らない取得は見捨てる（二度と取れなくならない）', hang === 'done', hang)
            fetchImpl = async () => parsed
            const before = fetches
            await settle(tab.refresh())
            check('DM 見捨てた後にまた取れる', fetches === before + 1)
            // 古さ
            const realNow = Date.now
            await settle(tab.refreshIfStale())
            const afterFresh = fetches
            Date.now = () => realNow() + rt.RANKING_STALE_MS + 1000
            try { await settle(tab.refreshIfStale()) } finally { Date.now = realNow }
            check('DM 開いた時は古い時（1分）だけ取り直す', afterFresh === before + 1 && fetches === afterFresh + 1, `${before} → ${afterFresh} → ${fetches}`)
            // 更新ボタン
            loading.length = 0
            await settle(tab.manualRefresh())
            check('DM 更新ボタンは更新中の表示を出して消し、取れた後にサムネをまとめて取り直させる',
                loading.join(',') === 'true,false' && manualAfter === 1, `${loading.join(',')} / ${manualAfter}`)
            // フォロー中へ戻ると取らない
            mainTabs.fire('click', { target: btnFollow })
            const fBack = fetches
            await settle(tab.refreshIfStale())
            Date.now = () => realNow() + rt.RANKING_STALE_MS + 1000
            try { await settle(tab.refreshIfStale()) } finally { Date.now = realNow }
            check('DM 🔴 フォロー中を見ている間はランキングを取りに行かない', !tab.isActive() && fetches === fBack && body.getAttribute('data-main-tab') === 'follow')
            // 選んでいるランキングをもう一度押した時も、古ければ取る（裏タブで開いて取れていなかった時の逃げ道）
            mainTabs.fire('click', { target: btnRanking })
            await settle(tab.refresh())
            const againBase = fetches
            mainTabs.fire('click', { target: btnRanking })
            await nap(10)
            const againFresh = fetches
            Date.now = () => realNow() + rt.RANKING_STALE_MS + 1000
            try { mainTabs.fire('click', { target: btnRanking }); await nap(10) } finally { Date.now = realNow }
            check('DM 🔴 選んでいるランキングをもう一度押すと、古い時だけ取る',
                againFresh === againBase && fetches === againBase + 1, `${againBase} → ${againFresh} → ${fetches}`)
            // 更新ボタンの取得の間にフォロー中へ戻ったら、サムネのまとめての取り直しをしない
            let slowRelease = null
            fetchImpl = () => new Promise((res) => { slowRelease = () => res(parsed) })
            const afterBefore = manualAfter
            const mp = tab.manualRefresh()
            await nap(0)
            mainTabs.fire('click', { target: btnFollow })
            if (slowRelease) slowRelease()
            await settle(mp)
            fetchImpl = async () => parsed
            check('DM 🔴 更新ボタンの取得の間にフォロー中へ戻ったら、ランキングのサムネをまとめて取り直さない',
                manualAfter === afterBefore, `${afterBefore} → ${manualAfter}`)
            // 止めた後
            mainTabs.fire('click', { target: btnRanking })
            await settle(tab.refresh())
            let lateRelease = null
            fetchImpl = () => new Promise((res) => { lateRelease = () => res(parse(props({ ranking: { userPrograms: [userSeed(9)], officialAndChannelPrograms: [] } }))) })
            const lateP = tab.refresh()
            await nap(0) // 取得が始まってから止める
            tab.stop()
            if (lateRelease) lateRelease()
            await settle(lateP)
            const afterStop = fetches
            await settle(tab.refresh())
            check('DM 🔴 止めた後は遅れて返った結果を描かず、取りにも行かない（拡張の無効化・連携を切った時）',
                rc.children.map((x) => x.id).join(',') === 'r352051,r352052,r352053' && fetches === afterStop && !tab.isActive(),
                rc.children.map((x) => x.id).join(','))
            tab.resume()
            await settle(tab.refresh())
            check('DM 🔴 再開すれば、また取れる（後始末の後にページが生きていた時・開いた時に再開する）',
                tab.isActive() && fetches === afterStop + 1, `${afterStop} → ${fetches}`)
            // 一覧が無い時の失敗は知らせる
            const tab2 = rt.createRankingTab({
                fetchRanking: async () => ({ ok: false }), loadingImageURL: 'l.gif', intervalMs: () => null, canFetch: () => true,
                setLoading: () => {}, onContainerChange: () => {}, applyCardWidth: () => {},
                saveMainTab: () => {}, saveKind: () => {},
            })
            tab2.setState({ main: 'ranking' })
            await settle(tab2.refresh())
            check('DM 一度も取れていない時の失敗は知らせる（「取得できませんでした」）', err.hidden === false && err.textContent === rt.RANKING_ERROR_TEXTS.none, err.textContent)
            // 間隔
            let ticks = 0
            const tab3 = rt.createRankingTab({
                fetchRanking: async () => { ticks++; return parsed }, loadingImageURL: 'l.gif', intervalMs: () => 30, canFetch: () => true,
                setLoading: () => {}, onContainerChange: () => {}, applyCardWidth: () => {},
                saveMainTab: () => {}, saveKind: () => {},
            })
            tab3.setState({ main: 'ranking' })
            tab3.restartTimer()
            await nap(140)
            const ticksVisible = ticks
            document.hidden = true
            await nap(100)
            const ticksHidden = ticks
            document.hidden = false
            tab3.stop()
            const ticksAtStop = ticks
            await nap(80)
            check('DM 自動更新の間隔で取り直し、止めたら止まる', ticksVisible >= 2 && ticks === ticksAtStop, `${ticksVisible} → ${ticks}`)
            check('DM 🔴 裏タブでは定期に取らない（開いた時は取る＝下の配線）', ticksHidden === ticksVisible, `${ticksVisible} → ${ticksHidden}`)
            let offTicks = 0
            const tab4 = rt.createRankingTab({
                fetchRanking: async () => { offTicks++; return parsed }, loadingImageURL: 'l.gif', intervalMs: () => null, canFetch: () => true,
                setLoading: () => {}, onContainerChange: () => {}, applyCardWidth: () => {},
                saveMainTab: () => {}, saveKind: () => {},
            })
            tab4.setState({ main: 'ranking' })
            tab4.restartTimer()
            await nap(80)
            tab4.stop()
            check('DM 自動更新が OFF なら定期には取らない（開いた時と更新ボタンだけ）', offTicks === 0)
            // 取ったら次の定期をそこから数え直す（2026-12-20 の2回目のレビュー: 開いた直後・更新ボタンの直後に定期がもう一度取っていた）。
            // 時間で待たず、張り直しを数える。
            {
                const realSI = globalThis.setInterval
                const realCI = globalThis.clearInterval
                let created = 0
                let cleared = 0
                globalThis.setInterval = (fn, ms) => { created++; return realSI(fn, ms) }
                globalThis.clearInterval = (id) => { cleared++; return realCI(id) }
                try {
                    const mk = (intervalMs) => rt.createRankingTab({
                        fetchRanking: async () => parsed, loadingImageURL: 'l.gif', intervalMs, canFetch: () => true,
                        setLoading: () => {}, onContainerChange: () => {}, applyCardWidth: () => {},
                        saveMainTab: () => {}, saveKind: () => {},
                    })
                    const tab5 = mk(() => 100000)
                    tab5.setState({ main: 'ranking' })
                    tab5.restartTimer()
                    const c0 = created
                    const x0 = cleared
                    await settle(tab5.manualRefresh())
                    check('DM 🔴 取ったら次の定期をそこから数え直す（開いた直後・更新ボタンの直後に、定期がもう一度取らない）',
                        c0 >= 1 && created === c0 + 1 && cleared === x0 + 1, `張り ${c0}→${created}・外し ${x0}→${cleared}`)
                    tab5.stop()
                    const tab6 = mk(() => null)
                    tab6.setState({ main: 'ranking' })
                    tab6.restartTimer()
                    const c1 = created
                    await settle(tab6.refresh())
                    check('DM 自動更新が OFF なら、取っても定期を張らない', created === c1, `${c1} → ${created}`)
                    tab6.stop()
                } finally {
                    globalThis.setInterval = realSI
                    globalThis.clearInterval = realCI
                }
            }
            tab2.stop()
        } finally {
            dom.restore()
        }
    }

    // サムネの更新は器を選べ、ランキングの器でも動くサムネへ給餌する（2026-12-20 利用者「動くサムネは反映されませんか」）
    {
        const { installMockDom } = await import('./mock-dom.mjs')
        const sbR = await import('../src/render/sidebar.js')
        const dom = installMockDom()
        let ingested = 0
        sbR.setAnimThumbnailFeed({ isEnabled: () => true, ingest: () => { ingested++; return Promise.resolve(null) } })
        try {
            const rc = document.createElement('div')
            rc.id = 'rankingProgramContainer'
            dom.root.appendChild(rc)
            const shot = 'https://asset2.dlive.nicovideo.jp/5e22/1/screenshot/123/thumbnail-352x198/screenshot.jpg'
            const info = { id: 'lv352051', title: 't', providerType: 'user', contentOwner: { id: 'u', name: 'n', icon: 'https://icon/1.png' },
                liveScreenshotThumbnailUrls: { middle: shot }, thumbnailUrl: shot, isMemberOnly: false, onAirTime: { beginAt: new Date().toISOString() } }
            const card = sbR.makeProgramElement(info, 'l.gif')
            card.id = 'r352051'
            rc.appendChild(card)
            const img = card.querySelector('.program_thumbnail_img')
            delete img.dataset.freshAt
            const run = (opts) => new Promise((resolve) => sbR.updateThumbnailsFromStorage([{ ...info, id: 'r352051' }], { ...opts, onlyIds: new Set(['r352051']), onSettled: resolve }))
            img.dataset.lastSuccessAt = '0'
            await Promise.race([run({ force: true }), nap(500)])
            const noContainer = img.dataset.lastSuccessAt
            check('DM （空振り防止）器を渡さなければランキングの器のカードは更新しない（フォロー中の器だけ）',
                noContainer === '0' && ingested === 0, `${noContainer} / 給餌 ${ingested}`)
            await Promise.race([run({ force: true, container: rc }), nap(500)])
            await nap(20)
            check('DM 🔴 サムネの更新に器を渡すと、その器のカードを更新する',
                Number(img.dataset.lastSuccessAt) > 0, `${img.dataset.lastSuccessAt}`)
            check('DM 🔴 ランキングの器でも動くサムネへ給餌する（ランキングのカードも動く）', ingested >= 1, `${ingested} 回`)
        } finally {
            sbR.setAnimThumbnailFeed(null)
            dom.restore()
        }
    }

    // --- (3) 両ページの配線 ---
    const rd = (f) => stripComments(readFileSync(new URL('../src/' + f, import.meta.url), 'utf8'))
    const mn = rd('main.js')
    const um = rd('managers/UpdateManager.js')
    const kp = rd('kickPage.js')
    const shellSrc = readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8')
    const { MAIN_TABS } = await import('../src/ui/rankingTab.js')
    check('DM 見出しがタブ（data-main-tab の値は MAIN_TABS・件数はフォロー中のタブの中）・ランキングの器がある',
        MAIN_TABS.every((t) => shellSrc.includes(`class="main_tab${t === 'follow' ? ' is-active' : ''}" data-main-tab="${t}"`))
        && shellSrc.includes('<div id="rankingProgramContainer"></div>') && shellSrc.includes('<div id="sidebar_container" data-main-tab="follow">')
        // 見出しとタブを1つにした（利用者・2026-12-20）: タブは見出しの中・件数はフォロー中のタブの中
        && shellSrc.indexOf('<div id="mainTabs"') > shellSrc.indexOf('<div class="sidebar_header">')
        && shellSrc.indexOf('<div id="mainTabs"') < shellSrc.indexOf('<div class="sidebar_body">')
        && /data-main-tab="follow"[^>]*>フォロー中<span id="program_count"><\/span><\/button>/.test(shellSrc)
        && !shellSrc.includes('フォロー中の番組ページへ')
        && shellSrc.includes('<div id="ranking_error" hidden>'))
    check('DM ランキングの種類のボタンの値は rankingSource の RANKING_KINDS',
        rs.RANKING_KINDS.every((k) => shellSrc.includes(`data-ranking-kind="${k}"`)) && rs.RANKING_KINDS.join(',') === 'user,official')
    const { optionKeys } = await import('../src/config/constants.js')
    check('DM 🔴 上のタブと種類を保存する（optionKeys・両ページの既定）',
        optionKeys.includes('sidebarMainTab') && optionKeys.includes('rankingKind')
        && /sidebarMainTab: 'follow',/.test(mn) && /rankingKind: 'user',/.test(mn) && /sidebarMainTab: 'follow',/.test(kp) && /rankingKind: 'user',/.test(kp))
    const iCreate = mn.indexOf('rankingTab = createRankingTab({')
    const iLoop = mn.indexOf('updateManager.startThumbnailLoop();')
    check('DM 🔴 ニコ生ページはループを起こす前に部品を作って UpdateManager に渡す',
        iCreate > 0 && iCreate < iLoop && /fetchRanking: \(\) => fetchRankingViaPage\(\),/.test(mn)
        && /rankingTab\.setState\(\{ main: options\.sidebarMainTab, kind: options\.rankingKind \}\);\s*\n\s*rankingTab\.attach\(\);\s*\n\s*rankingTab\.restartTimer\(\);\s*\n\s*updateManager\.rankingTab = rankingTab;/.test(mn)
        && mn.indexOf('updateManager.rankingTab = rankingTab;') < iLoop)
    check('DM ニコ生ページ: 更新ボタン・開いた時・間隔の変更・後始末',
        /if \(rankingTab && rankingTab\.isActive\(\)\) \{\s*\n\s*await rankingTab\.manualRefresh\(\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*if \(appState\.isLoading\(\)\)/.test(mn)
        && /performManualUpdate\(\);\s*\n\s*if \(rankingTab\) rankingTab\.refreshIfStale\(\);/.test(mn)
        && /needsRestart = true;\s*\n\s*if \(rankingTab\) rankingTab\.restartTimer\(\);/.test(mn)
        && /updateManager\.destroySidebarLoop\(\);\s*\n\s*if \(rankingTab\) rankingTab\.stop\(\);/.test(mn))
    const updThumb = um.slice(um.indexOf('updateThumbnail(force, onComplete, onlyIds, onSettled) {'), um.indexOf('_thumbProgramInfos() {'))
    check('DM 🔴 ニコ生ページのサムネ（ループの1枚・手動更新の全件）は、ランキングを開いている間ランキングの器を更新する',
        /_thumbContainer\(\) \{\s*\n\s*if \(this\.rankingTab && this\.rankingTab\.isActive\(\)\) return this\.rankingTab\.container\(\);/.test(um)
        && /_thumbUpdateOne\(id, onSettled\) \{\s*\n\s*this\.updateThumbnail\(false, null, new Set\(\[id\]\), onSettled\);/.test(um)
        && /if \(this\.rankingTab && this\.rankingTab\.isActive\(\)\) \{\s*\n\s*updateThumbnailsFromStorage\(this\.rankingTab\.thumbInfos\(\), \{\s*\n\s*force: !!force, onComplete, onlyIds, onSettled, container: this\.rankingTab\.container\(\),\s*\n/.test(updThumb)
        && updThumb.indexOf('this.rankingTab.isActive()') < updThumb.indexOf('this._thumbProgramInfos()')
        && updThumb.indexOf('this._isBackgroundTab()') < updThumb.indexOf('this.rankingTab.isActive()'),
        '⚠️ 裏タブ・差し替え中の守りの後で分かれること（開いた直後のランキングのサムネが1周期古いままだった・レビュー）')
    check('DM 🔴 kick.com の全件の取り直しも見えている器（ランキングを開いていればランキング）',
        /if \(rankingTab\.isActive\(\)\) \{\s*\n\s*updateThumbnailsFromStorage\(rankingTab\.thumbInfos\(\), \{ force: true, container: rankingTab\.container\(\) \}\)/.test(fnBodyOf(kp, 'function refreshAllThumbsNow()')))
    check('DM 🔴 裏タブで開いた時もランキングを取る（canFetch は裏タブを見ない・両ページ）',
        /canFetch: \(\) => appState\.sidebar\.isOpen && checkExtensionAlive\(\),/.test(mn) && /canFetch: \(\) => isActive && isOpen && extensionAlive\(\),/.test(kp))
    check('DM ニコ生ページは開いた時にランキングを再開する（後始末の後もページが生きていた時）・フォロー中の更新中の表示を消さない',
        /if \(!checkExtensionAlive\(\)\) return;\s*\n\s*if \(rankingTab\) rankingTab\.resume\(\);/.test(mn)
        && /setLoading: \(on\) => \{ if \(on \|\| !appState\.isLoading\(\)\) setReloadButtonLoading\(on\); \},/.test(mn)
        && /setLoading: \(on\) => \{ if \(on \|\| !isRefreshing\) setReloadButtonLoading\(on\) \},/.test(kp))
    const storageSrc = stripComments(readFileSync(new URL('../src/services/storage.js', import.meta.url), 'utf8'))
    check('DM 🔴 選んだタブと種類は、別のタブの設定の保存で上書きしない（UI の状態として保存から外す）',
        /const UI_STATE_KEYS = \[[^\]]*'sidebarMainTab'[^\]]*'rankingKind'[^\]]*\]/.test(storageSrc))
    const iSet = kp.indexOf('if (!sidebarInserted) rankingTab.setState({ main: options.sidebarMainTab, kind: options.rankingKind })')
    const iOpen = kp.indexOf('setOpen(sidebarInserted ? isOpen : shouldOpenSidebarAtStart(options), { save: false })')
    const iWire = kp.indexOf('wireControls(root)\n') >= 0 ? kp.indexOf('wireControls(root)\n') : kp.indexOf('wireControls(root)\r\n')
    const iAttach = kp.indexOf('rankingTab.attach()')
    check('DM 🔴 kick.com: 最初の差し込みでは開く前に保存したタブを当て、差し込むたびに配線し直す',
        iSet > 0 && iSet < iOpen && iWire > iOpen && iAttach > iWire, `${iSet} / ${iOpen} / ${iWire} / ${iAttach}`)
    check('DM kick.com: 開いた時・更新ボタン・間隔の変更・起動・後始末（無効化と連携を切った時）',
        /else refreshPrograms\(\)\s*\n\s*rankingTab\.refreshIfStale\(\)/.test(kp)
        && /reload\.addEventListener\('click', \(\) => \(rankingTab\.isActive\(\) \? rankingTab\.manualRefresh\(\) : manualRefresh\(\)\)\)/.test(kp)
        && /startTimer\(\)\s*\n\s*rankingTab\.restartTimer\(\)/.test(kp)
        && /startThumbLoop\(\)\s*\n\s*rankingTab\.restartTimer\(\)/.test(kp)
        && /function stopOnInvalidated\(\) \{\s*\n\s*rankingTab\.stop\(\)/.test(kp)
        && /refreshGen\+\+\s*\n\s*rankingTab\.stop\(\)/.test(kp))
    check('DM 🔴 kick.com のサムネのループも、ランキングを開いている間ランキングの器を更新する',
        /_thumbContainer: \(\) => \(rankingTab\.isActive\(\) \? rankingTab\.container\(\) : document\.getElementById\('liveProgramContainer'\)\)/.test(kp)
        && /updateThumbnailsFromStorage\(rankingTab\.thumbInfos\(\), \{\s*\n\s*onlyIds: new Set\(\[id\]\), onSettled, container: rankingTab\.container\(\),\s*\n/.test(kp))
    // 動くサムネはランキングの器でもホバーで動き、ランキングのカードのコマを片付けで捨てない
    {
        const { installMockDom } = await import('./mock-dom.mjs')
        const at = await import('../src/render/animatedThumbnail.js')
        const dom = installMockDom()
        try {
            const rc2 = document.createElement('div')
            rc2.id = 'rankingProgramContainer'
            dom.root.appendChild(rc2)
            at.setAnimatedThumbnailEnabled(true)
            check('DM 🔴 動くサムネのホバーはランキングの器にも付く（フォロー中の器だけだとランキングで動かない）',
                !!(rc2._listeners.mouseover && rc2._listeners.mouseover.length) && !!(dom.container._listeners.mouseover && dom.container._listeners.mouseover.length))
            at.setAnimatedThumbnailEnabled(false)
            check('DM 止めればランキングの器のホバーも外す', !(rc2._listeners.mouseover && rc2._listeners.mouseover.length))
            // 絵を隠した番組（センシティブ・ミュート）はホバーしても動かさない。保存したコマを読みに行くかで見る（2026-12-20 の2回目のレビュー）
            const calls = []
            const hadChrome = Object.prototype.hasOwnProperty.call(globalThis, 'chrome')
            const oldChrome = globalThis.chrome
            globalThis.chrome = { runtime: { id: 'x', sendMessage: async (m) => { calls.push(m && m.type); return { ok: true, record: null } } } }
            // 偽の DOM には document.contains が無い（再生の入口 tryStartAnim が使う）。偽 DOM の都合なのでここで足す
            const oldContains = document.contains
            document.contains = () => true
            try {
                at.setAnimatedThumbnailEnabled(true)
                const mkCard = (id, masked) => {
                    const c = document.createElement('div')
                    c.className = 'program_container'
                    c.id = id
                    if (masked) c.setAttribute('data-masked', masked)
                    const t = document.createElement('div')
                    t.className = 'program_thumbnail'
                    c.appendChild(t)
                    rc2.appendChild(c)
                    return t
                }
                const tMasked = mkCard('r111', 'muted')
                const tOpen = mkCard('r222', '')
                calls.length = 0
                rc2.fire('mouseover', { target: tMasked })
                await nap(5)
                const loadsMasked = calls.filter((t) => t === 'frames:load').length
                rc2.fire('mouseover', { target: tOpen })
                await nap(5)
                const loadsOpen = calls.filter((t) => t === 'frames:load').length - loadsMasked
                check('DM 🔴 絵を隠した番組（センシティブ・ミュート）はホバーしても動かさない（保存したコマを読みにも行かない）',
                    loadsMasked === 0 && loadsOpen === 1, `隠した ${loadsMasked}・隠していない ${loadsOpen}`)
            } finally {
                at.setAnimatedThumbnailEnabled(false)
                document.contains = oldContains
                if (hadChrome) globalThis.chrome = oldChrome
                else delete globalThis.chrome
            }
        } finally {
            at.teardownAnimatedThumbnails()
            dom.restore()
        }
        const atSrc = stripComments(readFileSync(new URL('../src/render/animatedThumbnail.js', import.meta.url), 'utf8'))
        const pruneBody = atSrc.slice(atSrc.indexOf('function pruneAbsentBuffers()'), atSrc.indexOf('function releaseBuffer('))
        const releaseBody = atSrc.slice(atSrc.indexOf('function releaseBuffer('), atSrc.indexOf('function flushPendingRevokes('))
        const { animatedThumbnailPersistCleanupIntervalMs } = await import('../src/config/constants.js')
        check('DM 🔴 絵を隠した番組のコマは片付けで手放す（data-masked のカードは「ある」に数えない）',
            /if \(card\.id && !card\.hasAttribute\('data-masked'\)\) presentIds\.add\(card\.id\)/.test(pruneBody))
        check('DM 🔴 保存したコマの掃除は定期にも（5分・開いた時だけだと上限を超えて増え続けた）・手放した番組は送り済みの記録も捨てる',
            /if \(Date\.now\(\) - lastCleanupAt >= PERSIST_CLEANUP_INTERVAL_MS\) \{\s*\n\s*lastCleanupAt = Date\.now\(\)\s*\n\s*cleanupFrames\(PERSIST_TTL_MS, PERSIST_MAX_ENTRIES\)/.test(pruneBody)
            && animatedThumbnailPersistCleanupIntervalMs === 300000 && /forgetSentFrames\(id\)/.test(releaseBody))
        check('DM 🔴 消えたカードのコマの片付けは両方の器を見る（フォロー中だけだと、ランキングのコマを20秒ごとに捨てる）',
            /const CONTAINER_IDS = \['liveProgramContainer', 'rankingProgramContainer'\]/.test(atSrc)
            && /for \(const container of containers\)/.test(pruneBody) && !/getElementById\('liveProgramContainer'\)/.test(atSrc))
    }
    check('DM 🔴 kick.com は SW から HTML を受け取り、同じ読み方（parseRankingHtml）で読む',
        /chrome\.runtime\.sendMessage\(\{ type: 'nico:ranking' \}\)/.test(kp) && /return parseRankingHtml\(res\.html\)/.test(kp)
        && /fetchRanking: \(\) => fetchRankingViaSw\(\),/.test(kp))
    const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ')
    check('DM 🔴 出し分けは CSS（ランキングの時はフォロー中の器・ニコ生｜Kick・案内を隠す／フォロー中の時はランキングを隠す）',
        /#sidebar_container\[data-main-tab="ranking"\] #liveProgramContainer,/.test(css) && /#sidebar_container\[data-main-tab="ranking"\] #serviceTabs,/.test(css)
        && /#sidebar_container:not\(\[data-main-tab="ranking"\]\) #rankingProgramContainer,/.test(css)
        && /\.sidebar_body\.show-settings #rankingProgramContainer,/.test(css))
    // 利用者「タブの間隔が狭い・ランキングは「公式ランキング」」（2026-12-20）。本物の Chrome で、狭い幅で言葉の途中で折れた（フォロ/ー中）・
    // 320px でタブが縦に積まれた（タブの箱を縮める形）のを見て、今の形にした。
    {
        const rule = (sel) => (cssRules(css).find((r) => r.sel === sel) || { body: '' }).body
        check('DM 見出しのタブの名前は「フォロー中」「公式ランキング」',
            /data-main-tab="ranking"[^>]*>公式ランキング<\/button>/.test(shellSrc))
        check('DM 🔴 見出しのタブは言葉の途中で折らない（nowrap）・間隔は 6＋14＋6px・狭い時はタブ単位で次の行へ',
            /white-space:\s*nowrap/.test(rule('.main_tab')) && /padding:\s*3px 6px/.test(rule('.main_tab'))
            && /column-gap:\s*14px/.test(rule('.main_tabs')) && /flex-wrap:\s*wrap/.test(rule('.main_tabs')))
        check('DM 🔴 入らない幅ではタブを1行のまま、右のアイコンを次の行の右端へ（タブの箱を縮めない）',
            shellSrc.includes('<div class="sidebar_header_item sidebar_header_icons">') && /margin-left:\s*auto/.test(rule('.sidebar_header_icons'))
            && shellSrc.includes('<div class="sidebar_header_item sidebar_header_tabs">') && !/flex:\s*1/.test(rule('.sidebar_header_tabs')))
        // 利用者「ランキングの数字はもっと大きく。特に1,2,3は」（2026-12-20）。前はどれも 11px。
        const px = (body) => Number((/font-size:\s*calc\((\d+(?:\.\d+)?)px \* var\(--nns-card-scale\)\)/.exec(body) || [])[1])
        const base = px(rule('.program_container .program_thumbnail .rank_badge'))
        const top3Rule = cssRules(css).find((r) => [1, 2, 3].every((n) => r.sel.includes(`.program_container[data-rank="${n}"] .program_thumbnail .rank_badge`)) && /font-size/.test(r.body))
        const top3 = top3Rule ? px(top3Rule.body) : NaN
        check('DM 順位の数字は 11px より大きく、1〜3位はさらに大きい（カードの倍率に合わせる）',
            base > 11 && top3 > base, `ほか ${base}px・1〜3位 ${top3}px`)
        // 2026-12-20 の2回目のレビュー
        check('DM 🔴 絵を隠した番組は動くサムネの重ねも出さない・ミュートはアイコンも隠す（開いたまま隠れた時にアイコンが残っていた）',
            /display:\s*none !important/.test(rule('.program_container[data-masked] .anim_thumb_overlay'))
            && /visibility:\s*hidden/.test(rule('.program_container[data-masked="muted"] .provider img')))
        check('DM どこにも当たらない見出しのリンクの規則は消した', !cssRules(css).some((r) => r.sel === '.sidebar_header_item a'))
    }
    {
        const swS = stripComments(readFileSync(new URL('../static/sw.js', import.meta.url), 'utf8'))
        check('DM 🔴 保存したコマが上限を超えたらランキングのコマから消す（古い順だけだと、更新の止まったフォロー中が先に消えた）・消した番組を返す',
            /survivors\.sort\(\(a, b\) => \(isRankingFrameId\(b\.id\) - isRankingFrameId\(a\.id\)\) \|\| \(a\.updatedAt - b\.updatedAt\)\)/.test(swS)
            && /function isRankingFrameId\(id\) \{\s*\n\s*return \/\^r\\d\+\$\/\.test\(String\(id\)\)/.test(swS)
            && /return \{ ok: true, deleted \}/.test(swS) && /deleted\.push\(String\(survivors\[i\]\.id\)\)/.test(swS) && /deleted\.push\(String\(cursor\.primaryKey\)\)/.test(swS))
        // 送り手（animFrameStore.js）: 掃除の後は消えた番組だけ送り直す・手放した番組は送り済みの記録を捨てる
        const afs = await import('../src/services/animFrameStore.js')
        const sent = []
        let cleanupRes = { ok: true, deleted: ['dm-a'] }
        const hadChrome = Object.prototype.hasOwnProperty.call(globalThis, 'chrome')
        const oldChrome = globalThis.chrome
        globalThis.chrome = { runtime: { id: 'x', sendMessage: async (m) => {
            sent.push(m)
            if (m.type === 'frames:save') return { ok: true, stored: m.record.order.length }
            if (m.type === 'frames:cleanup') return cleanupRes
            return { ok: true }
        } } }
        try {
            const rec = { frames: [{ blob: new Blob(['x'], { type: 'image/jpeg' }), sig: new Uint8Array([1, 2, 3]) }], lastSig: null, updatedAt: Date.now() }
            const payloadOf = (id) => {
                const m = sent.find((x) => x.type === 'frames:save' && x.id === id)
                return m ? Object.keys(m.record.payload).length : -1
            }
            await afs.saveFrames('dm-a', rec)
            await afs.saveFrames('dm-b', rec)
            await afs.cleanupFrames(1, 1)
            sent.length = 0
            await afs.saveFrames('dm-a', rec)
            await afs.saveFrames('dm-b', rec)
            check('DM 🔴 掃除の後は消えた番組だけ送り直す（定期の掃除のたびに全カードのコマを送り直さない）',
                payloadOf('dm-a') === 1 && payloadOf('dm-b') === 0, `消えた ${payloadOf('dm-a')}・残った ${payloadOf('dm-b')}`)
            afs.forgetSentFrames('dm-b')
            sent.length = 0
            await afs.saveFrames('dm-b', rec)
            check('DM 手放した番組は送り済みの記録も捨てる（次は全部送る）', payloadOf('dm-b') === 1, `${payloadOf('dm-b')}`)
            cleanupRes = { ok: true }
            await afs.cleanupFrames(1, 1)
            sent.length = 0
            await afs.saveFrames('dm-a', rec)
            check('DM 何が消えたか分からない掃除の後は全部送り直す', payloadOf('dm-a') === 1, `${payloadOf('dm-a')}`)
        } finally {
            if (hadChrome) globalThis.chrome = oldChrome
            else delete globalThis.chrome
        }
        check('DM 説明文: 自動移動はフォロー中から選ぶ（ランキングからは選ばない）・自動更新はランキングも',
            shellSrc.includes('フォロー中の番組の先頭へ自動で移動します（ランキングからは選びません）')
            && shellSrc.includes('ランキングを開いている時はランキングも。') && !shellSrc.includes('リストの先頭の番組へ自動で移動します'))
        check('DM 🔴 kick.com で消されたサイドバーのカードのサムネの blob を手放す（差し込み直す時・後始末）',
            /if \(document\.getElementById\(SIDEBAR_ROOT_ID\)\) return\s*\n\s*releaseCardBlobsIn\(sidebarRootEl\)/.test(fnBodyOf(kp, 'function insertSidebar()'))
            && /document\.documentElement\.appendChild\(root\)\s*\n\s*sidebarRootEl = root/.test(fnBodyOf(kp, 'function insertSidebar()'))
            && /releaseCardBlobsIn\(sidebarRootEl\)\s*\n\s*sidebarRootEl = null\s*\n\s*const root = document\.getElementById\(SIDEBAR_ROOT_ID\)\s*\n\s*if \(root\) root\.remove\(\)/.test(fnBodyOf(kp, 'function teardown()'))
            && /for \(const card of root\.querySelectorAll\('\.program_container'\)\) releaseThumbnailBlobs\(card\)/.test(kp))
    }
    check('DM ランキングの器はフォロー中の器と同じ並べ方・推定同接は出さない',
        /#liveProgramContainer,\s*#rankingProgramContainer \{/.test(css)
        && /#rankingProgramContainer \.program_container \.program_thumbnail \.viewer_overlay \{\s*display: none !important;/.test(css))
    const layoutSrc = readFileSync(new URL('../src/ui/layout.js', import.meta.url), 'utf8')
    check('DM カードの倍率と経過時間の書き直しはランキングの器にも',
        /for \(const id of \['liveProgramContainer', 'rankingProgramContainer'\]\)/.test(layoutSrc)
        && /for \(const id of \['liveProgramContainer', 'rankingProgramContainer'\]\)/.test(shellSrc))
}

/**
 * DJ: ニコ生ページと kick.com ページの違いを無くす（2026-12-02・利用者依頼「すべて直してください」）。
 *
 * 棚卸しの表は doc/09 項目DJ。違いの多くは「片方にだけ書いた」写し漏れだったので、
 * **判断を共通の関数に出して両ページから呼ぶ**形に寄せ、ここでは
 *   (1) 共通の関数の振る舞い（実際に呼んで確かめる）
 *   (2) 両ページがその関数を使っていること（自前の書き直しが無いこと）
 * を縛る。
 */
async function pageParityGroup() {
    console.log('=== DJ ニコ生ページと kick.com ページの違いを無くす ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const um = stripComments(rd('managers/UpdateManager.js'))
    const kpc = stripComments(rd('kickPage.js'))
    const mn = stripComments(rd('main.js'))
    const ctrl = stripComments(rd('ui/sidebarControl.js'))
    // トップレベルの関数の本体（次の列0の `}` まで）。
    const fnBody = (src, header) => {
        const i = src.indexOf(header)
        if (i < 0) return ''
        const m = /\r?\n\}\r?\n/.exec(src.slice(i))
        return m ? src.slice(i, i + m.index + m[0].length) : ''
    }

    // --- DJ-1: Kick 連携 OFF（権限なし）の周期は Kick を空にする。取得失敗は据え置く ---
    const { kickProgramsForCycle } = await import('../src/services/kickSource.js')
    const prev = [{ id: 'kick:a' }]
    const now1 = [{ id: 'kick:b' }]
    check('DJ-1 取れた周期はその結果', kickProgramsForCycle({ ok: true, programs: now1 }, prev) === now1)
    check('DJ-1 🔴 権限なし（連携OFF）の周期は空（前回の Kick を据え置かない）',
        Array.isArray(kickProgramsForCycle({ ok: false, reason: 'no-permission' }, prev))
        && kickProgramsForCycle({ ok: false, reason: 'no-permission' }, prev).length === 0,
        '据え置くと OFF にしても次の周期に Kick のカードが戻ってくる')
    check('DJ-1 取得に失敗した周期は前回を据え置く（点滅させない）',
        kickProgramsForCycle({ ok: false, reason: 'network' }, prev) === prev
        && kickProgramsForCycle(null, prev) === prev)
    check('DJ-1 前回が無ければ空', Array.isArray(kickProgramsForCycle({ ok: false }, undefined)) && kickProgramsForCycle({ ok: false }, undefined).length === 0)
    check('DJ-1 🔴 両ページが同じ関数で決める（自前の三項演算を書かない）',
        /kickProgramsForCycle\(kickResult, this\._kickPrograms\)/.test(um)
        && /kickProgramsForCycle\(kickRes, lastKickPrograms\)/.test(kpc)
        && !/kickRes\.ok \? kickRes\.programs/.test(kpc) && !/kickResult\.ok \? kickResult\.programs/.test(um))

    // --- DJ-2・3・7: ニコ生ページの他タブ同期 ---
    check('DJ-2 🔴 sidebarControl はモジュールの変数（onChanged から見える）',
        /^let sidebarControl = null;/m.test(mn) && /^ {4}sidebarControl = createSidebarControl\(/m.test(mn)
        && !/const sidebarControl = /.test(mn),
        'setup の中の const だと、他タブで置き方を変えた時に ReferenceError で同じ onChanged の残りも止まる')
    check('DJ-3 🔴 他タブの開閉を受けない（kick.com と同じ）', !/changes\.isOpenSidebar/.test(mn),
        '受けると、kick.com で閉じただけで開いて見えるニコ生タブの更新が止まる')
    const widthBranch = (mn.match(/if \(changes\.sidebarWidth\) \{[\s\S]*?\n {4}\}/) || [''])[0]
    check('DJ-7 🔴 他タブで変えた幅をこのタブの画面にも当てる',
        /sidebarControl\.applyWidthFromOtherTab\(changes\.sidebarWidth\.newValue\)/.test(widthBranch),
        widthBranch.replace(/\s+/g, ' ').slice(0, 160) || '見つからない')
    const fromOther = fnBody(ctrl.replace(/^ {4}/gm, ''), 'function applyWidthFromOtherTab(px)')
    const lineDragSrc = stripComments(rd('ui/lineDrag.js'))
    check('DJ-7 （空振り防止）applyWidthFromOtherTab を取り出せている', fromOther.length > 100, `${fromOther.length} 文字`)
    check('DJ-7 掴んでいる最中は当てない・上下限に収める',
        /if \(lineDrag && lineDrag\.isDragging\(\)\) return/.test(fromOther) && /state\.sidebarWidth\.value = displayWidth\(\)/.test(fromOther))

    // --- DJ-8: 境目のドラッグは両ページとも pointer capture・同じ上下限 ---
    const { clampSidebarWidth, maxSidebarWidth, PAGE_MIN_WIDTH } = await import('../src/ui/sidebarWidth.js')
    const { sidebarMinWidth } = await import('../src/config/constants.js')
    check('DJ-8 下限は sidebarMinWidth', clampSidebarWidth(10, 1600, 20) === sidebarMinWidth)
    check('DJ-8 上限はページ本体に最低幅を残す', clampSidebarWidth(5000, 1600, 20) === 1600 - 20 - PAGE_MIN_WIDTH
        && maxSidebarWidth(1600, 20) === 1600 - 20 - PAGE_MIN_WIDTH, String(clampSidebarWidth(5000, 1600, 20)))
    check('DJ-8 狭い画面でも下限を割らない', clampSidebarWidth(500, 300, 20) === sidebarMinWidth)
    check('DJ-8 数でない値は下限', clampSidebarWidth(NaN, 1600, 20) === sidebarMinWidth)
    check('DJ-8 🔴 ドラッグの掴み方は共通の部品1つ（ui/lineDrag.js）で、両ページがそれを使う（写しを持たない）',
        /attachLineDrag\(elems\.sidebar_line, \{/.test(ctrl) && /attachLineDrag\(line, \{/.test(kpc)
        && !/setPointerCapture|lostpointercapture|mousemove|mouseup/.test(ctrl) && !/setPointerCapture|lostpointercapture/.test(kpc),
        '2026-12-02 のレビュー: 写しは片方だけ直る形でずれていく')
    // 2: 動かさずに離しただけでは保存しない（共通の部品を偽の要素で実際に動かす）
    {
        const { attachLineDrag } = await import('../src/ui/lineDrag.js')
        const savedDoc = globalThis.document
        const docListeners = {}
        globalThis.document = { documentElement: {
            addEventListener: (t, fn) => { docListeners[t] = fn }, removeEventListener: (t) => { delete docListeners[t] } } }
        try {
            const lineListeners = {}
            const line = { setPointerCapture() {}, addEventListener: (t, fn) => { lineListeners[t] = fn }, removeEventListener: (t) => { delete lineListeners[t] } }
            const ends = []
            attachLineDrag(line, { canStart: () => true, onStart() {}, onMove() {}, onEnd: (moved) => ends.push(moved) })
            const down = (x) => lineListeners.pointerdown({ button: 0, clientX: x, pointerId: 1, target: { id: 'sidebar_line' }, preventDefault() {}, stopPropagation() {} })
            down(100); docListeners.pointerup()
            down(100); lineListeners.pointermove({ clientX: 140 }); docListeners.pointerup()
            down(100); lineListeners.pointermove({ clientX: 140 }); lineListeners.pointermove({ clientX: 100 }); lineListeners.lostpointercapture()
            check('DJ-8 🔴 掴んで動かさずに離した時は「動いていない」と伝える（保存させない）', ends[0] === false, JSON.stringify(ends))
            check('DJ-8 動かして離した時は「動いた」と伝える', ends[1] === true, JSON.stringify(ends))
            check('DJ-8 行って戻った時も「動いた」と伝える（残すかどうかは離した時の判断・draggedWidthToKeep が決める）', ends[2] === true, JSON.stringify(ends))
        } finally {
            globalThis.document = savedDoc
        }
    }
    // --- 離した時に設定の幅として残す値（両ページ共通の1関数・4回目のレビュー） ---
    const { draggedWidthToKeep } = await import('../src/ui/sidebarWidth.js')
    const keepCases = [
        [{ startWidth: 440, endWidth: 440, rawEnd: 440, preferred: 800, maxWidth: 440 }, null, '動いていない'],
        [{ startWidth: 440, endWidth: 440, rawEnd: 440, preferred: 800, maxWidth: 440 }, null, '行って戻った'],
        [{ startWidth: 440, endWidth: 440, rawEnd: 490, preferred: 800, maxWidth: 440 }, null, '上限に押し当てただけ（設定のほうが広い）'],
        [{ startWidth: 400, endWidth: 440, rawEnd: 480, preferred: 800, maxWidth: 440 }, null, '上限まで広げて押し当てた（設定のほうが広い）'],
        [{ startWidth: 300, endWidth: 440, rawEnd: 480, preferred: 300, maxWidth: 440 }, 440, '狭い設定から上限まで広げた'],
        [{ startWidth: 440, endWidth: 400, rawEnd: 400, preferred: 800, maxWidth: 440 }, 400, '狭めた'],
    ]
    const keepBad = keepCases.filter(([p, want]) => draggedWidthToKeep(p) !== want)
    check('DJ-8 🔴 離した時に残す幅: 動いていない・戻した・上限に押し当てただけなら設定を変えない／狭めた・広げた分は残す',
        keepBad.length === 0, keepBad.map(([p, w, name]) => `${name}: ${draggedWidthToKeep(p)}（期待 ${w}）`).join(' / ') || '一致')
    check('DJ-8 🔴 両ページとも、離した時に共通の1関数で決めてから保存する（掴んでいる間に設定の幅を書き換えない）',
        /draggedWidthToKeep\(\{ startWidth, endWidth: lastWidth, rawEnd: lastRaw,/.test(ctrl) && /draggedWidthToKeep\(\{ startWidth, endWidth, rawEnd: lastRaw,/.test(kpc)
        && !/preferredWidth = /.test(fnBody(ctrl.replace(/^ {4}/gm, ''), 'function enableSidebarLine()').split('onEnd:')[0])
        && !/applyWidth\(/.test(fnBody(kpc, 'function enableSidebarLineDrag(root)')),
        'クリックの手ぶれだけで狭い窓の表示幅が設定として残った（4回目のレビュー）')
    check('DJ-8 🔴 kick.com は掴んでいる間の表示を dragWidth で持つ（他タブから届いた幅で表示が飛ばない）',
        /if \(dragWidth !== null\) return dragWidth/.test(fnBody(kpc, 'function currentWidth()'))
        && /dragWidth = clampSidebarWidth\(lastRaw, window\.innerWidth, kickContentGap\)/.test(kpc) && /dragWidth = null/.test(kpc))
    // ニコ生ページの境目を実際に掴んで動かす（偽の要素・本物の sidebarControl と共通の部品）。症状そのものを再現して縛る
    {
        const { createSidebarControl } = await import('../src/ui/sidebarControl.js')
        const saved = { window: globalThis.window, document: globalThis.document, raf: globalThis.requestAnimationFrame, arrow: globalThis.sidebar_arrow, chrome: globalThis.chrome }
        const el = () => ({ style: {}, offsetWidth: 0, classList: { add() {}, remove() {}, contains: () => false }, addEventListener() {}, removeEventListener() {} })
        const lineL = {}
        const docL = {}
        const line = { style: {}, classList: { add() {}, remove() {} }, setPointerCapture() {},
            addEventListener: (t, fn) => { lineL[t] = fn }, removeEventListener: (t) => { delete lineL[t] } }
        const elems = { root: el(), sidebar: el(), sidebar_container: el(), sidebar_line: line }
        const win = { innerWidth: 1600 }
        const savedWidths = []
        globalThis.window = win
        globalThis.document = {
            documentElement: { style: { setProperty() {} }, classList: { contains: () => false },
                addEventListener: (t, fn) => { docL[t] = fn }, removeEventListener: (t) => { delete docL[t] } },
            defaultView: { getComputedStyle: (e) => ({ width: e.style.width }) },
        }
        globalThis.requestAnimationFrame = () => 0
        globalThis.sidebar_arrow = el()
        globalThis.chrome = { storage: { local: { set: (o) => { if ('sidebarWidth' in o) savedWidths.push(o.sidebarWidth) } } } }
        try {
            const state = { sidebarWidth: { value: 800 }, isOpenSidebar: { value: true } }
            const ctl = createSidebarControl(elems, state)
            ctl.enableSidebarLine()
            const shown = () => parseInt(elems.sidebar.style.width, 10)
            const drag = (moves) => {
                lineL.pointerdown({ button: 0, clientX: 500, pointerId: 1, target: { id: 'sidebar_line' }, preventDefault() {}, stopPropagation() {} })
                for (const x of moves) lineL.pointermove({ clientX: 500 + x })
                docL.pointerup()
            }
            const wideAgain = () => { win.innerWidth = 1600; ctl.refitWidth(); return shown() }
            // ① 狭い窓でクリックの手ぶれ（横に動かない pointermove）→ 広げても設定の幅（800）に戻る
            win.innerWidth = 700; ctl.closeSidebar(); ctl.openSidebar()
            const narrowShown = shown()
            drag([0, 0])
            const afterJitter = wideAgain()
            // ② 狭い窓で上限に押し当てる（広げようとしただけ）→ 設定を縮めない・保存しない
            win.innerWidth = 700; ctl.refitWidth()
            drag([30, 60])
            const afterPinned = wideAgain()
            // ③ 掴んでいる最中に他タブから 900 が届く → 表示は飛ばない・離したら 900 に揃う
            win.innerWidth = 1600; ctl.refitWidth()
            lineL.pointerdown({ button: 0, clientX: 500, pointerId: 1, target: { id: 'sidebar_line' }, preventDefault() {}, stopPropagation() {} })
            ctl.applyWidthFromOtherTab(900)
            const duringDrag = shown()
            docL.pointerup()
            const afterOther = shown()
            // ④ 本当に狭めた → 残して保存する
            drag([-100])
            const afterNarrowed = wideAgain()
            check('DJ-8 （空振り防止）狭い窓では収めて表示している', narrowShown === 700 - 260, String(narrowShown))
            check('DJ-8 🔴 狭い窓で境目をクリックしただけ（手ぶれ）なら、広げた時に設定の幅へ戻る', afterJitter === 800, String(afterJitter))
            check('DJ-8 🔴 狭い窓で上限に押し当てただけなら、設定の幅を縮めない', afterPinned === 800, String(afterPinned))
            check('DJ-8 🔴 掴んでいる最中は他タブの幅で表示が飛ばず、離したらそちらに揃う', duringDrag === 800 && afterOther === 900, `掴んでいる間 ${duringDrag} / 離した後 ${afterOther}`)
            check('DJ-8 本当に狭めた分は残す', afterNarrowed === 800, `${afterNarrowed}（他タブの 900 から -100）`)
            check('DJ-8 🔴 保存したのは本当に動かした1回だけ', JSON.stringify(savedWidths) === '[800]', JSON.stringify(savedWidths))
        } finally {
            globalThis.window = saved.window
            globalThis.document = saved.document
            globalThis.requestAnimationFrame = saved.raf
            globalThis.sidebar_arrow = saved.arrow
            globalThis.chrome = saved.chrome
        }
    }
    const mnState = stripComments(rd('main.js'))
    check('DJ-8 🔴 ニコ生ページの表示している幅は1つ（列数の計算と画面が同じ幅を見る）',
        /get value\(\) \{ return appState\.sidebar\.width; \}/.test(mnState) && /set value\(v\) \{ appState\.sidebar\.width = v; \}/.test(mnState)
        && /if \(!sidebarControl\) appState\.sidebar\.width = width;/.test(mnState),
        '別々だと、狭い窓で画面は収めた幅・列数は収める前の幅になり、列数が行ったり来たりした（3回目のレビュー）')
    check('DJ-8 🔴 共通の部品は pointer capture で掴み、終わりを3経路で受けて1回で畳む',
        /setPointerCapture\(e\.pointerId\)/.test(lineDragSrc) && /line\.addEventListener\('lostpointercapture', end\)/.test(lineDragSrc)
        && /addEventListener\('pointerup', end\)/.test(lineDragSrc) && /addEventListener\('pointercancel', end\)/.test(lineDragSrc)
        && /if \(!dragging\) return/.test(lineDragSrc) && !/mousemove|mouseup/.test(lineDragSrc))
    check('DJ-8 🔴 ニコ生ページは開く時（読み込み時を含む）に保存された幅を今の画面に収める',
        /function openSidebar\(\) \{[\s\S]{0,500}?state\.sidebarWidth\.value = displayWidth\(\)[\s\S]{0,40}?applySidebarWidth\(state\.sidebarWidth\.value\)/.test(ctrl),
        '広い窓の kick.com で保存した幅が来ると、ページ本体の幅が負になる')
    check('DJ-8 🔴 capture が取れない時は動きをページ全体で受ける（5px の線の上だけで追わない）',
        /try \{ line\.setPointerCapture\(e\.pointerId\) \} catch \(err\) \{ moveTarget = document\.documentElement \}/.test(lineDragSrc)
        && /moveTarget\.addEventListener\('pointermove', move\)/.test(lineDragSrc)
        && /moveTarget\.removeEventListener\('pointermove', move\)/.test(lineDragSrc)
        && !/line\.addEventListener\('pointermove'/.test(lineDragSrc))
    check('DJ-8 ニコ生ページの余白は constants の1つ（ローカルに数字を持たない）',
        /import \{ nicoContentGap \} from '\.\.\/config\/constants\.js'/.test(ctrl) && !/NICO_CONTENT_GAP|- 20\b/.test(ctrl))
    check('DJ-8 🔴 両ページの幅は同じ上下限（clampSidebarWidth）',
        /clampSidebarWidth\(lastRaw, window\.innerWidth, nicoContentGap\)/.test(ctrl)
        && /clampSidebarWidth\(Number\(options\.sidebarWidth\) \|\| defaultOptions\.sidebarWidth, window\.innerWidth, kickContentGap\)/.test(fnBody(kpc, 'function currentWidth()')))
    // 🔴 設定の幅を、画面に合わせて縮めた値で上書きしないこと（2026-12-02・利用者報告「ニコ生側で設定より狭く開く。リロードで直る」）
    check('DJ-8 🔴 kick.com は設定の幅を縮めずに覚える（上下限は表示する時だけ）',
        !/clampSidebarWidth/.test(fnBody(kpc, 'function applyWidth(width)')) && /options\.sidebarWidth = Number\(width\) \|\| defaultOptions\.sidebarWidth/.test(fnBody(kpc, 'function applyWidth(width)')))
    check('DJ-8 kick.com は表示する幅が変わったら列数も合わせ直す（定期の突き合わせ）',
        /if \(shownWidth !== lastShownWidth\) \{[\s\S]{0,160}?setProgramContainerWidth\(null, shownWidth\)/.test(fnBody(kpc, 'function startReconciler()')))
    // ニコ生ページは実際に動かす: 画面が狭い時に開き、広くしてから開き直す（利用者の症状そのもの）
    {
        const { createSidebarControl } = await import('../src/ui/sidebarControl.js')
        const saved = { window: globalThis.window, document: globalThis.document, raf: globalThis.requestAnimationFrame, arrow: globalThis.sidebar_arrow }
        const el = () => ({ style: {}, offsetWidth: 0, classList: { add() {}, remove() {}, contains: () => false }, addEventListener() {}, removeEventListener() {} })
        const elems = { root: el(), sidebar: el(), sidebar_container: el(), sidebar_line: el() }
        const win = { innerWidth: 1600 }
        globalThis.window = win
        globalThis.document = { documentElement: { style: { setProperty() {} }, classList: { contains: () => false } } }
        globalThis.requestAnimationFrame = () => 0
        globalThis.sidebar_arrow = el()
        try {
            const state = { sidebarWidth: { value: 500 }, isOpenSidebar: { value: true } }
            const ctl = createSidebarControl(elems, state)
            const shown = () => parseInt(elems.sidebar.style.width, 10)
            win.innerWidth = 1600; ctl.openSidebar()
            const normal = shown()
            win.innerWidth = 600; ctl.closeSidebar(); ctl.openSidebar()   // 画面が一時的に狭い時に開く
            const narrow = shown()
            win.innerWidth = 1600; ctl.closeSidebar(); ctl.openSidebar()  // 広くなってから開き直す
            const reopened = shown()
            win.innerWidth = 600; ctl.closeSidebar(); ctl.openSidebar()
            win.innerWidth = 1600; ctl.refitWidth()                       // 開いたまま広くなる（resize）
            const refit = shown()
            win.innerWidth = 600; ctl.applyWidthFromOtherTab(700)         // 狭い時に他タブから 700 が届く
            win.innerWidth = 1600; ctl.refitWidth()
            const fromOther = shown()
            check('DJ-8 （空振り防止）普段は設定の幅で開く', normal === 500, String(normal))
            check('DJ-8 （空振り防止）狭い画面では収めて開く', narrow === 600 - 260, String(narrow))
            check('DJ-8 🔴 狭い画面で開いた後でも、広い画面で開き直せば設定の幅に戻る（リロード不要）', reopened === 500, String(reopened),)
            check('DJ-8 🔴 開いたまま画面が広くなったら設定の幅へ戻る', refit === 500, String(refit))
            check('DJ-8 🔴 他タブから届いた幅も、狭い画面で縮めた値で覚えない', fromOther === 700, String(fromOther))
        } finally {
            globalThis.window = saved.window
            globalThis.document = saved.document
            globalThis.requestAnimationFrame = saved.raf
            globalThis.sidebar_arrow = saved.arrow
        }
    }
    const mnSrc = stripComments(rd('main.js'))
    check('DJ-8 ニコ生ページは画面の大きさが変わったら幅を収め直す（resize）',
        /const onResizeHandler = debounce\(\(\) => \{[\s\S]{0,120}?sidebarControl\.refitWidth\(\)/.test(mnSrc))

    // --- DJ-9・13・14: kick.com の描画 ---
    const inner = fnBody(kpc, 'async function refreshProgramsInner(')
    check('DJ （空振り防止）kick.com の描画を取り出せている', inner.length > 2000, `${inner.length} 文字`)
    const iOrder = inner.indexOf('orderByBeginAtDesc(combined)')
    // 2026-12-02 利用者決定: 取得に成功して0件なら、両ページともカードを消す（残すと終わった番組へ自動移動した）。
    // 動きはニコ生ページの描画の検査（「放送中0件」）が実際に動かして見る。ここは両ページに早抜けが無いことを縛る。
    check('DJ-9 🔴 放送中0件（取得成功）の周期はカードを消す（両ページとも早抜けで残さない）',
        !/combined\.length === 0/.test(inner) && !/combined\.length === 0/.test(um),
        '早抜けで残すと、フォロー中が全部終わった時に終わった番組が並び続け、自動移動がそこへ飛ぶ')
    const { orderByBeginAtDesc } = await import('../src/utils/programOrder.js')
    const T = '2026-12-02T10:00:00+09:00'
    const progs = [
        { id: 'lv100', onAirTime: { beginAt: T } },
        { id: 'kick:x', onAirTime: {} },
        { id: 'lv300', onAirTime: { beginAt: T } },
        { id: 'lv200', onAirTime: { beginAt: '2026-12-02T11:00:00+09:00' } },
    ]
    const ordered = orderByBeginAtDesc(progs).map((p) => p.id).join(',')
    check('DJ-13 🔴 新しい順・同時刻は lv 番号の降順・時刻不明は末尾', ordered === 'lv200,lv300,lv100,kick:x', ordered)
    check('DJ-13 元の配列は並べ替えない', progs.map((p) => p.id).join(',') === 'lv100,kick:x,lv300,lv200')
    // 時刻不明どうし・同時刻の Kick どうしも入力順に頼らず決まる（2026-12-02 のレビュー）
    const tieA = [{ id: 'lv5', onAirTime: {} }, { id: 'lv9', onAirTime: {} }]
    const tieK = [{ id: 'k100', onAirTime: { beginAt: T } }, { id: 'k200', onAirTime: { beginAt: T } }]
    const ord = (list) => orderByBeginAtDesc(list).map((p) => p.id).join(',')
    check('DJ-13 🔴 時刻不明どうしも lv 番号の降順（NaN で「同じ」にしない）',
        ord(tieA) === 'lv9,lv5' && ord(tieA.slice().reverse()) === 'lv9,lv5', `${ord(tieA)} / ${ord(tieA.slice().reverse())}`)
    check('DJ-13 🔴 同時刻の Kick どうしも入力順によらず同じ並び',
        ord(tieK) === ord(tieK.slice().reverse()), `${ord(tieK)} / ${ord(tieK.slice().reverse())}`)
    check('DJ-13 🔴 両ページが同じ関数で並べる（kick.com に自前の時刻比較を書かない）',
        /return orderByBeginAtDesc\(programs\)/.test(um) && iOrder >= 0
        && !/\.sort\(\(a, b\) => \{[\s\S]{0,200}?beginAt/.test(kpc))
    check('DJ-14 🔴 kick.com もカード1枚ずつ try で囲む（1件の失敗で周期の描画を止めない）',
        /ordered\.forEach\(\(data, apiIndex\) => \{[\s\S]*?try \{\s*const id = cardIdOf\(data\)[\s\S]*?\} catch \(e\) \{/.test(inner))

    // --- DJ-6: サムネの期限の決め方（両ページ共通） ---
    const ts = await import('../src/services/thumbSchedule.js')
    const { kickThumbnailInterval } = await import('../src/config/constants.js')
    const el = (id, svc) => ({ id, getAttribute: (k) => (k === 'data-service' ? svc : null) })
    check('DJ-6 Kick のカードは Kick の周期', ts.thumbCycleMsFor(el('k', 'kick'), 20000) === kickThumbnailInterval * 1000)
    check('DJ-6 ニコ生のカード・要素なしは基準の周期', ts.thumbCycleMsFor(el('1', null), 20000) === 20000 && ts.thumbCycleMsFor(null, 20000) === 20000)
    {
        const due = new Map([['gone', 5]])
        ts.syncThumbDueTable(due, [el('1', null), el('k', 'kick')], { now: 1000, deferNew: true, cycleMsFor: (e) => ts.thumbCycleMsFor(e, 20000) })
        check('DJ-6 読み込み直後・手動更新中は新しいカードを1周期先へ（同じ絵を2回取らない）',
            due.get('1') === 21000 && due.get('k') === 1000 + kickThumbnailInterval * 1000, JSON.stringify([...due]))
        check('DJ-6 消えたカードの期限は捨てる', !due.has('gone'))
        ts.syncThumbDueTable(due, [el('1', null), el('k', 'kick'), el('2', null)], { now: 2000, deferNew: false, cycleMsFor: () => 20000 })
        check('DJ-6 途中で増えたカードはすぐ・既にあるカードは動かさない', due.get('2') === 2000 && due.get('1') === 21000)
    }
    {
        const due = new Map([['a', 100], ['b', 50], ['c', 9999]])
        check('DJ-6 期限が来ているうち一番古いもの', ts.pickDueThumb(due, new Set(), 1000) === 'b')
        check('DJ-6 取得中は選ばない', ts.pickDueThumb(due, new Set(['b']), 1000) === 'a')
        check('DJ-6 期限が来ていなければ選ばない', ts.pickDueThumb(new Map([['c', 9999]]), new Set(), 1000) === null)
        check('DJ-6 🔴 取得中の期限は寝る時間に数えない（0ms 再起床の無限ループを作らない）',
            ts.thumbNextDelayMs(new Map([['a', 0], ['b', 5000]]), new Set(['a']), 1000, 20000) === 4000)
        check('DJ-6 期限切れはすぐ・空なら1周期・遠い期限でも1周期以内',
            ts.thumbNextDelayMs(new Map([['a', 0]]), new Set(), 1000, 20000) === 0
            && ts.thumbNextDelayMs(new Map(), new Set(), 1000, 20000) === 20000
            && ts.thumbNextDelayMs(new Map([['a', 999999]]), new Set(), 1000, 20000) === 20000)
    }
    const loopSrc = stripComments(rd('services/thumbLoop.js'))
    check('DJ-6 🔴 サムネのループ（共通の部品）は共通の関数で期限を決める',
        /syncThumbDueTable\(this\._thumbDueAt, container\.children/.test(loopSrc)
        && /pickDueThumb\(this\._thumbDueAt, this\._thumbInFlight, Date\.now\(\)\)/.test(loopSrc)
        && /thumbNextDelayMs\(this\._thumbDueAt, this\._thumbInFlight/.test(loopSrc)
        && /thumbCycleMsFor\(el, this\._currentThumbCycleMs\(\)\)/.test(loopSrc))
    check('DJ-6 🔴 ニコ生ページは共通のループを使う（自前のループを持たない）',
        /installThumbLoop\(UpdateManager\.prototype\)/.test(um) && /initThumbLoopState\(this\)/.test(um)
        && !/async _thumbTick\(\)/.test(um) && !/_syncThumbDueAt\(\) \{/.test(um))
    // 2026-12-02: kick.com のサムネのループは共通の部品（services/thumbLoop.js）を使う形にした。
    //    ループの性質（番組ごと・終わった時点＋周期・素通りは1周期空ける・2周期で前へ進む・止めたら待ちを終わらせる）は
    //    ニコ生ページの検査（R-1 など）が本物の UpdateManager で確かめている＝同じ1つのコードを確かめている。
    //    ここでは「kick.com がそれを使っていること」と「口が正しいこと」を縛る。
    check('DJ-6 🔴 kick.com も共通のループを使う（自前のループを持たない）',
        /initThumbLoopState\(thumbHost\)/.test(kpc) && /installThumbLoop\(thumbHost\)/.test(kpc)
        && !/pickDueThumb|syncThumbDueTable|\bthumbNextDelayMs\(|\bthumbDueAt\b|function thumbTick|async _thumbTick/.test(kpc),
        '以前は手で写したループを持ち、写しの側だけで不具合が出た（4回目のレビュー）')
    const hostSrc = (kpc.match(/const thumbHost = \{[\s\S]*?\n\}/) || [''])[0]
    check('DJ-6 （空振り防止）kick.com の口を取り出せている', hostSrc.length > 300, `${hostSrc.length} 文字`)
    check('DJ-6 🔴 kick.com の口: 開いているか・背景か・生きているか・手動更新中か・周期・器',
        /_isSidebarOpen: \(\) => isOpen,/.test(hostSrc) && /_isBackgroundTab: \(\) => !!document\.hidden,/.test(hostSrc)
        && /_thumbIsAlive: \(\) => extensionAlive\(\),/.test(hostSrc) && /_thumbIsManualUpdating: \(\) => manualRefreshing,/.test(hostSrc)
        && /_currentThumbCycleMs: \(\) => nicoThumbCycleMs\(\),/.test(hostSrc)
        // 2026-12-20: ランキングのタブを開いている間はランキングの器（doc/09 項目DM）
        && /_thumbContainer: \(\) => \(rankingTab\.isActive\(\) \? rankingTab\.container\(\) : document\.getElementById\('liveProgramContainer'\)\),/.test(hostSrc))
    check('DJ-6 🔴 kick.com の1枚の更新は onlyIds で絞り、Kick をデータに足す（素の URL へ戻さない）',
        /updateThumbnailsFromStorage\(withKickPrograms\(stored\), \{ onlyIds: new Set\(\[id\]\), onSettled \}\)/.test(hostSrc)
        && /return lastKickPrograms\.length \? stored\.concat\(lastKickPrograms\) : stored/.test(fnBody(kpc, 'function withKickPrograms(stored)'))
        && (kpc.match(/stored\.concat\(lastKickPrograms\)/g) || []).length === 1,
        'Kick を足す決まりは withKickPrograms の1つ（以前は4か所に写してあった・レビュー）')
    check('DJ-6 🔴 kick.com はニコ生のカードだけ追撃する（追撃は共通のループが更新の前に待つ）',
        /if \(!card \|\| card\.getAttribute\('data-service'\) === 'kick'\) return/.test(hostSrc) && /await nicoThumbChaser\.chaseOne\(id, stored\)/.test(hostSrc))
    check('DJ-6 kick.com は1枚につき保存データを1回だけ読む（追撃しない時は、追撃の前に読んだものを共通のループ経由で更新へ渡す）',
        /if \(!nicoThumbChaser\.needed\(id, stored\)\) return stored/.test(hostSrc)
        && /await nicoThumbChaser\.chaseOne\(id, stored\)\s*\n\s*return undefined/.test(hostSrc)
        && /const stored = prepared \|\| getProgramInfos\(\) \|\| \[\]/.test(hostSrc) && !/storedForThumb/.test(kpc),
        '🔴 追撃した時は渡さない（時間がかかる間に保存データが新しくなる。古い読み込みで更新するとライブサムネが静止画へ戻った）')
    const loopOne = loopSrc.slice(loopSrc.indexOf('_updateOneThumbnailAndWait(id) {'))
    // ⚠️ `if (done) return;` は finish の中にもある。追撃の行より後ろのものを探すこと（最初の1つは finish の中）
    const iGuard = loopOne.indexOf('guard = setTimeout(finish')
    const iChase = loopOne.indexOf('await this._fetchLiveThumbIfPendingYoung(id)')
    const iDone = iChase >= 0 ? loopOne.indexOf('if (done) return;', iChase) : -1
    const iUpdate = loopOne.indexOf('this._thumbUpdateOne(id, finish, prepared)')
    check('DJ-6 🔴 共通のループは、追撃も見張り（2周期）の中で待ち、追撃の後・見張りが切れていなければ1枚を更新する',
        iGuard >= 0 && iGuard < iChase && iChase < iDone && iDone < iUpdate
        && /\}\)\(\)\.catch\(\(\) => finish\(\)\)/.test(loopOne),
        '追撃を見張りの外で待つと、返らない時にそのカードが「取得中」のまま止まる（まとめる時に一度抜けた・レビュー）')
    check('DJ-6 共通のループは、ページごとに違う所を口からだけ読む（ページの名前を持たない）',
        !/checkExtensionAlive|isPerformingManualUpdate|manualRefreshing|getElementById|updateThumbnail\(|updateThumbnailsFromStorage/.test(loopSrc),
        'getElementById も使わない（カードは器の中から _thumbCardIn で探す。ページ全体だと kick.com で器の外の同じ id を拾う）')
    // kick.com と同じ形の持ち主（矢印関数の口を持つただのオブジェクト）で、共通のループを実際に動かす。
    // 確かめること: 1回に1件ずつ・Kick のカードは周期が違う・手動更新の時は期限を送って二重に取らない・
    //   画像や追撃が固まっても2周期で先へ進む・止めた後は取りに行かない・止めたら固まった待ちを終わらせる
    {
        const { initThumbLoopState, installThumbLoop } = await import('../src/services/thumbLoop.js')
        const nap = (ms) => new Promise((r) => setTimeout(r, ms))
        const savedDoc = globalThis.document
        const mkCard = (id, svc) => ({ id, getAttribute: (k) => (k === 'data-service' ? svc : null) })
        const container = { children: [mkCard('701', null), mkCard('702', null), mkCard('k9', 'kick')], contains: () => true }
        globalThis.document = { hidden: false,
            getElementById: (id) => (id === 'liveProgramContainer' ? container : container.children.find((c) => c.id === id) || null) }
        const CYCLE = 150
        let open = true
        let manual = false
        const calls = []
        const chased = []
        let hangUpdate = false        // 1枚の更新が settle しない（画像が固まった）
        let hangChaseOnce = null      // この id の追撃を1回だけ返さない
        let hangStartedAt = -1        // 返さない追撃が始まった時の calls の長さ（ループは1件ずつなので、これより後の更新は見張りが切れた後）
        let releaseChase = null
        const host = {
            _isSidebarOpen: () => open,
            _isBackgroundTab: () => false,
            _currentThumbCycleMs: () => CYCLE,
            _thumbIsAlive: () => true,
            _thumbIsManualUpdating: () => manual,
            _thumbContainer: () => container,
            _fetchLiveThumbIfPendingYoung: async (id) => {
                chased.push(id)
                if (id === hangChaseOnce) { hangChaseOnce = null; hangStartedAt = calls.length; await new Promise((r) => { releaseChase = r }) }
            },
            _thumbUpdateOne: (id, onSettled) => { calls.push(id); if (!hangUpdate) onSettled() },
        }
        initThumbLoopState(host)
        installThumbLoop(host)
        try {
            host.startThumbnailLoop()
            await nap(CYCLE * 2.5)
            const nicoCount = calls.filter((c) => c !== 'k9').length
            const kickCount = calls.filter((c) => c === 'k9').length
            check('DJ-6 （空振り防止）kick.com 形の持ち主でも共通のループが回る', nicoCount >= 2, JSON.stringify(calls))
            check('DJ-6 🔴 Kick のカードはニコ生より長い周期（60秒）で、この間は取らない', kickCount === 0, JSON.stringify(calls))
            check('DJ-6 追撃は更新の前に毎回呼ばれる（同じ番組が同じ回数）',
                chased.filter((c) => c === '701').length === calls.filter((c) => c === '701').length, `追撃 ${chased.join(',')} / 更新 ${calls.join(',')}`)

            // 閉じて期限を過ぎさせ、開いた時と同じ手順（張り直し→期限を送る）。送らなければ張り直しが 0ms でループを起こす
            open = false
            await nap(CYCLE * 3)
            calls.length = 0
            open = true
            manual = true
            host._refreshThumbSchedule()
            host._deferThumbsForManualUpdate()
            await nap(60)
            manual = false
            check('DJ-6 🔴 手動更新の時は期限を送り、開いた直後にループが取らない（全件の取り直しと二重にしない）', calls.length === 0, JSON.stringify(calls))

            // 画像が固まっても（settle しない）、2周期で見張りが切れて次の周期にまた取る
            hangUpdate = true
            calls.length = 0
            await nap(CYCLE * 5)
            hangUpdate = false
            const again701 = calls.filter((c) => c === '701').length
            check('DJ-6 🔴 画像が固まっても2周期で先へ進み、同じカードをまた取る（「取得中」のまま止まらない）', again701 >= 2, JSON.stringify(calls))

            // 追撃（詳細API）が返らなくても、2周期で先へ進む。前の kick.com は見張りの中で待っていた（まとめた時に一度抜けた）
            // ⚠️ 時間で区切らないこと。固定の5周期だと、前の検査の固まった画像の見張りが残って 702 の番が遅れた時に落ちた
            //    （変異検査の実行中に、関係ない壊し方21通りのうち8回落ちた）。「返らない追撃が始まった後に 702 がまた更新された」まで待つ。
            const waitUntil = async (cond, maxMs) => { const end = Date.now() + maxMs; while (!cond() && Date.now() < end) await nap(10) }
            calls.length = 0
            hangStartedAt = -1
            hangChaseOnce = '702'
            await waitUntil(() => hangStartedAt >= 0 && calls.slice(hangStartedAt).includes('702'), CYCLE * 20)
            const after702 = hangStartedAt >= 0 ? calls.slice(hangStartedAt).filter((c) => c === '702').length : 0
            check('DJ-6 🔴 追撃が返らなくても2周期で先へ進み、そのカードもまた更新される', after702 >= 1,
                `返さない追撃 ${hangStartedAt >= 0 ? '始まった' : '始まらない'} / 更新 ${JSON.stringify(calls)}`)
            // 見張りが切れた後に、返らなかった追撃が遅れて返っても、その古い回の更新はしない。
            // ループの普段の更新と区別するため、閉じてから返す（閉じている間、ループは更新しない。遅れて返った続きは開閉を見ない）。
            open = false
            await nap(CYCLE * 2)
            const before = calls.length
            if (releaseChase) releaseChase()
            await nap(20)
            check('DJ-6 見張りが切れた回の追撃が遅れて返っても、その回の更新はしない', calls.length === before, `${before} → ${calls.length}`)
            open = true

            // 止めた後は、追撃の続きで画像を取りに行かない
            calls.length = 0
            hangChaseOnce = '701'
            const waitingChase = host._updateOneThumbnailAndWait('701')
            await nap(10)
            host.destroyThumbnailLoop()
            if (releaseChase) releaseChase()
            await nap(10)
            await waitingChase
            check('DJ-6 🔴 止めた後は、追撃の続きで画像を取りに行かない（撤収・無効化の後）', !calls.includes('701'), JSON.stringify(calls))

            // 取得が返らない（固まった）1枚ぶんを待たせたまま止めると、その待ちが終わること
            // ⚠️ 「待ちの一覧が空になったか」で見ないこと。止める処理は一覧を空にするので、終わらせなくても空になる（変異検査で空振りした）。
            host.startThumbnailLoop()
            hangUpdate = true
            const waiting = host._updateOneThumbnailAndWait('702').then(() => 'done')
            await nap(20)
            host.destroyThumbnailLoop()
            const settled = await Promise.race([waiting, nap(80).then(() => 'still waiting')])
            check('DJ-6 🔴 止めたら待っている1枚ぶんを終わらせる（固まった取得を抱えたままにしない）', settled === 'done', settled)
            hangUpdate = false

            // 1枚の更新がその場で例外を投げても、見張りをすぐ終わらせる（2周期ぶんタイマーと記録を抱えない）
            const realUpdate = host._thumbUpdateOne
            host._thumbUpdateOne = () => { throw new Error('壊れたデータ（試験）') }
            host.startThumbnailLoop()
            const thrown = host._updateOneThumbnailAndWait('701').then(() => 'done')
            const thrownResult = await Promise.race([thrown, nap(40).then(() => 'still waiting')])
            check('DJ-6 1枚の更新が例外を投げても、見張りをその場で終わらせる', thrownResult === 'done' && host._pendingGuards.size === 0,
                `${thrownResult} / 残っている見張り ${host._pendingGuards.size}`)
            host._thumbUpdateOne = realUpdate
            host.destroyThumbnailLoop()

            // 同じ名前のメソッドを黙って上書きしない
            // 同じ名前があれば入れずに知らせる。例外は投げない（読み込みで投げるとサイドバーが丸ごと出なくなる・レビュー）
            const ownTick = function () {}
            const collide = { _thumbTick: ownTick }
            const savedErr = console.error
            let reported = 0
            console.error = () => { reported++ }
            let threw = false
            try { installThumbLoop(collide) } catch (e) { threw = true } finally { console.error = savedErr }
            check('DJ-6 共通のループは、持ち主に同じ名前があれば上書きせず知らせる（例外でページを止めない）',
                !threw && collide._thumbTick === ownTick && reported >= 1 && typeof collide._syncThumbDueAt === 'function',
                `例外 ${threw} / 残った ${collide._thumbTick === ownTick} / 知らせ ${reported}`)
            const { thumbLoopMethods } = await import('../src/services/thumbLoop.js')
            const { UpdateManager: UMcls } = await import('../src/managers/UpdateManager.js')
            check('DJ-6 🔴 本物の持ち主（ニコ生ページ）には全部のメソッドが入っている（名前がぶつかっていない）',
                Object.keys(thumbLoopMethods).every((k) => UMcls.prototype[k] === thumbLoopMethods[k]))
        } finally {
            host.destroyThumbnailLoop()
            globalThis.document = savedDoc
        }
    }
    const manualK = fnBody(kpc, 'async function manualRefresh()')
    check('DJ-6 🔴 kick.com の手動更新は、始める時に1回だけ期限を先へ送る（全件の取り直しと二重に取らない）',
        /manualRefreshing = true\s*\n\s*try \{\s*\n\s*thumbHost\._deferThumbsForManualUpdate\(\)/.test(manualK),
        '開いた直後に、ループと全件の取り直しの両方で全部のサムネを2回取っていた（3回目のレビュー）')
    check('DJ-6 🔴 手動更新の間ずっと期限を送り続けない（取得が遅いとその間サムネが止まる）',
        (manualK.match(/_deferThumbsForManualUpdate\(\)/g) || []).length === 1
        // ⚠️ 共通のループはオブジェクトの中のメソッドなので fnBody（列0 の閉じ括弧まで）では切れない。次のメソッドの頭で切る
        && !/_deferThumbsForManualUpdate|_thumbDueAt\.set/.test(loopSrc.slice(loopSrc.indexOf('_syncThumbDueAt() {'), loopSrc.indexOf('_refreshThumbSchedule() {'))),
        '4回目のレビュー')
    {
        const ts2 = await import('../src/services/thumbSchedule.js')
        const mk2 = (id) => ({ id, getAttribute: () => null })
        const due2 = new Map([['old', 5000]])
        ts2.syncThumbDueTable(due2, [mk2('old'), mk2('new')], { now: 1000, deferNew: true, cycleMsFor: () => 20000 })
        check('DJ-6 🔴 手動更新中の組み直しは新しいカードだけ先へ置き、前からあるカードの期限は動かさない（部品の動き）',
            due2.get('old') === 5000 && due2.get('new') === 21000, JSON.stringify([...due2]))
    }
    check('DJ-6 🔴 kick.com の手動更新は重ねない（後の分が先に終わって印を下ろし、全件を2回取っていた）',
        /if \(manualRefreshing\) return\s*\n\s*manualRefreshing = true/.test(manualK))
    check('DJ-10 🔴 kick.com の手動更新・全件の取り直しは、拡張が無効化された後は何もしない',
        /^\s*\{?\s*\n?\s*if \(!extensionAlive\(\)\) return/.test(manualK.slice(manualK.indexOf('{') + 1))
        && /if \(!extensionAlive\(\)\) return/.test(fnBody(kpc, 'function refreshAllThumbsNow()')))
    check('DJ-5 🔴 差し込み直した時に更新中なら、新しいボタンも更新中の見た目にする',
        /setupPermNotice\(\)\s*\n\s*if \(isRefreshing\) setReloadButtonLoading\(true\)/.test(fnBody(kpc, 'function insertSidebar()')))
    // --- ニコ生ページ: 開いた直後に同じサムネを2回取らない（本物の UpdateManager を、開く時と同じ手順で動かす・2026-12-02） ---
    {
        const { AppState } = await import('../src/core/AppState.js')
        const { LoadingManager } = await import('../src/managers/LoadingManager.js')
        const { UpdateManager } = await import('../src/managers/UpdateManager.js')
        const nap = (ms) => new Promise((r) => setTimeout(r, ms))
        const savedDoc = globalThis.document
        const savedChrome = globalThis.chrome
        // ループは拡張が生きている時だけ回る（checkExtensionAlive）。生きている形にする
        globalThis.chrome = { runtime: { id: 'test-extension-id' } }
        const mkCard = (id) => ({ id, getAttribute: () => null })
        const container = { children: [mkCard('901'), mkCard('902'), mkCard('903')], contains: () => true }
        globalThis.document = { hidden: false,
            getElementById: (id) => (id === 'liveProgramContainer' ? container : container.children.find((c) => c.id === id) || null) }
        const appState = new AppState()
        appState.sidebar.isOpen = true
        // サムネの周期を 200ms に縮めて動かす（updateThumbnailInterval は秒）
        const um = new UpdateManager(appState, new LoadingManager(appState, 60000), { updateProgramsInterval: 'off', updateThumbnailInterval: 0.2 }, {}, 'loading.gif')
        const calls = []
        um.updateThumbnail = (force, onComplete, onlyIds, onSettled) => {
            calls.push(force ? 'force' : [...(onlyIds || [])].join(','))
            if (onComplete) onComplete()
            if (onSettled) onSettled()
        }
        um._fetchLiveThumbIfPendingYoung = async () => {}
        um.updateSidebar = async () => null
        try {
            um.startThumbnailLoop()
            await nap(300)                    // 1周期が過ぎ、ループが各カードを取る
            const warm = calls.length
            appState.sidebar.isOpen = false
            await nap(700)                    // 閉じている間に期限が過ぎる（ループは素通り）
            calls.length = 0
            // 開いた時と同じ手順（main.js の handleSidebarOpenStateChange）
            appState.sidebar.isOpen = true
            um._refreshThumbSchedule()
            um._deferThumbsForManualUpdate()
            await nap(20)                     // 手動更新は rAF の後に始まる
            await um.performManualUpdate()
            await nap(60)
            const loopFetches = calls.filter((c) => c !== 'force')
            const forced = calls.filter((c) => c === 'force').length
            check('DJ （空振り防止）ニコ生ページのサムネのループが動いている', warm >= 3, String(warm))
            check('DJ 🔴 ニコ生ページ: 開いた直後に、ループと手動更新の両方で同じサムネを取らない（手動更新の1回だけ）',
                loopFetches.length === 0 && forced === 1, JSON.stringify(calls),)
        } finally {
            um.destroyThumbnailLoop()
            um.destroySidebarLoop()
            globalThis.document = savedDoc
            globalThis.chrome = savedChrome
        }
    }
    const mnOpen = stripComments(rd('main.js'))
    check('DJ 🔴 ニコ生ページは開いた時、張り直しの直後に期限を先へ送る（手動更新が始まる前にループが取らない）',
        /updateManager\._refreshThumbSchedule\(\);\s*\n\s*if \(updateManager\) updateManager\._deferThumbsForManualUpdate\(\);/.test(mnOpen))
    check('DJ 🔴 ニコ生ページの手動更新は、始める時に期限を先へ送る（更新ボタンの時も2回取らない）',
        /this\.isPerformingManualUpdate = true;\s*\n\s*let sessionId = null;\s*\n\s*try \{\s*\n\s*this\._deferThumbsForManualUpdate\(\);/.test(um),
        '⚠️ try の中で送る（外で例外が出ると手動更新中の印が残り、以後ずっと動かない・レビュー）')
    // --- 5回目のレビューの直しを実際に動かす ---
    // (a) 作った時にキャッシュよけ付きで読んだ絵は、TTL の間は取り直さない（ループでも手動更新の force でも）
    {
        const { installMockDom } = await import('./mock-dom.mjs')
        const sbR = await import('../src/render/sidebar.js')
        const { thumbnailTtlMs } = await import('../src/config/constants.js')
        const dom = installMockDom()
        const RealImage = globalThis.Image
        let created = 0
        globalThis.Image = class {
            constructor() { this.onload = null; this.onerror = null; this.crossOrigin = null; this._src = '' }
            get src() { return this._src }
            set src(v) { this._src = String(v); created++ }
        }
        try {
            const container = dom.getById('liveProgramContainer')
            const shot = 'https://dlive.nicovideo.jp/live/9/screenshot/9.jpg'
            const nico = sbR.makeProgramElement({ id: 'lv9', title: 't', providerType: 'user',
                contentOwner: { id: 'u9', name: 'n', icon: 'https://icon/9.png' },
                liveScreenshotThumbnailUrls: { middle: shot }, thumbnailUrl: shot,
                isMemberOnly: false, onAirTime: { beginAt: new Date().toISOString() } }, 'l.gif')
            const kick = sbR.makeProgramElement({ id: 'k5', service: 'kick', title: 'k', watchUrl: 'https://kick.com/x', providerType: 'user',
                contentOwner: { id: 'x', name: 'x', icon: '' }, thumbnailUrl: 'https://web.kick.com/api/v1/channels/5/thumbnail.jpeg?height=720',
                isMemberOnly: false, onAirTime: { beginAt: new Date().toISOString() } }, 'l.gif')
            container.appendChild(nico)
            container.appendChild(kick)
            const nicoImg = nico.querySelector('.program_thumbnail_img')
            const kickImg = kick.querySelector('.program_thumbnail_img')
            check('DJ-6 （空振り防止）ニコ生の新しいカードは作った時にキャッシュよけ付きで読む', /cache=/.test(nicoImg.src), nicoImg.src)
            check('DJ-6 作った時に新しく読んだ印（鍵は更新と同じ形）', nicoImg.dataset.key === 'u|' + shot && Number(nicoImg.dataset.freshAt) > 0,
                `${nicoImg.dataset.key} / ${nicoImg.dataset.freshAt}`)
            check('DJ-6 Kick は作る時にキャッシュよけを付けないので印を付けない（直後に新しく取る）', !kickImg.dataset.freshAt, String(kickImg.dataset.freshAt))
            const infos = [{ id: 'lv9', providerType: 'user', liveScreenshotThumbnailUrls: { middle: shot }, thumbnailUrl: shot }]
            // ⚠️ 読み込み完了（onSettled）を期限なしで待たないこと。この偽の Image は読み込みを終えないので、取り直す形に壊すと
            //    検査ごと止まって結果が出なかった（変異検査で「素通り」に見えた）。止まったら 'timeout' で不合格にする。
            const runUpdate = (opts) => Promise.race([
                new Promise((resolve) => sbR.updateThumbnailsFromStorage(infos, { ...opts, onlyIds: new Set(['9']), onSettled: () => resolve('settled') })),
                new Promise((resolve) => setTimeout(() => resolve('timeout'), 300)),
            ])
            created = 0
            const r1 = await runUpdate({ force: true })
            check('DJ-6 🔴 作ったばかりのカードは、手動更新の force でも取り直さない（開くたびに全カード2回を止める）', created === 0 && r1 === 'settled', `${created} 本 / ${r1}`)
            const r2 = await runUpdate({})
            check('DJ-6 🔴 作ったばかりのカードは、ループの更新でも取り直さない', created === 0 && r2 === 'settled', `${created} 本 / ${r2}`)
            nicoImg.dataset.freshAt = String(Date.now() - thumbnailTtlMs - 1)
            const p = runUpdate({ force: true })
            await new Promise((r) => setTimeout(r, 30))
            check('DJ-6 TTL を過ぎたら取り直す（取りこぼさない）', created >= 1, `${created} 本`)
            void p
            nicoImg.dataset.freshAt = String(Date.now())
            created = 0
            const infos2 = [{ id: 'lv9', providerType: 'user', liveScreenshotThumbnailUrls: { middle: shot + '?v=2' }, thumbnailUrl: shot }]
            sbR.updateThumbnailsFromStorage(infos2, { force: true, onlyIds: new Set(['9']) })
            await new Promise((r) => setTimeout(r, 30))
            check('DJ-6 新しいURLが来たら（鍵が違えば）作ったばかりでも取る', created >= 1, `${created} 本`)
        } finally {
            globalThis.Image = RealImage
            dom.restore()
        }
    }
    // (b) 共通のループの「初回の一斉配布」は印で持つ（全部消えて表が空になっても、次の新着を1周期遅らせない）
    {
        const { initThumbLoopState, installThumbLoop } = await import('../src/services/thumbLoop.js')
        const savedDoc = globalThis.document
        const mk = (id) => ({ id, getAttribute: () => null })
        const container = { children: [mk('1'), mk('2')], contains: () => true }
        globalThis.document = { hidden: false, getElementById: (id) => (id === 'liveProgramContainer' ? container : null) }
        const host = { _isSidebarOpen: () => true, _isBackgroundTab: () => false, _currentThumbCycleMs: () => 10000,
            _thumbIsAlive: () => true, _thumbIsManualUpdating: () => false, _thumbContainer: () => container,
            _fetchLiveThumbIfPendingYoung: async () => undefined, _thumbUpdateOne: (id, done) => done() }
        initThumbLoopState(host)
        installThumbLoop(host)
        try {
            host.startThumbnailLoop()
            const t0 = Date.now()
            const firstDeferred = [...host._thumbDueAt.values()].every((t) => t >= t0 + 9000)
            container.children = []          // 放送中0件でカードを全部消した
            host._syncThumbDueAt()
            container.children = [mk('3')]    // 新しい番組が始まった
            host._syncThumbDueAt()
            const due3 = host._thumbDueAt.get('3')
            check('DJ-6 （空振り防止）読み込み直後の配布は1周期先', firstDeferred)
            check('DJ-6 🔴 全部消えた後に始まった番組は、すぐ取る（初回と取り違えて1周期遅らせない）', due3 !== undefined && due3 <= Date.now(), `${due3 - Date.now()} ms 先`)
        } finally {
            host.destroyThumbnailLoop()
            globalThis.document = savedDoc
        }
    }
    // (c) ページに同じ id の要素があっても、器の中のカードを使う（取り違えて0msで回り続けない）
    {
        const { initThumbLoopState, installThumbLoop } = await import('../src/services/thumbLoop.js')
        const savedDoc = globalThis.document
        const nap = (ms) => new Promise((r) => setTimeout(r, ms))
        const card = { id: '77', getAttribute: () => null }
        const container = { children: [card], contains: (el) => el === card }
        const foreign = { id: '77', getAttribute: () => null }
        globalThis.document = { hidden: false, getElementById: (id) => (id === 'liveProgramContainer' ? container : (id === '77' ? foreign : null)) }
        const calls = []
        let ticks = 0
        const host = { _isSidebarOpen: () => true, _isBackgroundTab: () => false, _currentThumbCycleMs: () => 200,
            _thumbIsAlive: () => true, _thumbIsManualUpdating: () => false, _thumbContainer: () => container,
            _fetchLiveThumbIfPendingYoung: async () => undefined, _thumbUpdateOne: (id, done) => { calls.push(id); done() } }
        initThumbLoopState(host)
        installThumbLoop(host)
        const origTick = host._thumbTick
        host._thumbTick = function () { ticks++; return origTick.call(this) }
        try {
            host._thumbFirstAssignPending = false  // 「途中で増えたカード」としてすぐ取らせる
            host.startThumbnailLoop()
            await nap(150)
            check('DJ-6 🔴 ページに同じ id の要素があっても、器の中のカードを更新する（0ms で回り続けない）',
                calls.includes('77') && ticks < 20, `更新 ${calls.join(',')} / tick ${ticks} 回`)
        } finally {
            host.destroyThumbnailLoop()
            globalThis.document = savedDoc
        }
    }
    // (d) ニコ生ページの手動更新は、リストの取得が返らなくても60秒（ここでは短縮）で見捨てて先へ進む
    {
        const { AppState } = await import('../src/core/AppState.js')
        const { LoadingManager } = await import('../src/managers/LoadingManager.js')
        const { UpdateManager } = await import('../src/managers/UpdateManager.js')
        const savedDoc = globalThis.document
        const savedChrome = globalThis.chrome
        globalThis.chrome = { runtime: { id: 'test-extension-id' } }
        const container = { children: [], contains: () => true }
        globalThis.document = { hidden: false, getElementById: (id) => (id === 'liveProgramContainer' ? container : null) }
        const appState = new AppState()
        appState.sidebar.isOpen = true
        const um = new UpdateManager(appState, new LoadingManager(appState, 60000), { updateProgramsInterval: 'off' }, {}, 'loading.gif')
        um._manualListWaitMs = 80
        um.updateSidebar = () => new Promise(() => {})  // 取得が返らない
        let forced = 0
        um.updateThumbnail = (force, onComplete) => { if (force) forced++; if (onComplete) onComplete() }
        try {
            const done = um.performManualUpdate().then(() => 'done')
            const result = await Promise.race([done, new Promise((r) => setTimeout(() => r('stuck'), 600))])
            check('DJ-11 🔴 ニコ生ページの手動更新も、リストの取得が返らなければ見捨てて先へ進む（印が残らない）',
                result === 'done' && um.isPerformingManualUpdate === false && forced === 1, `${result} / 印 ${um.isPerformingManualUpdate} / サムネ ${forced}`)
            // 拡張が無効化された後は何もしない
            globalThis.chrome = { runtime: {} }
            forced = 0
            await um.performManualUpdate()
            check('DJ-10 🔴 ニコ生ページの手動更新は、拡張が無効化された後は何もしない', forced === 0 && um.isPerformingManualUpdate === false, `${forced}`)
        } finally {
            um.destroyThumbnailLoop()
            um.destroySidebarLoop()
            globalThis.document = savedDoc
            globalThis.chrome = savedChrome
        }
    }
    const mnR6 = stripComments(rd('main.js'))
    check('DJ-10 ニコ生ページは開く時、拡張が無効化されていればループを張り直さない',
        /async function handleSidebarOpenStateChange\(open\) \{\s*\n\s*if \(open\) \{\s*\n\s*if \(!checkExtensionAlive\(\)\) return;/.test(mnR6))
    check('DJ-4 ニコ生ページの後始末は自動移動の見張りを stopWatcher で止める（待ちの途中の続きも止まる）',
        /if \(autoNextManager\) autoNextManager\.stopWatcher\(\);\s*\n\s*appState\.cleanup\(\);/.test(mnR6))
    // (e) フォローAPIの「取れて0件」を確かめる（形が違う・件数があるのに空は失敗）
    {
        const fps = stripComments(rd('services/followPageSource.js'))
        const sw = stripComments(readFileSync(new URL('../static/sw.js', import.meta.url), 'utf8'))
        check('DJ-9 🔴 フォローAPI: programs の配列が無い応答は「0件」ではなく失敗（ページ側）',
            /if \(!data \|\| !Array\.isArray\(data\.programs\)\) \{\s*\n\s*throw /.test(fps))
        check('DJ-9 🔴 フォローAPI: 件数があるのに1件も無ければ失敗（ページ側）',
            /if \(all\.length === 0 && Number\.isFinite\(total\) && total > 0\) \{\s*\n\s*throw /.test(fps))
        check('DJ-9 🔴 フォローAPI: 形が違う・件数があるのに空は失敗（kick.com が使う SW 側も同じ）',
            /if \(!json \|\| !json\.data \|\| !Array\.isArray\(json\.data\.programs\)\) \{/.test(sw)
            && /if \(page === 0 && typeof json\.data\.total === 'number' && json\.data\.total > 0\) return \{ ok: false, reason: 'parse' \}/.test(sw),
            '放送中0件でカードを消すので、0件と読み違えると全部のカードが消える（5回目のレビュー）')
    }
    const fetchNicoBody = fnBody(kpc, 'async function fetchNicoPrograms()')
    check('DJ 7回目 🔴 kick.com はフォローAPIの途中のページの失敗（partial）を失敗として扱う（ニコ生ページと同じ・前回の一覧を土台にする）',
        fetchNicoBody.indexOf("if (res.partial) return { ok: false, programs: [], reason: 'partial' }") >= 0
        && fetchNicoBody.indexOf('if (res.partial)') < fetchNicoBody.indexOf('applyLiveStatistics('),
        '途中までの一覧をそのまま使うと、後ろのページの番組がその周期だけ消えていた')
    check('DJ 7回目 kick.com はフォローAPIの失敗の理由を捨てない（両方失敗した時にログインの案内を出し分ける）',
        /return \{ ok: false, programs: \[\], reason: res && res\.reason \}/.test(fetchNicoBody))
    check('DJ 7回目 kick.com の手動更新は、描いた直後の組み直しに任せて自分で組み直さない（使われていなかった呼び出し）',
        !/_syncThumbDueAt/.test(fnBody(kpc, 'async function manualRefresh()')))
    const refreshBody = fnBody(kpc, 'async function refreshPrograms()')
    check('DJ 6回目 🔴 kick.com: 連携を切った後の古い写しは一覧を取らない（入れ直した後、新しい写しの器へ古い状態で描いていた）',
        refreshBody.indexOf('if (!isActive) return') >= 0
        && refreshBody.indexOf('if (!isActive) return') < refreshBody.indexOf('isRefreshing = true'))
    check('DJ 6回目 kick.com: 連携を切った後の古い写しは並べ直さない',
        /^\s*if \(!isActive\) return/.test(fnBody(kpc, 'function rerankInPlace()').split('\n')[1] || ''))
    const chaseNewBody = fnBody(kpc, 'function chaseNewNicoThumbs(ids, stored)')
    check('DJ 6回目 kick.com: 裏タブでも新着の追撃の後に描く（描かないと表に戻ってから最大20秒アイコンのまま）',
        chaseNewBody.indexOf('updateThumbnailsFromStorage(') >= 0 && !/document\.hidden/.test(chaseNewBody))
    check('DJ 6回目 🔴 kick.com: 撤収した時は取得の途中の結果を捨てる（入れ直した後、新しい写しの器へ古い写しが描いていた）',
        /^function teardown\(\) \{\s*\n\s*refreshGen\+\+/.test(fnBody(kpc, 'function teardown()')))
    check('DJ-8 kick.com は掴んでいる最中に差し込み直されたら、掴んでいる状態を畳む（幅が固まらない）',
        /if \(isDraggingLine \|\| dragWidth !== null\) \{\s*\n\s*isDraggingLine = false\s*\n\s*dragWidth = null/.test(fnBody(kpc, 'function startReconciler()')))
    check('DJ 🔴 kick.com の描く先は描く直前に取り直す（待っている間に差し込み直されても、見えている器に描く）',
        /if \(gen !== refreshGen\) return\s*\n\s*container = document\.getElementById\('liveProgramContainer'\)\s*\n\s*if \(!container\) return/.test(inner))
    check('DJ 🔴 kick.com は連携を切った後、設定の変化を当てない',
        /chrome\.storage\.onChanged\.addListener\(\(changes\) => \{\s*\n\s*if \(!isActive\) return/.test(kpc),
        '撤収したページで自動移動の監視が始まり、幅の変数を書き戻していた（3回目のレビュー）')
    // ⚠️ **位置で縛る**（止めた直後・張る前）。どの関数の中にも、タイマーの中の `if (!extensionAlive()) return …` が別にあり、
    //    語の有無で見ると先頭の確かめを消しても合格した（変異検査で素通り）。
    check('DJ-10 🔴 拡張が無効化された後は張らない: function startThumbLoop()',
        /function startThumbLoop\(\) \{\s*\n\s*if \(!extensionAlive\(\)\) return[^\n]*\n\s*thumbHost\.startThumbnailLoop\(\)/.test(kpc),
        '起動の await の間に無効化されると、後始末の後に張られて誰も止めなかった（3回目のレビュー）')
    for (const [fn, stopper] of [['function startTimer()', 'stopListTimer'], ['function startReconciler()', 'stopReconciler']]) {
        check(`DJ-10 🔴 拡張が無効化された後は張らない: ${fn}`,
            new RegExp(`\\{\\s*\\n\\s*${stopper}\\(\\)\\s*\\n\\s*if \\(!extensionAlive\\(\\)\\) return(?! ${stopper})`).test(fnBody(kpc, fn)),
            '起動の await の間に無効化されると、後始末の後に張られて誰も止めなかった（3回目のレビュー）')
    }
    check('DJ-10 リストの定期取得は無効化を見つけたら自分で止まる', /if \(!extensionAlive\(\)\) return stopListTimer\(\)/.test(fnBody(kpc, 'function startTimer()')))
    check('DJ-6 🔴 kick.com も一覧を描いた直後にサムネの期限を配り、目覚ましを張り直す（ニコ生ページの _refreshThumbSchedule と同じ）',
        /thumbHost\._resyncThumbSchedule\(\)/.test(inner)
        && !/_refreshThumbSchedule/.test(inner),
        '待たせると新しいカードの最初の定期更新が最大1周期遅れる。止めたループを張り直す _refreshThumbSchedule は使わない（撤収・無効化の後）')
    check('DJ-6 kick.com の追撃は両ページ共通の受け持ち（createLiveThumbChaser）で、自前の追撃中の印・判定を持たない',
        /const nicoThumbChaser = createLiveThumbChaser\(fetchProgramDetailViaSw\)/.test(kpc)
        && !/chasingThumbIds|needsLiveThumbChase\(|chaseLiveThumbIfYoung\(/.test(kpc),
        '2026-12-04 に newPrograms.js の1つへ移した（ニコ生ページも同じものを使う）')
    check('DJ-6 kick.com はループを止める時、共通のループの後始末（期限表を捨てる・待ちを終わらせる）を使う',
        /thumbHost\.destroyThumbnailLoop\(\)/.test(fnBody(kpc, 'function stopThumbTimer()')))
    const initK = kpc.slice(kpc.indexOf('async function init()'))
    check('DJ-6 kick.com はサムネのループを起動時に始める（自動更新 OFF でも回す）',
        /\n {4}startThumbLoop\(\)/.test(initK) && !/startThumbLoop\(\)/.test(fnBody(kpc, 'function startTimer()')))

    // --- DJ-5: 更新ボタン・開いた時はサムネも取り直す ---
    const manual = fnBody(kpc, 'async function manualRefresh()')
    check('DJ-5 🔴 更新ボタンと開いた時は手動更新（リスト＋サムネ）',
        // 2026-12-20: ランキングを開いている時はランキングを取り直す（フォロー中の時は今までどおり手動更新・doc/09 項目DM）
        /reload\.addEventListener\('click', \(\) => \(rankingTab\.isActive\(\) \? rankingTab\.manualRefresh\(\) : manualRefresh\(\)\)\)/.test(kpc)
        && /function setOpen\(open, \{ save = true, manual = save \} = \{\}\)/.test(kpc)
        && /if \(manual\) manualRefresh\(\)\s*\n\s*else refreshPrograms\(\)/.test(kpc))
    check('DJ-5 🔴 起動時・SPA の差し込み直し（insertSidebar）はリストだけ（全サムネの取り直しと位相の後ろ倒しをしない）',
        /setOpen\(sidebarInserted \? isOpen : shouldOpenSidebarAtStart\(options\), \{ save: false \}\)/.test(fnBody(kpc, 'function insertSidebar()')),
        '差し込み直しのたびに全サムネを取り直し、定期取得の位相も後ろへずらしていた（2026-12-02 のレビュー）')
    check('DJ-5 🔴 手動更新はサムネを全件取り直す（ニコ生ページの performManualUpdate と同じ）',
        /await refreshPrograms\(\)[\s\S]*?refreshAllThumbsNow\(\)/.test(manual)
        && /updateThumbnailsFromStorage\(infos, \{ force: true \}\)/.test(fnBody(kpc, 'function refreshAllThumbsNow()')))
    check('DJ-5 🔴 差し込み直しは今の開閉のまま（「自動で開く」の規則は最初の差し込みだけ）',
        /setOpen\(sidebarInserted \? isOpen : shouldOpenSidebarAtStart\(options\)/.test(fnBody(kpc, 'function insertSidebar()'))
        && /sidebarInserted = true/.test(fnBody(kpc, 'function insertSidebar()')),
        '以前は差し込み直すたびに起動時の規則で開閉し、利用者が開いたサイドバーが閉じた（3回目のレビュー）')
    check('DJ-5 手動更新の後は定期取得の位相を置き直す（撤収・無効化の後は張り直さない）',
        /\n {4}if \(isActive && extensionAlive\(\)\) startTimer\(\)\r?\n\}/.test(manual))

    // --- DJ-4: 自動移動の監視は今のチャンネルに張り直す ---
    const recon = fnBody(kpc, 'function startReconciler()')
    check('DJ-4 🔴 いるチャンネルが変わったら（外へ出た時も）自動移動の監視を張り直す。同じチャンネルの動画・概要では張り直さない',
        /const nowContext = kickChannelContextOf\(location\.href\)\s*\n\s*if \(autoNextSlug !== null && nowContext !== autoNextSlug\) startKickAutoNext\(\)/.test(recon),
        '外へ出て戻った時に前の「配信中を見た」が残ると、その間に終わったチャンネルを自分で開き直しただけで連れ出された（3回目のレビュー）')
    const { kickChannelContextOf } = await import('../src/utils/kickChannel.js')
    const ctxTable = [['https://kick.com/xqc', 'xqc'], ['https://kick.com/xqc/videos', 'xqc'], ['https://kick.com/XQC/about', 'xqc'],
        ['https://kick.com/browse', ''], ['https://kick.com/', ''], ['https://kick.com/dashboard/settings', ''], ['https://example.com/xqc', '']]
    const ctxBad = ctxTable.filter(([u, want]) => kickChannelContextOf(u) !== want)
    check('DJ-4 「どのチャンネルの中か」: チャンネルページとその動画・概要は同じ・外は空', ctxBad.length === 0,
        ctxBad.map(([u, w]) => `${u} → ${kickChannelContextOf(u)}（期待 ${w || '空'}）`).join(' / ') || '一致')
    const startAN = fnBody(kpc, 'function startKickAutoNext()')
    check('DJ-4 （空振り防止）startKickAutoNext を取り出せている', startAN.length > 200, `${startAN.length} 文字`)
    check('DJ-4 🔴 張ったチャンネルは OFF でもチャンネル外でも覚える（覚えないと毎周期張り直す）',
        startAN.indexOf('autoNextSlug = slug') >= 0
        && startAN.indexOf('autoNextSlug = slug') < startAN.indexOf("options.autoNextProgram !== 'on') return"))
    check('DJ-4 🔴 見張るのは張った時のチャンネルのページだけ（拡張が無効化されたら聞かない）',
        /observeKickProgramEnd\(\(\) => \(extensionAlive\(\) && currentKickSlug\(\) === slug \? slug : ''\)/.test(startAN))
    check('DJ-4 🔴 拡張が無効化された後は監視を張らない（後始末は1回しか走らない）',
        startAN.indexOf('if (!extensionAlive()) return') > startAN.indexOf("options.autoNextProgram !== 'on') return")
        && startAN.indexOf('if (!extensionAlive()) return') < startAN.indexOf('autoNextManager.startWatcher('))
    check('DJ-4 🔴 「飛んできた先」は最初のチャンネルだけ（SPA で離れたら外す）',
        /arrivedByAutoNext: arrivedByAutoNext && slug === autoNextArrivalSlug/.test(startAN)
        && /if \(slug !== autoNextArrivalSlug\) autoNextArrivalSlug = ''/.test(startAN)
        && /const slug = kickChannelContextOf\(location\.href\)/.test(startAN))

    // --- DJ-15: 見続けた加点は今のチャンネルへ ---
    check('DJ-15 🔴 別のチャンネルに移ったら見続けた加点を付け替える（起動時のチャンネルに付き続けない）',
        /if \(ownerKey && ownerKey !== lastCountedOwnerKey\) \{[\s\S]{0,120}?stopDwellPoints\(\)[\s\S]{0,120}?startDwellPoints\(ownerKey\)/.test(recon),
        '🔴 ownerKey が空（同じチャンネルの動画・概要・一覧）で印を空にすると、戻るたびに数え直して加点の上限も戻る')
    check('DJ-15 連携を切ったら見続けた加点も止める', /stopDwellPoints\(\)/.test(fnBody(kpc, 'function teardown()')))
    check('DJ-15 🔴 チャンネルページ以外では加点を止め、同じチャンネルに戻ったら続きから',
        /\} else if \(!ownerKey\) \{[\s\S]{0,300}?pauseDwellPoints\(\)[\s\S]{0,40}?\} else \{[\s\S]{0,120}?resumeDwellPoints\(ownerKey\)/.test(recon),
        '止めないと、一覧を見ている間も前のチャンネルが加点される')
    // 一時停止と再開を実際に動かす（偽の時計で手で進める）
    // 🔴 一時停止をまたいで「次の加点までに見た時間」を持ち越すこと（3回目のレビュー。再開のたびに6分を数え直すと、
    //    5分おきに同じチャンネルの概要・動画を見に行くだけで1点も付かなかった）。
    {
        const wh = await import('../src/services/watchHistory.js')
        const { watchPointMaxPerVisit, watchPointIntervalMs: I } = await import('../src/config/constants.js')
        const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now, chrome: globalThis.chrome }
        let clock = 1_800_000_000_000
        const timers = new Map()
        let nextId = 1
        globalThis.setTimeout = (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: clock + (Number(ms) || 0) }); return id }
        globalThis.clearTimeout = (id) => { timers.delete(id) }
        Date.now = () => clock
        globalThis.chrome = undefined // 保存はせず、このタブの表だけ進める
        // ⚠️ 期限の来た目覚ましを時刻順に1つずつ起こす（起きた目覚ましが次を張るので、毎回探し直す）
        const advance = (ms) => {
            const end = clock + ms
            for (;;) {
                let next = null
                for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t]
                if (!next) break
                timers.delete(next[0])
                clock = next[1].at
                next[1].fn()
            }
            clock = end
        }
        const settle = () => new Promise((r) => real.setTimeout(r, 0))
        try {
            wh.stopDwellPoints()
            const key = 'kick:dwell-test-' + real.now()
            const pts = () => wh.getWatchPoints(key)
            wh.startDwellPoints(key)
            advance(I); advance(I); await settle(); await settle()
            const afterTwo = pts()
            advance(I / 2)
            wh.pauseDwellPoints()
            advance(I * 3); await settle()
            const whilePaused = pts()
            wh.resumeDwellPoints('kick:someone-else')
            advance(I); await settle()
            const otherKey = pts()
            wh.resumeDwellPoints(key)
            advance(I / 2); await settle(); await settle()
            const carried = pts()
            // 0.8周期ごとに寄り道してすぐ戻る、を5回
            for (let i = 0; i < 5; i++) { advance(I * 0.8); wh.pauseDwellPoints(); wh.resumeDwellPoints(key) }
            await settle(); await settle()
            const afterHops = pts()
            advance(I * 30); await settle(); await settle()
            const capped = pts()
            check('DJ-15 （空振り防止）加点が進む', afterTwo === 2, String(afterTwo))
            check('DJ-15 🔴 一時停止の間は加点しない', whilePaused === 2, String(whilePaused))
            check('DJ-15 別の相手では再開しない', otherKey === 2, String(otherKey))
            check('DJ-15 🔴 再開は続きから（止める前に見た半周期を持ち越し、残り半周期で1点）', carried === 3, String(carried))
            check('DJ-15 🔴 こまめに寄り道しても、見ていた時間のぶん加点される（0.8周期×5回で4点）', afterHops === 7, String(afterHops))
            check('DJ-15 🔴 上限は1回の視聴で通算（戻っても上限が戻らない）',
                capped === watchPointMaxPerVisit, `${capped}（上限 ${watchPointMaxPerVisit}）`)
            wh.stopDwellPoints()
        } finally {
            globalThis.setTimeout = real.setTimeout
            globalThis.clearTimeout = real.clearTimeout
            Date.now = real.now
            globalThis.chrome = real.chrome
        }
    }

    // --- DJ-4: 張り直した後に、前の監視の続きが移動を始めない（AutoNextManager を実際に動かす・2026-12-02 のレビュー） ---
    {
        const { AutoNextManager } = await import('../src/managers/AutoNextManager.js')
        const { AppState } = await import('../src/core/AppState.js')
        const saved = { document: globalThis.document, location: globalThis.location }
        const card = (href) => ({ getAttribute: () => null, querySelector: (q) => (q === '.program_thumbnail a' ? { href, closest: () => null } : null) })
        const container = { getAttribute: () => null, children: [card('https://kick.com/aaa'), card('https://kick.com/bbb')] }
        globalThis.document = { getElementById: (id) => (id === 'liveProgramContainer' ? container : null) }
        // 終了を見てリストの取り直しを待っている間に between を起こし、待ち明けに移動を始めたかを見る
        const run = async (between) => {
            globalThis.location = { href: 'https://kick.com/aaa' }
            const anm = new AutoNextManager(new AppState())
            const went = []
            anm.scheduleNavigation = (href) => { went.push(href) }
            let fire = null
            let release = null
            anm.startWatcher(() => new Promise((r) => { release = r }), (onEnded) => { fire = onEnded; return () => {} })
            const p = fire(true)
            between(anm)
            release()
            await p
            return went
        }
        try {
            const base = await run(() => {})
            check('DJ-4 （空振り防止）何も起きなければ、終了で次の候補へ移動を始める', base.length === 1 && base[0] === 'https://kick.com/bbb', base.join(',') || 'なし')
            const rearmed = await run((anm) => {
                globalThis.location = { href: 'https://kick.com/zzz' }
                anm.startWatcher(() => {}, () => () => {})
            })
            check('DJ-4 🔴 待っている間に監視が張り直されたら、前の終了で移動を始めない', rearmed.length === 0, rearmed.join(',') || 'なし')
            const moved = await run(() => { globalThis.location = { href: 'https://kick.com/zzz' } })
            check('DJ-4 🔴 待っている間に別のチャンネルへ移ったら（張り直しの前でも）移動を始めない', moved.length === 0, moved.join(',') || 'なし')
            const stopped = await run((anm) => anm.stopWatcher())
            check('DJ-4 🔴 待っている間に自動移動を OFF にしたら移動を始めない（ニコ生ページも同じ）', stopped.length === 0, stopped.join(',') || 'なし')

            // 前の監視の後始末が、張り直した後の新しい監視の「選んでいる最中」の印を消さないこと。
            // 消すと、新しい監視がまだ選んでいる最中にもう一度終了を見た時に、二重に選び始める。
            globalThis.location = { href: 'https://kick.com/aaa' }
            const anm = new AutoNextManager(new AppState())
            anm.scheduleNavigation = () => {}
            const releases = [] // ⚠️ 全部ほどくこと。1つでも残すと、取り直しの待ちの上限（15秒）まで止まる
            let fireOld = null
            anm.startWatcher(() => new Promise((r) => { releases.push(r) }), (onEnded) => { fireOld = onEnded; return () => {} })
            const pOld = fireOld(true)              // 前の監視が選び始める（取り直しを待つ）
            let fireNew = null
            let newCalls = 0
            anm.startWatcher(() => { newCalls++; return new Promise((r) => { releases.push(r) }) }, (onEnded) => { fireNew = onEnded; return () => {} })
            const pNew = fireNew(true)              // 新しい監視も選び始める
            releases[0](); await pOld               // 前の監視の待ちが明けて後始末が走る
            const pNew2 = fireNew(true)             // 新しい監視がまだ選んでいる最中に、もう一度終了を見た
            for (const r of releases) r()
            await pNew; await pNew2
            check('DJ-4 🔴 前の監視の後始末が、新しい監視の「選んでいる最中」の印を消さない（二重に選ばない）',
                newCalls === 1, `新しい監視が取り直しを ${newCalls} 回`)
        } finally {
            globalThis.document = saved.document
            globalThis.location = saved.location
        }
    }

    // --- DJ-10: 拡張が無効化された時の後始末 ---
    const stopInv = fnBody(kpc, 'function stopOnInvalidated()')
    check('DJ-10 🔴 kick.com も無効化の検知で後始末を1回走らせる（ニコ生ページと同じ部品）',
        /onExtensionInvalidated\(stopOnInvalidated\)/.test(initK) && /return checkExtensionAlive\(\)/.test(fnBody(kpc, 'function extensionAlive()')))
    check('DJ-10 🔴 後始末は自動移動の監視・サムネ・定期取得・突き合わせ・動くサムネ・加点まで止める',
        ['stopTimer()', 'stopReconciler()', 'stopKickAutoNext()', 'stopDwellPoints()', 'teardownAnimatedThumbnails()'].every((k) => stopInv.includes(k)),
        '以前は自動移動の監視が Kick の公開APIを叩き続けていた')
    check('DJ-10 後始末の登録はループを起こす前', initK.indexOf('onExtensionInvalidated(stopOnInvalidated)') >= 0
        && initK.indexOf('onExtensionInvalidated(stopOnInvalidated)') < initK.indexOf('startReconciler()'))

    // --- DJ-11: 固まった更新は60秒で見捨てる ---
    const refresh = fnBody(kpc, 'async function refreshPrograms()')
    check('DJ-11 🔴 kick.com も60秒で更新を見捨てる（ニコ生ページと同じ定数）',
        /setTimeout\(\(\) => \{[\s\S]*?isRefreshing = false[\s\S]*?\}, loadingSessionTimeoutMs\)/.test(refresh))
    check('DJ-11 🔴 見捨てたらこの関数も返る（待っている手動更新を止めたままにしない）',
        /await Promise\.race\(\[inner, abandoned\]\)/.test(refresh)
        && /isRefreshing = false\s*\n\s*resolve\(\)/.test(refresh) && /inner\.catch\(/.test(refresh))
    // ⚠️ 確かめる場所は2つとも位置で縛る（await の直後）。語の有無だと、片方を消しても残りの1つで合格する（変異検査で素通りした）。
    check('DJ-11 🔴 見捨てた更新は戻ってきても描かない（取得の await の直後・終了確認の await の直後）',
        /fetchNotifyboxViaSw\(\)\]\)\s*\n\s*if \(gen !== refreshGen\) return/.test(inner)
        && /isEndedByAutoNext\)\s*\n\s*if \(gen !== refreshGen\) return/.test(inner))
    check('DJ-11 🔴 見捨てた更新は後の更新のスピナーを消さない',
        /if \(gen === refreshGen\) \{[\s\S]{0,80}?isRefreshing = false/.test(refresh))

    // --- DJ-12: 詳細の補完 ---
    const { fillMissingDetails } = await import('../src/services/followPageSource.js')
    {
        const asked = []
        const list = [
            { id: 'lv1', providerType: 'user', thumbnailUrl: '', contentOwner: { id: '9', name: 'x' } },
            { id: 'lv2', providerType: 'user', thumbnailUrl: 'https://a/b.jpg', contentOwner: { id: '8', name: '' } },
            { id: 'lv3', providerType: 'user', thumbnailUrl: 'https://a/c.jpg', contentOwner: { id: '7', name: 'y' } },
        ]
        await fillMissingDetails(list, async (id) => {
            asked.push(id)
            if (id === '2') return { contentOwner: { id: '8', name: '名前', icon: 'https://i/8.png' } }
            return undefined
        })
        check('DJ-12 穴のある番組だけ聞く（聞き方は差し替えられる）', asked.sort().join(',') === '1,2', asked.join(','))
        check('DJ-12 聞けた穴は埋まる', list[1].contentOwner.name === '名前' && list[1].contentOwner.icon === 'https://i/8.png')
    }
    check('DJ-12 🔴 kick.com も同じ関数で埋める（SW 経由の聞き方）',
        /await fillMissingDetails\(out, fetchProgramDetailViaSw\)/.test(fnBody(kpc, 'async function fetchNicoPrograms()')))

    // --- DJ-17: 自動移動のモーダルはサイドバーごと覆う ---
    const { isNudgeCandidate } = await import('../src/services/fixedOverlayNudge.js')
    const fixedCs = { position: 'fixed' }
    const bigRect = { width: 1000, height: 800, left: 0 }
    check('DJ-17 🔴 自動移動のモーダルは押さない（押すとサイドバーの右へずれて、サイドバーが暗くならない）',
        isNudgeCandidate({ nodeType: 1, id: 'auto_next_modal', closest: () => null }, fixedCs, bigRect, 'niconamasidebar-kick-root') === false
        && isNudgeCandidate({ nodeType: 1, id: 'other', closest: () => null }, fixedCs, bigRect, 'niconamasidebar-kick-root') === true,
        '（空振り防止）他の固定要素は押す対象のまま')
    const kcss = stripCssComments(rd('styles/kickPage.css'))
    const rootZ = Number((kcss.match(/#niconamasidebar-kick-root\s*\{[^}]*?z-index:\s*(\d+)/) || [])[1])
    const modalZ = Number((kcss.match(/#auto_next_modal\s*\{[^}]*?z-index:\s*(\d+)/) || [])[1])
    check('DJ-17 🔴 kick.com ではモーダルがサイドバーより上', rootZ > 0 && modalZ > rootZ, `サイドバー ${rootZ} / モーダル ${modalZ}`)
    // ニコ生ページの「重ねる」時は、サイドバーと境目ラインが fixed で最前面近くに居る。寄せる時は流れの中なので 10001 で足りる。
    const mcss = stripCssComments(rd('styles/main.css'))
    const zOf = (re) => Number((mcss.match(re) || [])[1])
    const ovSidebarZ = zOf(/html\.nns-overlay body > #sidebar\s*\{[^}]*?z-index:\s*(\d+)/)
    const ovLineZ = zOf(/html\.nns-overlay body > #sidebar_line\s*\{[^}]*?z-index:\s*(\d+)/)
    const ovModalZ = zOf(/html\.nns-overlay body > #auto_next_modal\s*\{[^}]*?z-index:\s*(\d+)/)
    // --- DJ-16: 開閉のアニメの長さは両ページで1つ（利用者決定: ニコ生の 0.5秒） ---
    const durDefs = [...mcss.matchAll(/--nns-open-duration:\s*([^;]+);/g)].map((m) => m[1].trim())
    check('DJ-16 🔴 開閉の長さの定義は main.css に1つだけ・0.5秒', durDefs.length === 1 && durDefs[0] === '0.5s', durDefs.join(' / ') || '無い')
    check('DJ-16 🔴 ニコ生ページの開閉はその値を使う',
        /\.sidebar_transition\s*\{\s*transition:\s*all var\(--nns-open-duration\);/.test(mcss))
    const rootRule = (kcss.match(/#niconamasidebar-kick-root\s*\{[^}]*?z-index:[^}]*\}/) || [''])[0]
    const bodyRule = (kcss.match(/\nbody\s*\{[^}]*\}/) || [''])[0]
    check('DJ-16 🔴 kick.com のサイドバーとページ本体の寄せも同じ値（片方だけ変えない）',
        /transition:\s*transform var\(--nns-open-duration\) ease/.test(rootRule)
        && /margin-left var\(--nns-open-duration\) ease, width var\(--nns-open-duration\) ease/.test(bodyRule),
        `${rootRule.replace(/\s+/g, ' ').slice(0, 80)} / ${bodyRule.replace(/\s+/g, ' ')}`)
    check('DJ-16 kick.com の CSS に開閉の長さを直書きしない', !/\.18s|0\.18s|180ms/.test(kcss) && !/--nns-open-duration:/.test(kcss))
    check('DJ-17 🔴 ニコ生ページの「重ねる」時もモーダルがサイドバーと境目ラインより上',
        ovSidebarZ > 0 && ovLineZ > 0 && ovModalZ > Math.max(ovSidebarZ, ovLineZ),
        `サイドバー ${ovSidebarZ} / ライン ${ovLineZ} / モーダル ${ovModalZ}`)
}

/**
 * WC: よく見る順の回数が正しく数えられること（2026-12-02・利用者「特に Kick で正確でない気がする」）。
 *
 * 見つけた穴（doc/09 項目DK）:
 *   - kick.com の「チャンネルでないページ」の一覧が2つあり、記録の側に dashboard・settings・leaderboards などが無かった。
 *     そこから元のチャンネルへ戻ると数え直していた。逆に自動移動の側は、実際はチャンネルの messages・clips などを外していた。
 *   - 同じタブの中で記録が重なると1点消えた（読む→足す→書く）。
 *   - 開いた直後に SPA で移ると、移った先を2回数えた。
 * 一覧の根拠は 2026-12-02 に実際にページを開いて確かめた結果（utils/kickChannel.js）。
 */
async function watchCountGroup() {
    console.log('=== WC よく見る順の回数 ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const { ownerKeyOf, currentOwnerKeyOnKickPage, recordWatch, getWatchPoints } = await import('../src/services/watchHistory.js')
    const { watchTargetIdOf } = await import('../src/render/sidebar.js')
    const { mapKickLivestreamToInfo } = await import('../src/services/kickSource.js')

    // --- 記録側（ページの URL）とカード側（API の slug）が同じキーになる。形は実測の値 ---
    const card = (slug, username) => ownerKeyOf(mapKickLivestreamToInfo({ id: 1, channel: { slug, user: { username } } }))
    check('WC 🔴 Kick: 下線入りの slug（実測 manny_xers / 表示名 Manny_xers）で記録側とカード側が一致',
        currentOwnerKeyOnKickPage('https://kick.com/manny_xers') === card('manny_xers', 'Manny_xers')
        && card('manny_xers', 'Manny_xers') === 'kick:manny_xers', card('manny_xers', 'Manny_xers'))
    check('WC Kick: URL が大文字でも一致（kick.com/XQC はそのまま開ける・実測）',
        currentOwnerKeyOnKickPage('https://kick.com/XQC') === card('xqc', 'xQc'))
    check('WC Kick: API が大文字の slug を返しても一致する（保険）', card('XQC', 'xQc') === 'kick:xqc')

    // --- チャンネルでないページは数えない（実際に開いてサイトのページだったもの） ---
    for (const p of ['dashboard', 'settings', 'leaderboards', 'events', 'drops', 'transactions', 'wallet', 'login',
        'browse', 'following', 'search', 'categories', 'subscriptions', 'help', 'community-guidelines', 'privacy-policy',
        'terms-of-service', 'dmca-policy', 'cookie-policy']) {
        check(`WC 🔴 サイトのページは数えない: /${p}`, currentOwnerKeyOnKickPage('https://kick.com/' + p) === '',
            currentOwnerKeyOnKickPage('https://kick.com/' + p))
    }
    // messages は、ログインしていない時はチャンネルページだが、ログインしている時が確かめられていないのでサイトのページ扱い（数えない）
    check('WC messages はサイトのページとして扱う（ログインしている時はメッセージの画面かもしれない・1.21.4 と同じ）',
        currentOwnerKeyOnKickPage('https://kick.com/messages') === '')
    // 実際に開くとチャンネルページになる名前（その名前のチャンネルがある）は数える
    for (const p of ['clips', 'about', 'videos', 'store']) {
        check(`WC チャンネルページになる名前は数える: /${p}`, currentOwnerKeyOnKickPage('https://kick.com/' + p) === 'kick:' + p)
    }
    check('WC チャンネルの中のページ・動画・一覧の下の階層は数えない',
        ['https://kick.com/xqc/videos', 'https://kick.com/xqc/about', 'https://kick.com/video/abc', 'https://kick.com/category/just-chatting',
            'https://kick.com/', 'https://example.com/xqc'].every((u) => currentOwnerKeyOnKickPage(u) === ''))

    // --- 判定は1つ（自動移動と記録で食い違わない） ---
    const urls = ['https://kick.com/xqc', 'https://kick.com/XQC/', 'https://kick.com/dashboard', 'https://kick.com/messages',
        'https://kick.com/clips', 'https://kick.com/xqc/clips', 'https://kick.com/leaderboards', 'https://kick.com/manny_xers']
    const disagree = urls.filter((u) => currentOwnerKeyOnKickPage(u) !== watchTargetIdOf(u))
    check('WC 🔴 自動移動と記録で「チャンネルページか」の判定が同じ', disagree.length === 0, disagree.join(' / ') || '一致')
    const wh = stripComments(rd('services/watchHistory.js'))
    const sbSrc = stripComments(rd('render/sidebar.js'))
    check('WC 🔴 一覧は utils/kickChannel.js の1つだけ（2つ目を書かない）',
        /kickChannelSlugOf\(/.test(wh) && /kickChannelSlugOf\(/.test(sbSrc)
        && !/browse\|/.test(wh) && !/'browse'/.test(sbSrc) && !/'browse'/.test(wh),
        '2つあると片方だけ古くなる（記録の側に dashboard などが無く、戻るたびに数え直していた）')

    // --- 同じタブの中で記録が重なっても1点も消さない（実際に動かす） ---
    {
        const saved = globalThis.chrome
        const store = {}
        // 本物と同じく、読み書きは非同期で返る（重なりを作るために少し待たせる）
        const later = (fn) => new Promise((r) => setTimeout(() => r(fn()), 5))
        globalThis.chrome = {
            runtime: { id: 'test-extension-id' },
            storage: {
                local: {
                    get: (k) => later(() => (k in store ? { [k]: JSON.parse(JSON.stringify(store[k])) } : {})),
                    set: (o) => later(() => { for (const [k, v] of Object.entries(o)) store[k] = JSON.parse(JSON.stringify(v)) }),
                    remove: (k) => later(() => { delete store[k] }),
                },
                onChanged: { addListener: () => {} },
            },
        }
        try {
            await Promise.all([recordWatch('kick:wc-a', 1), recordWatch('kick:wc-a', 1), recordWatch('kick:wc-a', 3)])
            const saved5 = store.watchCounts && store.watchCounts['kick:wc-a'] && store.watchCounts['kick:wc-a'].points
            check('WC 🔴 同じタブで3つの記録が重なっても全部入る（1+1+3=5）', saved5 === 5, `保存 ${saved5} / 表 ${getWatchPoints('kick:wc-a')}`)
            check('WC このタブの表も同じ値', getWatchPoints('kick:wc-a') === 5, String(getWatchPoints('kick:wc-a')))
        } finally {
            globalThis.chrome = saved
        }
    }

    // --- kick.com: 開いた直後に SPA で移っても二重に数えない ---
    const kpc = stripComments(rd('kickPage.js'))
    const initK = kpc.slice(kpc.indexOf('async function init()'))
    check('WC 🔴 kick.com の起動時の記録は「開いた時のチャンネル」で数える（突き合わせが書き換えた値で数えない）',
        /const firstOwnerKey = currentOwnerKeyOnKickPage\(\)\s*\n\s*lastCountedOwnerKey = firstOwnerKey/.test(initK)
        && /await recordWatch\(firstOwnerKey\)/.test(initK) && !/await recordWatch\(lastCountedOwnerKey\)/.test(initK))
}

/** CSS のコメントを落とす（説明文の中の語で嘘の合格・不合格が出ないように）。 */
function stripCssComments(text) {
    return text.replace(/\/\*[\s\S]*?\*\//g, '')
}

/**
 * DG: Kick の新しいサムネ URL で、ニコ生ページ（と kick.com）の Kick のサムネが更新されなくなった（2026-11-30・利用者報告）。
 *
 * 【症状】ページを読み込み直すと絵が新しくなるが、そのまま見ていると Kick のサムネだけ止まる。
 * 【原因】Kick のサムネ URL が `web.kick.com/api/v1/channels/<番号>/thumbnail.jpeg?height=720` に変わった。
 *    このホストは知らないクエリが付くと **HTTP 400** を返す。こちらは定期更新で `?cache=` を付けるので
 *    毎回失敗し、待ち時間を延ばしながら止まっていた。読み込み直すと付けずに読むので直る。
 *
 * 🔴 **最初の直し（何も付けない）は効いていなかった**（2026-11-30 のレビューで発覚）。表示の差し替えは
 *    「URL が今と違う時だけ」なので、同じURLのままだと**読み直せても画面が替わらない。**
 *    この検査も「失敗が記録されない」しか見ておらず素通りした。**画面の差し替えまで見ること。**
 * 🔴 偽の画像に**本物のサーバーと同じ振る舞い（クエリに cache= が付いたら失敗）**をさせて、
 *    定期更新の経路を実際に通す。URL の文字列だけを見ても、経路のどこかで付けば素通りする。
 */
async function kickThumbNewHostGroup() {
    console.log('=== DG Kick の新しいサムネ URL（クエリのキャッシュよけで 400） ===')
    const { readFileSync } = await import('fs')
    const { dropVersionId, mapKickLivestreamToInfo, nicoPageImageProxy, kickPageImageProxy, WEB_KICK_THUMB } =
        await import('../src/services/kickSource.js')
    const sb = await import('../src/render/sidebar.js')
    const NEW = 'https://web.kick.com/api/v1/channels/1356658/thumbnail.jpeg?height=720'
    const OLD = 'https://images.kick.com/video_thumbnails/abc/def/720.webp?versionId=xyz'
    const queryOf = (u) => { try { return new URL(u).search } catch (e) { return '' } } // # 以降は含まない＝サーバーに届く部分

    // --- ① URL の正規化 ---
    check('DG 🔴 新しい形は height を残す（外すと小さい既定の絵になる）', dropVersionId(NEW) === NEW, dropVersionId(NEW))
    check('DG 旧い形は versionId を外す（最新版を指す・従来どおり）',
        dropVersionId(OLD) === 'https://images.kick.com/video_thumbnails/abc/def/720.webp', dropVersionId(OLD))
    check('DG versionId 以外のクエリは残す',
        dropVersionId('https://example.test/y.jpg?versionId=1&height=480') === 'https://example.test/y.jpg?height=480')
    const odd = ['https://web.kick.com/api/v1/channels/1/thumbnail.jpeg?height', 'https://example.test/a%20b.jpg?h=1', 'not a url']
    check('DG 🔴 versionId が無ければ文字列に触らない（組み直すと ?height が ?height= に化けて 400 になりうる）',
        odd.every((u) => dropVersionId(u) === u), odd.map((u) => dropVersionId(u)).join(' | '))
    check('DG 空や文字列でない値は空にする', dropVersionId(null) === '' && dropVersionId('') === '')
    const mapped = mapKickLivestreamToInfo({ id: 1, channel: { slug: 'someone', user: {} },
        thumbnail: { src: NEW, srcset: '' }, start_time: '2026-11-30 00:00:00' })
    check('DG 🔴 写像も height を残す', !!mapped && mapped.thumbnailUrl === NEW, mapped && mapped.thumbnailUrl)

    // --- ② キャッシュよけ ---
    check('DG 🔴 新しいホストにはクエリではなくフラグメントに付ける（クエリだと 400・何も付けないと画面が替わらない）',
        sb.appendCacheParam(NEW, 123) === NEW + '#cache=123', sb.appendCacheParam(NEW, 123))
    check('DG 前のフラグメントは付け替える（積み上げない）',
        sb.appendCacheParam(NEW + '#cache=1', 2) === NEW + '#cache=2', sb.appendCacheParam(NEW + '#cache=1', 2))
    check('DG ニコ生のライブサムネにはクエリで付ける（従来どおり）',
        sb.appendCacheParam('https://dlive.nicovideo.jp/x.jpg', 123) === 'https://dlive.nicovideo.jp/x.jpg?cache=123')
    check('DG 旧い Kick のホストにもクエリで付ける（従来どおり）',
        sb.appendCacheParam('https://images.kick.com/video_thumbnails/a/b/720.webp', 5).endsWith('?cache=5'))
    const sbSrc = stripComments(readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8'))
    check('DG 🔴 キャッシュよけを付ける場所は appendCacheParam の1箇所だけ（判定を経路ごとに書かない）',
        (sbSrc.match(/'cache='/g) || []).length === 1 && (sbSrc.match(/function appendCacheParam\(/g) || []).length === 1)

    // --- ②-2 動くサムネの中継（ニコ生ページは SW 経由・kick.com は直接） ---
    check('DG 🔴 ニコ生ページは web.kick.com のサムネを中継に回す（ACAO が kick.com にしか無い）',
        nicoPageImageProxy.shouldUse(NEW) === true && nicoPageImageProxy.shouldUse(NEW + '#cache=9') === true)
    check('DG 🔴 ニコ生ページは SW が断る形を中継に回さない（回すと毎周期 not-allowed で黙ってコマが作れない）',
        nicoPageImageProxy.shouldUse('https://web.kick.com/api/v1/user') === false
        && nicoPageImageProxy.shouldUse(NEW + '&format=webp') === false)
    check('DG kick.com は web.kick.com を直接読む（ACAO が kick.com に返る＝中継は要らない）',
        kickPageImageProxy.shouldUse(NEW) === false)
    const swSrc = readFileSync(new URL('../static/sw.js', import.meta.url), 'utf8')
    const swThumb = (swSrc.match(/const WEB_KICK_THUMB = (\/.*\/i)\s*$/m) || [])[1] || ''
    check('DG 🔴 ページと SW で「中継してよいサムネの形」の正規表現が同じ',
        !!swThumb && swThumb === WEB_KICK_THUMB.toString(), `sw=${swThumb} / page=${WEB_KICK_THUMB}`)
    // 2026-11-30 に β を外した（利用者の判断）。既定は OFF のまま。
    check('DG 動くサムネに「β版」の印が付いていない',
        !/動くサムネ<span class="opt-beta-badge">/.test(readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8')))

    // --- ③ 定期更新の経路を実際に通す（モックDOM）。**画面の差し替えまで見る。** ---
    const { installMockDom } = await import('./mock-dom.mjs')
    const savedChrome = globalThis.chrome
    const savedFail = globalThis.__mockImageFail
    const dom = installMockDom()
    globalThis.chrome = { runtime: { id: 'test', getURL: (p) => 'chrome-extension://test/' + p } }
    const tried = []
    // 本物のサーバーと同じ: web.kick.com のクエリ（＝サーバーに届く部分）に cache= が付いたら失敗する
    globalThis.__mockImageFail = (url) => { tried.push(url); return url.startsWith('https://web.kick.com/') && /[?&]cache=/.test(queryOf(url)) }
    try {
        // ⚠️ 動くサムネの給餌と中継は外して、既定（OFF）の経路を通す。どちらもモジュールの初期値は null。
        sb.setAnimThumbnailFeed(null)
        sb.setThumbnailImageProxy(null)
        const info = {
            id: 'k777', service: 'kick', title: 'テスト配信', watchUrl: 'https://kick.com/someone', providerType: 'user',
            contentOwner: { id: 'someone', name: 'someone', icon: 'https://files.kick.com/icon.webp' },
            thumbnailUrl: NEW, isMemberOnly: false, viewers: 0, comments: 0, concurrentViewers: 3,
            onAirTime: { beginAt: '2026-11-30T00:00:00.000Z' },
        }
        const card = sb.makeProgramElement(info, 'chrome-extension://test/images/loading.gif')
        dom.container.appendChild(card)
        const img = card.querySelector('.program_thumbnail_img')
        const cycle = () => new Promise((resolve) => sb.updateThumbnailsFromStorage([info], { force: true, onSettled: resolve }))
        const src0 = img.src
        await cycle()
        const src1 = img.src
        await new Promise((r) => setTimeout(r, 5)) // 時刻を進める（印が変わることを見る）
        await cycle()
        const src2 = img.src
        const kickTries = tried.filter((u) => u.startsWith('https://web.kick.com/'))
        check('DG （空振り防止）定期更新が Kick のカードを2回読み直した', kickTries.length >= 2, tried.join(' | ') || '0件')
        check('DG 🔴 定期更新で Kick の絵を読み直せる（失敗の記録が付かない）',
            !!img.dataset.lastSuccessAt && (img.dataset.errors || '0') === '0',
            `errors=${img.dataset.errors} lastSuccessAt=${img.dataset.lastSuccessAt} 試したURL=${kickTries.join(' | ')}`)
        check('DG 🔴 サーバーに届く部分（クエリ）に cache= が付いていない', kickTries.every((u) => !/[?&]cache=/.test(queryOf(u))), kickTries.join(' | '))
        check('DG 🔴 画面の画像が1回目の更新で差し替わる（同じURLのままだと絵が替わらない）', src1 !== src0, `${src0} → ${src1}`)
        check('DG 🔴 画面の画像が2回目の更新でも差し替わる（印が毎回変わる）', src2 !== src1, `${src1} → ${src2}`)
        check('DG 🔴 差し替えた画像もサーバーに届く部分は素のURL（height を保つ）',
            src2.split('#')[0] === NEW && src1.split('#')[0] === NEW, `${src1} / ${src2}`)
    } finally {
        dom.restore()
        globalThis.chrome = savedChrome
        globalThis.__mockImageFail = savedFail
    }
}

/**
 * DF: kick.com でも、新しく始まったニコ生の番組を早く出す（2026-09-23・利用者要望）。
 *
 * ニコ生ページは notifybox とフォローAPIの和集合で、新着を 20〜101秒 早く出している（項目AD）。
 * 新着カードの名前とアイコン（項目AT）、storage への種蒔きとライブサムネの追撃（項目AZ）まで揃って
 * 初めて「早く・絵つきで」出る。kick.com にはどれも無かった。
 *
 * 🔴 **直し方は項目DE と同じく「1つにする」。** 3つの部品を `services/newPrograms.js` に置き、
 *    両ページが同じものを使う。ここでは部品の動きと、**両ページの配線**を縛る。
 */
async function kickNewProgramsGroup() {
    console.log('=== DF kick.com でも新着を早く出す ===')
    const { readFileSync } = await import('fs')
    const src = (f) => stripComments(readFileSync(new URL('../src/' + f, import.meta.url), 'utf8'))
    const { mergeProgramSources, seedNewProgramsToStorage, chaseLiveThumbIfYoung } = await import('../src/services/newPrograms.js')
    const { newProgramFastPollMs } = await import('../src/config/constants.js')
    const saved = globalThis.localStorage.getItem('programInfos')
    const setStored = (list) => globalThis.localStorage.setItem('programInfos', JSON.stringify(list))
    const getStoredList = () => JSON.parse(globalThis.localStorage.getItem('programInfos') || '[]')
    try {
        // --- ① 和集合 ---
        const follow = (n) => ({ id: `lv${n}`, title: `f${n}`, _source: 'followApi' })
        const row = (n, extra = {}) => ({ id: String(n), title: `n${n}`, community_name: `配信者${n}`,
            thumbnail_url: `https://secure-dcdn.cdn.nimg.jp/nicoaccount/usericon/1/${n}.jpg`, provider_type: 'community', ...extra })
        setStored([])
        let m = mergeProgramSources([row(1), row(2)], [follow(1)], () => getStoredList())
        const byId = new Map(m.map((p) => [p.id, p]))
        check('DF フォローAPIに居る番組はフォローAPIのほうを使う', byId.get('lv1') && byId.get('lv1')._source === 'followApi')
        const fresh = byId.get('lv2')
        check('DF 🔴 notifybox にしか居ない番組もカードにする（新着）', !!fresh && fresh._source === 'notifybox', m.map((p) => p.id).join(','))
        check('DF 🔴 新着カードに配信者名とアイコンが入る（項目AT）',
            !!fresh && fresh.contentOwner && fresh.contentOwner.name === '配信者2' && !!fresh.contentOwner.icon,
            JSON.stringify(fresh && fresh.contentOwner))
        check('DF 🔴 新着のライブサムネ欄は空（アイコンをサムネに入れない・項目AA）', !!fresh && fresh.thumbnailUrl === '')

        let asked = 0
        m = mergeProgramSources(false, [follow(1), follow(3)], () => { asked++; return [] })
        check('DF 🔴 notifybox が無い（権限なし・失敗）周期はフォローAPIの結果そのまま＝従来どおり',
            m.map((p) => p.id).join(',') === 'lv1,lv3' && asked === 0, `${m.map((p) => p.id).join(',')} / storage ${asked}回`)

        setStored([{ id: 'lv5', title: '前回値', _source: 'notifybox', onAirTime: { beginAt: '2026-01-01T00:00:00.000Z' } }])
        m = mergeProgramSources([row(5)], [], () => getStoredList())
        check('DF 🔴 2周期目からは storage の前回値を使う（開始時刻＝並び順が周期ごとに揺れない）',
            m.length === 1 && m[0].title === '前回値' && m[0].onAirTime.beginAt === '2026-01-01T00:00:00.000Z', JSON.stringify(m[0]))

        setStored([{ id: 'lv6', title: '前回値6' }])
        m = mergeProgramSources([row(6), row(7)], null, () => getStoredList())
        check('DF フォローAPIが落ちた周期も notifybox と前回値で描ける',
            m.map((p) => p.id).sort().join(',') === 'lv6,lv7' && m.find((p) => p.id === 'lv6').title === '前回値6', m.map((p) => p.id).join(','))

        // 前回の一覧を土台にした周期（フォローAPIだけ落ちた）。土台の仮のレコードより、別のタブが書いた本物を使う
        setStored([{ id: 'lv8', title: '別のタブがフォローAPIで取った', _source: 'followApi', viewers: 150 }])
        m = mergeProgramSources([row(8)], [{ id: 'lv8', title: '前回の一覧の仮', _source: 'notifybox', viewers: 0 }], () => getStoredList())
        check('DF 🔴 前回の一覧の仮のレコードより、storage の本物（別のタブのフォローAPI）を使う',
            m.length === 1 && m[0]._source === 'followApi' && m[0].viewers === 150, JSON.stringify(m[0]))
        seedNewProgramsToStorage(m)
        const kept8 = getStoredList().find((p) => p.id === 'lv8')
        check('DF 🔴 その周期の種蒔きが、別のタブの本物を仮のレコード（来場者0）で上書きしない（推定同接が跳ねる）',
            !!kept8 && kept8._source === 'followApi' && kept8.viewers === 150, JSON.stringify(kept8))
        // 和集合の後、種を蒔くまでの間（終了確認の詳細APIを待つ）に別のタブが本物を書いた時
        setStored([{ id: 'lv11', title: '別のタブが後から書いた本物', _source: 'followApi', viewers: 300 }])
        seedNewProgramsToStorage([{ id: 'lv11', title: '和集合の時の仮', _source: 'notifybox', viewers: 0 }])
        const kept11 = getStoredList().find((p) => p.id === 'lv11')
        check('DF 🔴 種を蒔く直前に読み直し、間に別のタブが書いた本物を上書きしない',
            !!kept11 && kept11._source === 'followApi' && kept11.viewers === 300, JSON.stringify(kept11))
        setStored([{ id: 'lv12', title: '古い仮', _source: 'notifybox' }])
        seedNewProgramsToStorage([{ id: 'lv12', title: '新しい仮', _source: 'notifybox' }])
        const kept12 = getStoredList().find((p) => p.id === 'lv12')
        check('DF （空振り防止）storage が仮なら、仮どうしは蒔き直す', !!kept12 && kept12.title === '新しい仮', JSON.stringify(kept12))
        setStored([{ id: 'lv9', title: '古い保存', _source: 'followApi', viewers: 1 }])
        m = mergeProgramSources([row(9)], [{ id: 'lv9', title: '今取ったフォローAPI', _source: 'followApi', viewers: 99 }], () => getStoredList())
        check('DF フォローAPIで今取ったレコードは storage で置き換えない（storage より新しい）',
            m.length === 1 && m[0].viewers === 99, JSON.stringify(m[0]))
        setStored([])
        m = mergeProgramSources([row(10)], [{ id: 'lv10', title: '前回の一覧の仮10', _source: 'notifybox' }], () => getStoredList())
        check('DF （空振り防止）storage に本物が無ければ、前回の一覧の仮のレコードをそのまま使う',
            m.length === 1 && m[0].title === '前回の一覧の仮10', JSON.stringify(m[0]))

        // --- ② 種蒔き ---
        setStored([])
        seedNewProgramsToStorage([follow(1), { ...fresh }])
        const afterSeed = getStoredList().map((p) => p.id)
        check('DF 🔴 蒔くのは notifybox 由来の新着だけ（フォローAPIの記録を上書きしない）',
            afterSeed.join(',') === 'lv2', afterSeed.join(','))

        // --- ③ ライブサムネの追撃 ---
        const SHOT = 'https://dlive.nicovideo.jp/live/9/screenshot/1.jpg'
        const young = new Date(Date.now() - 30000).toISOString()
        const old = new Date(Date.now() - newProgramFastPollMs - 1000).toISOString()
        const rec = (n, extra = {}) => ({ id: `lv${n}`, providerType: 'user', isMemberOnly: false, thumbnailUrl: '',
            onAirTime: { beginAt: young }, ...extra })
        const detail = { liveScreenshotThumbnailUrls: { middle: SHOT } }
        const cases = [
            ['若い user・サムネ空 → 取る', rec(10), true],
            ['開始から時間が経っている → 取らない', rec(11, { onAirTime: { beginAt: old } }), false],
            ['会員限定 → 取らない', rec(12, { isMemberOnly: true }), false],
            ['チャンネル → 取らない', rec(13, { providerType: 'channel' }), false],
            ['既にサムネがある → 取らない', rec(14, { thumbnailUrl: SHOT }), false],
            ['開始時刻が無い → 取らない', rec(15, { onAirTime: {} }), false],
        ]
        for (const [label, r, want] of cases) {
            setStored([r])
            let calls = 0
            const ok = await chaseLiveThumbIfYoung(r.id.replace(/^lv/, ''), async () => { calls++; return detail })
            const after = getStoredList()[0]
            const got = ok === true && calls === 1 && after.thumbnailUrl === SHOT
            const none = ok === false && calls === 0 && after.thumbnailUrl === r.thumbnailUrl
            check(`DF 追撃: ${label}`, want ? got : none, `ok=${ok} / 聞いた ${calls}回 / ${after.thumbnailUrl}`)
        }
        setStored([rec(16)])
        let ok = await chaseLiveThumbIfYoung('16', async () => undefined)
        check('DF 追撃: 詳細APIが答えなければ書き換えない', ok === false && getStoredList()[0].thumbnailUrl === '')
        setStored([rec(17)])
        ok = await chaseLiveThumbIfYoung('17', async () => ({ liveScreenshotThumbnailUrls: { middle: 'https://secure-dcdn.cdn.nimg.jp/nicoaccount/usericon/1/1.jpg' } }))
        check('DF 🔴 追撃: ライブスクショでない URL（アイコン等）は入れない', ok === false && getStoredList()[0].thumbnailUrl === '')
        setStored([rec(18)])
        ok = await chaseLiveThumbIfYoung('18', async () => { throw new Error('boom') })
        check('DF 追撃: 聞き方が投げても落ちない', ok === false)
        const { needsLiveThumbChase } = await import('../src/services/newPrograms.js')
        const judged = cases.map(([label, r, want]) => [label, needsLiveThumbChase(r) === want])
        check('DF 🔴 追撃の判定（needsLiveThumbChase）は追撃そのものと同じ答えを返す',
            judged.every(([, same]) => same), judged.filter(([, same]) => !same).map(([l]) => l).join(' / '))
        check('DF 判定: storage に無い番組は追撃しない', needsLiveThumbChase(undefined) === false)

        // 追撃の受け持ち（両ページ共通・createLiveThumbChaser）を実際に動かす
        {
            const { createLiveThumbChaser } = await import('../src/services/newPrograms.js')
            setStored([rec(20), rec(21, { onAirTime: { beginAt: old } }), rec(22, { thumbnailUrl: SHOT })])
            // ⚠️ 問い合わせごとに返せるようにし、待ちには期限を付ける。重ねて聞く形に壊すと2回目の問い合わせが返らず、
            //    検査ごと止まって結果が出なかった（変異検査で「途中で終わった」）。止まったら 'timeout' で不合格にする。
            const releases = []
            const asked = []
            const chaser = createLiveThumbChaser(async (id) => { asked.push(id); await new Promise((r) => { releases.push(r) }); return detail })
            let patchedIds = null
            const p = chaser.chaseNew(['20', '21', '22'], getStoredList(), (ids) => { patchedIds = [...ids] })
            const during = getStoredList()
            const neededDuring = chaser.needed('20', during)
            const oneDuring = await Promise.race([chaser.chaseOne('20', during), new Promise((r) => setTimeout(() => r('timeout'), 300))])
            check('DF 🔴 描いた直後の追撃は、若くてサムネが空の番組だけ聞く', asked.join(',') === '20', asked.join(','))
            check('DF 🔴 描いた直後の追撃が走っている番組は、サムネのループが重ねて聞かない',
                neededDuring === false && oneDuring === false && asked.length === 1, `${neededDuring} / ${oneDuring} / ${asked.length}回`)
            for (const r of releases) r()
            await p
            check('DF 取れた番組を知らせる（その場で描く）・保存にも入る',
                JSON.stringify(patchedIds) === '["20"]' && getStoredList().find((x) => x.id === 'lv20').thumbnailUrl === SHOT, JSON.stringify(patchedIds))
            setStored([rec(23)])
            const chaser2 = createLiveThumbChaser(async () => undefined)
            let patched2 = false
            await chaser2.chaseNew(['23'], getStoredList(), () => { patched2 = true })
            check('DF 取れなかった番組は知らせず、印は外れる（次の周期にまた聞ける）',
                patched2 === false && chaser2.needed('23', getStoredList()) === true)
        }

        // --- ⑤ ニコ生ページも、描いた直後の始まったばかりの番組を追撃する（2026-12-04・利用者「ニコ生も取りに行きましょう」） ---
        {
            const { buildRenderHarness, wireUpdateManager } = await import('./render-harness.mjs')
            const { AppState } = await import('../src/core/AppState.js')
            const { LoadingManager } = await import('../src/managers/LoadingManager.js')
            const { UpdateManager } = await import('../src/managers/UpdateManager.js')
            const h = buildRenderHarness({ programsSort: 'newest' })
            const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
            try {
                const NUM = '930001'
                const shot = 'https://dlive.nicovideo.jp/live/930001/screenshot/1.jpg'
                // notifybox にしか居ない、始まったばかりの番組（フォローAPIはまだ拾っていない・ライブサムネも無い）。サムネのループは動かさない
                h.state.followPrograms = []
                h.state.notifyRows = [{ id: NUM, title: '始まったばかり', community_name: '配信者', provider_type: 'community',
                    thumbnail_url: 'https://secure-dcdn.cdn.nimg.jp/nicoaccount/usericon/1/1.jpg' }]
                h.state.detailThumb = shot
                const sid = await um.updateSidebar()
                if (sid) loadingManager.finishSession(sid)
                const recOf = () => getStoredList().find((x) => x.id === 'lv' + NUM)
                const deadline = Date.now() + 1500
                while (Date.now() < deadline && !(recOf() && recOf().thumbnailUrl)) await new Promise((r) => setTimeout(r, 10))
                check('DF 🔴 ニコ生ページも、描いた直後の始まったばかりの番組をサムネのループを待たずに追撃する（kick.com と同じ）',
                    h.state.calls.detail >= 1 && !!recOf() && recOf().thumbnailUrl === shot,
                    `詳細API ${h.state.calls.detail}回 / 保存 ${recOf() && recOf().thumbnailUrl}`)
            } finally {
                um.destroyThumbnailLoop()
                um.destroySidebarLoop()
                h.restore()
            }
        }

        // --- ④ 判断は1箇所。両ページが同じ部品を使う ---
        const files = await listSrcFiles()
        const using = (re) => files.filter((f) => re.test(stripComments(readFileSync(f, 'utf8'))))
            .map((f) => f.replace(/\\/g, '/').replace(/^.*\/src\//, ''))
        const mapUsers = using(/mapNotifyboxRowToInfo\(/).filter((f) => f !== 'services/api.js')
        check('DF 🔴 notifybox の行から新着を作るのは1箇所だけ（newPrograms.js）',
            mapUsers.length === 1 && mapUsers[0] === 'services/newPrograms.js', mapUsers.join(', '))
        const patchUsers = using(/patchProgramThumbnail\(/).filter((f) => f !== 'services/storage.js')
        check('DF 🔴 追撃の書き戻しも1箇所だけ（newPrograms.js）',
            patchUsers.length === 1 && patchUsers[0] === 'services/newPrograms.js', patchUsers.join(', '))

        const um = src('managers/UpdateManager.js')
        check('DF 🔴 ニコ生ページは共通の和集合を使う',
            /_mergeSources\(notifyList, fetched\) \{\s*return mergeProgramSources\(notifyList, fetched, getProgramInfosFromStorage\);/.test(um))
        check('DF 🔴 ニコ生ページは共通の種蒔きを使う', /_seedNewProgramsToStorage\(programs\) \{\s*seedNewProgramsToStorage\(programs\);/.test(um))
        check('DF 🔴 ニコ生ページは共通の追撃の受け持ちを使う（聞き方は自分で叩く詳細API）',
            /this\._thumbChaser = createLiveThumbChaser\(fetchProgramInfo\);/.test(um)
            && /_fetchLiveThumbIfPendingYoung\(id\) \{\s*await this\._thumbChaser\.chaseOne\(id, getProgramInfosFromStorage\(\) \|\| \[\]\);/.test(um))
        check('DF 🔴 ニコ生ページも、描いた直後の新しいニコ生のカードをその場で追撃する（kick.com と同じ・2026-12-04）',
            /for \(const \[id, el\] of newElements\) if \(el\.getAttribute\('data-service'\) !== 'kick'\) newNicoIds\.push\(id\);/.test(um)
            && /this\._thumbChaser\.chaseNew\(newNicoIds, getProgramInfosFromStorage\(\) \|\| \[\], \(patched\) => this\._drawChasedThumbs\(patched\)\)/.test(um))
        {
            const drawBody = um.slice(um.indexOf('_drawChasedThumbs(patched) {'), um.indexOf('sortProgramsInContainer(container) {'))
            check('DF ニコ生ページは追撃で取れた絵を裏タブでも描く（表に戻ってから最大20秒アイコンのままにしない）',
                /updateThumbnailsFromStorage\(programInfos, \{ onlyIds: patched \}\)/.test(drawBody) && !/_isBackgroundTab|document\.hidden/.test(drawBody),
                `${drawBody.length} 文字`)
        }

        const kick = src('kickPage.js')
        check('DF 🔴 kick.com は和集合を作ってから終わった番組を外す（ニコ生ページと同じ順番）',
            /nicoEndedFilter\.apply\(mergeProgramSources\(notifyList, nicoBase, getProgramInfos\), notifyList, isEndedByAutoNext\)/.test(kick),
            'ここが抜けると kick.com だけ新着がフォローAPIの拾うまで出ない')
        check('DF 🔴 kick.com は両方取れなかった周期だけ据え置く（ニコ生ページの bothFailed と同じ）',
            /const nicoBothFailed = !nicoFetched && !Array\.isArray\(notifyList\)/.test(kick)
            && /nicoBothFailed\s*\?\s*lastNicoPrograms/.test(kick))
        check('DF 🔴 kick.com はフォローAPIだけ落ちた周期に前回のリストを土台にする（notifybox の100件で切れて点滅しない）',
            /const nicoBase = nicoFetched \|\| lastNicoPrograms/.test(kick),
            'notifybox と storage だけで組むと、100件を超えた番組や notifybox に載らない番組がその周期だけ消える')
        check('DF 🔴 kick.com は新着を storage に蒔く（追撃の前提）',
            /if \(!nicoBothFailed\) seedNewProgramsToStorage\(nicoPrograms\)/.test(kick))
        check('DF 🔴 kick.com が保存するのはフォローAPIの結果だけ（前回値を書き戻して差分を 0 にしない）',
            /upsertProgramInfos\(nicoRes\.programs\)/.test(kick) && !/upsertProgramInfos\(nicoPrograms\)/.test(kick))
        check('DF 🔴 kick.com の追撃は共通の受け持ち・SW 経由の聞き方',
            /createLiveThumbChaser\(fetchProgramDetailViaSw\)/.test(kick)
            && /return \(await fetchProgramInfoViaSw\(liveId\)\)\.data/.test(kick))
        // 2026-12-02: サムネは番組ごとの更新になった（doc/09 項目DJ-6）。追撃は1枚ぶんの更新の中で行う。
        // 2026-12-02: サムネのループは共通の部品へ。kick.com の追撃は持ち主（thumbHost）の口の中にある。
        const thumbLoop = (kick.match(/const thumbHost = \{[\s\S]*?\n\}/) || [''])[0]
        check('DF （空振り防止）サムネの周期を取り出せている', thumbLoop.length > 200, `${thumbLoop.length} 文字`)
        check('DF 🔴 kick.com はサムネの周期で追撃する', /await nicoThumbChaser\.chaseOne\(id, stored\)/.test(thumbLoop))
        check('DF 🔴 kick.com は新しく立ったカードをその場で追撃する（20秒待たせない）',
            /chaseNewNicoThumbs\(newNicoIds, getProgramInfos\(\) \|\| \[\]\)/.test(kick) && /for \(const \[id, el\] of newElements\)/.test(kick))
        const chaseBody = (kick.match(/function chaseNewNicoThumbs\(ids, stored\) \{[\s\S]*?\n\}/) || [''])[0]
        check('DF kick.com の新着の追撃は共通の受け持ちに任せる', /nicoThumbChaser\.chaseNew\(ids, stored, \(patched\) =>/.test(chaseBody), `${chaseBody.length} 文字`)
        const np = src('services/newPrograms.js')
        const chaserBody = np.slice(np.indexOf('export function createLiveThumbChaser(fetchDetail) {'))
        check('DF （空振り防止）共通の追撃の受け持ちを取り出せている', chaserBody.length > 300, `${chaserBody.length} 文字`)
        check('DF 🔴 追撃は番組ごとに重ねない（全体を1本のフラグで止めない＝新しいカードの追撃が捨てられない）',
            /if \(chasing\.has\(id\)\) return false/.test(chaserBody) && /chasing\.delete\(id\)/.test(chaserBody)
            && !/^let chasing\w* = (false|true)/m.test(kick + np))
        check('DF 🔴 追撃の候補は部品の判定（needsLiveThumbChase）で先に絞る（番組ごとに storage を読まない）',
            /needsLiveThumbChase\(byId\.get\(`lv\$\{id\}`\), now\)/.test(chaserBody))
        check('DF 追撃は Kick のカードを対象にしない',
            /card\.getAttribute\('data-service'\) === 'kick'\) return/.test(thumbLoop))
    } finally {
        globalThis.localStorage.setItem('programInfos', saved == null ? '[]' : saved)
    }
}

/**
 * DE: kick.com でも、終わったニコ生の番組をすぐ外す（2026-09-23・利用者報告）。
 *
 * 【症状】kick.com のサイドバーだけ、終わった番組がリストに残る。フォローAPIが手放すと消える。
 * 【原因】終了確認（項目BF-2）がニコ生ページ（UpdateManager）にしか無かった。写し漏れ（項目DD）。
 *
 * 🔴 **直し方は「写す」ではなく「1つにする」。** 判断は `EndedProgramFilter` の1箇所に置き、
 *    両ページが同じものを使う。違うのは詳細APIの聞き方（kick.com は SW 経由）だけ。
 *    ここではそれを**両ページの配線ごと**縛る（写し漏れは「片方の配線が抜ける」形で起きる）。
 *
 * 🔴 **いちばん危ないのは権限の集合。** 確認用（KICK_PERMISSIONS）に origin を足すと、
 *    既に許可済みの Kick 利用者が全員「未許可」になって連携ごと止まる（項目CT と同じ罠）。
 */
async function kickEndedProgramsGroup() {
    console.log('=== DE kick.com でも終わった番組をすぐ外す ===')
    const { readFileSync } = await import('fs')
    const vm = await import('vm')
    const rdRaw = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8')
    const src = (f) => stripComments(rdRaw('src/' + f))
    const { EndedProgramFilter } = await import('../src/services/endedPrograms.js')
    const { interpretProgramInfoResponse } = await import('../src/services/api.js')
    const { notifyboxAPI, notifyboxRows, liveInfoAPI, optionKeys } = await import('../src/config/constants.js')
    const tick = () => new Promise((r) => setTimeout(r, 0))
    const settle = async () => { for (let i = 0; i < 20; i++) await tick() }

    // --- ① 応答の読み方（両ページ共通の1関数） ---
    const rd404 = interpretProgramInfoResponse({ meta: { status: 404, errorCode: 'NOT_FOUND' } })
    check('DE 数値の 404 は「その番組は無い」と読む', rd404.data === undefined && rd404.metaStatus === 404, JSON.stringify(rd404))
    check('DE 🔴 文字列の "404" は答えとして読まない（0）',
        interpretProgramInfoResponse({ meta: { status: '404' } }).metaStatus === 0)
    check('DE 🔴 200 でも data が無ければ答えにしない',
        interpretProgramInfoResponse({ meta: { status: 200 } }).data === undefined)
    const rdOk = interpretProgramInfoResponse({ meta: { status: 200 }, data: { liveCycle: 'ended' } })
    check('DE 200 と data があれば読む', rdOk.metaStatus === 200 && rdOk.data && rdOk.data.liveCycle === 'ended')
    let threw = false
    let rdNull
    try { rdNull = interpretProgramInfoResponse(null) } catch (e) { threw = true }
    check('DE 🔴 JSON でなかった応答（null）でも投げず、答え無し（0）にする',
        !threw && rdNull && rdNull.metaStatus === 0 && rdNull.data === undefined, threw ? 'threw' : JSON.stringify(rdNull))

    // --- ② 判断の部品（EndedProgramFilter）。kick.com の聞き方で使った時の形 ---
    const p = (n) => ({ id: `lv${n}` })
    const row = (n) => ({ id: String(n) })
    const ids = (list) => list.map((x) => x.id).join(',')
    const makeFilter = (answers) => {
        const asked = []
        const filter = new EndedProgramFilter({
            fetchStatus: async (liveId) => {
                asked.push(liveId)
                const a = answers[liveId]
                if (a === 'throw') throw new Error('boom')
                return a || { data: { liveCycle: 'on_air' }, metaStatus: 200 }
            },
        })
        return { filter, asked }
    }

    let t = makeFilter({ 2: { data: { liveCycle: 'ended' }, metaStatus: 200 } })
    let out = await t.filter.apply([p(1), p(2), p(3)], [row(1), row(3)])
    check('DE 🔴 notifybox に居ない番組を聞いて、ended なら外す', ids(out) === 'lv1,lv3', ids(out))
    check('DE 聞くのは疑い（notifybox に居ない番組）だけ', t.asked.join(',') === '2', t.asked.join(','))
    check('DE 🔴 lv を外した数字で聞く（SW は数字しか受け付けない）', /^\d+$/.test(t.asked[0] || ''), t.asked[0])

    t = makeFilter({})
    out = await t.filter.apply([p(1), p(2)], false)
    check('DE 🔴 notifybox が無い（権限なし・失敗）周期は、1件も聞かず全部残す＝従来どおり',
        ids(out) === 'lv1,lv2' && t.asked.length === 0, `${ids(out)} / 聞いた ${t.asked.length}件`)

    t = makeFilter({ 2: { data: { liveCycle: 'ended' }, metaStatus: 200 } })
    await t.filter.apply([p(1), p(2)], [row(1)])
    out = await t.filter.apply([p(1), p(2)], false)
    check('DE 確認済みの番組は notifybox が落ちても戻らない', ids(out) === 'lv1', ids(out))

    t = makeFilter({ 2: 'throw' })
    out = await t.filter.apply([p(1), p(2)], [row(1)])
    check('DE 🔴 聞き方が投げても消さない（答え無しに倒す）', ids(out) === 'lv1,lv2', ids(out))

    t = makeFilter({ 2: { data: undefined, metaStatus: 0 } })
    out = await t.filter.apply([p(1), p(2)], [row(1)])
    check('DE 🔴 答えが得られない（SW が落ちた・0）周期は消さない', ids(out) === 'lv1,lv2', ids(out))

    t = makeFilter({})
    out = await t.filter.apply([p(1), p(2)], [row(1)], (id) => id === 'lv2')
    check('DE 自動移動で離れた番組は聞かずに外す', ids(out) === 'lv1' && t.asked.length === 0,
        `${ids(out)} / 聞いた ${t.asked.join(',')}`)

    const nf = { data: undefined, metaStatus: 404 }
    t = makeFilter({ 2: nf, 3: nf, 4: nf })
    out = await t.filter.apply([p(1), p(2), p(3), p(4)], [row(1)])
    check('DE 🔴 疑いが全員404の周期は1件も消さない', ids(out) === 'lv1,lv2,lv3,lv4', ids(out))

    // --- ③ 判断は1箇所。両ページが同じ部品を使う（写し漏れ対策・項目BN の型） ---
    const endedSrc = src('services/endedPrograms.js')
    const um = src('managers/UpdateManager.js')
    const kick = src('kickPage.js')
    const judgeFiles = (await listSrcFiles())
        .filter((f) => /liveCycle\s*===\s*'ended'/.test(stripComments(readFileSync(f, 'utf8'))))
        .map((f) => f.replace(/\\/g, '/').replace(/^.*\/src\//, ''))
    check('DE 🔴 「ended なら外す」の判断は1箇所だけ（endedPrograms.js）',
        judgeFiles.length === 1 && judgeFiles[0] === 'services/endedPrograms.js', judgeFiles.join(', ') || '0件')
    check('DE （空振り防止）部品の中に判断が在る', /liveCycle === 'ended'/.test(endedSrc))
    check('DE 🔴 ニコ生ページはこの部品で判断する（自前で持たない）',
        /new EndedProgramFilter\(\{\s*fetchStatus:\s*fetchProgramInfoWithStatus\s*\}\)/.test(um)
        && /this\._endedFilter\.apply\(programs, notifyList,/.test(um))
    check('DE 🔴 kick.com もこの部品で判断する',
        /new EndedProgramFilter\(\{\s*fetchStatus:\s*fetchProgramInfoViaSw\s*\}\)/.test(kick)
        && /nicoEndedFilter\.apply\(mergeProgramSources\(notifyList, nicoBase, getProgramInfos\), notifyList, isEndedByAutoNext\)/.test(kick),
        'ここが抜けると kick.com だけ終わった番組が残る（今回の不具合そのもの）')
    const allLine = (kick.match(/const \[kickRes, nicoRes, notifyList\] = await Promise\.all\(\[[^\]]*\]\)/) || [''])[0]
    check('DE 🔴 kick.com は notifybox を同じ取得で取る（別の await にしない）',
        /fetchNotifyboxViaSw\(\)/.test(allLine) && /fetchNicoPrograms\(\)/.test(allLine), allLine || '見つからない')
    check('DE 🔴 kick.com は詳細APIの応答を共通の関数で読む',
        /return interpretProgramInfoResponse\(res\.json\)/.test(kick))
    check('DE 🔴 kick.com の notifybox は失敗を false で返す（[] にしない＝全番組が疑いにならない）',
        /Array\.isArray\(res\.rows\) \? res\.rows : false/.test(kick) && !/fetchNotifyboxViaSw[\s\S]{0,400}?return \[\]/.test(kick))
    check('DE kick.com からは直接叩かない（CORS が live.nicovideo.jp にしか開いていない）',
        !/papi\.live\.nicovideo\.jp|api\.cas\.nicovideo\.jp/.test(kick))

    // --- ④ SW を実際に動かす（static/sw.js はバンドル外。vm で読む） ---
    const swSrc = rdRaw('static/sw.js')
    const KICK_ALL = ['cookies', 'scripting', 'https://kick.com/*', 'https://live.nicovideo.jp/*',
        'https://*.dlive.nicovideo.jp/*', 'https://images.kick.com/*']
    const PAPI = 'https://papi.live.nicovideo.jp/*'
    const CAS = 'https://api.cas.nicovideo.jp/*'
    const LIVE2 = 'https://live2.nicovideo.jp/*'
    // Kick の新しいサムネのホスト（doc/09 項目DG）。ニコ生ページで Kick の動くサムネを作るための中継に要る。
    const WEBKICK = 'https://web.kick.com/*'
    const loadSw = (granted, fetchImpl) => {
        const g = new Set(granted)
        let onMessage = null
        let onAdded = null
        let injected = 0
        const fetchCalls = []
        const noop = { addListener() {} }
        const chrome = {
            runtime: { onInstalled: noop, onStartup: noop, onMessage: { addListener(fn) { onMessage = fn } }, lastError: undefined, openOptionsPage() {} },
            permissions: {
                contains(pp, cb) {
                    const ok = (pp.permissions || []).every((x) => g.has(x)) && (pp.origins || []).every((x) => g.has(x))
                    queueMicrotask(() => cb(ok))
                },
                onAdded: { addListener(fn) { onAdded = fn } }, onRemoved: noop,
            },
            // kick.com のタブが1枚開いている状態。流し込み（executeScript）の回数を数える。
            tabs: { query: async () => [{ id: 1 }], sendMessage(_id, _m, cb) { if (cb) cb() } },
            scripting: {
                getRegisteredContentScripts: async () => [],
                registerContentScripts: async () => {},
                unregisterContentScripts: async () => {},
                insertCSS: async () => {},
                executeScript: async () => { injected++ },
            },
        }
        const ctx = vm.createContext({
            chrome, console, setTimeout, clearTimeout, URL, queueMicrotask, btoa, // btoa は本物の SW にある（画像中継が使う）
            fetch: async (url, init) => { fetchCalls.push({ url, init }); return fetchImpl(url, init) },
        })
        vm.runInContext(swSrc, ctx)
        const send = (msg) => new Promise((resolve) => {
            const r = onMessage(msg, {}, resolve)
            if (r !== true) resolve(undefined)
        })
        return { ctx, send, fetchCalls, fireAdded: (added) => onAdded(added), injected: () => injected }
    }
    const jsonRes = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body })
    const htmlRes = (status) => ({ status, ok: false, json: async () => { throw new SyntaxError('not json') } })

    // 定数の突き合わせ（バンドル外なので import で共有できない）
    const sw0 = loadSw([], () => jsonRes(200, {}))
    const swConst = (name) => vm.runInContext(name, sw0.ctx)
    check('DE 🔴 SW の notifybox URL が constants と一致', swConst('NOTIFYBOX_API') === notifyboxAPI, swConst('NOTIFYBOX_API'))
    check('DE 🔴 SW の notifybox 件数が constants と一致（500 で事故を起こした値）',
        swConst('NOTIFYBOX_ROWS') === notifyboxRows, `sw=${swConst('NOTIFYBOX_ROWS')} / constants=${notifyboxRows}`)
    check('DE 🔴 SW の詳細API URL が constants と一致', swConst('PROGRAM_INFO_API') === liveInfoAPI, swConst('PROGRAM_INFO_API'))

    // 詳細APIの中継
    let sw = loadSw([...KICK_ALL, CAS], () => jsonRes(404, { meta: { status: 404, errorCode: 'NOT_FOUND' } }))
    let res = await sw.send({ type: 'nico:programInfo', id: '351' })
    check('DE SW: 詳細APIを lv 付きで組んで叩く',
        sw.fetchCalls.length === 1 && sw.fetchCalls[0].url === `${liveInfoAPI}/lv351`, sw.fetchCalls.map((c) => c.url).join(','))
    check('DE 🔴 SW: 応答本文をそのまま返す（404 でも読まずに渡す）',
        res && res.ok === true && res.json && res.json.meta.status === 404, JSON.stringify(res))
    check('DE 🔴 SW の中継 → 共通の読み方で「無い」になる（両ページで消す条件が揃う）',
        interpretProgramInfoResponse(res.json).metaStatus === 404)
    const leaked = []
    for (const bad of ['lv351', '35a', '', '../x', 351, null, '1/2']) {
        sw = loadSw([...KICK_ALL, CAS], () => jsonRes(200, {}))
        res = await sw.send({ type: 'nico:programInfo', id: bad })
        if (!(res && res.ok === false && sw.fetchCalls.length === 0)) leaked.push(JSON.stringify(bad))
    }
    check('DE 🔴 SW: 数字以外の id では何も取りに行かない（任意のURLを取れる中継にしない）',
        leaked.length === 0, '取りに行った id: ' + leaked.join(', '))
    sw = loadSw([...KICK_ALL], () => jsonRes(200, {}))
    res = await sw.send({ type: 'nico:programInfo', id: '351' })
    check('DE 🔴 SW: 詳細APIの許可が無ければ取りに行かない',
        res && res.reason === 'no-permission' && sw.fetchCalls.length === 0, JSON.stringify(res))
    sw = loadSw([CAS], () => jsonRes(200, {}))
    res = await sw.send({ type: 'nico:programInfo', id: '351' })
    check('DE SW: Kick 連携が無効なら取りに行かない（origin だけ残っていても）',
        res && res.reason === 'no-permission' && sw.fetchCalls.length === 0, JSON.stringify(res))
    sw = loadSw([...KICK_ALL, CAS], () => htmlRes(404))
    res = await sw.send({ type: 'nico:programInfo', id: '351' })
    check('DE 🔴 SW: JSON でない応答（ゲートウェイの404）は json:null → 答え無し（消さない）',
        res && res.ok === true && res.json === null && interpretProgramInfoResponse(res.json).metaStatus === 0, JSON.stringify(res))

    // notifybox の中継
    const nbBody = { meta: { status: 200 }, data: { notifybox_content: [{ id: '1' }, { id: '2' }] } }
    sw = loadSw([...KICK_ALL, PAPI], () => jsonRes(200, nbBody))
    res = await sw.send({ type: 'nico:notifybox' })
    check('DE SW: notifybox の行をそのまま返す', res && res.ok === true && Array.isArray(res.rows) && res.rows.length === 2, JSON.stringify(res))
    check('DE 🔴 SW: notifybox はログインの cookie を載せて件数つきで叩く',
        sw.fetchCalls.length === 1 && sw.fetchCalls[0].url === `${notifyboxAPI}?rows=${notifyboxRows}`
        && sw.fetchCalls[0].init && sw.fetchCalls[0].init.credentials === 'include',
        JSON.stringify(sw.fetchCalls[0] || {}))
    sw = loadSw([...KICK_ALL], () => jsonRes(200, nbBody))
    res = await sw.send({ type: 'nico:notifybox' })
    check('DE 🔴 SW: notifybox の許可が無ければ取りに行かない',
        res && res.ok === false && sw.fetchCalls.length === 0, JSON.stringify(res))
    sw = loadSw([...KICK_ALL, PAPI], () => htmlRes(404))
    res = await sw.send({ type: 'nico:notifybox' })
    check('DE SW: 未ログイン（404 の HTML）は ok:false（その周期は疑いを立てない）', res && res.ok === false, JSON.stringify(res))
    sw = loadSw([...KICK_ALL, PAPI], () => jsonRes(200, { meta: { status: 500 } }))
    res = await sw.send({ type: 'nico:notifybox' })
    check('DE SW: meta.status が 200 でなければ ok:false', res && res.ok === false, JSON.stringify(res))

    // 足りない origin
    sw = loadSw([...KICK_ALL, LIVE2], () => jsonRes(200, {}))
    res = await sw.send({ type: 'kick:extraPermissions' })
    check('DE 🔴 SW: 足りない origin だけを返す',
        res && res.ok === true && JSON.stringify(res.missing) === JSON.stringify([PAPI, CAS, WEBKICK]), JSON.stringify(res))
    sw = loadSw([LIVE2], () => jsonRes(200, {}))
    res = await sw.send({ type: 'kick:extraPermissions' })
    check('DE 🔴 SW: Kick 連携が無効な人には「足りない」と言わない',
        res && res.ok === true && res.missing.length === 0, JSON.stringify(res))
    sw = loadSw([...KICK_ALL, LIVE2, PAPI, CAS, WEBKICK], () => jsonRes(200, {}))
    res = await sw.send({ type: 'kick:extraPermissions' })
    check('DE SW: 全部そろっていれば空', res && res.missing.length === 0, JSON.stringify(res))
    sw = loadSw([...KICK_ALL, LIVE2, PAPI, CAS], () => jsonRes(200, {}))
    res = await sw.send({ type: 'kick:extraPermissions' })
    check('DE 🔴 SW: 前回（1.21.x）許可した人には web.kick.com だけが足りない',
        res && JSON.stringify(res.missing) === JSON.stringify([WEBKICK]), JSON.stringify(res))

    // 画像の中継（doc/09 項目DG）。web.kick.com は API のホストでもあるので、サムネの形だけ通す。
    const THUMB = 'https://web.kick.com/api/v1/channels/1356658/thumbnail.jpeg?height=720'
    const imgRes = () => ({ status: 200, ok: true, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
    sw = loadSw([...KICK_ALL, WEBKICK], imgRes)
    res = await sw.send({ type: 'img:fetch', url: THUMB + '#cache=123' })
    check('DG 🔴 SW: 表示の印（#cache=）が付いていても中継し、フラグメントは送らない',
        res && res.ok === true && sw.fetchCalls.length === 1 && sw.fetchCalls[0].url === THUMB, JSON.stringify({ res, calls: sw.fetchCalls.map((c) => c.url) }))
    sw = loadSw([...KICK_ALL, WEBKICK], imgRes)
    res = await sw.send({ type: 'img:fetch', url: THUMB })
    check('DG 🔴 SW: 許可があれば web.kick.com のサムネを中継する',
        res && res.ok === true && /^data:image\/jpeg;base64,/.test(res.dataUrl || '') && sw.fetchCalls.length === 1 && sw.fetchCalls[0].url === THUMB,
        JSON.stringify(res))
    sw = loadSw([...KICK_ALL], imgRes)
    res = await sw.send({ type: 'img:fetch', url: THUMB })
    check('DG 🔴 SW: web.kick.com の許可がまだ無ければ取りに行かずに断る（取っても CORS で失敗する）',
        res && res.ok === false && res.reason === 'no-permission' && sw.fetchCalls.length === 0, JSON.stringify(res))
    const notThumb = ['https://web.kick.com/api/v1/user', 'https://web.kick.com/api/v1/channels/1/thumbnail.jpeg?height=720&x=1',
        'https://web.kick.com/api/v1/channels/abc/thumbnail.jpeg', 'https://web.kick.com.evil.test/api/v1/channels/1/thumbnail.jpeg']
    const leakedImg = []
    for (const u of notThumb) {
        sw = loadSw([...KICK_ALL, WEBKICK], imgRes)
        res = await sw.send({ type: 'img:fetch', url: u })
        if (!(res && res.ok === false && res.reason === 'not-allowed' && sw.fetchCalls.length === 0)) leakedImg.push(u)
    }
    check('DG 🔴 SW: web.kick.com はサムネの形だけ通す（API を読める中継にしない）', leakedImg.length === 0, leakedImg.join(' | '))

    // 🔴 追加の許可が通った時に kick.com へ流し込み直さないこと。kickpage.js に二重読み込みの守りは無く、
    //    流し込むと2つ目の実体が動いて取得が二重になる（Kick 連携は ON のままなので既に入っている）。
    sw = loadSw([...KICK_ALL, LIVE2, PAPI, CAS], () => jsonRes(200, {}))
    await settle()
    const injectedAtLoad = sw.injected()
    sw.fireAdded({ permissions: [], origins: [PAPI, CAS] })
    await settle()
    check('DE 🔴 SW: 後から足した origin だけが増えた時は kick.com へ流し込まない（二重に動かない）',
        sw.injected() === injectedAtLoad, `流し込み ${sw.injected() - injectedAtLoad} 回`)
    sw.fireAdded({ permissions: ['cookies', 'scripting'], origins: [...KICK_ALL.slice(2), LIVE2, PAPI, CAS] })
    await settle()
    check('DE SW: Kick 連携を ON にした時は流し込む（従来どおり・空振り防止）',
        sw.injected() === injectedAtLoad + 1, `流し込み ${sw.injected() - injectedAtLoad} 回`)
    sw.fireAdded(undefined)
    await settle()
    check('DE SW: 引数が無い時は流し込まない（壊れ方の軽い側）', sw.injected() === injectedAtLoad + 1)

    // 🔴 kick.com だけ先に許可されていた人が連携を ON にした時（増えるのは cookies や他の origin だけ）。
    //    「kick.com の origin が増えた時だけ流し込む」形だと、開いているタブにサイドバーが入らなかった（2026-10-23 のレビュー）。
    sw = loadSw([...KICK_ALL, LIVE2, PAPI, CAS], () => jsonRes(200, {}))
    await settle()
    const before2 = sw.injected()
    sw.fireAdded({ permissions: ['cookies', 'scripting'], origins: KICK_ALL.slice(3).concat([LIVE2, PAPI, CAS]) })
    await settle()
    check('DE 🔴 SW: kick.com が先に許可済みでも、連携を ON にした時は流し込む',
        sw.injected() === before2 + 1, `流し込み ${sw.injected() - before2} 回`)
    // 連携の権限が1つ増えても、まだそろっていなければ流し込まない（サイドバーが動けない）
    sw = loadSw(KICK_ALL.filter((p) => p !== 'scripting'), () => jsonRes(200, {}))
    await settle()
    const before3 = sw.injected()
    sw.fireAdded({ permissions: ['cookies'], origins: [] })
    await settle()
    check('DE SW: 連携の権限がまだそろっていなければ流し込まない', sw.injected() === before3, `流し込み ${sw.injected() - before3} 回`)

    // --- ⑤ 権限の集合（いちばん危ない罠） ---
    const swKickPerm = vm.runInContext('KICK_PERMISSIONS', sw0.ctx)
    const swExtra = vm.runInContext('EXTRA_ORIGINS', sw0.ctx)
    const swReq = vm.runInContext('KICK_REQUEST_PERMISSIONS', sw0.ctx)
    check('DE （空振り防止）SW の集合を読めている', Array.isArray(swKickPerm.origins) && swKickPerm.origins.length >= 4)
    check('DE 🔴 SW: 確認用の KICK_PERMISSIONS に後から足した origin を混ぜない',
        swExtra.every((o) => !swKickPerm.origins.includes(o)),
        '混ぜると既存の Kick 利用者が全員「未許可」になって連携ごと止まる')
    check('DE 🔴 SW: 要求する集合に papi と api.cas が入っている',
        swReq.origins.includes(PAPI) && swReq.origins.includes(CAS) && swReq.origins.includes(LIVE2))
    const mf = JSON.parse(rdRaw('manifest.json'))
    const optionalHosts = mf.optional_host_permissions || []
    check('DE 🔴 manifest: 要求する origin は全部 optional にある',
        swReq.origins.every((o) => optionalHosts.includes(o)), swReq.origins.filter((o) => !optionalHosts.includes(o)).join(','))
    check('DE 🔴 manifest: 必須のホスト権限にしない（更新で既存ユーザーの拡張が無効化される）',
        !(mf.host_permissions || []).length)

    // options.js を実際に動かす（DOM と chrome を差し替え）
    const optSrc = rdRaw('static/options.js')
    const loadOptions = (granted) => {
        const g = new Set(granted)
        const requests = []
        const els = {}
        const mk = () => ({
            hidden: false, checked: false, textContent: '', disabled: false, handlers: {},
            classList: { toggle() {}, add() {}, remove() {} },
            addEventListener(type, fn) { this.handlers[type] = fn },
        })
        const document = { getElementById: (id) => (els[id] ||= mk()) }
        document.getElementById('kick_extra').hidden = true // マークアップの既定
        document.getElementById('kick_sub').hidden = true
        const noop = { addListener() {} }
        const chrome = {
            runtime: { lastError: undefined, sendMessage(_m, cb) { if (cb) queueMicrotask(() => cb({ ok: true })) } },
            permissions: {
                contains(pp, cb) {
                    const ok = (pp.permissions || []).every((x) => g.has(x)) && (pp.origins || []).every((x) => g.has(x))
                    queueMicrotask(() => cb(ok))
                },
                request(pp, cb) { requests.push(pp); for (const o of pp.origins || []) g.add(o); queueMicrotask(() => cb(true)) },
                remove(_pp, cb) { queueMicrotask(() => cb(true)) },
                onAdded: noop, onRemoved: noop,
            },
        }
        const ctx = vm.createContext({ chrome, document, console, queueMicrotask, setTimeout })
        vm.runInContext(optSrc, ctx)
        return { ctx, els, requests }
    }
    let op = loadOptions([...KICK_ALL, LIVE2])
    await settle()
    check('DE 🔴 設定ページ: Kick 有効で足りない許可がある時は「追加の許可」を出す', op.els.kick_extra.hidden === false)
    op.els.kick_extra_grant.handlers.click()
    // 🔴 同期で見る。await を挟んでから request すると Chrome に拒否される（ボタン操作の文脈から外れる）。
    check('DE 🔴 設定ページ: 「許可する」で、押したその場で足りない分だけを要求する',
        op.requests.length === 1 && JSON.stringify(op.requests[0].origins) === JSON.stringify([PAPI, CAS, WEBKICK]),
        JSON.stringify(op.requests))
    await settle()
    check('DE 設定ページ: 許可されたら「追加の許可」を隠す', op.els.kick_extra.hidden === true)
    op = loadOptions([LIVE2])
    await settle()
    check('DE 🔴 設定ページ: Kick 連携が無効なら出さない', op.els.kick_extra.hidden === true)
    // 理由の出し分け（足りない許可に合わせる）
    op = loadOptions([...KICK_ALL])
    await settle()
    check('DE 🔴 設定ページ: 全部足りない時は理由を両方出す',
        op.els.kick_extra_reason_nico.hidden === false && op.els.kick_extra_reason_kickimg.hidden === false)
    op = loadOptions([...KICK_ALL, LIVE2, PAPI, CAS])
    await settle()
    check('DE 🔴 設定ページ: web.kick.com だけ足りない時は Kick のサムネの理由だけ出す（ニコ生の話をしない）',
        op.els.kick_extra.hidden === false && op.els.kick_extra_reason_nico.hidden === true && op.els.kick_extra_reason_kickimg.hidden === false,
        `nico=${op.els.kick_extra_reason_nico.hidden} kickimg=${op.els.kick_extra_reason_kickimg.hidden}`)
    op = loadOptions([...KICK_ALL, LIVE2, PAPI, CAS, WEBKICK])
    await settle()
    check('DE 設定ページ: 全部そろっていれば出さない', op.els.kick_extra.hidden === true)
    const optReasons = vm.runInContext('EXTRA_REASONS', op.ctx)
    const reasonOrigins = Object.values(optReasons).flat()
    check('DE 🔴 設定ページ: 後から足した origin には全部理由がある（理由の無い許可を求めない）',
        vm.runInContext('EXTRA_ORIGINS', op.ctx).every((o) => reasonOrigins.includes(o)),
        vm.runInContext('EXTRA_ORIGINS', op.ctx).filter((o) => !reasonOrigins.includes(o)).join(', ') || 'ok')
    const optHtml = rdRaw('static/options.html')
    // 🔴 「許可しなくてもこれまでどおり」と書かないこと（2026-12-01・利用者指摘）。web.kick.com を許可しないと
    //    ニコ生ページの Kick の動くサムネは動かない（項目DG）。事実と違ううえ、許可しなくてよいと読める。
    const optJsStrings = stripComments(rdRaw('static/options.js'))
    check('DE 🔴 設定ページ: 「許可しなくてもこれまでどおり」と書かない（事実と違う・許可しなくてよいと読める）',
        !/これまでどおり|従来どおり/.test(rdRaw('static/options.html').replace(/<!--[\s\S]*?-->/g, ''))
        && !/'[^'\n]*(これまでどおり|従来どおり)[^'\n]*'/.test(optJsStrings))
    check('DE 設定ページ: 理由の段落は全部マークアップにあり、既定は hidden',
        Object.keys(optReasons).every((id) => new RegExp('id="' + id + '" hidden').test(optHtml)))
    const optExtra = vm.runInContext('EXTRA_ORIGINS', op.ctx)
    const optKickPerm = vm.runInContext('KICK_PERMISSIONS', op.ctx)
    const optReq = vm.runInContext('KICK_REQUEST_PERMISSIONS', op.ctx)
    check('DE 🔴 設定ページと SW で「後から足した origin」の一覧が一致',
        JSON.stringify(optExtra) === JSON.stringify(swExtra), `options=${JSON.stringify(optExtra)} / sw=${JSON.stringify(swExtra)}`)
    check('DE 🔴 設定ページと SW で要求する集合が一致',
        JSON.stringify(optReq) === JSON.stringify(swReq))
    check('DE 🔴 設定ページ: 確認用の KICK_PERMISSIONS に後から足した origin を混ぜない',
        optExtra.every((o) => !optKickPerm.origins.includes(o)))
    check('DE 設定ページ: マークアップの既定は hidden',
        /<div class="extra" id="kick_extra" hidden>/.test(rdRaw('static/options.html')))

    // --- ⑥ サイドバーの案内（判断・読めない時・保存） ---
    const { shouldShowPermNotice, readMissingPermissions, readPermNoticeDismissed, savePermNoticeDismissed, PERM_NOTICE_KEY }
        = await import('../src/ui/permNotice.js')
    check('DE 案内: 足りない origin があって、まだ閉じていなければ出す',
        shouldShowPermNotice({ missing: [PAPI], dismissed: [] }) === true)
    check('DE 案内: 足りなくなければ出さない', shouldShowPermNotice({ missing: [], dismissed: [] }) === false)
    check('DE 🔴 案内: ×で閉じた origin では二度と出さない', shouldShowPermNotice({ missing: [PAPI, CAS], dismissed: [PAPI, CAS] }) === false)
    check('DE 🔴 案内: 閉じた後に足した origin が足りなければ、また出す',
        shouldShowPermNotice({ missing: [PAPI, CAS], dismissed: [PAPI] }) === true)
    check('DE 🔴 案内: 分からない値（null）では出さない',
        shouldShowPermNotice({ missing: null, dismissed: [] }) === false
        && shouldShowPermNotice({ missing: [PAPI], dismissed: null }) === false && shouldShowPermNotice(null) === false)
    const savedChrome = globalThis.chrome
    try {
        globalThis.chrome = {
            runtime: { id: 'x', get lastError() { return { message: 'boom' } }, sendMessage: (_m, cb) => cb(undefined) },
            storage: { local: { get: (_k, cb) => cb(undefined) } },
        }
        check('DE 🔴 案内: SW が答えない時は null（＝出さない）', (await readMissingPermissions()) === null)
        check('DE 🔴 案内: storage が読めない時は null（＝出さない）', (await readPermNoticeDismissed()) === null)
        globalThis.chrome = undefined
        check('DE 案内: 拡張が無効化されていても投げない',
            (await readMissingPermissions()) === null && (await readPermNoticeDismissed()) === null)
        const store = { [PERM_NOTICE_KEY]: [LIVE2] }
        globalThis.chrome = {
            runtime: { id: 'x', lastError: undefined },
            storage: { local: {
                get: (k, cb) => cb({ [k]: store[k] }),
                set: (o, cb) => { Object.assign(store, o); cb() },
            } },
        }
        await savePermNoticeDismissed([PAPI, CAS])
        check('DE 🔴 案内: 閉じた分は前に閉じた分に足す（上書きすると前の案内が復活する）',
            JSON.stringify(store[PERM_NOTICE_KEY]) === JSON.stringify([LIVE2, PAPI, CAS]), JSON.stringify(store[PERM_NOTICE_KEY]))
        delete store[PERM_NOTICE_KEY]
        check('DE 案内: まだ閉じていなければ空', JSON.stringify(await readPermNoticeDismissed()) === '[]')
    } finally {
        globalThis.chrome = savedChrome
    }
    check('DE 🔴 案内の保存キーは設定ではない（optionKeys に入れない）', !optionKeys.includes(PERM_NOTICE_KEY))

    // --- ⑦ 案内の配線（両ページ・配線は ui/permNotice.js の1つ・項目DH） ---
    const sb = rdRaw('src/render/sidebar.js')
    check('DE 🔴 案内のマークアップの既定は hidden', /<div id="perm_notice" hidden>/.test(sb))
    check('DE 案内の文言', /アップデートで新しい許可が必要になりました/.test(sb) && /id="perm_notice_open"[^>]*>確認する</.test(sb))
    // 吹き出しの部品は Kick連携のお知らせ（項目DA・1.21.1 で撤去）から引き継いで名前を付け替えた。
    // マークアップと CSS で名前がずれると、見た目だけが黙って崩れる。
    const noticeMarkup = (sb.match(/<div id="perm_notice" hidden>[\s\S]*?<\/div>\s*<\/div>/) || [''])[0]
    const bubbleClasses = [...new Set([...noticeMarkup.matchAll(/class="(nns_bubble_\w+)"/g)].map((x) => x[1]))]
    const mainCss = rdRaw('src/styles/main.css')
    check('DE （空振り防止）案内の吹き出しのクラスを拾えている', bubbleClasses.length >= 5, bubbleClasses.join(', '))
    check('DE 🔴 案内の吹き出しのクラスは全部 CSS にある（付け替えでずれていない）',
        bubbleClasses.every((c) => mainCss.includes('.' + c + ' {') || mainCss.includes('.' + c + '::')),
        bubbleClasses.filter((c) => !mainCss.includes('.' + c)).join(', ') || 'ok')
    check('DE 撤去したお知らせ（#kick_intro）は残っていない',
        !/kick_intro/.test(sb) && !/kick_intro/.test(mainCss))
    // 🔴 **配線は ui/permNotice.js の setupPermNotice 1つ。両ページがそれを呼ぶ**（2026-12-01・項目DH）。
    //    以前は kick.com 側にだけ書いてあり、ニコ生ページで使う web.kick.com を足した 1.21.2 で
    //    **ニコ生ページを主に使う人に案内が届かなかった**（利用者報告）。
    const pn = src('ui/permNotice.js')
    const mn = src('main.js')
    check('DE 🔴 ×で閉じる', /perm_notice_close[\s\S]{0,200}?dismissPermNotice\(\)/.test(pn))
    const openBlock = (pn.match(/open\.addEventListener\([\s\S]*?\n {8}\}\)/) || [''])[0]
    check('DE （空振り防止）「確認する」のハンドラを取り出せている', openBlock.length > 40, `${openBlock.length} 文字`)
    check('DE 🔴 「確認する」は設定ページを開く', /kick:openOptions/.test(openBlock))
    check('DE 🔴 「確認する」では閉じない（許可しないまま戻った人に二度と出なくなる）', !/dismissPermNotice/.test(openBlock))
    check('DE 🔴 許可が通ったら消える（権限の変化で読み直す）',
        /msg\.type === 'kick:stateChanged'\) reflectPermNotice\(\)/.test(pn))
    check('DE 別タブで閉じたらこちらも読み直す', /changes\[PERM_NOTICE_KEY\]\) reflectPermNotice\(\)/.test(pn))
    check('DE ページへのリスナーは1回だけ（差し込み直しで積み上げない）', /if \(!globalWired\) \{\s*globalWired = true/.test(pn))
    check('DE 🔴 setupPermNotice は最後に今の状態を反映する（新しい器は hidden で生まれる）',
        /reflectPermNotice\(\)\s*\}\s*$/.test((pn.match(/export function setupPermNotice\(\) \{[\s\S]*?\n\}/) || [''])[0]))
    // 🔴 先に始まった読み直しが×の後に終わっても、閉じた案内を出し直さない（2026-10-23 のレビュー）。
    const reflectBody = (pn.match(/export async function reflectPermNotice\(\) \{[\s\S]*?\n\}/) || [''])[0]
    const dismissBody = (pn.match(/export function dismissPermNotice\(\) \{[\s\S]*?\n\}/) || [''])[0]
    check('DE （空振り防止）読み直しと×の本体を取り出せている', reflectBody.length > 80 && dismissBody.length > 40)
    check('DE 🔴 読み直しは最後に始まった1回だけ反映する',
        /const gen = \+\+permNoticeGen/.test(reflectBody)
        && reflectBody.indexOf('if (gen !== permNoticeGen) return') > reflectBody.indexOf('await Promise.all')
        && reflectBody.indexOf('if (gen !== permNoticeGen) return') < reflectBody.indexOf('setPermNoticeVisible('))
    check('DE 🔴 ×は走っている読み直しを無効にする', /permNoticeGen\+\+/.test(dismissBody))
    // 両ページの配線
    check('DE 🔴 kick.com は差し込み直すたびに setupPermNotice を呼ぶ',
        /wireControls\(root\)\s*setupPermNotice\(\)/.test(kick))
    check('DE 🔴 ニコ生ページも setupPermNotice を呼ぶ（web.kick.com はニコ生ページで使う許可・項目DH）',
        /reflectOptions\(\);\s*setupPermNotice\(\);/.test(mn) && /import \{ setupPermNotice \} from '\.\/ui\/permNotice\.js'/.test(mn))
    check('DE 🔴 各ページは自前で配線しない（片方にだけ書くと、また片方が抜ける）',
        !/perm_notice|reflectPermNotice|dismissPermNotice|permNoticeGen/.test(kick)
        && !/perm_notice|reflectPermNotice|dismissPermNotice|permNoticeGen/.test(mn))

    // ⑧ setupPermNotice を偽の DOM で実際に動かす（どちらのページでも同じ関数が動く）
    {
        const { setupPermNotice } = await import('../src/ui/permNotice.js')
        const { installMockDom, createElement } = await import('./mock-dom.mjs')
        const savedChrome2 = globalThis.chrome
        const dom = installMockDom()
        const sent = []
        const stored = {}
        let missingNow = [WEBKICK]
        globalThis.chrome = {
            runtime: {
                id: 'test', lastError: undefined,
                sendMessage: (msg, cb) => {
                    sent.push(msg.type)
                    if (msg.type === 'kick:extraPermissions') queueMicrotask(() => cb({ ok: true, granted: true, missing: missingNow }))
                    else if (cb) queueMicrotask(() => cb({ ok: true }))
                },
                onMessage: { addListener: (fn) => { globalThis.__permMsgListener = fn } },
            },
            storage: {
                local: {
                    get: (k, cb) => queueMicrotask(() => cb({ [k]: stored[k] })),
                    set: (o, cb) => { Object.assign(stored, o); queueMicrotask(() => cb && cb()) },
                },
                onChanged: { addListener: () => {} },
            },
        }
        try {
            const notice = createElement('div'); notice.id = 'perm_notice'; notice.hidden = true
            const closeBtn = createElement('button'); closeBtn.id = 'perm_notice_close'
            const openBtn = createElement('button'); openBtn.id = 'perm_notice_open'
            notice.appendChild(closeBtn); notice.appendChild(openBtn); dom.root.appendChild(notice)
            const ev = { preventDefault() {}, stopPropagation() {} }
            setupPermNotice()
            await settle()
            check('DE 🔴 案内（実動）: 足りない許可があれば吹き出しが出る', notice.hidden === false, `hidden=${notice.hidden}`)
            openBtn.fire('click', ev)
            await settle()
            check('DE 🔴 案内（実動）:［確認する］は設定ページを開き、吹き出しは閉じない',
                sent.includes('kick:openOptions') && notice.hidden === false, `${sent.join(',')} hidden=${notice.hidden}`)
            closeBtn.fire('click', ev)
            await settle()
            check('DE 🔴 案内（実動）:［×］で閉じて、閉じた origin を保存する',
                notice.hidden === true && JSON.stringify(stored.permNoticeDismissedOrigins) === JSON.stringify([WEBKICK]),
                `hidden=${notice.hidden} saved=${JSON.stringify(stored.permNoticeDismissedOrigins)}`)
            // 許可が通った（権限の変化が届いた）ら読み直して消える
            stored.permNoticeDismissedOrigins = []
            notice.hidden = false
            missingNow = []
            if (typeof globalThis.__permMsgListener === 'function') globalThis.__permMsgListener({ type: 'kick:stateChanged', granted: true })
            await settle()
            check('DE 🔴 案内（実動）: 許可が通ったら（kick:stateChanged）読み直して消える', notice.hidden === true, `hidden=${notice.hidden}`)
        } finally {
            dom.restore()
            globalThis.chrome = savedChrome2
            delete globalThis.__permMsgListener
        }
    }
}

/**
 * CZ: 設定の書き戻しが失敗しても、読み取れた設定を捨てないこと（doc/09 項目CZ）。
 *
 * 🔴 症状は**「同時視聴者数と経過時間を両方ONにしているのに、全番組で出ない回がある。
 *    ページ読み込みのタイミング次第で出たり出なかったり」**（2026-08-17・利用者報告）。
 *
 * 表示の判定は `<html>` のクラス（`nns-show-viewers` / `nns-show-elapsed`）だけで、
 * それを付けるのは `reflectOptions()` の2行。渡る `options` が既定に落ちると
 * **両方まとめて・全番組で**出なくなる。既定はどちらも OFF だから。
 *
 * `getOptions` は「読み取り」と「既定値の焼き付け（書き戻し）」を**同じ try に入れていた**ため、
 * 書き戻しがこけただけで読めていた設定を捨てて既定を返していた。
 * 書き戻しは次回を速くするための副作用で、戻り値の正しさとは関係が無い。
 *
 * ⚠️ **正規表現で見ない。** 実際に set を失敗させて戻り値を確かめる。
 */
async function optionsSurviveWritebackFailure() {
    console.log('=== CZ 書き戻しが失敗しても設定を捨てないこと ===')
    const saved = { chrome: globalThis.chrome, document: globalThis.document }
    // `<html>` の代わり。**実物の applyShow*() を通して印が付くところまで見る**ため。
    // 設定値の比較だけで止めると、反映側の向きが逆になっても素通りする。
    const htmlClasses = new Set()
    globalThis.document = {
        documentElement: {
            classList: {
                toggle: (name, on) => { if (on) htmlClasses.add(name); else htmlClasses.delete(name) },
                contains: (name) => htmlClasses.has(name),
            },
        },
    }
    const store = { showViewerCount: 'on', showElapsedTime: 'on', sidebarTheme: 'dark' }
    // 既定は「両方 OFF」。ここが実際の既定と同じであることが、この検査の意味そのもの。
    const defaults = { showViewerCount: 'off', showElapsedTime: 'off', sidebarTheme: 'light' }
    let getFails = false
    let setFails = false
    globalThis.chrome = {
        runtime: { id: 'test-extension-id', lastError: null, getURL: (p) => p },
        storage: {
            local: {
                // ⚠️ 実装は `get(callback)` の**1引数**で呼ぶ。第2引数を前提にすると
                //    cb が undefined になり、全項目が「前提」から落ちる（実際に踏んだ）。
                get(keys, cb) {
                    const done = typeof keys === 'function' ? keys : cb
                    if (getFails) {
                        globalThis.chrome.runtime.lastError = { message: 'read failed (test)' }
                        done({})
                        globalThis.chrome.runtime.lastError = null
                        return
                    }
                    done(structuredClone(store))
                },
                set(obj, cb) {
                    if (setFails) {
                        globalThis.chrome.runtime.lastError = { message: 'write failed (test)' }
                        cb()
                        globalThis.chrome.runtime.lastError = null
                        return
                    }
                    for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v)
                    cb()
                },
            },
            onChanged: { addListener: () => {} },
        },
    }
    try {
        const { getOptions } = await import('../src/services/storage.js')
        const { isViewerCountVisible, applyShowViewerCount, SHOW_VIEWERS_CLASS } = await import('../src/ui/viewerCount.js')
        const { isElapsedTimeVisible, applyShowElapsedTime, SHOW_ELAPSED_CLASS } = await import('../src/ui/elapsedTime.js')
        // main.js / kickPage.js の reflectOptions がやっているのと同じ2行。
        const reflect = (o) => {
            applyShowViewerCount(o.showViewerCount)
            applyShowElapsedTime(o.showElapsedTime)
        }

        const ok = await getOptions(defaults)
        check('CZ 前提: 普通に読めれば保存値が返る',
            ok.showViewerCount === 'on' && ok.showElapsedTime === 'on', JSON.stringify(ok))

        setFails = true
        const afterWriteFail = await getOptions(defaults)
        check('CZ 🔴 書き戻しが失敗しても、読めた設定をそのまま返す',
            afterWriteFail.showViewerCount === 'on' && afterWriteFail.showElapsedTime === 'on',
            JSON.stringify(afterWriteFail) + '（既定へ落ちると全番組で両方とも出なくなる）')
        // 症状そのもの（画面に出るか）まで繋げて見る。設定値の比較だけだと、
        // 表示判定の向きが逆になった時に素通りする。
        check('CZ 🔴 その戻り値で「出す」と判定される',
            isViewerCountVisible(afterWriteFail.showViewerCount)
            && isElapsedTimeVisible(afterWriteFail.showElapsedTime))
        // 🔴 症状そのもの（<html> に印が付くか）まで通す。ここが利用者の見ている場所。
        htmlClasses.clear()
        reflect(afterWriteFail)
        check('CZ 🔴 その戻り値で <html> に両方の印が付く（＝画面に出る）',
            htmlClasses.has(SHOW_VIEWERS_CLASS) && htmlClasses.has(SHOW_ELAPSED_CLASS),
            `付いた印: ${[...htmlClasses].join(',') || '(無し)'}`)
        check('CZ 書き戻しが失敗しても他の設定も生きている',
            afterWriteFail.sidebarTheme === 'dark', afterWriteFail.sidebarTheme)
        setFails = false

        // 読めなかった時だけ既定へ倒す（ここを消すと、storage が壊れた時に undefined が流れる）
        getFails = true
        const afterReadFail = await getOptions(defaults)
        check('CZ 🔴 読み取りが失敗した時は既定へ倒す（ここは従来どおり）',
            afterReadFail.showViewerCount === 'off' && afterReadFail.showElapsedTime === 'off',
            JSON.stringify(afterReadFail))
        // 🔴 既定へ倒す時は**控えを返す**こと。呼び出し元は戻り値を options として持ち回り、
        //    storage.onChanged で書き換えるので、既定オブジェクトそのものだと汚染される。
        afterReadFail.showViewerCount = 'on'
        check('CZ 🔴 既定へ倒した戻り値を書き換えても、渡した既定は汚れない',
            defaults.showViewerCount === 'off', `defaults=${defaults.showViewerCount}`)
        getFails = false

        // 🔴 **鎖の真ん中を縛る。** ここまでで「getOptions が正しい値を返す」と
        //    「applyShow*() が印を付ける」は固定できたが、**その2つを繋ぐ
        //    `applyShow*(options.showX)` の1行**はどこも見ていなかった。
        //    実際に `main.js` を `applyShowElapsedTime("off")` へ壊しても全項目合格した
        //    （2026-08-17 のレビューで発見）。利用者の症状そのものの形なのに素通りしていた。
        //    ⚠️ **形を細かく縛らないこと。** 一度 `fn(<変数>.<設定名>)` に完全一致させる形で書いたが、
        //       それだと `fn(changes.showElapsedTime.newValue)` のような**正当な書き方まで NG** になる。
        //       捕まえたいのは「直書き」なので、見るのは次の2つだけにする:
        //         ① どの呼び出しにもリテラルを渡していないこと（これが壊れ方そのもの）
        //         ② 設定名のプロパティから採っている呼び出しが1つ以上あること（配線が在ること）
        const { readFileSync } = await import('fs')
        const rd = (f) => stripComments(readFileSync(new URL('../src/' + f, import.meta.url), 'utf8'))
        for (const [page, file] of [['ニコ生', 'main.js'], ['kick.com', 'kickPage.js']]) {
            const t = rd(file)
            for (const fn of ['applyShowViewerCount', 'applyShowElapsedTime']) {
                const key = fn.replace('apply', '')                       // ShowViewerCount
                const prop = key.charAt(0).toLowerCase() + key.slice(1)   // showViewerCount / showElapsedTime
                const all = (t.match(new RegExp(fn + '\\(', 'g')) || []).length
                const literal = (t.match(new RegExp(fn + '\\(\\s*[\'"`]', 'g')) || []).length
                const fromSetting = (t.match(new RegExp(fn + '\\([^)]*\\.' + prop, 'g')) || []).length
                check(`CZ 🔴 ${page}の ${fn} に直書きの値を渡していない`,
                    all >= 2 && literal === 0,
                    `呼び出し ${all} 箇所 / 直書き ${literal} 箇所（1つでも混ざると、その設定はその経路で永久に効かない）`)
                check(`CZ ${page}の ${fn} が .${prop} から値を採っている`,
                    fromSetting >= 1, `${fromSetting} 箇所`)
            }
        }
    } finally {
        globalThis.chrome = saved.chrome
        globalThis.document = saved.document
    }
}

/**
 * CP: 設定の保存が「設定以外」を巻き込まないか（doc/09 項目CP）。
 *
 * 🔴 症状は**おすすめ順の点数が急に0に戻る**で、エラーは出ない。原因は
 *    `getOptions` が `chrome.storage.local.get()` をキー未指定で呼ぶため
 *    戻り値が storage 全体（視聴履歴を含む）であること。それを `options` として
 *    持ち回り、`saveOptions` が丸ごと書き戻すと、**ページを開いた時点まで巻き戻る。**
 *
 * 正規表現ではなく**実際に書き戻して確かめる**。chrome.storage.local を本物と同じ
 * 「キー単位マージ」で作り、getOptions → recordWatch → saveOptions を実コードで順に呼ぶ。
 */
async function optionsPersistScope() {
    console.log('=== CP 設定の保存が視聴履歴を巻き込まないか ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')

    const saved = { chrome: globalThis.chrome, performance: globalThis.performance }
    const store = {}
    globalThis.chrome = {
        runtime: { id: 'test-extension-id', lastError: null, getURL: (p) => p },
        storage: {
            local: {
                // キー未指定は全件、文字列/配列はそのキーだけ。本物と同じ振る舞い。
                get(keys, cb) {
                    if (typeof keys === 'function') { keys(structuredClone(store)); return }
                    const out = {}
                    for (const k of (Array.isArray(keys) ? keys : [keys])) {
                        if (k in store) out[k] = structuredClone(store[k])
                    }
                    if (typeof cb === 'function') { cb(out); return }
                    return Promise.resolve(out)
                },
                // 🔴 set は**渡したキーだけ**を差し替える（本物と同じ）。全消しではない。
                set(obj, cb) {
                    for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v)
                    if (typeof cb === 'function') cb()
                    return Promise.resolve()
                },
                remove(k) { delete store[k]; return Promise.resolve() },
            },
            onChanged: { addListener: () => {} },
        },
    }
    globalThis.performance = { getEntriesByType: () => [{ type: 'navigate' }] }

    try {
        const { getOptions, saveOptions } = await import('../src/services/storage.js')
        const { recordWatch, getWatchPoints, loadWatchHistory } = await import('../src/services/watchHistory.js')
        const { optionKeys } = await import('../src/config/constants.js')

        // 前のセッションで貯まっていた点数
        store.watchCounts = { 'nico:1111': { points: 4, lastAt: 1 } }

        const defaults = { programsSort: 'newest', sidebarTheme: 'light' }
        const options = await getOptions(defaults)

        check('CP 前提: getOptions は storage 全体を返す（＝設定以外も混ざる）',
            'watchCounts' in options,
            'ここが false になったら getOptions の仕様が変わっている。CP の前提を書き直すこと')

        await loadWatchHistory()
        await recordWatch('nico:2222')   // 初見の配信者を1回見た
        await recordWatch('nico:1111')   // 前から見ている配信者も1回
        const beforeSave = [getWatchPoints('nico:2222'), getWatchPoints('nico:1111')]
        check('CP 前提: 視聴を記録すると点数が増える', beforeSave[0] === 1 && beforeSave[1] === 5,
            `2222=${beforeSave[0]} 1111=${beforeSave[1]}`)

        // 設定を1つ変えて保存する（かつては人気順の基準スライダーが 400ms 後にやっていた）
        options.sidebarTheme = 'dark'
        await saveOptions(options)

        // 🔴 本命。storage 側が巻き戻っていないこと。
        const after = store.watchCounts || {}
        check('CP 🔴 設定を保存しても視聴点数が巻き戻らない',
            (after['nico:2222'] || {}).points === 1 && (after['nico:1111'] || {}).points === 5,
            `保存後: ${JSON.stringify(after)}`)

        // 設定そのものはちゃんと保存されている（巻き込み防止で保存が死んでいないか）
        check('CP 設定は保存されている', store.sidebarTheme === 'dark',
            `sidebarTheme=${store.sidebarTheme}`)
        check('CP UI状態（開閉・幅）は設定として書かない',
            !('isOpenSidebar' in store) && !('sidebarWidth' in store),
            `${Object.keys(store).join(', ')}`)

        // getOptions 自身の書き戻しも同じ関所を通ること（ページを開くだけで巻き戻らない）
        store.watchCounts = { 'nico:3333': { points: 9, lastAt: 2 } }
        const stale = await getOptions(defaults)
        stale.programsSort = 'recommend'
        await recordWatch('nico:3333')
        await getOptions(defaults)   // 別ページを開いた／読み直した
        check('CP 🔴 getOptions の書き戻しでも視聴点数が巻き戻らない',
            (store.watchCounts['nico:3333'] || {}).points === 10,
            `${JSON.stringify(store.watchCounts)}`)

        // --- 一覧の取りこぼし（設定を足してここへ足し忘れると、その設定だけ保存されない） ---
        const keysOf = (txt) => {
            const m = txt.match(/defaultOptions = \{([\s\S]*?)\n\}/)
            return m ? [...m[1].matchAll(/^\s{4}([A-Za-z0-9_]+):/gm)].map((x) => x[1]) : []
        }
        for (const [name, file] of [['ニコ生', 'main.js'], ['kick.com', 'kickPage.js']]) {
            const declared = keysOf(rd(file))
            check(`CP ${name}ページの既定値を拾えている`, declared.length >= 10, `${declared.length} 個`)
            const missing = declared.filter((k) => !optionKeys.includes(k))
            check(`CP ${name}ページの設定が全て optionKeys に載っている`, missing.length === 0,
                `漏れ: ${missing.join(', ') || 'なし'}。載せ忘れるとその設定だけ無言で保存されない`)
        }

        // --- 関所を迂回する経路が無いか ---
        const st = stripComments(rd('services/storage.js'))
        check('CP 関所は1つだけ（pickOptionKeys）',
            (st.match(/function pickOptionKeys\(/g) || []).length === 1)
        check('CP getOptions の書き戻しが関所を通る',
            /chrome\.storage\.local\.set\(pickOptionKeys\(merged\)/.test(st),
            'ページを開くだけで storage 全体を書き戻すと、他タブの書き込みを巻き戻す')
        check('CP saveOptions が関所を通る',
            /const toSave = pickOptionKeys\(options\)/.test(st),
            '{ ...options } に戻すと、設定を1つ変えるだけで視聴履歴が巻き戻る')
        // 🔴 関所を通さない set が新しく足されていないか。通してよいのは3つの形だけ:
        //      pickOptionKeys(...)  … 関所そのもの
        //      { ... }              … 単一キーの専用関数（setIsOpenSidebar / setSidebarWidth）
        //      toSave               … 直前の行が pickOptionKeys 由来（上の検査が固定している）
        //    ⚠️ toSave を許すのは**上の「saveOptions が関所を通る」と対**。あちらが落ちれば
        //       こちらの免除は根拠を失うので、片方だけ通ることはない。
        const rawSets = [...st.matchAll(/chrome\.storage\.local\.set\(([^\n]*)/g)]
            .map((m) => m[1].trim())
            .filter((a) => !/^(pickOptionKeys\(|\{|toSave[,)])/.test(a))
        check('CP 関所を迂回して set しているところが無い', rawSets.length === 0,
            rawSets.join(' / ') || 'なし')
    } finally {
        globalThis.chrome = saved.chrome
        globalThis.performance = saved.performance
    }
}

async function bothPagesSameSpec() {
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const kp = rd('kickPage.js')
    const kpc = stripComments(kp)
    const mn = stripComments(rd('main.js'))
    const lm = stripComments(rd('managers/LoadingManager.js'))
    const um = stripComments(rd('managers/UpdateManager.js'))
    const sb = rd('render/sidebar.js')
    console.log('=== BN 両ページで同じ仕様になっているか ===')

    // --- 更新ボタンのローディング表示 ---
    check('BN ローディング表示の実装は sidebar.js に1つだけ',
        (sb.match(/export function setReloadButtonLoading\(/g) || []).length === 1)
    // 🔴 実装が1つでも、他所が直接 class を触っていれば意味が無い。そちらも見る。
    const touchers = []
    for (const f of await listSrcFiles()) {
        const t = stripComments(readFileSync(f, 'utf8'))
        if (/classList\.(add|remove|toggle)\(\s*'loading'/.test(t)) touchers.push(f.split(/[\\/]/).pop())
    }
    check('BN ローディングの class を直接触るのは sidebar.js だけ',
        touchers.length === 1 && touchers[0] === 'sidebar.js', touchers.join(',') || 'なし')
    check('BN ニコ生ページはその実装を使う', /setReloadButtonLoading\(/.test(lm))
    check('BN kick.com ページはその実装を使う', /setReloadButtonLoading\(/.test(kpc))

    // 🔴 消灯は finally に置くこと。途中で throw した時に**スピナーが点きっぱなし**になり、
    //    多重防止のフラグも下りず、そのページでは更新が二度と通らなくなる。
    // ⚠️ 範囲は refreshPrograms の中だけ。60秒で見捨てる処理（doc/09 項目DJ-11）にも消灯があり、
    //    ファイル全体の最初の消灯を見ると、finally から消しても合格してしまう。
    const refreshBody = kpc.slice(kpc.indexOf('async function refreshPrograms()'), kpc.indexOf('async function refreshProgramsInner('))
    const finBody = refreshBody.slice(Math.max(0, refreshBody.indexOf('} finally {')))
    check('BN kick.com のスピナー消灯は finally の中（例外で点きっぱなしにしない）',
        refreshBody.includes('} finally {') && /setReloadButtonLoading\(false\)/.test(finBody),
        `更新の本体 ${refreshBody.length} 文字`)
    check('BN kick.com は多重実行を防ぐ', /if \(isRefreshing\) return/.test(kpc))
    check('BN 最低表示時間は両ページ共通の定数から取る',
        /minLoadingDurationMs/.test(kpc) && /minLoadingDurationMs/.test(mn),
        'ここが数値リテラルだと片方だけ変わる')

    // --- 「自動で開く」の解釈 ---
    check('BN 「自動で開く」の解釈は sidebar.js に1つだけ',
        (sb.match(/export function shouldOpenSidebarAtStart\(/g) || []).length === 1)
    for (const [name, t] of [['ニコ生', mn], ['kick.com', kpc]]) {
        check(`BN ${name}ページは「自動で開く」の共有実装を使う`,
            /shouldOpenSidebarAtStart\(/.test(t) && !/autoOpen == '1'/.test(t),
            '自前で条件を書くと、片方だけ「ON」が効かない状態になる')
    }

    // --- kick.com 側にだけ無かった配線 ---
    for (const [what, re, why] of [
        ['境界線ドラッグで幅を変えられる', /addEventListener\('pointerdown'/, 'ニコ生の enableSidebarLine 相当'],
        ['開くと矢印の向きが変わる', /sidebar_arrow_re/, 'ニコ生と同じクラスを使う'],
        ['開くと境界線がリサイズカーソルになる', /col_resize/, '掴めることに気付けない'],
        ['Esc で設定を閉じる', /'Escape'/, 'ニコ生ページと同じ'],
        // 2026-08-10: `#api_error` を直接触るのをやめ、共有の `setNicoNotice` に寄せた（項目CH）。
        // 語を `api_error` のままにすると、共有関数へ移した瞬間に**実装は正しいのに落ちる**。
        ['取得できない時に案内を出す', /setNicoNotice\(/, 'ニコ生ページと同じ場所・同じ関数で出す'],
        ['Kick のログイン切れを知らせる', /setKickNotice/, 'ニコ生ページ側にだけ入れると kick.com で気付けない'],
    ]) {
        check(`BN kick.com ${what}`, re.test(kpc), why)
    }

    // --- 取得失敗を「0件」と混同していないか ---
    // 🔴 これを混同すると、片方のAPIが一瞬落ちただけでそのサービスのカードが全部消え、
    //    次の周期で戻る＝リストが点滅する。
    check('BN kick.com はニコ生の取得失敗と0件を区別する',
        /ok: false, programs: \[\]/.test(kpc) && /ok: true, programs:/.test(kpc),
        '両方 [] を返すと「取れなかった」が「居なかった」になる')
    check('BN kick.com は取得できなかったサービスの前回結果を据え置く',
        // Kick の据え置き・連携OFF の判断は両ページ共通の1関数（doc/09 項目DJ-1。振る舞いは DJ の検査が見る）
        /kickProgramsForCycle\(kickRes, lastKickPrograms\)/.test(kpc)
        // ⚠️ ニコ生は notifybox との和集合（doc/09 項目DF）。**両方取れなかった周期だけ**据え置く
        //    （ニコ生ページの bothFailed と同じ）。取れた周期は和集合→終了確認を通してから使う。
        && /const nicoBothFailed = !nicoFetched && !Array\.isArray\(notifyList\)/.test(kpc)
        && /nicoBothFailed\s*\?\s*lastNicoPrograms/.test(kpc))
    // 🔴 取れなかった周期に空へ落とすと、Kick のカードが全部消えて次の周期で戻る＝点滅する。
    //    2026-08-07 まで**ニコ生ページ側だけ**が空に落としていた（kick.com 側は据え置き）。
    check('BN ニコ生ページも Kick の取得失敗で据え置く（点滅させない）',
        /kickProgramsForCycle\(kickResult, this\._kickPrograms\)/.test(um),
        '空に落とすと、一瞬の失敗のたびに Kick のカードが消えて戻る')
    check('BN kick.com は据え置いた値で保存を上書きしない',
        // ⚠️ 保存するのは取れた周期のフォローAPIの結果だけ（和集合は前回値を含む・doc/09 項目DF）。
        /if \(nicoRes\.ok && nicoRes\.programs\.length\) upsertProgramInfos\(nicoRes\.programs\)/.test(kpc),
        '同じ値で上書きすると差分が 0 になり、盛り上がりが実際より低く出る')

    // --- document へ張るリスナーが積み上がらないか ---
    // kick.com は SPA でサイドバーごと差し込み直す。root の中のリスナーは一緒に消えるが、
    // document へ張ったものは残る。
    const docListeners = (kpc.match(/document\.addEventListener\(/g) || []).length
    check('BN kick.com が document へ張るリスナーには張り直しの歯止めがある',
        docListeners === 0 || /escKeyWired/.test(kpc),
        `document へ ${docListeners} 件。差し込み直しのたびに増えないこと`)
}

/**
 * 「セレクタ { 宣言 }」に割る。kickPage.css は入れ子（@media 等）を使っていない前提。
 * 使う側でルール数を確かめること（0件なら割れていない＝検査が空振りしている）。
 */
function cssRules(text) {
    const src = text.replace(/\/\*[\s\S]*?\*\//g, '')
    const out = []
    const re = /([^{}]+)\{([^{}]*)\}/g
    let m
    while ((m = re.exec(src))) out.push({ sel: m[1].trim().replace(/\s+/g, ' '), body: m[2] })
    return out
}

/**
 * BO. kick.com のサイドバーは**1枚の箱として動く**か。
 *
 * 中身（#sidebar）と境目ライン（#sidebar_line）を別々にアニメーションさせると、
 * 開閉の 180ms のあいだにメインスレッドが詰まった時に**分離して見える**。
 * `transform` はコンポジタで進み、`left` はメインスレッドでしか進まないため。
 * 2026-08-07 まで実際にそうなっており、利用者の実機で「まれに分離する」として出た。
 *
 * 直し方は「動く要素を1つに減らす」。root だけを動かし、中身とラインはその箱に貼り付ける。
 * ここで守るのは **kickPage.css の中でアニメーションする要素が root と body だけ**という一点。
 */
async function kickSidebarMovesAsOnePiece() {
    const { readFileSync } = await import('fs')
    const css = readFileSync(new URL('../src/styles/kickPage.css', import.meta.url), 'utf8')
    const kpc = stripComments(readFileSync(new URL('../src/kickPage.js', import.meta.url), 'utf8'))
    console.log('=== BO kick.com のサイドバーが1枚で動くか ===')

    const rules = cssRules(css)
    // 🔴 空振り防止。割れていなければ以下の検査は全部「見つからないから合格」になる。
    check('BO kickPage.css をルールに割れている', rules.length >= 10, `${rules.length} 件`)

    // --- アニメーションする要素は root と body だけ ---
    const animated = rules
        .filter((r) => /transition\s*:/.test(r.body) && !/transition\s*:\s*none/.test(r.body))
        .map((r) => r.sel)
        .sort()
    // 期待値は**べた書き**。実装から作ると、実装が変わった時に一緒に動いて何も検査しなくなる。
    const want = ['#niconamasidebar-kick-root', 'body']
    check('BO 開閉でアニメーションするのは root とページ本体だけ',
        animated.length === want.length && animated.every((s, i) => s === want[i]),
        `実際: ${animated.join(' / ') || 'なし'}`)

    // --- 中身とラインを個別に動かしていないか ---
    const perPart = rules.filter((r) => /#sidebar(_line)?\b/.test(r.sel))
    check('BO 中身とラインを指すルールがある（空振りしていない）', perPart.length >= 3, `${perPart.length} 件`)
    for (const r of perPart) {
        check(`BO 個別に transform を持たない: ${r.sel}`,
            !/(^|[;{\s])transform\s*:/.test(r.body),
            'root と別に動くと、詰まった時に分離する')
        check(`BO 個別に位置のアニメを持たない: ${r.sel}`,
            !/transition\s*:/.test(r.body) || /transition\s*:\s*none/.test(r.body),
            'left / transform のどちらで動かしても、root と足並みが揃わない')
    }
    check('BO 開いた時に中身やラインを個別に動かすルールが無い',
        !rules.some((r) => /\.is-open/.test(r.sel) && /#sidebar/.test(r.sel)),
        '.is-open で動かしてよいのは root だけ')

    // --- 貼り付き方 ---
    const rootRule = rules.find((r) => r.sel === '#niconamasidebar-kick-root')
    check('BO root 自体が動く箱になっている',
        !!rootRule && /transform\s*:\s*translateX/.test(rootRule.body) && /position\s*:\s*fixed/.test(rootRule.body))
    check('BO 閉じている時にラインが切られない（root は overflow: visible）',
        !!rootRule && /overflow\s*:\s*visible/.test(rootRule.body),
        '切ると閉じた時にラインが消え、二度と開けなくなる')
    const lineRule = rules.find((r) => r.sel === '#niconamasidebar-kick-root #sidebar_line')
    check('BO ラインは root の右隣に貼り付く（left: 100%）',
        !!lineRule && /left\s*:\s*100%/.test(lineRule.body) && /position\s*:\s*absolute/.test(lineRule.body),
        'fixed のまま独立した座標を持つと、また分離する')

    // --- ハンドルとページ本体の間の余白 ---
    // ラインは [W, W+5]、その中の開閉ボタンは [W, W+20] に居る。W だけ寄せると被る。
    // 閉じている時もハンドルは残る（[0,5] と [0,20]）ので、0 にすると同じく被る。
    check('BO 余白の定数は constants.js に1つだけ',
        (readFileSync(new URL('../src/config/constants.js', import.meta.url), 'utf8')
            .match(/export const kickContentGap\s*=/g) || []).length === 1)
    // 🔴 開いていても閉じていても余白を足すこと。`kickContentGap` が三項の**外**に無いと、
    //    閉じた時に 0 になってハンドルがコンテンツに被る。
    check('BO 閉じていてもハンドルのぶんを空ける',
        /\(isOpen \? currentWidth\(\) : 0\) \+ kickContentGap/.test(kpc),
        '余白を三項の中に入れると、閉じた時に 0 になって被りが戻る')
    // 🔴 **書き方ではなく意図で縛ること。** 以前は `const want = isActive` という字面で
    //    見ており、条件を1つ足した（重ねる設定のとき外す）だけで落ちた。
    //    守りたいのは「**閉じただけでは外さない**」＝この条件が `isOpen` を見ないこと。
    const wantCond = (kpc.match(/const want = ([^\n]*)/) || [])[1] || ""
    check('BO ページの寄せを外すのは連携を切った時だけ（閉じただけでは外さない）',
        wantCond.includes('isActive') && !wantCond.includes('isOpen'),
        `条件: ${wantCond} / isOpen で分岐すると、閉じた瞬間にページが 100vw へ戻ってハンドルの下へ潜り込む`)

    // --- DC: モーダルが body へ書き戻す左の余白を押さえる（2026-08-20・利用者報告） ---
    // 🔴 Kick のモーダルはスクロールを止める時、**body の左端を測って同じ値を左の余白へ書き戻す。**
    //    向こうは同時に `margin-left: 0` も書くが、**こちらの margin はインラインなので勝って残る。**
    //    結果、帯の幅が2つ効いて中身が 2×W まで押し出される（実測: 674 が 1348 に）。
    // ⚠️ **関数の中身を取り出してから見る。** ファイル全体で見ると、別の場所に同じ字面があるだけで
    //    通ってしまう。取り出しに失敗した時に黙って通らないよう、長さも見る（空振り防止）。
    const shiftFn = (kpc.match(/function applyShift\(\)[\s\S]*?\n}/) || [])[0] || ''
    check('DC 検査が applyShift() を取り出せている（空振り防止）',
        shiftFn.length > 200 && shiftFn.includes('reservedWidth()'), `${shiftFn.length} 文字`)
    check('DC body の左の余白を 0 で押さえている',
        /setProperty\('padding-left',\s*'0px',\s*'important'\)/.test(shiftFn),
        '向こうの規則に勝つにはインラインの !important が要る。無いと中身が 2×W まで押し出される')
    check('DC 🔴 押さえる条件は寄せと同じものから導いている',
        /want\.marginLeft !== ''/.test(shiftFn),
        '別条件を書くと、寄せの条件を変えた時にここだけ取り残される')
    check('DC 寄せていない時は外す（Kick 本来の余白を奪わない）',
        /removeProperty\('padding-left'\)/.test(shiftFn),
        '連携を切った後も 0 が残ると、Kick が自分で付けた左の余白を奪ったままになる')
    // 🔴 右と上は**本物のスクロールバー補正**。奪うと、スクロールバーが消えるぶんの
    //    ガタつきを向こうが直せなくなる。こちらが困っているのは左だけ。
    check('DC 触るのは左だけ（スクロールバー補正は残す）',
        !/padding-right|padding-top|padding-bottom|paddingRight|paddingTop/.test(kpc),
        'kickPage.js が左以外の余白に触れている')

    // 🔴 **CSS 側で寄せ幅を計算し直さないこと。** JS が body に当てた数値を変数1本で受け取る。
    //    以前は CSS が `100vw - 幅 - 余白` と同じ計算をしており、開閉で式が変わった時点で
    //    2箇所を手で揃える約束が保てなくなった。
    // ⚠️ 「どこかに式があるか」では駄目。片方だけ直っていても通ってしまう（実際に一度そうなった）。
    //    **書いてある幅の宣言を全部取り出して、1つ残らず同じ式か**を見る。
    // 🔴 **「width と max-width の2つがある」を前提にしないこと**（2026-08-10・項目CI）。
    //    上限の上書きをやめた時、実装は正しいのにこの検査だけが落ちた。
    //    見たいのは「CSS 側で計算し直していないか」であって、宣言の顔ぶれではない。
    const EXPECT_W = 'calc(100vw - var(--nns-kick-reserved))'
    const widthDecls = []
    for (const r of rules) {
        for (const [, prop, val] of r.body.matchAll(/(?:^|;)\s*((?:min-|max-)?width)\s*:\s*([^;!]+)/g)) {
            widthDecls.push({ sel: r.sel, prop, val: val.trim() })
        }
    }
    const sized = widthDecls.filter((d) => d.val.includes('100vw'))
    const wrong = sized.filter((d) => d.val !== EXPECT_W)
    check('BO 読み替えは JS が出した幅を引くだけ（100vw を使う宣言すべて）',
        sized.length >= 3 && wrong.length === 0,
        wrong.length ? wrong.map((d) => `${d.prop}: ${d.val}`).join(' / ')
            : `${sized.length}件。CSS で計算し直すと寄せ幅と食い違う`)
    check('BO その幅は JS が書き込んでいる',
        /setHostVar\('--nns-kick-reserved', reservedWidth\(\) \+ 'px'\)/.test(kpc),
        'CSS が読む変数を誰も書かないと、読み替えが 0 のまま効かない')

    // 🔴 読み替えと保護は「有効な間ずっと」当てること。開いている間だけだと、
    //    閉じた瞬間に中身が 100vw へ戻ってハンドルの下へ潜り込む。
    const openGated = rules.filter((r) => /nns-kick-open\b/.test(r.sel)).map((r) => r.sel)
    check('BO 読み替え・保護は開閉ではなく「連携が有効か」で当てる',
        openGated.length === 0,
        `nns-kick-open で当てているルール: ${openGated.join(' / ') || 'なし'}`)
    check('BO その class を JS が付け外ししている',
        /classList\.toggle\('nns-kick-active', isActive\)/.test(kpc)
        && /classList\.remove\('nns-kick-active'\)/.test(kpc),
        '付け忘れると読み替えが一切効かず、Kick の中身がサイドバーの下へ潜り込む')

    // --- テーマ: 境目ラインが背景に溶けていないか ---
    // 🔴 `--sb-line` はラインと開閉ボタンの両方の背景色。`--sb-bg` と同じ値にすると
    //    **開閉ボタンが見えなくなる**（ダークが実際にそうなっていた・2026-08-07）。
    const mainRules = cssRules(readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8'))
    const themes = mainRules.filter((r) => /--sb-line\s*:/.test(r.body) && /--sb-bg\s*:/.test(r.body))
    check('BO テーマ定義を2つ（ダーク／ライト）見つけられる', themes.length === 2, `${themes.length} 件`)
    for (const t of themes) {
        const bg = (t.body.match(/--sb-bg\s*:\s*([^;]+);/) || [])[1]
        const line = (t.body.match(/--sb-line\s*:\s*([^;]+);/) || [])[1]
        check(`BO 境目ラインが背景に溶けていない: ${t.sel.split(',')[0]}`,
            !!bg && !!line && bg.trim().toLowerCase() !== line.trim().toLowerCase(),
            `--sb-bg ${bg} / --sb-line ${line}。同じだと開閉ボタンが見えなくなる`)
    }

    // --- ドラッグは掴んだポインタを取りこぼさないか ---
    // ウィンドウの外で離すと mouseup が来ない。capture を取れば pointerup は必ず届く。
    // 2026-12-02: 掴み方はニコ生ページと共通の部品（ui/lineDrag.js）に移した。kick.com はそれを使う。
    const lineDragBo = stripComments(readFileSync(new URL('../src/ui/lineDrag.js', import.meta.url), 'utf8'))
    check('BO 幅のドラッグは pointer capture を取る', /attachLineDrag\(line, \{/.test(kpc) && /setPointerCapture\(/.test(lineDragBo))
    // ⚠️ 単に `lostpointercapture` の語があるかでは駄目。`removeEventListener` の側にも
    //    同じ語が出るので、配線を消しても通ってしまう（実際に一度そうなった）。
    check('BO 掴み終わりを lostpointercapture でも受ける',
        /addEventListener\('lostpointercapture'/.test(lineDragBo),
        'pointercancel（OSにポインタを取られた）もここに集まる')
    check('BO ドラッグに mousemove / mouseup を使っていない',
        !/addEventListener\('mouse(move|up)'/.test(kpc),
        '枠外で離すと mouseup が来ず、幅がカーソルに追従し続ける')
    check('BO 取りこぼした「ドラッグ中」の印を定期の突き合わせが剥がす',
        /!isDraggingLine\) document\.documentElement\.classList\.remove\('nns-kick-dragging'\)/.test(kpc),
        '付いたままだと開閉のアニメが死んだままになる')
}

/**
 * BP. 設定パネルの ON/OFF の並びが揃っているか。
 *
 * オートオープンだけ `ON / OFF` で、他（自動移動・動くサムネ）は `OFF / ON` だった。
 * 並びが揃っていないと、隣の設定と同じ位置を押したつもりで逆の値を選んでしまう。
 *
 * 🔴 **値ではなく表示順だけを見る。** id と value の対応を動かすと既存利用者の保存値の
 *    意味が変わるので、そこは触らせない前提。この検査は「ラベルの出る順」だけを見る。
 */
async function settingsSegmentOrder() {
    const { readFileSync } = await import('fs')
    const sb = readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8')
    console.log('=== BP 設定パネルの ON/OFF の並び ===')

    // ラジオ群を name ごとに集める。`<input ...name="X"...><label ...>ラベル</label>` の並び順がそのまま表示順。
    const pairs = [...sb.matchAll(/<input type="radio" id="([^"]+)" name="([^"]+)" value="([^"]+)"><label for="\1">([^<]+)<\/label>/g)]
    // 🔴 空振り防止。0件なら以下は「見つからないから合格」になる。
    check('BP 設定のラジオを拾えている', pairs.length >= 10, `${pairs.length} 件`)

    const byName = new Map()
    for (const [, , name, , label] of pairs) {
        if (!byName.has(name)) byName.set(name, [])
        byName.get(name).push(label.trim())
    }

    // ON と OFF の両方を持つ設定だけが対象。3つ目以降（「記憶」など）は問わない。
    const targets = [...byName].filter(([, labels]) => labels.includes('ON') && labels.includes('OFF'))
    check('BP ON/OFF を持つ設定が2つ以上ある（空振りしていない）', targets.length >= 2,
        targets.map(([n]) => n).join(',') || 'なし')
    for (const [name, labels] of targets) {
        check(`BP OFF が ON より先に出る: ${name}`,
            labels.indexOf('OFF') < labels.indexOf('ON'),
            `実際の並び: ${labels.join(' / ')}`)
    }
}

/**
 * BQ. 自動更新「OFF」が本当に止まるか / 廃止した選択肢の移行があるか。
 *
 * 2026-08-07 に「180秒」を廃止して「OFF」を足した。無言で壊れる形が3つある。
 *   1. `Number('off')` = NaN → `|| 120` で受けると **OFF が 120秒として動く**（止まらない）
 *   2. NaN をそのまま `setTimeout` へ渡すと **0ms 扱い**で API を叩き続ける
 *   3. 保存値 '180' に対応するラジオが無いと、その利用者は**設定を一切保存できなくなる**
 */
async function autoUpdateOff() {
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const sb = rd('render/sidebar.js')
    const kpc = stripComments(rd('kickPage.js'))
    const mn = stripComments(rd('main.js'))
    const um = stripComments(rd('managers/UpdateManager.js'))
    console.log('=== BQ 自動更新 OFF ===')

    // --- 実際に動かして確かめる（正規表現より強い） ---
    const { autoUpdateIntervalMs } = await import('../src/render/sidebar.js')
    // 🔴 期待値はべた書き。実装側の定数から作ると、定数を何にしても通る検査になる。
    check('BQ OFF は null を返す（＝タイマーを張らない）',
        autoUpdateIntervalMs({ updateProgramsInterval: 'off' }) === null)
    check('BQ 60秒は 60000ms', autoUpdateIntervalMs({ updateProgramsInterval: '60' }) === 60000)
    check('BQ 壊れた保存値でも NaN を返さない',
        Number.isFinite(autoUpdateIntervalMs({ updateProgramsInterval: 'ほげ' })),
        'NaN を setTimeout へ渡すと 0ms 扱いになり、API を叩き続ける')
    check('BQ 未設定でも NaN を返さない', Number.isFinite(autoUpdateIntervalMs({})))
    check('BQ 0 や負値を間隔として採用しない',
        autoUpdateIntervalMs({ updateProgramsInterval: '0' }) > 0
        && autoUpdateIntervalMs({ updateProgramsInterval: '-5' }) > 0)

    // --- 判定は1箇所。各所で Number() し直さない ---
    check('BQ 自動更新の解釈は sidebar.js に1つだけ',
        (sb.match(/export function autoUpdateIntervalMs\(/g) || []).length === 1)
    const rawReaders = []
    for (const f of await listSrcFiles()) {
        const t = stripComments(readFileSync(f, 'utf8'))
        if (/Number\(\s*[\w.]*\.?updateProgramsInterval/.test(t)) rawReaders.push(f.split(/[\\/]/).pop())
    }
    check('BQ 保存値を直接 Number() している場所が無い', rawReaders.length === 0,
        `${rawReaders.join(',') || 'なし'}。'off' が NaN になり、無言で 120秒 か 0ms に化ける`)
    check('BQ ニコ生ページは共有実装を使う', /autoUpdateIntervalMs\(/.test(um))
    check('BQ kick.com ページは共有実装を使う', /autoUpdateIntervalMs\(/.test(kpc))
    // 張らない判定は1箇所に集めること（開始・位相リセット・張り直しが全部そこを通る）
    check('BQ ニコ生ページは目覚ましを張る直前で弾く',
        /_scheduleSidebarTick\(delayMs\) \{[\s\S]*?autoUpdateIntervalMs\(this\.options\) === null\) return;/.test(um),
        '上流それぞれで弾くと、経路が増えた時に漏れる')
    check('BQ kick.com ページはリスト更新だけ止める（サムネは止めない）',
        /if \(listMs !== null\) \{/.test(kpc)
        && /\n {4}startThumbLoop\(\)/.test(kpc.slice(kpc.indexOf('async function init()')))
        && !/startThumbLoop\(\)/.test(kpc.slice(kpc.indexOf('function startTimer()'), kpc.indexOf('async function manualRefresh()'))),
        'サムネまで止めるとヘルプの記述（サムネはこの設定と無関係）と食い違う')

    // --- 選択肢と保存値の整合 ---
    const radioVals = [...sb.matchAll(/name="updateProgramsInterval" value="([^"]+)"/g)].map((m) => m[1])
    check('BQ 自動更新の選択肢を拾えている', radioVals.length >= 3, radioVals.join(' / '))
    check('BQ OFF の選択肢がある', radioVals.includes('off'))

    // 🔴 廃止した値には必ず寄せ先を用意すること。無いと設定画面のラジオが無選択になり、
    //    saveOptions が早期 return して**何も保存できなくなる**。
    const st = stripComments(rd('services/storage.js'))
    const mig = [...st.matchAll(/updateProgramsInterval\) === '([^']+)'\) options\.updateProgramsInterval = '([^']+)'/g)]
    check('BQ 廃止した選択肢の移行が書いてある', mig.length >= 1, `${mig.length} 件`)
    for (const [, from, to] of mig) {
        check(`BQ 移行元 '${from}' は選択肢から消えている`, !radioVals.includes(from),
            '残っているなら移行は不要＝書き間違い')
        check(`BQ 移行先 '${to}' は選択肢に実在する`, radioVals.includes(to),
            '実在しない値へ寄せると、無選択のまま何も保存できない')
    }
    // ⚠️ `const` を含めて綴らないこと。宣言の書き方（const/let）が変わっただけで落ちる
    //    ＝実装は正しいのに NG が出る（2026-08-17 に踏んだ）。見たいのは「呼んでいるか」だけ。
    check('BQ 移行は保存値を読む唯一の入口（getOptions）を通る',
        /\bmerged = migrateOptions\(/.test(st),
        'ここを通さないと、片方のページだけ古い値のまま動く')

    // 既定値そのものが選択肢に無い、という壊れ方も同じ結果になる
    for (const [name, txt] of [['ニコ生', mn], ['kick.com', kpc]]) {
        const d = (txt.match(/updateProgramsInterval:\s*'([^']+)'/) || [])[1]
        check(`BQ ${name}ページの既定値が選択肢に実在する`, radioVals.includes(d), `既定 '${d}'`)
    }
}

/**
 * BR. サービスタブ（統合 / ニコ生 / Kick）。
 *
 * タブの定義は3箇所に散る: JS の一覧・HTML のボタン・CSS の出し分け。
 * ずれると**カードが1枚も見えない**か**絞ったはずのカードが残る**という形で出る。
 * 「統合」を足した時（2026-08-07）に実際に危なかった点を機械で守る。
 */
async function serviceTabs() {
    const { readFileSync } = await import('fs')
    const sb = readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8')
    const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8')
    console.log('=== BR サービスタブ ===')

    // --- 定義が3箇所で一致しているか ---
    const listed = (stripComments(sb).match(/const SERVICE_TABS = \[([^\]]+)\]/) || [])[1]
    const inJs = listed ? listed.split(',').map((s) => s.trim().replace(/'/g, '')) : []
    const inHtml = [...sb.matchAll(/class="service_tab[^"]*" data-service-tab="([^"]+)"/g)].map((m) => m[1])
    check('BR タブのボタンを拾えている', inHtml.length >= 3, inHtml.join(' / ') || 'なし')
    // 期待値はべた書き。実装から作ると、どちらを変えても通る検査になる。
    check('BR 並びは 統合 → ニコ生 → Kick',
        inHtml.length === 3 && inHtml[0] === 'mixed' && inHtml[1] === 'nicolive' && inHtml[2] === 'kick',
        `実際: ${inHtml.join(' / ')}`)
    check('BR JS の一覧と HTML のボタンが完全一致',
        inJs.length === inHtml.length && inJs.every((v, i) => v === inHtml[i]),
        `JS: ${inJs.join(',')} / HTML: ${inHtml.join(',')}。ずれると知らない値として既定へ落ちる`)

    // --- 「統合」は何も隠さない ---
    // 🔴 出し分けの CSS に mixed を書くと、統合タブなのにカードが消える。
    const rules = cssRules(css)
    const hideRules = rules.filter((r) => /data-service-tab=/.test(r.sel) && /display\s*:\s*none/.test(r.body))
    check('BR 出し分けの CSS を拾えている', hideRules.length >= 1, `${hideRules.length} 件`)
    for (const r of hideRules) {
        check('BR 統合タブではカードを隠さない',
            !/data-service-tab="mixed"/.test(r.sel),
            `${r.sel}。統合は全件出るのが正しい`)
    }
    // 🔴 バッジは統合タブでだけ出す。片方だけのタブはタブ自体がラベルなので要らないが、
    //    統合は両方混ざるので、消すとどちらのカードか分からなくなる。
    const badgeHide = rules.find((r) => /data-service-tab/.test(r.sel) && /service_badge/.test(r.sel))
    check('BR バッジの出し分けルールがある', !!badgeHide, badgeHide ? badgeHide.sel : 'なし')
    check('BR バッジ隠しはタブを名指ししている（一括指定にしない）',
        !!badgeHide && !/\[data-service-tab\]\s/.test(badgeHide.sel)
        && /data-service-tab="nicolive"/.test(badgeHide.sel)
        && /data-service-tab="kick"/.test(badgeHide.sel),
        '[data-service-tab] の一括指定だと統合タブでもバッジが消える')

    // --- 件数 ---
    check('BR 統合タブの件数は全件を数える',
        /if \(active === 'mixed'\) return container\.children\.length/.test(stripComments(sb)),
        '絞り込みの式に混ぜると Kick のぶんだけ件数が足りなくなる')
    // 知らない値をそのまま採用すると、どのタブとも一致しない属性が付いて全部消える
    check('BR 知らないタブ名は採用しない',
        /SERVICE_TABS\.includes\(activeTab\)/.test(stripComments(sb)),
        '保存値が壊れていた時にカードが1枚も見えなくなる')

    // --- 余白（見出し→タブ→リスト） ---
    // 🔴 margin で組むと兄弟間で相殺し、足し算にならない。padding で持つこと。
    const body = rules.find((r) => r.sel === '.sidebar_body')
    // 2026-12-20: ランキングの器と同じ指定に並べた（#liveProgramContainer, #rankingProgramContainer）。選択子の中に名前がある規則を取る。
    const list = rules.find((r) => r.sel.split(',').map((x) => x.trim()).includes('#liveProgramContainer') && /padding-top/.test(r.body))
    const header = rules.find((r) => r.sel === '.sidebar_header')
    // ⚠️ 単位なしの `0` も拾うこと。`px` を必須にすると `margin-bottom: 0` を見落として
    //    「見つからない＝null」になり、検査が意図と逆の結果を出す（実際に一度そうなった）。
    const px = (r, prop) => {
        const m = r && r.body.match(new RegExp(prop + '\\s*:\\s*(-?\\d+)(?:px)?\\s*;'))
        return m ? Number(m[1]) : null
    }
    check('BR 見出しは下余白を持たない（相殺を避ける）', px(header, 'margin-bottom') === 0,
        `margin-bottom: ${px(header, 'margin-bottom')}`)
    const above = px(body, 'padding-top')
    const belowList = px(list, 'padding-top')
    check('BR 余白を padding で持っている', above !== null && belowList !== null,
        `.sidebar_body ${above} / #liveProgramContainer ${belowList}`)
    // タブが無い時の見た目は従来どおり 20px。ここが変わるとタブを使わない利用者にも影響する。
    // （2026-12-20: フォロー中｜ランキングのタブは見出しに入れたので、本文の余白はこのまま・doc/09 項目DM）
    check('BR タブ無しの時の余白は従来どおり 20px', above + belowList === 20,
        `${above} + ${belowList} = ${above + belowList}`)
    // margin ショートハンドの3つ目（下）。単位なしの 0 も混じるので、値を分解して取る。
    const tabs = rules.find((r) => r.sel === '.service_tabs')
    const shorthand = tabs && (tabs.body.match(/(?:^|;)\s*margin\s*:\s*([^;]+)/) || [])[1]
    const parts = shorthand ? shorthand.trim().split(/\s+/) : []
    const tabBottom = parts.length >= 3 ? Number(parts[2].replace('px', '')) : null
    check('BR タブの下余白を読めている', Number.isFinite(tabBottom), `margin: ${shorthand || 'なし'}`)
    check('BR タブとリストの間は見出しとの間より広い',
        Number.isFinite(tabBottom) && tabBottom + belowList > above,
        `タブ上 ${above}px / タブ下 ${tabBottom + belowList}px`)
}

/**
 * BS. 番組カードの大きさ（小/中/大）。
 *
 * カード幅は「サイドバー幅 ÷ 列数」しか取れない。設定は列の増え方（`columnFactor`）と
 * 中身の倍率（`contentScale`）の2つを動かす。
 *
 * 🔴 **既定の「中」は従来と完全に同じでなければならない。** 全利用者の既定値なので、
 *    ここがずれると誰も設定を触っていないのにレイアウトが変わる。
 */
async function cardSize() {
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const sb = rd('render/sidebar.js')
    const css = rd('styles/main.css')
    const mn = stripComments(rd('main.js'))
    const kpc = stripComments(rd('kickPage.js'))
    console.log('=== BS カードの大きさ ===')

    const { columnsForWidth } = await import('../src/ui/layout.js')

    // --- 「中」＝従来の式と一致するか（**期待値はべた書き**） ---
    // 旧実装: しきい値 [300,500,700,900,1100,1300,1500] を超えるたび +1列。
    const widths = [200, 300, 301, 500, 501, 900, 901, 1600]
    const expected = [1, 1, 2, 2, 3, 4, 5, 8]
    const got = widths.map((w) => columnsForWidth(w, 'medium'))
    check('BS 「中」は従来の列数と完全に一致',
        got.every((c, i) => c === expected[i]),
        `幅 ${widths.join('/')} → 期待 ${expected.join('/')} / 実際 ${got.join('/')}`)

    // --- 小・大が意図した向きに効くか ---
    check('BS 「小」は列が増える（＝1枚が狭い）',
        columnsForWidth(360, 'small') === 3 && columnsForWidth(600, 'small') === 4,
        `360→${columnsForWidth(360, 'small')}列 / 600→${columnsForWidth(600, 'small')}列`)
    check('BS 「大」は列が減る（＝1枚が広い）',
        columnsForWidth(360, 'large') === 1 && columnsForWidth(600, 'large') === 2,
        `360→${columnsForWidth(360, 'large')}列 / 600→${columnsForWidth(600, 'large')}列`)
    for (const w of [180, 360, 600, 1200]) {
        check(`BS 大小の順序が崩れない（幅${w}）`,
            columnsForWidth(w, 'small') >= columnsForWidth(w, 'medium')
            && columnsForWidth(w, 'medium') >= columnsForWidth(w, 'large'),
            `小${columnsForWidth(w, 'small')} / 中${columnsForWidth(w, 'medium')} / 大${columnsForWidth(w, 'large')}`)
    }
    // 壊れた保存値・異常な幅で列数が 0 や NaN にならないこと（0 だと幅が Infinity% になる）
    check('BS 知らない大きさは既定に落ちる',
        columnsForWidth(360, 'ほげ') === columnsForWidth(360, 'medium'))
    for (const [label, w] of [['NaN', NaN], ['0', 0], ['負', -100], ['未指定', undefined]]) {
        check(`BS 幅が${label}でも列数は1以上`, columnsForWidth(w, 'medium') >= 1,
            `${columnsForWidth(w, 'medium')} 列。0 だと幅が Infinity% になる`)
    }

    // --- 設定の値と定義がそろっているか ---
    const { cardSizes, defaultCardSize } = await import('../src/config/constants.js')
    const radioVals = [...sb.matchAll(/name="cardSize" value="([^"]+)"/g)].map((m) => m[1])
    check('BS カードの大きさの選択肢を拾えている', radioVals.length === 3, radioVals.join(' / '))
    check('BS 選択肢と定義（cardSizes）のキーが一致',
        radioVals.length === Object.keys(cardSizes).length
        && radioVals.every((v) => !!cardSizes[v]),
        `選択肢 ${radioVals.join(',')} / 定義 ${Object.keys(cardSizes).join(',')}`)
    check('BS 既定は「中」で、倍率は 1/1（＝従来のまま）',
        defaultCardSize === 'medium'
        && cardSizes.medium.columnFactor === 1 && cardSizes.medium.contentScale === 1,
        `既定 ${defaultCardSize} / ${JSON.stringify(cardSizes.medium)}`)
    // ⚠️ **既定値がリテラルで書いてある前提にしないこと**（2026-08-12 に共有定数へ寄せた・項目CR）。
    //    見たいのは「両ページの既定が選択肢に実在する」ことなので、識別子なら解決してから見る。
    for (const [name, txt] of [['ニコ生', mn], ['kick.com', kpc]]) {
        const raw = ((txt.match(/^\s{4}cardSize:\s*([^,\n]+),/m) || [])[1] || '').trim()
        const d = raw === 'defaultCardSize' ? defaultCardSize : raw.replace(/^['"]|['"]$/g, '')
        check(`BS ${name}ページの既定値が選択肢に実在する`, radioVals.includes(d), `既定 '${d}'（記述: ${raw}）`)
    }

    // --- 両ページが反映しているか ---
    // ⚠️ setProgramContainerWidth の呼び出しは10箇所ある。引数ではなく setCardSize で
    //    流し込む形なので、**呼び忘れるとそのページだけ既定（中）のまま**になる。
    // ⚠️ 「setCardSize があるか」では駄目。起動時と設定変更時の**2箇所**に要るので、
    //    片方を消しても残りが引っかかって通ってしまう（実際に一度そうなった）。
    //    数と、設定変更ブロックの中身の両方を見る。
    for (const [name, txt] of [['ニコ生', mn], ['kick.com', kpc]]) {
        const n = (txt.match(/setCardSize\(options\.cardSize\)/g) || []).length
        check(`BS ${name}ページは起動時と設定変更時の2箇所で反映する`, n >= 2,
            `${n} 箇所。起動時が抜けると初回だけ既定、変更時が抜けると次の取得まで効かない`)
        check(`BS ${name}ページは設定変更のブロック内で当て直す`,
            /changes\.cardSize[\s\S]{0,200}?setCardSize\(options\.cardSize\)/.test(txt),
            '受けないと、変えても次の取得までカードの大きさが変わらない')
    }
    check('BS 設定パネルが cardSize を保存する',
        /options\.cardSize = cardSizeElement\.value/.test(stripComments(rd('handlers/optionsHandler.js')))
        && /updateCheckedState\('cardSize'/.test(rd('handlers/optionsHandler.js')),
        '保存と復元の両方が要る。片方だけだと開くたびに戻る')
    // 後から足した設定なので、必須ガードに入れて保存全体を止めないこと
    check('BS cardSize は保存の必須ガードに入っていない',
        !/!cardSizeElement/.test(stripComments(rd('handlers/optionsHandler.js'))),
        '古い DOM で無選択だと、設定が何ひとつ保存できなくなる')

    // --- 中身の拡縮 ---
    const rules = cssRules(css)
    // 2026-12-20: ランキングの器と同じ指定に並べた（doc/09 項目DM）。選択子の中に名前がある規則を取る。
    const listRule = rules.find((r) => r.sel.split(',').map((x) => x.trim()).includes('#liveProgramContainer') && /--nns-card-scale/.test(r.body))
    check('BS 倍率の CSS 変数に既定 1 がある',
        !!listRule && /--nns-card-scale:\s*1\s*;/.test(listRule.body),
        'JS が入れなかった時に従来どおりにならない')
    const scaled = rules.filter((r) => /var\(--nns-card-scale\)/.test(r.body)).map((r) => r.sel)
    check('BS 中身の拡縮が効いている箇所がある', scaled.length >= 3, scaled.join(' / ') || 'なし')
    // 🔴 アイコンは枠(a)と画像(img)の両方。片方だけだと枠から画像がはみ出す。
    check('BS アイコンは枠と画像の両方を拡縮している',
        scaled.includes('.program_container .provider a')
        && scaled.includes('.program_container .provider img'),
        `実際: ${scaled.join(' / ')}`)
}

/**
 * BT. 自動移動の移動先選び（サービスをまたぐ）。
 *
 * 2026-08-07 まで `/watch/(lv\d+)` に一致するリンクだけを見ており、**Kick のカードは
 * 黙って候補から外れていた**。またぐようにしたので、規則を機械で縛る。
 *   1. 今のタブで見えているカードから選ぶ
 *   2. DOM 順の先頭から
 *   3. 今いる放送と同じものは飛ばす
 *   4. **今いる放送が分からない時は選ばない**（一覧ページや VOD で飛ばされないため）
 */
async function autoNextTarget() {
    const { readFileSync } = await import('fs')
    const sb = readFileSync(new URL('../src/render/sidebar.js', import.meta.url), 'utf8')
    const anm = stripComments(readFileSync(new URL('../src/managers/AutoNextManager.js', import.meta.url), 'utf8'))
    const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8')
    console.log('=== BT 自動移動の移動先選び ===')

    const { watchTargetIdOf, pickAutoNextTarget, isCardVisibleInTab } = await import('../src/render/sidebar.js')

    // --- URL から放送の識別子（期待値はべた書き） ---
    const table = [
        ['https://live.nicovideo.jp/watch/lv346', 'nico:lv346'],
        ['https://live.nicovideo.jp/follow', ''],
        ['https://kick.com/muramako', 'kick:muramako'],
        ['https://kick.com/MuraMako', 'kick:muramako'],   // 大小を無視して同一視する
        ['https://kick.com/muramako/', 'kick:muramako'],
        ['https://kick.com/browse', ''],                  // 予約パスはチャンネルではない
        ['https://kick.com/video/abc', ''],
        ['https://kick.com/muramako/clips', ''],
        ['https://example.com/x', ''],
        ['', ''],
    ]
    for (const [url, want] of table) {
        check(`BT 識別子: ${url || '(空)'} → ${want || '(判定不能)'}`,
            watchTargetIdOf(url) === want, `実際: ${JSON.stringify(watchTargetIdOf(url))}`)
    }

    // --- 移動先選び（作り物の DOM で実際に動かす） ---
    const card = (service, href) => ({
        getAttribute: (k) => (k === 'data-service' ? service : null),
        querySelector: (q) => (q === '.program_thumbnail a' ? { href } : null),
    })
    const box = (tab, cards) => ({ getAttribute: (k) => (k === 'data-service-tab' ? tab : null), children: cards })
    const cards = [
        card('nicolive', 'https://live.nicovideo.jp/watch/lv1'),
        card('kick', 'https://kick.com/aaa'),
        card('nicolive', 'https://live.nicovideo.jp/watch/lv2'),
    ]

    // 今いる番組は飛ばして、次の候補（＝Kick）へ。**ここが従来は動かなかった。**
    let r = pickAutoNextTarget(box(null, cards), 'https://live.nicovideo.jp/watch/lv1')
    check('BT ニコ生から Kick のチャンネルへ移動できる', r.id === 'kick:aaa', `選んだ先: ${r.id || 'なし'}`)
    r = pickAutoNextTarget(box(null, cards), 'https://kick.com/aaa')
    check('BT Kick からニコ生の番組へ移動できる', r.id === 'nico:lv1', `選んだ先: ${r.id || 'なし'}`)

    // タブで分けている時は見えているものだけ
    r = pickAutoNextTarget(box('nicolive', cards), 'https://live.nicovideo.jp/watch/lv1')
    check('BT ニコ生タブでは Kick を飛ばす', r.id === 'nico:lv2', `選んだ先: ${r.id || 'なし'}`)
    r = pickAutoNextTarget(box('kick', cards), 'https://kick.com/aaa')
    check('BT Kick タブでは Kick の中から選ぶ（他が居なければ選ばない）',
        r.id === '', `選んだ先: ${r.id || 'なし'}`)
    r = pickAutoNextTarget(box('mixed', cards), 'https://kick.com/aaa')
    check('BT 統合タブでは全部が候補', r.id === 'nico:lv1' && r.candidates.length === 3,
        `選んだ先: ${r.id} / 候補 ${r.candidates.length}件`)

    // 🔴 今いる放送が分からない時は動かさない
    for (const [label, url] of [['一覧ページ', 'https://live.nicovideo.jp/follow'], ['Kick の VOD', 'https://kick.com/video/x'], ['空', '']]) {
        const rr = pickAutoNextTarget(box(null, cards), url)
        check(`BT 今いる放送が分からない時は選ばない（${label}）`, rr.link === null && rr.id === '',
            `選んだ先: ${rr.id || 'なし'}。分からない時に動くと一覧ページで飛ばされる`)
    }
    // カードが自分1枚だけなら移動先なし（同じ放送へ飛び直さない）
    r = pickAutoNextTarget(box(null, [cards[0]]), 'https://live.nicovideo.jp/watch/lv1')
    check('BT 自分しか居なければ移動しない', r.link === null)

    // --- タブの見え方の規則が CSS と JS で1つになっているか ---
    check('BT 見え方の判定は sidebar.js に1つだけ',
        (sb.match(/export function isCardVisibleInTab\(/g) || []).length === 1)
    check('BT 件数もその判定を通す（規則を2つ持たない）',
        /function countVisibleByTab[\s\S]{0,400}?isCardVisibleInTab\(/.test(stripComments(sb)),
        '別々に書くと、見えていないカードへ自動移動する形で食い違いが出る')
    // CSS が隠す組み合わせと、JS が false を返す組み合わせが一致するか
    // 🔴 CSS の「隠す組み合わせ」を**べた書きの期待値**と突き合わせる。
    //    CSS を足し引きしたらここが落ちるので、JS の判定も直したか必ず考えることになる。
    const hideSel = cssRules(css)
        .filter((r) => /data-service-tab=/.test(r.sel) && /program_container/.test(r.sel))
        .map((r) => r.sel.replace(/\s+/g, ' ').trim())
    check('BT カードを隠す CSS を拾えている', hideSel.length === 1, hideSel.join(' || ') || 'なし')
    check('BT 隠す組み合わせは「ニコ生タブ×Kick」と「Kickタブ×ニコ生」の2つだけ',
        hideSel[0] === '#liveProgramContainer[data-service-tab="nicolive"] .program_container[data-service="kick"], '
        + '#liveProgramContainer[data-service-tab="kick"] .program_container:not([data-service="kick"])',
        `実際: ${hideSel[0] || 'なし'}。増減したら isCardVisibleInTab も直すこと`)
    for (const [tab, svc, want] of [
        ['nicolive', 'kick', false], ['nicolive', 'nicolive', true],
        ['kick', 'nicolive', false], ['kick', 'kick', true],
        ['mixed', 'kick', true], ['mixed', 'nicolive', true],
        [null, 'kick', true],
    ]) {
        check(`BT 見え方: タブ${tab || '(なし)'} × ${svc} → ${want ? '見える' : '隠れる'}`,
            isCardVisibleInTab(box(tab, []), card(svc, '')) === want)
    }

    // --- 呼び出し側が自前で選び直していないか ---
    check('BT AutoNextManager は共有の選び方を使う', /pickAutoNextTarget\(/.test(anm))
    check('BT AutoNextManager が lv 決め打ちの判定を持たない',
        !/watch\\\/\(lv/.test(anm) && !/\/watch\/\(lv/.test(anm),
        'ここに書き戻すと Kick のカードがまた黙って候補から外れる')
}

/**
 * BU. kick.com の自動移動（終了検知）。
 *
 * ニコ生側が事故を経て辿り着いた規則を、Kick でも機械で守る。
 *   ・不在から終了を導かない（本人に聞く）
 *   ・答えが得られなければ動かない
 *   ・自分で開いたページを奪わない
 */
/**
 * CR. 同時視聴者数の表示（2026-12-04 に β版の印を外した）と、既定値の一元化。
 *
 * 2つを1つの群にしてあるのは、後者が前者を作る途中で見つかった同じ型の欠陥だから。
 * `main.js` / `kickPage.js` が `dwellMinutes: 10` を直書きしており、`constants.js` を
 * 17 に変えた後も取り残されていた（＝**新規利用者に効く W は 17 ではなく 10**）。
 * 10 は今の目盛りの中に在るので移行も素通りし、無言で残っていた。
 */
async function viewerCountGroup() {
    console.log('=== CR 同時視聴者数の表示／既定値の一元化 ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const stripCss = (t) => t.replace(/\/\*[\s\S]*?\*\//g, ' ')
    const mainJs = stripComments(rd('main.js'))
    const kickJs = stripComments(rd('kickPage.js'))
    const shell = rd('render/sidebar.js')
    const optH = stripComments(rd('handlers/optionsHandler.js'))
    const mainCss = stripCss(rd('styles/main.css'))
    const vc = stripComments(rd('ui/viewerCount.js'))

    // --- ① 判定は1箇所（両ページで写し漏れない） ---
    const { normalizeShowViewerCount, isViewerCountVisible, applyShowViewerCount, SHOW_VIEWERS_CLASS } =
        await import('../src/ui/viewerCount.js')
    check('CR 既定は OFF（更新しただけで見た目が変わらない・β版の印を外した後も）',
        normalizeShowViewerCount(undefined) === 'off')
    check('CR 🔴 知らない値は OFF に倒す（勝手に出さない）',
        ['zzz', null, '', 'ON', 1, {}].every((v) => normalizeShowViewerCount(v) === 'off'))
    check('CR on だけが on', isViewerCountVisible('on') === true && isViewerCountVisible('off') === false)
    check('CR 🔴 印を付けるのは <html>（kick のサイドバーは body の外に居る）',
        /document\.documentElement\.classList\.toggle/.test(vc) && !/document\.body\b/.test(vc))

    // 🔴 **印の向き。** 「出す時に付ける」でなければならない。逆にすると、この配線が動かなかった時に
    //    既定OFFのはずの数字が出る。実際に呼んで確かめる（偽 DOM は本物と同じ呼び方で）。
    const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const classes = new Set()
    globalThis.document = {
        documentElement: {
            classList: {
                toggle: (n, force) => {
                    // 第2引数を無視する偽物にしないこと（本物は force で付け外しが決まる）
                    if (force === undefined) { classes.has(n) ? classes.delete(n) : classes.add(n); return classes.has(n) }
                    if (force) classes.add(n); else classes.delete(n)
                    return !!force
                },
            },
        },
    }
    let offHas, onHas, badHas
    try {
        applyShowViewerCount('off'); offHas = classes.has(SHOW_VIEWERS_CLASS)
        applyShowViewerCount('on'); onHas = classes.has(SHOW_VIEWERS_CLASS)
        applyShowViewerCount('zzz'); badHas = classes.has(SHOW_VIEWERS_CLASS)
    } finally {
        if (savedDoc) Object.defineProperty(globalThis, 'document', savedDoc)
        else delete globalThis.document
    }
    check('CR 🔴 出す時だけ印が付く（壊れたら「出ない」側へ倒れる）',
        offHas === false && onHas === true && badHas === false,
        `off=${offHas} / on=${onHas} / 壊れた値=${badHas}`)

    // --- ② 両ページの配線（写し漏れ対策・doc/09 項目BN と同じ縛り） ---
    check('CR 🔴 ニコ生ページが共有の反映を使う', /applyShowViewerCount\(/.test(mainJs))
    check('CR 🔴 kick.com ページが共有の反映を使う', /applyShowViewerCount\(/.test(kickJs))
    check('CR 両ページが設定変更に反応する',
        /changes\.showViewerCount/.test(mainJs) && /changes\.showViewerCount/.test(kickJs))
    // 初期化と設定変更の**両方**で呼ぶこと。onChanged だけだと、開いた直後は OFF のまま出ない。
    check('CR 🔴 初期化でも反映する（開いた直後から効く）',
        (mainJs.match(/applyShowViewerCount\(/g) || []).length >= 2
        && (kickJs.match(/applyShowViewerCount\(/g) || []).length >= 2,
        `ニコ生 ${(mainJs.match(/applyShowViewerCount\(/g) || []).length} 回 / kick ${(kickJs.match(/applyShowViewerCount\(/g) || []).length} 回`)

    // --- ③ 設定 UI ---
    check('CR 設定に「同時視聴者数」がある', /name="showViewerCount"/.test(shell))
    check('CR 選択肢は off / on の2つ',
        (shell.match(/name="showViewerCount"/g) || []).length === 2
        && /id="showViewerCountOff" name="showViewerCount" value="off"/.test(shell)
        && /id="showViewerCountOn" name="showViewerCount" value="on"/.test(shell))
    // 2026-12-04: 利用者「ベータ版と付いている機能のベータ版を外したい」で、β版の印を全部外した（既定は OFF のまま）。
    check('CR （空振り防止）同時視聴者数の見出しを読めている', /同時視聴者数\s*\n\s*<span class="help-wrap">/.test(shell))
    {
        const files = await listSrcFiles()
        const withBadge = files.filter((f) => /beta-badge|β版<\/span>/.test(readFileSync(f, 'utf8'))).map((f) => f.replace(/\\/g, '/').replace(/^.*\/src\//, 'src/'))
        // listSrcFiles は .js だけなので、CSS は名前で足す
        if (/beta-badge/.test(rd('styles/main.css'))) withBadge.push('src/styles/main.css')
        const staticHits = ['options.html', 'options.css'].filter((f) => /beta-badge|β版/.test(readFileSync(new URL('../static/' + f, import.meta.url), 'utf8')))
        check('CR 🔴 β版の印はどこにも無い（サイドバーの設定・設定ページ・CSS）', withBadge.length === 0 && staticHits.length === 0,
            [...withBadge, ...staticHits.map((f) => 'static/' + f)].join(', ') || 'なし')
    }
    check('CR 保存する',
        /input\[name="showViewerCount"\]:checked/.test(optH)
        && /options\.showViewerCount = showViewerCountElement\.value/.test(optH))
    check('CR 開いた時に選択状態を復元する', /updateCheckedState\('showViewerCount'/.test(optH))
    // 🔴 後から足した設定を必須ガードへ入れると、古い DOM のタブで**全設定が保存できなくなる**。
    const guard = (optH.match(/if \(![\s\S]{0,300}?\) \{\s*return;/) || [''])[0]
    check('CR （空振り防止）保存の必須ガードを拾えている', /autoOpenElement/.test(guard), guard.slice(0, 80))
    check('CR 🔴 保存の必須ガードには入れない', !/showViewerCount/.test(guard))

    // --- ④ 出し分けは CSS の1箇所だけ（カードを作り直さない＝切り替えが即時に効く） ---
    check('CR 🔴 CSS の既定は非表示',
        /\.viewer_overlay\s*\{[^}]*display:\s*none/.test(mainCss))
    check('CR 印が付いた時だけ出す',
        new RegExp('html\\.' + SHOW_VIEWERS_CLASS + '[^{]*\\.viewer_overlay\\s*\\{[^}]*display:\\s*block').test(mainCss),
        `印: ${SHOW_VIEWERS_CLASS}`)
    // 描画側が設定を見に行くと、出し分けが2箇所になって片方だけ直す事故が起きる。
    check('CR 🔴 描画側は設定を見ない（判定は CSS と viewerCount.js だけ）',
        !/isViewerCountVisible|showViewerCount\s*===|options\.showViewerCount/.test(stripComments(shell)),
        'sidebar.js に出てよいのはフォームの name="showViewerCount" だけ')

    // --- ⑤ 既定値の一元化（W が 10 のまま取り残されていた件） ---
    const consts = await import('../src/config/constants.js')
    const defaultConsts = Object.keys(consts).filter((k) => /^default[A-Z]/.test(k))
    check('CR （空振り防止）constants の default* を拾えている',
        defaultConsts.length >= 3, defaultConsts.join(', '))
    const pairsOf = (txt) => {
        const m = txt.match(/defaultOptions = \{([\s\S]*?)\n\}/)
        const out = {}
        if (m) for (const x of m[1].matchAll(/^\s{4}([A-Za-z0-9_]+):\s*([^,\n]+),/gm)) out[x[1]] = x[2].trim()
        return out
    }
    for (const [name, file] of [['ニコ生', 'main.js'], ['kick.com', 'kickPage.js']]) {
        const pairs = pairsOf(stripComments(rd(file)))
        check(`CR （空振り防止）${name}ページの既定値を拾えている`,
            Object.keys(pairs).length >= 10, `${Object.keys(pairs).length} 個`)
        const bad = []
        for (const c of defaultConsts) {
            const key = c[7].toLowerCase() + c.slice(8)   // defaultDwellMinutes → dwellMinutes
            if (!(key in pairs)) continue                 // その設定を持たないページ
            const raw = pairs[key]
            // 共有定数を読んでいるか、値そのものが一致していれば合格。
            const ok = raw === c || raw === String(consts[c]) || raw === `'${consts[c]}'` || raw === `"${consts[c]}"`
            if (!ok) bad.push(`${key}=${raw}（${c}=${JSON.stringify(consts[c])}）`)
        }
        check(`CR 🔴 ${name}ページの既定値が constants と食い違わない`, bad.length === 0,
            bad.join(' / ') || 'なし')
    }

    // 🔴 **仕上げは「実際に効く値」で見る。** 2026-08-12 に W は設定から外れた（項目CU）ので、
    //    ここで見るのは「保存領域に何が入っていても、効く W が変わらないこと」。
    //    ⚠️ 古い保存値（旧スライダーの残骸）が残っている環境が実在する。それを読んだら退行。
    const savedChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome')
    const store = { dwellMinutes: 35, dwellScaleV4: true }   // 旧設定の残骸
    globalThis.chrome = {
        runtime: { id: 'verify', lastError: null },
        storage: {
            local: {
                get: (a, b) => { const cb = typeof a === 'function' ? a : b; cb({ ...store }) },
                set: (o, cb) => { Object.assign(store, o); if (cb) cb() },
            },
            onChanged: { addListener() { } },
        },
    }
    try {
        const { getOptions } = await import('../src/services/storage.js')
        const { calculateActivePoint } = await import('../src/render/sidebar.js')
        await getOptions({})   // 旧値が残った状態で読み込む
        // 到着が1件だけの番組を作り、W が効いた結果の数字を見る。
        const now = Date.now()
        const info = {
            id: 'lv1', viewers: 100,
            onAirTime: { beginAt: new Date(now - 60 * 60000).toISOString() },
            viewerSamples: [[now - 30 * 60000, 0], [now, 100]],
        }
        const { estimateConcurrentViewers } = await import('../src/utils/momentum.js')
        const expected = estimateConcurrentViewers(info, now, consts.defaultDwellMinutes)
        const actual = calculateActivePoint(info)
        check('CR 🔴 保存領域に古い W が残っていても、効く W は固定値のまま',
            Math.abs(actual - expected) < 0.5,
            `効いた結果=${actual.toFixed(1)} / W=${consts.defaultDwellMinutes} での期待=${expected.toFixed(1)}`
            + `（保存領域には dwellMinutes=${store.dwellMinutes} が残っている）`)
        check('CR 🔴 古い残骸を書き戻さない（optionKeys の関所を通る）',
            store.dwellMinutes === 35, '関所が消していたら、逆に触ってはいけないものを触っている')
    } finally {
        if (savedChrome) Object.defineProperty(globalThis, 'chrome', savedChrome)
        else delete globalThis.chrome
    }
}

async function sidebarPlacementGroup() {
    console.log('=== CE サイドバーの置き方（寄せる／重ねる） ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const stripCss = (t) => t.replace(/\/\*[\s\S]*?\*\//g, ' ')
    const mainJs = stripComments(rd('main.js'))
    const kickJs = stripComments(rd('kickPage.js'))
    const ctrl = stripComments(rd('ui/sidebarControl.js'))
    const shell = rd('render/sidebar.js')
    const optH = stripComments(rd('handlers/optionsHandler.js'))
    const mainCss = stripCss(rd('styles/main.css'))
    const kickCss = stripCss(rd('styles/kickPage.css'))

    // --- ① 判定は1箇所（両ページで写し漏れない） ---
    const { normalizeSidebarPlacement, isOverlayPlacement, applySidebarPlacement, OVERLAY_CLASS } =
        await import('../src/ui/placement.js')
    check('CE 既定は「寄せる」（今までの動きを変えない）', normalizeSidebarPlacement(undefined) === 'push')
    check('CE 🔴 知らない値は「寄せる」に倒す（画面を覆い隠さない）',
        normalizeSidebarPlacement('zzz') === 'push' && normalizeSidebarPlacement(null) === 'push'
        && normalizeSidebarPlacement('') === 'push')
    check('CE overlay は overlay', isOverlayPlacement('overlay') === true)
    check('CE push は overlay ではない', isOverlayPlacement('push') === false)
    check('CE 🔴 印を付けるのは <html>（kick のサイドバーは body の外に居る）',
        /document\.documentElement\.classList\.toggle/.test(stripComments(rd('ui/placement.js')))
        && !/document\.body\.classList\.toggle\(OVERLAY_CLASS/.test(rd('ui/placement.js')))

    // 🔴 写し漏れ対策（doc/09 項目BN と同じ縛り）
    check('CE 🔴 ニコ生ページが共有の判定を使う', /applySidebarPlacement\(/.test(mainJs))
    check('CE 🔴 kick.com ページが共有の判定を使う', /applySidebarPlacement\(/.test(kickJs))
    // ⚠️ **値の直書きを前提にしないこと。** 2026-08-12 に既定値を共有定数へ寄せた（項目CR）。
    //    ここで見たいのは「両ページが既定を持っていて、それが『寄せる』になる」ことであって、
    //    'push' と書いてあることではない。共有定数か 'push' のどちらでも通す。
    check('CE 両ページに既定値があり、それが「寄せる」になる',
        ['main.js', 'kickPage.js'].every((f) => {
            const m = stripComments(rd(f)).match(/defaultOptions = \{([\s\S]*?)\n\}/)
            const v = m && ((m[1].match(/^\s{4}sidebarPlacement:\s*([^,\n]+),/m) || [])[1] || '').trim()
            return v === 'SIDEBAR_PLACEMENT_DEFAULT' || v === "'push'"
        }))
    check('CE 両ページが設定変更に反応する',
        /changes\.sidebarPlacement/.test(mainJs) && /changes\.sidebarPlacement/.test(kickJs))
    check('CE 🔴 印だけ付けて終わりにしない（寄せ幅を当て直す）',
        /changes\.sidebarPlacement[\s\S]{0,300}setRootWidth\(\)/.test(mainJs)
        && /changes\.sidebarPlacement[\s\S]{0,300}applyHostStyles\(\)/.test(kickJs))

    // --- ② 設定 UI ---
    check('CE 設定に「サイドバーの置き方」がある', /name="sidebarPlacement"/.test(shell))
    check('CE 選択肢は push / overlay の2つ',
        /value="push"/.test(shell) && /value="overlay"/.test(shell)
        && (shell.match(/name="sidebarPlacement"/g) || []).length === 2)
    check('CE 保存する', /input\[name="sidebarPlacement"\]:checked/.test(optH)
        && /options\.sidebarPlacement = sidebarPlacementElement\.value/.test(optH))
    check('CE 開いた時に選択状態を復元する', /updateCheckedState\('sidebarPlacement'/.test(optH))

    // --- ③ kick: 寄せ幅 0 で全部止まる ---
    check('CE 🔴 kick は寄せ幅を 0 にするだけ（置き方ごとに分岐を増やさない）',
        /function reservedWidth\(\)[\s\S]{0,400}isOverlayPlacement\(options\.sidebarPlacement\)\) return 0/.test(kickJs))
    check('CE 🔴 寄せ幅 0 なら body の指定ごと外す（0px を書き込まない）',
        /const want = isActive && w > 0/.test(kickJs))
    // 寄せ幅 0 で降りることを、実装から確かめる
    const { nudgeFixedOverlays, nudgedCount } = await import('../src/services/fixedOverlayNudge.js')
    const { applyGridColumnFix, gridFixCount } = await import('../src/services/gridColumnFix.js')
    check('CE 寄せ幅 0 なら固定要素を押さない', nudgeFixedOverlays(0) === 0 && nudgedCount() === 0)
    check('CE 寄せ幅 0 ならカードの列数も触らない', applyGridColumnFix(0) === 0 && gridFixCount() === 0)

    // --- ④ CSS: 重ねる時は読み替えを一切しない ---
    // 🔴 **セレクタは1本ずつ見ること。** カンマ区切りのまとまりで見ると、4本のうち1本だけ
    //    元に戻しても、他の行に文字列が残っているので通ってしまう（実際に踏んだ）。
    const rewriteSelectors = (kickCss.match(/html\.nns-kick-active[^{]*\[class[^{]*\{/g) || [])
        .flatMap((r) => r.replace(/\{$/, '').split(','))
        .map((x) => x.trim()).filter((x) => x.includes('[class'))
    check('CE （空振り防止）読み替えのセレクタを1本ずつ取り出せている',
        rewriteSelectors.length >= 8, `${rewriteSelectors.length}本`)
    check('CE 🔴 読み替えのセレクタはすべて「重ねる時は効かない」',
        rewriteSelectors.every((r) => r.includes(':not(.nns-overlay)')),
        rewriteSelectors.filter((r) => !r.includes(':not(.nns-overlay)')).join(' / ') || 'なし')
    check('CE サイドバー自身を守る規則は重ねる時も効く（幅を奪われないため）',
        /html\.nns-kick-active #niconamasidebar-kick-root \{/.test(kickCss))

    // --- ⑤ CSS: ニコ生は中身とラインの両方を流れから外す ---
    const overlayRules = (mainCss.match(/html\.nns-overlay[^{]*\{[^}]*\}/g) || [])
    check('CE （空振り防止）重ねる用の規則がある', overlayRules.length >= 2, `${overlayRules.length}件`)
    const body = (sel) => (overlayRules.find((r) => r.startsWith(sel)) || '')
    const sbRule = body('html.nns-overlay body > #sidebar {')
    const lineRule = body('html.nns-overlay body > #sidebar_line {')
    check('CE 🔴 中身を流れから外す（fixed）', /position:\s*fixed/.test(sbRule), sbRule.replace(/\s+/g, ' '))
    check('CE 🔴 ラインも流れから外す（片方だけだと場所を取り続ける）',
        /position:\s*fixed/.test(lineRule), lineRule.replace(/\s+/g, ' '))
    check('CE 🔴 ラインは中身の右隣（幅の変数を使う。CSS 側で計算し直さない）',
        /left:\s*var\(--nns-sb-w/.test(lineRule) && !/calc\(/.test(lineRule),
        lineRule.replace(/\s+/g, ' '))
    check('CE 🔴 ニコ生用の規則は body 直下に限定（kick のサイドバーに当てない）',
        overlayRules.every((r) => r.startsWith('html.nns-overlay body >')),
        overlayRules.filter((r) => !r.startsWith('html.nns-overlay body >')).map((r) => r.split('{')[0]).join(' / ') || 'なし')
    check('CE ラインは中身より上（閉じている時に掴めなくならない）',
        (Number((lineRule.match(/z-index:\s*(\d+)/) || [])[1]) || 0)
        > (Number((sbRule.match(/z-index:\s*(\d+)/) || [])[1]) || 0))

    // --- ⑥ 幅の受け渡し ---
    check('CE 🔴 幅を CSS へ渡している（ラインの位置に要る）',
        /setProperty\('--nns-sb-w'/.test(ctrl))
    check('CE 🔴 幅が変わる経路すべてが通る場所で渡している（setRootWidth の中）',
        /function setRootWidth\(\)[\s\S]{0,700}setProperty\('--nns-sb-w'/.test(ctrl))
    check('CE 🔴 重ねる時はページの幅を触らない',
        /if \(isOverlay\(\)\) \{[\s\S]{0,200}elems\.root\.style\.width = ''/.test(ctrl))
    check('CE 🔴 空文字で消す（前の値が残ると切り替えても戻らない）',
        /elems\.root\.style\.maxWidth = ''/.test(ctrl))
    check('CE 判定は設定値ではなく <html> の印を見る（渡し忘れが起きない）',
        /classList\.contains\(OVERLAY_CLASS\)/.test(ctrl))

    // --- ⑦ ラインが遅れて付いてこないこと（CE-2・利用者が実機で発見） ---
    // 🔴 幅を書く場所と変数を更新する場所が分かれていると、掴んでいる間ラインだけ遅れる。
    //    kick.com で踏んだ「動かすものが2つに分かれてズレる」と同じ形（doc/09 項目BO）。
    const widthWrites = (ctrl.match(/elems\.sidebar\.style\.(width|maxWidth|minWidth)\s*=/g) || [])
    check('CE-2 🔴 サイドバーの幅を書く場所は1箇所だけ（散らばると変数の更新を取りこぼす）',
        widthWrites.length === 3, `${widthWrites.length}箇所（幅・最大・最小の3つが1関数に収まっている想定）`)
    check('CE-2 🔴 幅と変数を同じ場所で書く',
        /function applySidebarWidth\(px\)[\s\S]{0,400}setProperty\('--nns-sb-w', px/.test(ctrl))
    check('CE-2 🔴 変数の更新を rAF に入れない（1フレーム遅れる）',
        /function applySidebarWidth\(px\)[\s\S]{0,400}setProperty\('--nns-sb-w'/.test(ctrl)
        && !/function applySidebarWidth\(px\)[\s\S]{0,400}requestAnimationFrame/.test(ctrl))
    check('CE-2 🔴 ドラッグ中もその場所を通る（ここが本命）',
        /onMove: \(dx\) => \{[\s\S]{0,400}applySidebarWidth\(lastWidth\)/.test(ctrl))
    check('CE-2 開閉もその場所を通る',
        /function openSidebar\(\)[\s\S]{0,300}applySidebarWidth\(/.test(ctrl)
        && /function closeSidebar\(\)[\s\S]{0,300}applySidebarWidth\(0\)/.test(ctrl))

    // 開閉のアニメ中もズレないこと（中身とラインで同じ掛け外し）
    check('CE-2 🔴 ラインにもアニメの掛け外しをする（片方だけ止めると 0.5秒遅れて追ってくる）',
        /classList\.remove\('sidebar_transition'\)[\s\S]{0,300}sidebar_line\.classList\.remove\('sidebar_transition'\)/.test(ctrl)
        && /sidebar\.classList\.add\('sidebar_transition'\)[\s\S]{0,200}sidebar_line\.classList\.add\('sidebar_transition'\)/.test(ctrl))
    check('CE-2 ラインは最初からアニメ付き（初回の開閉でズレない）',
        /<div id="sidebar_line" class="sidebar_transition">/.test(shell))
    check('CE-2 🔴 中身とラインは同じクラスを使う（別々に書くと片方の時間を変えた時に食い違う）',
        (mainCss.match(/\.sidebar_transition\s*\{/g) || []).length === 1
        && !/#sidebar_line[^{]*\{[^}]*transition:/.test(mainCss),
        '重ねる用の規則にラインだけの transition を書かないこと')
}

async function nicoUnreachableGroup() {
    console.log('=== CH ニコ生が落ちている時に「ログイン」と言わない／Kick を巻き添えにしない ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const um = stripComments(rd('managers/UpdateManager.js'))
    const kpc = stripComments(rd('kickPage.js'))
    const sb = rd('render/sidebar.js')

    // --- ① 失敗の理由分け ---
    const { classifyFollowFailure } = await import('../src/services/followPageSource.js')

    // 🔴 未ログインは **HTTP 401**（2026-08-10 実測。errorCode UNAUTHORIZED）。
    check('CH 401 は未ログイン', classifyFollowFailure({ status: 401 }) === 'unauthorized')
    check('CH 403 も未ログイン扱い', classifyFollowFailure({ status: 403 }) === 'unauthorized')

    // 🔴 **ここを取り違えると、落ちているログインページへ誘導することになる。**
    for (const status of [500, 502, 503, 504]) {
        check(`CH 🔴 ${status}（メンテナンス・障害）を未ログインと言わない`,
            classifyFollowFailure({ status }) === 'server',
            'ログインを勧めると、落ちているログインページへ送ることになる')
    }
    check('CH その他の HTTP エラーも未ログインと言わない',
        classifyFollowFailure({ status: 404 }) === 'http')
    check('CH 通信断（状態コード無し）も未ログインと言わない',
        classifyFollowFailure(new TypeError('Failed to fetch')) === 'network')
    check('CH JSON でない応答（メンテナンスのHTML等）も未ログインと言わない',
        classifyFollowFailure(new SyntaxError('Unexpected token <')) === 'parse')
    check('CH 何も渡されなくても落ちない', classifyFollowFailure(undefined) === 'network')

    // --- ② 状態コードを捨てていないか ---
    // 🔴 これが無いと理由分けの材料が消え、全部 network になる（＝常に「接続できません」）。
    check('CH 🔴 フォローAPIの状態コードを Error に持たせている',
        /e\.status = res \? res\.status : 0/.test(stripComments(rd('services/followPageSource.js'))),
        '捨てると 401 と 503 が区別できなくなる')

    // --- ③ 案内の出し分け ---
    check('CH 案内の枠が2つある（ログイン／接続できません）',
        /id="api_error_auth"/.test(sb) && /id="api_error_down"/.test(sb))
    check('CH 🔴 ログインを出すのは unauthorized の時だけ',
        /reason === 'unauthorized' \? NICO_NOTICE_AUTH : NICO_NOTICE_UNREACHABLE/.test(um),
        'それ以外は接続できません側へ倒す')
    check('CH kick.com も同じ出し分けをする',
        /reason === 'unauthorized' \? NICO_NOTICE_AUTH : NICO_NOTICE_UNREACHABLE/.test(kpc),
        '写し漏れると kick.com だけ誤った案内が出る')

    // --- ④ ニコ生が落ちても Kick を止めない ---
    // 🔴 **無条件 return に戻っていないこと。** 戻ると Kick が巻き添えで固まる。
    // 🔴 **「昔の形が消えたか」で見ない。** 別の書き方で無条件 return を足されたら素通りする
    //    （空振り検査で確認済み）。**この区間に return がいくつ在ってよいか**で見る。
    //    許されるのは2つだけ: ①据え置く元が無い時 ②世代が変わっていた時。
    const region = um.slice(um.indexOf('const bothFailed'), um.indexOf('const combined'))
    const returns = (region.match(/return sessionId;/g) || []).length
    check('CH 🔴 ニコ生が落ちた周期に帰ってよいのは「据え置く元が無い」時だけ',
        returns === 2 && /if \(!merged\.length && nicoCards > 0\) \{[\s\S]{0,120}return sessionId;/.test(region),
        `この区間の return が ${returns} 個（想定2個）。増えていると Kick まで巻き添えで止まる`)
    check('CH ニコ生が落ちた周期は前回の結果を据え置く',
        /merged = this\._nicoPrograms \|\| \[\]/.test(um),
        '空のまま描画するとニコ生のカードが全部消える')
    check('CH 🔴 据え置きの値を storage へ書き戻さない',
        /this\._seedNewProgramsToStorage\(merged\);[\s\S]{0,120}this\._nicoPrograms = merged;/.test(um)
        && !/merged = this\._nicoPrograms \|\| \[\];[\s\S]{0,200}_seedNewProgramsToStorage/.test(um),
        '同じ値で上書きすると差分が 0 になり、盛り上がりが実際より低く出る')
    check('CH 据え置く元が無いのに DOM にカードがある時だけ、従来どおり触らない',
        /nicoCards > 0/.test(um) && /data-service'\) !== 'kick'/.test(um),
        '復元できないのに描画するとニコ生のカードが消える')

    // --- ⑤ モックDOMで実際に出し分ける ---
    const { installMockDom } = await import('./mock-dom.mjs')
    const restore = {
        document: globalThis.document, window: globalThis.window,
        Image: globalThis.Image, chrome: globalThis.chrome,
    }
    installMockDom()
    try {
        const sbm = await import('../src/render/sidebar.js')
        const box = document.createElement('div'); box.id = 'api_error'
        const auth = document.createElement('span'); auth.id = 'api_error_auth'; auth.hidden = true
        const down = document.createElement('span'); down.id = 'api_error_down'; down.hidden = true
        box.appendChild(auth); box.appendChild(down); document.body.appendChild(box)

        sbm.setNicoNotice(sbm.NICO_NOTICE_AUTH)
        check('CH ログインだけ出る',
            auth.hidden === false && down.hidden === true && box.style.display !== 'none',
            `auth=${auth.hidden} down=${down.hidden}`)
        sbm.setNicoNotice(sbm.NICO_NOTICE_UNREACHABLE)
        check('CH 接続できませんだけ出る', auth.hidden === true && down.hidden === false)
        sbm.setNicoNotice(sbm.NICO_NOTICE_NONE)
        check('CH 🔴 どちらも出ない時は枠ごと隠す（空の余白を残さない）',
            auth.hidden === true && down.hidden === true && box.style.display === 'none',
            `display=${box.style.display}`)
        // 知らない値は「出さない」に倒す（保存値が壊れていた時に空枠を残さない）。
        sbm.setNicoNotice('なにこれ')
        check('CH 知らない値は出さないに倒す', box.style.display === 'none')
    } finally {
        globalThis.document = restore.document
        globalThis.window = restore.window
        globalThis.Image = restore.Image
        globalThis.chrome = restore.chrome
    }
}

async function kickSessionNoticeGroup() {
    console.log('=== CG Kick のログインが切れたことをサイドバー上部で知らせる ===')
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const sb = rd('render/sidebar.js')
    const css = rd('styles/main.css')
    const um = stripComments(rd('managers/UpdateManager.js'))
    const kpc = stripComments(rd('kickPage.js'))

    // --- ① どの失敗を「ログイン切れ」と呼ぶか ---
    const { isKickSessionLost } = await import('../src/services/kickSource.js')

    check('CG ログインが切れた（no-session）で出す',
        isKickSessionLost({ ok: false, reason: 'no-session' }) === true)
    check('CG 認証が通らない（unauthorized/401）でも出す',
        isKickSessionLost({ ok: false, reason: 'unauthorized' }) === true)

    // 🔴 **既定の状態を「異常」と呼ばないこと。** Kick 連携は optional permission で、
    //    許可していないのが普通。ここで真を返すと、連携していない全利用者に誤報が出る。
    check('CG 🔴 連携していない（no-permission）では出さない',
        isKickSessionLost({ ok: false, reason: 'no-permission' }) === false,
        '既定の状態であって失敗ではない')

    // 🔴 **一時的な失敗で出さないこと。** 取得のたびに案内が点滅する。
    for (const reason of ['network', 'http', 'rate-limited', 'parse', 'unavailable', 'unknown']) {
        check(`CG 一時的な失敗（${reason}）では出さない`,
            isKickSessionLost({ ok: false, reason }) === false)
    }
    check('CG 取得できた時は出さない', isKickSessionLost({ ok: true, programs: [] }) === false)
    check('CG 戻り値が無くても落ちない', isKickSessionLost(undefined) === false)

    // --- ② 置き場所と出し入れ ---
    check('CG サイドバー上部（#api_error と同じ場所）に案内の枠がある',
        /id="kick_notice"/.test(sb) && sb.indexOf('id="kick_notice"') > sb.indexOf('id="api_error"')
        && sb.indexOf('id="kick_notice"') < sb.indexOf('id="liveProgramContainer"'),
        '.sidebar_body の先頭側に置くこと')

    // 🔴 **既定は非表示。** 属性が無いと、ログインしていても開いた瞬間に出る。
    check('CG 🔴 既定は隠れている（markup に hidden がある）',
        /id="kick_notice"[^>]*\shidden/.test(sb))

    // 🔴 CSS が display を書くと hidden が効かなくなる（UA の [hidden] を上書きする）。
    const noticeRule = (css.match(/#kick_notice\s*\{[^}]*\}/) || [''])[0]
    check('CG 🔴 #kick_notice の規則に display を書かない（hidden が効かなくなる）',
        !!noticeRule && !/display\s*:/.test(noticeRule),
        `規則=${noticeRule.replace(/\s+/g, ' ').slice(0, 80)}`)
    check('CG 設定パネルを開いている間は隠す（#api_error と同じ扱い）',
        /\.sidebar_body\.show-settings\s+#kick_notice\s*\{[^}]*display:\s*none\s*!important/.test(css),
        '忘れると設定の上に浮く')

    // --- ③ 両ページから、毎周期 true/false を渡し切っているか ---
    // 🔴 **「呼んでいるか」ではなく「毎回渡し切っているか」を見る。**
    //    `if (切れていたら) setKickNotice(true)` だと、ログインし直しても消えない。
    for (const [page, src] of [['ニコ生ページ', um], ['kick.com', kpc]]) {
        check(`CG ${page} が案内を出し入れする`,
            /setKickNotice\(isKickSessionLost\(/.test(src),
            '共有関数へ判定の結果をそのまま渡すこと')
        // 🔴 **正規表現で `if (…) setKickNotice(true)` を狙わない。** 条件の中に
        //    関数呼び出しが入ると括弧が入れ子になり、`[^)]*` で当てようとすると
        //    **壊しても鳴らない**（2026-08-10 に空振りで踏んだ）。
        //    見るのは「呼び出しが条件の下にぶら下がっていないか」だけでよい。
        const branched = src.split('\n')
            .filter((l) => l.includes('setKickNotice('))
            .filter((l) => /^\s*(if|else)\b/.test(l))
        check(`CG 🔴 ${page} は条件の中で呼んでいない（毎周期渡し切る）`,
            branched.length === 0,
            branched[0] ? branched[0].trim() : '条件付きにするとログインし直しても消えない')
    }

    // 🔴 ニコ生の案内と混ぜていないこと（混ぜると Kick が切れただけでニコ生を勧める）。
    check('CG 🔴 ニコ生の案内と別枠のまま（Kick の事情を混ぜない）',
        /setNicoNotice\(/.test(um) && !/setKickNotice\(\s*bothFailed/.test(um)
        && !/setNicoNotice\([^)]*isKickSessionLost/.test(um),
        'ニコ生の案内は #api_error（ログイン or 接続不可）で、Kick とは別の判断')
    check('CG 🔴 kick.com の #api_error は「両方失敗」のまま緩めない',
        /const bothFailed = !kickRes\.ok && !nicoRes\.ok/.test(kpc),
        '片方でも失敗で出すと、ニコ生を使わない利用者に永久にニコ生のログイン誘導が出る')

    // --- ④ 実際に DOM を作って出し入れする ---
    const { installMockDom } = await import('./mock-dom.mjs')
    const restore = {
        document: globalThis.document, window: globalThis.window,
        Image: globalThis.Image, chrome: globalThis.chrome,
    }
    installMockDom()
    globalThis.chrome = {
        runtime: { id: 'test', getURL: (p) => 'chrome-extension://test/' + p },
        storage: { local: { get: async () => ({}), set: async () => {} } },
    }
    try {
        const { setKickNotice } = await import('../src/render/sidebar.js')
        const el = document.createElement('div')
        el.id = 'kick_notice'
        el.hidden = true
        document.body.appendChild(el)

        setKickNotice(true)
        check('CG 出す', el.hidden === false)
        setKickNotice(false)
        check('CG 消す（ログインし直したら消える）', el.hidden === true)
        // 枠が無いページでも落ちないこと（差し込み前に取得が返る場合がある）。
        el.remove()
        let threw = false
        try { setKickNotice(true) } catch (_e) { threw = true }
        check('CG 枠がまだ無くても落ちない', !threw)
    } finally {
        globalThis.document = restore.document
        globalThis.window = restore.window
        globalThis.Image = restore.Image
        globalThis.chrome = restore.chrome
    }
}

async function kickPlaceholderIconGroup() {
    console.log('=== CD 放送直後の Kick カードに、ローディングではなく配信者アイコンを出す ===')
    const { readFileSync } = await import('fs')
    const ks = stripComments(readFileSync(new URL('../src/services/kickSource.js', import.meta.url), 'utf8'))

    // --- ① アイコン取得の失敗を永久に覚えない（ソース検査） ---
    // 🔴 以前は失敗を空文字でキャッシュしており、`has(slug)` が真になって**二度と取りに行かなかった。**
    check('CD 🔴 失敗を空文字としてキャッシュへ入れない',
        !/iconCache\.set\([^)]*,\s*''\s*\)/.test(ks) && !/iconCache\.set\(slug, \(ch/.test(ks),
        (ks.match(/iconCache\.set\([^\n]*/g) || []).join(' / '))
    check('CD 🔴 失敗は期限つきで覚える（時間が経てばまた試す）',
        /iconRetryAfter\.set\([^)]*kickIconRetryMs\)/.test(ks))
    check('CD 待ちが明けていない相手は飛ばす',
        /iconRetryAfter\.get\(slug\)[\s\S]{0,40}>\s*now[\s\S]{0,20}continue/.test(ks))
    check('CD 🔴 空で返ってきた時も覚えない（後でアイコンを設定した人に追従できなくなる）',
        /if \(url\) iconCache\.set\(slug, url\)/.test(ks))
    check('CD 以前の版が保存した空文字は読み込まずに捨てる',
        /Object\.entries\(map\)\) if \(url\) iconCache\.set/.test(ks))

    // --- ② カードの繋ぎ画像（モックDOMで実際に組み立てる） ---
    const { installMockDom } = await import('./mock-dom.mjs')
    const restore = {
        document: globalThis.document, window: globalThis.window,
        Image: globalThis.Image, chrome: globalThis.chrome,
    }
    installMockDom()
    globalThis.chrome = {
        runtime: { id: 'test', getURL: (p) => 'chrome-extension://test/' + p },
        storage: { local: { get: async () => ({}), set: async () => {} } },
    }
    try {
        const { makeProgramElement, applyProgramInfoToCard } =
            await import('../src/render/sidebar.js')
        const LOADING = 'chrome-extension://test/images/loading.gif'
        const ICON = 'https://files.kick.com/icon.webp'
        const THUMB = 'https://images.kick.com/thumb.webp'

        // 🔴 実測どおりの形（`services/kickSource.js` の写像そのまま）。
        //    放送直後は **サムネもアイコンも空**で来ることがある。
        const kick = ({ thumb = '', icon = '' }) => ({
            id: 'k12345', service: 'kick', title: 'テスト配信',
            watchUrl: 'https://kick.com/someone', providerType: 'user',
            contentOwner: { id: 'someone', name: 'someone', icon },
            thumbnailUrl: thumb, isMemberOnly: false,
            viewers: 0, comments: 0, concurrentViewers: 3,
            onAirTime: { beginAt: '2026-08-08T00:00:00.000Z' },
        })
        const thumbImg = (card) => card.querySelector('.program_thumbnail_img')

        // サムネ無し・アイコンあり → アイコンが出る
        const a = makeProgramElement(kick({ icon: ICON }), LOADING)
        check('CD サムネが無ければ配信者アイコンを出す（ローディングではない）',
            thumbImg(a).getAttribute('src') === ICON && thumbImg(a).getAttribute('data-src') === ICON,
            `src=${thumbImg(a).getAttribute('src')}`)

        // 両方無い → ローディング（最後の砦）
        const b = makeProgramElement(kick({}), LOADING)
        check('CD アイコンも無ければローディング（最後の砦）',
            thumbImg(b).getAttribute('src') === LOADING)

        // 🔴 ここが今回の本題。
        //    アイコンが**後から**埋まった時、ローディングのままにしない。
        // 🔴 **この行が守る状態を、テスト側で作ること。** 何もしないと生成時から既に
        //    thumbLive=0 なので、実装から外しても落ちず**空振り**になる（実際に踏んだ）。
        //    「もし何かの経路でライブ扱いのまま繋ぎ画像に落ちたら、ライブ印を外す」が意図。
        thumbImg(b).dataset.thumbLive = '1'
        thumbImg(b).dataset.thumbSeq = '42'
        applyProgramInfoToCard(b, kick({ icon: ICON }))
        check('CD 🔴 後からアイコンが埋まったらローディングを置き換える（本題）',
            thumbImg(b).getAttribute('src') === ICON && thumbImg(b).getAttribute('data-src') === ICON,
            `src=${thumbImg(b).getAttribute('src')} data-src=${thumbImg(b).getAttribute('data-src')}`)
        check('CD 置き換えた絵はライブサムネ扱いにしない（動くサムネが最新コマとして混ぜない）',
            thumbImg(b).dataset.thumbLive === '0' && !thumbImg(b).dataset.thumbSeq,
            `thumbLive=${thumbImg(b).dataset.thumbLive}`)

        // 本物のサムネが来たら、そちらが勝つ
        applyProgramInfoToCard(b, kick({ thumb: THUMB, icon: ICON }))
        check('CD 本物のサムネが来たら data-src はそちらへ',
            thumbImg(b).getAttribute('data-src') === THUMB,
            `data-src=${thumbImg(b).getAttribute('data-src')}`)

        // ⚠️ **今出している絵がローディングでないなら触らない。**
        //    表示中の絵をアイコンで踏み潰すと、出ているサムネが消える。
        const c = makeProgramElement(kick({ thumb: THUMB, icon: ICON }), LOADING)
        applyProgramInfoToCard(c, kick({ icon: ICON })) // サムネが一時的に取れなかった周期
        check('CD 🔴 表示中の絵がローディングでなければ踏み潰さない',
            thumbImg(c).getAttribute('src') === THUMB,
            `src=${thumbImg(c).getAttribute('src')}`)

        // ニコ生側（アイコンのみ・サムネ無し）でも同じ扱いになること
        const nico = {
            id: '345678901', title: 'ニコ生', providerType: 'user',
            contentOwner: { id: 'u1', name: '主', icon: ICON },
            thumbnailUrl: '', onAirTime: { beginAt: '2026-08-08T00:00:00.000Z' },
        }
        const d = makeProgramElement(nico, LOADING)
        check('CD ニコ生でも同じ（繋ぎはアイコン）', thumbImg(d).getAttribute('src') === ICON)

        // ---- CD-2: サムネURLは来るのに画像がまだ無い（Kick の放送開始直後の実態） ----
        //
        // 🔴 **ここが CD の穴だった。** 上の CD は「サムネURLが空で来る」形しか試しておらず、
        //    実際に起きていたのは「**URLは来るが画像がまだ生成されていない**」形。
        //    この時 data-src は同じURLなので、error フォールバックが
        //    `this.src !== dataSrc` を偽と見て**アイコンを飛び越しローディング画像へ直行**していた。
        //    利用者報告（2026-08-10）＝「放送開始直後の Kick カードがローディングのまま」。
        const e = makeProgramElement(kick({ thumb: THUMB, icon: ICON }), LOADING)
        const eImg = thumbImg(e)
        check('CD-2 生成時はサムネURLを出す（ここは従来どおり）',
            eImg.getAttribute('src') === THUMB && eImg.getAttribute('data-src') === THUMB,
            `src=${eImg.getAttribute('src')}`)
        check('CD-2 繋ぎ画像を data-src とは別に持つ',
            eImg.getAttribute('data-fallback-src') === ICON,
            `data-fallback-src=${eImg.getAttribute('data-fallback-src')}`)

        // 画像が無い＝読み込み失敗。**本物の DOM と同じく img の error を鳴らして通す。**
        eImg.fire('error')
        check('CD-2 🔴 サムネが読めなければ配信者アイコンへ落ちる（ローディングではない・本題）',
            eImg.getAttribute('src') === ICON,
            `src=${eImg.getAttribute('src')}`)
        check('CD-2 落ちた絵はライブサムネ扱いにしない（動くサムネが最新コマとして混ぜない）',
            eImg.dataset.thumbLive === '0' && !eImg.dataset.thumbSeq,
            `thumbLive=${eImg.dataset.thumbLive}`)

        // アイコンまで読めない時だけ最後の砦へ。
        eImg.fire('error')
        check('CD-2 アイコンも読めなければローディング（最後の砦）',
            eImg.getAttribute('src') === LOADING, `src=${eImg.getAttribute('src')}`)
        // 🔴 **上へ戻らないこと。** 戻せるとサムネURL↔アイコンで error が無限に往復する。
        eImg.fire('error')
        check('CD-2 🔴 最後の砦から上へ戻らない（error の無限往復を作らない）',
            eImg.getAttribute('src') === LOADING, `src=${eImg.getAttribute('src')}`)

        // 失敗が続いてバックオフ中のカードは、リスト更新のたびに繋ぎ画像へ戻す。
        // 🔴 **data-src は初回から一度も変わっていない。** 旧実装はこの入れ替えを
        //    「data-src が変わった時」の中に置いていたため、ここで素通りしていた。
        eImg.dataset.nextTryAt = String(Date.now() + 60000)
        applyProgramInfoToCard(e, kick({ thumb: THUMB, icon: ICON }))
        check('CD-2 🔴 data-src が変わらなくてもローディングから繋ぎ画像へ戻す',
            eImg.getAttribute('src') === ICON, `src=${eImg.getAttribute('src')}`)

        // ニコ生の user 番組はライブサムネと静止サムネが別URL。**順番を変えていない**ことを見る
        // （アイコンを先に出すと、出せるはずの静止サムネが出なくなる）。
        const g = makeProgramElement({
            id: '345678902', title: 'ニコ生', providerType: 'user',
            contentOwner: { id: 'u2', name: '主', icon: ICON },
            thumbnailUrl: 'https://nico.example/static.jpg',
            liveScreenshotThumbnailUrls: { middle: 'https://nico.example/live.jpg' },
            onAirTime: { beginAt: '2026-08-08T00:00:00.000Z' },
        }, LOADING)
        thumbImg(g).fire('error')
        check('CD-2 ライブサムネが読めない時はまず静止サムネ（アイコンを先に出さない）',
            thumbImg(g).getAttribute('src') === 'https://nico.example/static.jpg',
            `src=${thumbImg(g).getAttribute('src')}`)

        // **アイコンを持たない配信者**でもローディングから復帰できること。
        // ⚠️ **これを守っているのは繋ぎ画像の入れ替えではなく、その直後の直接表示
        //    （`thumbLive === '0'`）**。繋ぎ先をアイコンだけに狭めても落ちないことを
        //    空振り検査で確認済み（2026-08-10）。ここは**経路をまたいだ挙動**の回帰止め。
        const h = makeProgramElement(kick({}), LOADING) // サムネもアイコンも無い
        check('CD-2 前提: 出せる絵が無ければローディング',
            thumbImg(h).getAttribute('src') === LOADING)
        applyProgramInfoToCard(h, kick({ thumb: THUMB })) // サムネだけ届いた（アイコンは無いまま）
        check('CD-2 アイコンが無くても、届いたサムネURLでローディングから復帰する',
            thumbImg(h).getAttribute('src') === THUMB,
            `src=${thumbImg(h).getAttribute('src')}`)
    } finally {
        globalThis.document = restore.document
        globalThis.window = restore.window
        globalThis.Image = restore.Image
        globalThis.chrome = restore.chrome
    }
}

async function widthRewriteSelectorGroup() {
    console.log('=== CB ビューポート幅の読み替えセレクタが誤爆しない ===')
    const { readFileSync } = await import('fs')
    const raw = readFileSync(new URL('../src/styles/kickPage.css', import.meta.url), 'utf8')
    // 🔴 **コメントを先に剥がすこと。** ここには「こう書いてはいけない」の例が日本語で
    //    書いてある。剥がさずに走査すると、その例を実物と読み違えて必ず落ちる
    //    （禁止事項を説明する自分のコメントに引っかかるのは通算3回目）。
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, ' ')
    check('CB （空振り防止）コメントを剥がせている（悪い例の記述を実物と読み違えない）',
        raw.includes('[class*="w-screen"]') && !css.includes('[class*="w-screen"]'),
        'コメント中の例が残っていないこと')

    // 🔴 **CSS ファイルから実物のセレクタを取り出して判定する。**
    //    ここに期待するセレクタを書き写すと、実装を変えた時に一緒に書き換えてしまい、
    //    「同じものを2箇所に書いて手で揃える」いつもの破れ方になる。
    const rules = []
    const re = /([^{}]+)\{([^}]*)\}/g
    let m
    while ((m = re.exec(css)) !== null) {
        const sel = m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim()
        if (!sel.includes('nns-kick-active')) continue
        if (!/\[class[~*]=/.test(sel)) continue
        rules.push({ sel, body: m[2] })
    }
    check('CB （空振り防止）読み替えの規則を CSS から取り出せている', rules.length >= 3,
        `${rules.length}件`)

    // `[class~="X"]` / `[class*="X"]` をブラウザと同じ意味で評価する
    const matches = (sel, cls) => {
        const tokens = cls.split(/\s+/).filter(Boolean)
        for (const part of sel.split(',')) {
            let ok = true
            const conds = [...part.matchAll(/\[class([~*])="([^"]+)"\]/g)]
            if (!conds.length) { ok = false }
            for (const [, op, val] of conds) {
                const hit = op === '~' ? tokens.includes(val) : cls.includes(val)
                if (!hit) { ok = false; break }
            }
            if (ok) return true
        }
        return false
    }
    // どの宣言が当たるか
    const applied = (cls) => {
        const out = {}
        for (const r of rules) {
            if (!matches(r.sel, cls)) continue
            for (const decl of r.body.split(';')) {
                const [k, v] = decl.split(':')
                if (k && v) out[k.trim()] = v.trim()
            }
        }
        return out
    }

    // --- 拾ってほしいもの ---
    for (const cls of ['w-xvw', 'w-screen', 'lg:w-screen', '3xl:w-xvw',
        'group-data-[sidebar=false]/main:w-xvw', 'flex flex-1 w-xvw items-center']) {
        check(`CB 幅を読み替える: "${cls}"`, !!applied(cls).width,
            JSON.stringify(applied(cls)))
    }

    // --- 🔴 拾ってはいけないもの（今回の発端） ---
    // `max-w-screen-*` は Tailwind の**固定値**。全幅へ広げると隣が潰れる。
    for (const cls of ['max-w-screen-lg', 'max-w-screen-sm', 'lg:max-w-screen-md',
        'mx-auto w-full max-w-screen-xl px-4']) {
        const got = applied(cls)
        check(`CB 🔴 固定値の上限を全幅にしない: "${cls}"`,
            !got.width && !got['max-width'], JSON.stringify(got))
    }
    for (const cls of ['w-full', 'max-w-lg', 'min-w-0', 'h-xvh', 'w-fit']) {
        check(`CB 関係ないクラスに当てない: "${cls}"`,
            Object.keys(applied(cls)).length === 0, JSON.stringify(applied(cls)))
    }

    // --- 下限・上限は「その性質だけ」当てる ---
    const minOnly = applied('min-w-xvw')
    check('CB 🔴 min-w-xvw には下限だけ当てる（width まで固定しない）',
        !!minOnly['min-width'] && !minOnly.width, JSON.stringify(minOnly))
    const maxOnly = applied('max-w-xvw')
    check('CB 🔴 max-w-xvw には上限だけ当てる', !!maxOnly['max-width'] && !maxOnly.width,
        JSON.stringify(maxOnly))
    check('CB min-w-screen も下限だけ', !!applied('min-w-screen')['min-width'] && !applied('min-w-screen').width)

    // --- 🔴 Kick 側の「上限」を奪わない（項目CI・利用者報告） ---
    // `w-xvw max-w-[500px]` は「モバイルは全幅・広い画面では上限つき」という普通の書き方。
    // 幅の読み替えが `max-width` まで `!important` で書くと**上限が消えて全幅に伸びる**
    // （Kick のログイン認証コードのモーダルがこれだった）。
    // 目的は「100vw を可視領域に収める」ことなので `width` だけでよく、
    // 相手の上限のほうが小さければそちらが勝つのが正しい。
    for (const cls of ['w-xvw max-w-[500px]', 'fixed w-xvw lg:max-w-md',
        'w-screen max-w-lg', 'z-dialog fixed w-xvw max-w-[440px] lg:left-[50%]']) {
        const got = applied(cls)
        check(`CI 🔴 幅は直すが上限は奪わない: "${cls}"`,
            !!got.width && !got['max-width'], JSON.stringify(got))
    }
    // ⚠️ ビューポート基準の上限は③の担当。**①へ戻して重複させないこと。**
    check('CI 🔴 上限を書く規則は1つだけ（①と③で二重に持たない）',
        rules.filter((r) => /max-width/.test(r.body)).length === 1,
        rules.filter((r) => /max-width/.test(r.body)).map((r) => r.sel).join(' / '))

    // --- 引く量は1本（CSS 側で計算し直さない） ---
    const calcs = [...css.matchAll(/calc\(100vw - ([^)]*)\)/g)].map((x) => x[1].trim())
    check('CB 🔴 引くのは --nns-kick-reserved ただ1つ（2箇所で同じ計算をしない）',
        // ⚠️ 取り出しは最初の ')' で切れるので 'var(--nns-kick-reserved' になる。閉じ括弧まで求めない。
        // ⚠️ **件数を上限つきで固定しないこと。** 宣言を1つ減らした時（項目CI）に、
        //    実装は正しいのに落ちた。空振り防止に要るのは「0件ではない」ことだけ。
        calcs.length >= 3 && calcs.every((c) => c === 'var(--nns-kick-reserved'),
        [...new Set(calcs)].join(' / '))

    // --- 🔴 部分一致が残っていないか（これが今回の原因そのもの） ---
    const broad = [...css.matchAll(/\[class\*="([^"]+)"\]/g)].map((x) => x[1])
    // ⚠️ 対象は**幅の読み替えの一族だけ**。モーダルの中央寄せ（`left-[50%]`）は別件で、
    //    あちらは `lg:` が付くので部分一致が要る（項目BW）。
    const widthFamily = broad.filter((v) => /w-screen|w-xvw/.test(v))
    const bad = widthFamily.filter((v) => !v.startsWith(':'))
    check('CB 🔴 幅の読み替えの部分一致は必ず ":" 始まり（単語の途中に当たらない）',
        bad.length === 0 && widthFamily.length >= 4, `悪い=${bad.join(' / ') || 'なし'} / 総数=${widthFamily.length}`)
    check('CB 🔴 ":max-w-screen" を足さない（lg:max-w-screen-md を拾ってしまう）',
        !css.includes(':max-w-screen'))
}

async function gridColumnFixGroup() {
    console.log('=== CA カードの列数を「使える幅」で決め直す ===')
    const { columnsOf, minWidthOf, pickColumns, planGridColumns, planFromMeasurement, collectColumnRules,
        applyGridColumnFix, clearAllGridFixes, gridFixCount, GRID_ATTR, hasResponsiveColumns, hasEqualTracks, CARD_GRID_SELECTOR, sameElements } =
        await import('../src/services/gridColumnFix.js')
    const { readFileSync } = await import('fs')
    const kpc = stripComments(readFileSync(new URL('../src/kickPage.js', import.meta.url), 'utf8'))

    // 🔴 **実測した値をそのまま使う**（2026-08-08・/following・利用者の実機）。
    //    期待値を実装から作らない。ここに書いてある数字は全部ログから写したもの。
    const VW = 1920
    const RESERVED = 702
    const EFFECTIVE = 1218 // 1920 - 702
    const OBSERVED = 7 // 実際に適用されていた列数
    const CONTAINER_W = 1078
    const GAP = 16

    // --- ① 値の読み取り ---
    check('CA repeat(4, minmax(0,1fr)) から 4 を読む', columnsOf('repeat(4, minmax(0, 1fr))') === 4)
    check('CA 🔴 px の並びは読まない（列数に読み替えると意味が変わる）',
        columnsOf('140.281px 140.281px 140.281px') === null)
    check('CA 🔴 auto-fill は読まない（本来こちらの出番が無い）',
        columnsOf('repeat(auto-fill, minmax(240px, 1fr))') === null)
    check('CA min-width を px から読む', minWidthOf('(min-width: 1600px)') === 1600)
    check('CA min-width を rem からも読む（Tailwind v4）', minWidthOf('(min-width: 96rem)', 16) === 1536)
    check('CA メディア指定が無ければ 0（常に効く）', minWidthOf('') === 0)

    // --- ② 実測どおりの規則表で、実測どおりの答えになるか ---
    // ログの class から起こした表。3xl は Kick 独自なので 1600px と仮定して両方試す。
    const mk = (list) => list.map(([min, cols], i) => ({ min, cols, index: i + 1 }))
    const REAL = mk([
        [0, 1],       // grid-cols-1
        [640, 2],     // sm:grid-cols-2
        [1024, 4],    // lg:grid-cols-4
        [1280, 4],    // xl:grid-cols-4
        [1280, 5],    // group-data-[sidebar=false]:xl:grid-cols-5
        [1536, 5],    // 2xl:grid-cols-5
        [1536, 6],    // group-data-[sidebar=false]:2xl:grid-cols-6
        [1600, 6],    // 3xl:grid-cols-6
        [1600, 7],    // group-data-[sidebar=false]:3xl:grid-cols-7
    ])
    check('CA 🔴 実測どおり、画面幅1920 で 7列と出る（読み方が合っている）',
        pickColumns(REAL, VW) === OBSERVED, `${pickColumns(REAL, VW)}列`)
    check('CA 🔴 使える幅1218 では 4列（これが当てたい値）',
        pickColumns(REAL, EFFECTIVE) === 4, `${pickColumns(REAL, EFFECTIVE)}列`)
    check('CA 同じ折り返し幅なら後に書いたほうが勝つ（CSS の順序）',
        pickColumns(mk([[1536, 5], [1536, 6]]), 1600) === 6)

    // 当てた後のカードの幅が、拡張なしの幅に近いこと（痩せが直る）
    const cardW = (n, w) => Math.round((w - (n - 1) * GAP) / n)
    const before = cardW(OBSERVED, CONTAINER_W)          // 140
    const after = cardW(4, CONTAINER_W)                  // 257
    const natural = cardW(OBSERVED, CONTAINER_W + RESERVED) // 拡張が無い時の 240
    check('CA 🔴 直すとカードの幅が「拡張なし」に近づく',
        before === 140 && after === 258 && natural === 241 && Math.abs(after - natural) < 40,
        `今${before}px → 直すと${after}px（拡張なしなら${natural}px）`)

    // --- ③ 答え合わせに落ちたら何もしない ---
    const plan = (o) => planGridColumns({ entries: REAL, observed: o, viewportWidth: VW, effectiveWidth: EFFECTIVE })
    check('CA 一致すれば当てる', plan(7).target === 4, JSON.stringify(plan(7)))
    check('CA 🔴 実際の列数と食い違ったら何もしない（理解できていない相手に触らない）',
        plan(5).target === null, JSON.stringify(plan(5)))
    check('CA 規則が読めなければ何もしない',
        planGridColumns({ entries: [], observed: 7, viewportWidth: VW, effectiveWidth: EFFECTIVE }).target === null)
    check('CA 変える必要が無ければ何もしない',
        planGridColumns({ entries: REAL, observed: 7, viewportWidth: VW, effectiveWidth: VW }).target === null)

    // 🔴 既定の折り返し表だけで読もうとすると失敗すること（＝CSS から読む必要があった証拠）
    const TW_ONLY = mk([[0, 1], [640, 2], [1024, 4], [1280, 4], [1536, 5]])
    check('CA 🔴 Tailwind 既定の表だけでは実測の7列を再現できない（だから CSS から読む）',
        pickColumns(TW_ONLY, VW) === 5 && pickColumns(TW_ONLY, VW) !== OBSERVED,
        `既定表の予測=${pickColumns(TW_ONLY, VW)}列 / 実際=${OBSERVED}列`)

    // --- ④ CSS からの収集（偽のスタイルシート） ---
    const mkSheet = (rules) => ({ cssRules: rules })
    const rule = (sel, value) => ({ selectorText: sel, style: { gridTemplateColumns: value } })
    const media = (cond, rules) => ({ conditionText: cond, cssRules: rules })
    const mkEl = (matches) => ({
        matches: (sel) => matches.includes(sel),
        getBoundingClientRect: () => ({ width: CONTAINER_W, height: 800, left: 798, top: 0 }),
        className: 'grid grid-cols-1',
        style: {},
    })
    const el = mkEl(['.grid-cols-1', '.lg\\:grid-cols-4', '.g\\:3xl\\:grid-cols-7'])
    const doc = {
        styleSheets: [mkSheet([
            rule('.grid-cols-1', 'repeat(1, minmax(0, 1fr))'),
            rule('.not-mine', 'repeat(9, minmax(0, 1fr))'),
            media('(min-width: 1024px)', [rule('.lg\\:grid-cols-4', 'repeat(4, minmax(0, 1fr))')]),
            media('(min-width: 1600px)', [rule('.g\\:3xl\\:grid-cols-7', 'repeat(7, minmax(0, 1fr))')]),
        ])],
    }
    const got = collectColumnRules(el, doc)
    check('CA CSS から、この要素に効く指定だけを集める（他人の規則は拾わない）',
        got.length === 3 && !got.some((e) => e.cols === 9), JSON.stringify(got))
    check('CA 🔴 @media の折り返し幅を規則に紐づけて読む',
        pickColumns(got, 1920) === 7 && pickColumns(got, 1218) === 4,
        `1920→${pickColumns(got, 1920)}列 / 1218→${pickColumns(got, 1218)}列`)

    // 🔴 別オリジンのスタイルシートは例外を投げる。**黙って飛ばして、触らない側に倒れること。**
    const hostile = { styleSheets: [{ get cssRules() { throw new Error('SecurityError') } }, ...doc.styleSheets] }
    check('CA 🔴 別オリジンの CSS で落ちない（読める分だけ使う）',
        collectColumnRules(el, hostile).length === 3)
    // 🔴 `adoptedStyleSheets` は `styleSheets` に入らない。見ないと丸ごと落とす。
    const adopted = {
        styleSheets: [],
        adoptedStyleSheets: [mkSheet([rule('.grid-cols-1', 'repeat(1, minmax(0, 1fr))')])],
    }
    check('CA 🔴 adoptedStyleSheets も見る（styleSheets には入らない）',
        collectColumnRules(el, adopted).length === 1,
        `${collectColumnRules(el, adopted).length}件`)

    check('CA 読めるものが1つも無ければ空（＝何もしない側へ）',
        collectColumnRules(el, { styleSheets: [{ get cssRules() { throw new Error('x') } }] }).length === 0)

    // --- ⑤ 当てる・戻す（DOM あり） ---
    clearAllGridFixes()
    const attrs = new Map()
    const live = {
        tagName: 'SECTION', className: 'grid grid-cols-1 lg:grid-cols-4',
        // 🔴 本物の Chrome は使用値（px の並び）を返す。実機ログの値をそのまま使う。
        _cols: '140.281px 140.281px 140.281px 140.297px 140.281px 140.281px 140.297px',
        style: {
            gridTemplateColumns: '',
            setProperty(p, v) { if (p === 'grid-template-columns') this.gridTemplateColumns = v },
            removeProperty(p) { if (p === 'grid-template-columns') this.gridTemplateColumns = '' },
        },
        matches: (sel) => ['.grid-cols-1', '.lg\\:grid-cols-4', '.g\\:3xl\\:grid-cols-7'].includes(sel),
        closest: () => null,
        getBoundingClientRect: () => ({ width: CONTAINER_W, height: 800, left: 798, top: 0 }),
        getAttribute: (n) => (attrs.has(n) ? attrs.get(n) : null),
        setAttribute: (n, v) => attrs.set(n, String(v)),
        removeAttribute: (n) => attrs.delete(n),
        hasAttribute: (n) => attrs.has(n),
    }
    const liveDoc = {
        ...doc,
        documentElement: {},
        querySelectorAll: () => [live],
    }
    const liveWin = {
        innerWidth: VW,
        getComputedStyle: (n) => {
            if (n !== live) return { fontSize: '16px' }
            // こちらが当てていればその列数ぶんの px 並びを、無ければ Kick 本来の並びを返す。
            const mine = /^repeat\((\d+),/.exec(live.style.gridTemplateColumns || '')
            const cols = mine
                ? Array.from({ length: Number(mine[1]) }, () => '257.5px').join(' ')
                : live._cols
            return { display: 'grid', gridTemplateColumns: cols }
        },
    }
    const run = (reserved) => applyGridColumnFix(reserved, { doc: liveDoc, win: liveWin })

    run(RESERVED)
    check('CA 🔴 実測の場面で 7列 → 4列 に当たる',
        live.style.gridTemplateColumns === 'repeat(4, minmax(0, 1fr))',
        `grid-template-columns=${live.style.gridTemplateColumns}`)
    check('CA 印を残す（自分が当てたものだけ後で戻せるように）',
        live.getAttribute(GRID_ATTR) === '4')

    run(RESERVED); run(RESERVED)
    check('CA 🔴 何周期回しても 4列のまま（自分の値を読み返して縮み続けない）',
        live.style.gridTemplateColumns === 'repeat(4, minmax(0, 1fr))',
        `grid-template-columns=${live.style.gridTemplateColumns}`)

    // 🔴 Kick 自身が inline で持っていたら奪わないこと。
    //    こちらは測り直す前に必ず一度外すので、印を見ないと**他人の指定を消してしまう。**
    clearAllGridFixes()
    const theirs = { ...live }
    theirs.style = {
        gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
        setProperty(p, v) { if (p === 'grid-template-columns') this.gridTemplateColumns = v },
        removeProperty(p) { if (p === 'grid-template-columns') this.gridTemplateColumns = '' },
    }
    const theirAttrs = new Map()
    theirs.getAttribute = (n) => (theirAttrs.has(n) ? theirAttrs.get(n) : null)
    theirs.setAttribute = (n, v) => theirAttrs.set(n, String(v))
    theirs.removeAttribute = (n) => theirAttrs.delete(n)
    theirs.hasAttribute = (n) => theirAttrs.has(n)
    const theirDoc = { ...liveDoc, querySelectorAll: () => [theirs] }
    // 🔴 **当てない判断をした時**で試すこと。当てる道だとどちらにせよ上書きするので、
    //    「奪ったかどうか」が見えない（最初そう書いて、変異を1つ取り逃した）。
    //    ここでは実際の列数を 5 にして答え合わせをわざと外し、触らない判断をさせる。
    const theirWin = {
        innerWidth: VW,
        getComputedStyle: (n) => (n === theirs
            ? { display: 'grid', gridTemplateColumns: '200px 200px 200px 200px 200px' } // 5列＝予測の7列と食い違う
            : { fontSize: '16px' }),
    }
    // ⚠️ **CSS の答え合わせと実測の推定を両方断らせる必要がある。**
    //    サイドバーを 40px にすると痩せ方がわずか（96%）なので、実測側は「変えない」と判断する。
    applyGridColumnFix(40, { doc: theirDoc, win: theirWin })
    check('CA 🔴 触らない判断をした時、Kick 自身が inline で置いた指定を奪わない',
        theirs.style.gridTemplateColumns === 'repeat(3, minmax(0, 1fr))' && !theirAttrs.has(GRID_ATTR),
        `grid-template-columns=${theirs.style.gridTemplateColumns} / 印=${theirAttrs.get(GRID_ATTR)}`)
    check('CA 触らない判断をした相手は抱え込まない', gridFixCount() === 0, `管理数=${gridFixCount()}`)
    clearAllGridFixes()

    // 🔴 Kick が状態を切り替えた（class が変わった）ら、**自分の値を外してから**測り直すこと。
    //    外さないと「自分が当てた4列」を Kick 本来の値だと思い込み、答え合わせに落ちて手放す。
    run(RESERVED)
    live.className = live.className + ' data-changed'
    run(RESERVED)
    check('CA 🔴 class が変わっても、自分の値と答え合わせしない（測り直す）',
        gridFixCount() === 1 && live.style.gridTemplateColumns === 'repeat(4, minmax(0, 1fr))',
        `管理数=${gridFixCount()} / ${live.style.gridTemplateColumns}`)
    live.className = 'grid grid-cols-1 lg:grid-cols-4'

    run(0) // 連携を切った
    check('CA 連携を切ったら戻す',
        live.style.gridTemplateColumns === '' && !live.hasAttribute(GRID_ATTR) && gridFixCount() === 0)

    // サイドバーを細くすると列数も戻る
    run(RESERVED)
    const at702 = live.style.gridTemplateColumns
    run(120) // 使える幅 1800 → 7列のまま＝当てる必要なし
    check('CA サイドバーが細ければ元の列数に戻る（余計なことをしない）',
        at702 === 'repeat(4, minmax(0, 1fr))' && live.style.gridTemplateColumns === '',
        `702→${at702} / 120→${live.style.gridTemplateColumns || '(なし)'}`)
    clearAllGridFixes()

    // --- ⑤-1b Kick のヘッダー（左・中央・右の3列グリッド）をカードの一覧と取り違えない（2026-12-22・項目DO） ---
    //     class と列の幅は、本物の kick.com（画面幅1600・サイドバー360）で測った値。
    {
        const HEADER_CLASS = 'fixed inset-x-0 top-0 z-[402] grid h-(--navbar-height) grid-cols-[minmax(max-content,1fr)_auto_minmax(max-content,1fr)] items-center gap-x-3 px-6'
        const HEADER_COLS = '496.208px 535.583px 496.208px'
        // どれも本物の kick.com のクラス（要る所だけ）
        const PODIUM = 'group/podium grid grid-cols-3 items-end overflow-hidden'
        const TWO_BOARDS = '-mx-4 grid snap-x auto-cols-[92%] grid-flow-col gap-4 md:auto-cols-auto md:grid-flow-row md:grid-cols-2 md:gap-12'
        const CARDS = 'grid h-full grid-cols-1 sm:grid-cols-2 gap-y-5 lg:grid-cols-3 group-data-[sidebar=false]/main:3xl:grid-cols-7'
        check('DO 🔴 カードの一覧だけを見分ける（画面幅で列数を変えている器）',
            hasResponsiveColumns(CARDS) && !hasResponsiveColumns(HEADER_CLASS) && !hasResponsiveColumns(PODIUM) && !hasResponsiveColumns(TWO_BOARDS)
            && !hasResponsiveColumns('grid grid-cols-2 md:grid-cols-2'))
        check('DO 列の幅がそろっているか（実機のカードの端数は許す・px でなければ従来どおり）',
            hasEqualTracks('140.281px 140.281px 140.281px 140.297px') && !hasEqualTracks(HEADER_COLS) && hasEqualTracks('none'))
        const headerRun = (className, cols) => {
            clearAllGridFixes()
            attrs.clear()
            live.style.gridTemplateColumns = ''
            const keep = { className: live.className, cols: live._cols, matches: live.matches }
            live.className = className
            live._cols = cols
            live.matches = () => false // CSS から列数は読めない（＝実測の推定へ回る。ヘッダーが崩れた時の道）
            run(384)
            const got = live.style.gridTemplateColumns
            Object.assign(live, { className: keep.className, _cols: keep.cols, matches: keep.matches })
            live.style.gridTemplateColumns = ''
            attrs.clear()
            clearAllGridFixes()
            return got
        }
        const EQ3 = '349px 349px 349px'
        check('DO 🔴 Kick のヘッダーの列を書き換えない（幅がたまたまそろった時も）',
            headerRun(HEADER_CLASS, HEADER_COLS) === '' && headerRun(HEADER_CLASS, EQ3) === '')
        check('DO 🔴 表彰台（3列）と2つ並びの順位表を書き換えない', headerRun(PODIUM, EQ3) === '' && headerRun(TWO_BOARDS, '490px 490px') === '')
        check('DO 幅の違う列は、クラスがカードの一覧に見えても書き換えない', headerRun(CARDS, HEADER_COLS) === '')
        // 自分で列数を変える器（auto-fill）には触らない。効いていない時（条件付きのクラス）は従来どおり
        {
            const AUTO = CARDS + ' next:lg:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]'
            const auto = (active) => {
                const st = {}
                const at = new Map()
                const node = {
                    className: AUTO, matches: () => false, closest: () => null,
                    style: {
                        setProperty: (p, v) => { st[p] = v }, removeProperty: (p) => { delete st[p] },
                        getPropertyValue: (p) => st[p] || '', getPropertyPriority: () => '',
                    },
                    getBoundingClientRect: () => ({ width: st.width ? Number.parseFloat(st.width) : 1084 }),
                    setAttribute: (n, v) => at.set(n, v), removeAttribute: (n) => at.delete(n), hasAttribute: (n) => at.has(n),
                }
                clearAllGridFixes()
                applyGridColumnFix(384, {
                    doc: { styleSheets: [], documentElement: {}, querySelectorAll: () => [node] },
                    win: { innerWidth: 1600, getComputedStyle: (n) => (n !== node ? { fontSize: '16px' } : {
                        display: 'grid', columnGap: '16px',
                        gridTemplateColumns: Array(active && st.width ? 2 : 4).fill('200px').join(' '),
                    }) },
                })
                const got = { cols: st['grid-template-columns'] || '', width: st.width || '' }
                clearAllGridFixes()
                return got
            }
            const on = auto(true)
            const off = auto(false)
            check('DO 🔴 自分で列数を変える器（auto-fill）は減らさない・測るために変えた幅は戻す', on.cols === '' && on.width === '', JSON.stringify(on))
            check('DO auto-fill のクラスがあっても効いていなければ従来どおり減らす', /^repeat\(/.test(off.cols) && off.width === '', JSON.stringify(off))
        }
        check('DO （空振り防止）同じ場面で、カードの一覧なら減らす', /^repeat\(2,/.test(headerRun(CARDS, EQ3)), headerRun(CARDS, EQ3))
    }

    // --- ⑤-2 CSS が読めない時の逃げ道（実機で styleSheets を読めなかった。項目BZ-2） ---
    const est = (containerWidth, gap, reserved, observed) =>
        planFromMeasurement({ containerWidth, gap, reserved }, observed)
    check('CA-2 🔴 実測の場面: 器1078・7列・サイドバー702 → 4列（CSS 版と同じ答え）',
        est(CONTAINER_W, GAP, RESERVED, OBSERVED) === 4, `${est(CONTAINER_W, GAP, RESERVED, OBSERVED)}列`)
    check('CA-2 🔴 わずかな痩せでは列を落とさない（サイドバー5px で 7列のまま）',
        est(CONTAINER_W, GAP, 5, OBSERVED) === null, `${est(CONTAINER_W, GAP, 5, OBSERVED)}`)
    // 🔴 **上限で挟んでいない。**「サイドバーぶんがある限り列は増えない」は算術で決まる
    //    （`器+gap = 列数 ×(1枚+gap)` がちょうど成り立つため）。挟むと死んだコードになるので、
    //    ここでは**総当たりで性質そのものを確かめる。**
    let grew = 0
    for (const w of [400, 700, 1078, 1600, 2400]) {
        for (const g of [0, 8, 16, 32]) {
            for (const rv of [1, 24, 120, 360, 702, 1200]) {
                for (const n of [2, 3, 4, 5, 6, 7, 8, 12]) {
                    const t = est(w, g, rv, n)
                    if (t !== null && t > n) grew++
                }
            }
        }
    }
    check('CA-2 🔴 どんな組み合わせでも列は増えない（960通り）', grew === 0, `増えた=${grew}件`)
    check('CA-2 器が本来のカード1枚より狭くても 1列は残す',
        est(200, 0, 100000, 4) === 1, `${est(200, 0, 100000, 4)}`)
    check('CA-2 サイドバーぶんが 0 なら何もしない', est(CONTAINER_W, GAP, 0, OBSERVED) === null)
    check('CA-2 器の幅が取れなければ何もしない', est(0, GAP, RESERVED, OBSERVED) === null)

    // 🔴 CSS が1つも読めない時に、逃げ道が使われること
    const fallback = planGridColumns({
        entries: [], observed: OBSERVED, viewportWidth: VW, effectiveWidth: EFFECTIVE,
        measured: { containerWidth: CONTAINER_W, gap: GAP, reserved: RESERVED },
    })
    check('CA-2 🔴 CSS を読めなくても実測から直す（別オリジン配信でも動く）',
        fallback.target === 4, JSON.stringify(fallback))

    // 🔴 CSS を読み違えた時も逃げ道へ回る
    const misread = planGridColumns({
        entries: REAL, observed: 5, viewportWidth: VW, effectiveWidth: EFFECTIVE,
        measured: { containerWidth: CONTAINER_W, gap: GAP, reserved: RESERVED },
    })
    check('CA-2 読み違えた時も実測から直す', misread.target !== null, JSON.stringify(misread))

    // 🔴 **「変える必要が無い」だけは逃げ道へ回さない。**
    //    あれは正しく読めた上での結論。推定で上書きすると、触らなくてよい相手を動かす。
    const noNeed = planGridColumns({
        entries: REAL, observed: 7, viewportWidth: VW, effectiveWidth: VW,
        measured: { containerWidth: CONTAINER_W, gap: GAP, reserved: RESERVED },
    })
    check('CA-2 🔴 CSS が「変える必要が無い」と言ったら、実測で上書きしない',
        noNeed.target === null, JSON.stringify(noNeed))

    // --- ⑥ 呼び出し位置（構造） ---
    check('CA 🔴 毎周期は走らせない（変わった時だけ）',
        /gridKey !== lastGridKey/.test(kpc) && /applyGridColumnFix\(/.test(kpc))
    // 🔴 **幅だけでは足りない**（利用者が実機で発見。BZ-3）。SPA で別ページから来ると
    //    器が作り直されて別物になるのに、幅は変わらないので走らずカードが小さいままだった。
    check('CA-3 🔴 ページが変わっても走る（pathname を見張っている）',
        /lastGridKey[\s\S]{0,200}location\.pathname/.test(kpc) || /location\.pathname[\s\S]{0,200}lastGridKey/.test(kpc))
    check('CA-3 🔴 器そのものが入れ替わっても走る（React の作り直し）',
        /!sameElements\(gridEls, lastGridEls\)/.test(kpc) && /lastGridEls = gridEls/.test(kpc))
    check('DO 🔴 見張るのは列数を数字で書いた器（ヘッダーの grid-cols-[…] に当たると、カードの入れ替わりに気付けない）',
        /gridEls = document\.querySelectorAll\(CARD_GRID_SELECTOR\)/.test(kpc) && CARD_GRID_SELECTOR.includes('[class*="grid-cols-4"]') && !CARD_GRID_SELECTOR.includes('"grid-cols-"') && !CARD_GRID_SELECTOR.includes('cols-['))
    // 以前は「最初の1つだけ見る」にしていた（軽さのため）。2つ目の一覧の入れ替わりに気付けなかったので全部見る（重さは実測・項目DO）
    check('DO 🔴 一覧が複数あっても、どれか1つの入れ替わりに気付く',
        sameElements([1, 2], [1, 2]) && !sameElements([1, 2], [1, 3]) && !sameElements([1, 2], [1]) && sameElements([], []))
    check('CA 連携を切る時に戻している',
        /isActive = false[\s\S]{0,600}clearAllGridFixes\(\)/.test(kpc))
    check('CA 🔴 SPA で作り替えられたら測り直す（覚え書きを捨てる）',
        /insertSidebar\(\)[\s\S]{0,600}lastGridKey = ''/.test(kpc))
}

async function fixedOverlayNudgeGroup() {
    console.log('=== BY 帯に潜り込む固定要素を実測して押す（小窓・モーダル） ===')
    const { nudgeFixedOverlays, clearAllNudges, nudgedCount, collectFixedNearStrip } =
        await import('../src/services/fixedOverlayNudge.js')
    const { readFileSync } = await import('fs')
    const kpc = stripComments(readFileSync(new URL('../src/kickPage.js', import.meta.url), 'utf8'))

    // 🔴 **期待値は実装の定数から作らない。**確保幅も押した後の位置もここに直接書く。
    //    実装の TOLERANCE_PX / PARKED_LEFT_PX / 採取点を import して組み立てると、
    //    実装が変わった時に検証も一緒に動いて、何も落ちなくなる。
    const RESERVED = 360
    const VH = 1080

    // 生えている margin-left を rect に反映する偽要素。
    // 🔴 **押した結果を測り直す形になっていること。**固定値を返す作りでは収束も往復も見えない。
    const mkEl = (o = {}) => {
        const attrs = new Map()
        const style = {
            marginLeft: '', transform: o.inlineTransform || '', left: o.inlineLeft || '',
            setProperty(p, v) { if (p === 'margin-left') this.marginLeft = v },
            removeProperty(p) { if (p === 'margin-left') this.marginLeft = '' },
        }
        return {
            nodeType: 1, tagName: o.tag || 'DIV', id: o.id || '', className: o.className || '',
            style, isConnected: o.isConnected !== false, parentElement: null,
            _pos: o.pos || 'fixed', _left: o.left ?? 0, _top: o.top ?? 0, _w: o.w ?? 400, _h: o.h ?? 300,
            _inSidebar: !!o.inSidebar,
            getAttribute: (n) => (attrs.has(n) ? attrs.get(n) : null),
            setAttribute: (n, v) => attrs.set(n, String(v)),
            removeAttribute: (n) => attrs.delete(n),
            hasAttribute: (n) => attrs.has(n),
            closest(sel) { return (this._inSidebar && sel === '#niconamasidebar-kick-root') ? {} : null },
            getBoundingClientRect() {
                const ml = Number.parseFloat(this.style.marginLeft) || 0
                return {
                    left: this._left + ml, right: this._left + ml + this._w,
                    top: this._top, bottom: this._top + this._h,
                    width: this._w, height: this._h,
                }
            },
            ml() { return Number.parseFloat(this.style.marginLeft) || 0 },
        }
    }
    const env = (els, { fullscreen = null, hidden = false, bodyChildren = [] } = {}) => ({
        doc: {
            fullscreenElement: fullscreen, hidden,
            // 🔴 既定は**空**。portal 経由の収集で素通りさせると、格子の検証が全部空振りになる。
            body: { children: bodyChildren },
            // 🔴 **本物と同じく「その点を覆っている要素だけ」を返すこと。**
            //    全部返す作りにすると、採取点の置き方（画面の端に寄ったものへ届くか・
            //    押し出した後も見え続けるか）を一切検証できなくなる。
            elementsFromPoint: (x, y) => els.filter((el) => {
                const r = el.getBoundingClientRect()
                return x >= r.left && x < r.right && y >= r.top && y < r.bottom
            }),
        },
        win: { innerHeight: VH, getComputedStyle: (el) => ({ position: el._pos }) },
    })
    const run = (els, reserved = RESERVED, opts = {}) =>
        nudgeFixedOverlays(reserved, { ...env(els, opts), ...opts })

    // --- ① 画面の下の角に出る小窓（今回の発端。番組視聴中にフォローページを開くと出る） ---
    // 🔴 位置は実物どおり「下から 16px・高さ 180px」＝ y は 884〜1064。
    //    採取点が粗い（0/25/50/75/100%）と**どの点も掠らない。**
    clearAllNudges()
    const mini = mkEl({ left: 16, top: VH - 180 - 16, w: 320, h: 180 })
    run([mini])
    check('BY 🔴 画面の下の角の小窓に採取点が届く（粗い格子だと漏れる）',
        mini.ml() > 0, `margin-left=${mini.ml()}`)
    check('BY 🔴 帯に潜り込んだ小窓を押し出す（左端 16 → 360）',
        mini.ml() === 344 && mini.getBoundingClientRect().left === 360,
        `margin-left=${mini.ml()} 左端=${mini.getBoundingClientRect().left}`)

    // --- ② 収束する。押した後も採取点から見え続ける（reserved より右にも点を置いているか） ---
    run([mini]); run([mini]); run([mini])
    check('BY 🔴 何周期回しても二重に押さない（344 のまま）',
        mini.ml() === 344, `margin-left=${mini.ml()}`)
    // 🔴 **管理数で見ても意味が無い**（覚えている集合が必ず 1 を返すので、採取点を消しても通る）。
    //    押し終えた位置に居る要素が採取点に掛かるかを、収集そのものに聞く。
    const pushed = mkEl({ left: RESERVED, top: 300, w: 400, h: 300 })
    check('BY 🔴 押し出した先（左端＝帯の右端）にも採取点がある（無いと 500ms ごとに往復する）',
        collectFixedNearStrip(RESERVED, env([pushed]).doc, { innerHeight: VH }).has(pushed))

    // --- ③ それでも見失った場合に押し戻さない（覚えている相手は毎回測り直す） ---
    run([])
    check('BY 🔴 採取点から消えても戻さない（500ms ごとの往復を防ぐ）',
        mini.ml() === 344 && nudgedCount() === 1, `margin-left=${mini.ml()} 管理数=${nudgedCount()}`)

    // --- ④ React が style だけ剥がしたら当て直す。**二重には押さない** ---
    mini.style.marginLeft = ''
    run([mini])
    check('BY 🔴 style を剥がされたら当て直す（688 にならず 344）',
        mini.ml() === 344, `margin-left=${mini.ml()}`)

    // 🔴 **剥がし方は「空にする」だけではない。** React が margin-left を 0px で上書きすると、
    //    style は数値のまま属性と食い違う。ここを 0 とみなさないと natural を負に見積もって
    //    「画面外に退避している」と判定し、**押し直さないまま隠れ続ける。**
    mini.style.marginLeft = '0px'
    run([mini])
    check('BY 🔴 style を 0px で上書きされても当て直す（空文字だけが剥がし方ではない）',
        mini.ml() === 344, `margin-left=${mini.ml()}`)
    // --- ⑤ 触ってはいけない相手。**全部、採取点に掛かる位置に置く**（掛からないと素通りで空振り） ---
    clearAllNudges()
    const outside = mkEl({ left: 364, w: 300, h: 300 })          // 既に帯の外
    const popper = mkEl({ left: 0, w: 400, h: 300, inlineTransform: 'translate(100px, 40px)' })
    const jsLeft = mkEl({ left: 0, w: 400, h: 300, inlineLeft: '20px' })
    const parked = mkEl({ left: -300, w: 400, h: 300 })          // 画面外で待機
    const tiny = mkEl({ left: 0, w: 20, h: 300 })                // 細すぎる
    const notFixed = mkEl({ left: 0, w: 400, h: 300, pos: 'absolute' })
    const inSb = mkEl({ left: 0, w: 400, h: 300, inSidebar: true })
    const sbRoot = mkEl({ left: 0, w: 400, h: 300, id: 'niconamasidebar-kick-root' })
    const all5 = [outside, popper, jsLeft, parked, tiny, notFixed, inSb, sbRoot]
    // 空振り防止: そもそも採取点に掛かっているか（掛かっていなければ検証になっていない）
    const e5 = env(all5).doc
    const reached = new Set()
    for (const x of [4, 60, 116, 172, 228, 284, 340, 364]) {
        for (const y of [10, 130, 324, 540, 756, 950, 1070]) {
            for (const el of e5.elementsFromPoint(x, y)) reached.add(el)
        }
    }
    check('BY （空振り防止）触らない相手はすべて採取点に掛かっている',
        all5.every((el) => reached.has(el)), `届いた数=${reached.size}/${all5.length}`)

    run(all5)
    check('BY 帯の外に居るものは触らない', outside.ml() === 0)
    // 🔴 **インラインで座標を持っていても、食い込んでいるなら押す**（BY-2）。
    //    小窓は掴んで動かせる。掴んだ瞬間に Kick がインライン座標を書くので、
    //    ここで手放すと**サイドバーの裏に置かれて二度と出てこない**（裏では掴めない）。
    check('BY-2 🔴 インライン transform を持っていても、裏に居るなら押し出す',
        popper.ml() === 360, `margin-left=${popper.ml()}`)
    check('BY-2 🔴 インライン left を持っていても、裏に居るなら押し出す',
        jsLeft.ml() === 360, `margin-left=${jsLeft.ml()}`)
    check('BY 🔴 画面外に退避しているもの（left:-300）を引きずり出さない', parked.ml() === 0)
    check('BY 細すぎるもの（計測用の不可視要素）は触らない', tiny.ml() === 0)
    check('BY fixed でないものは触らない', notFixed.ml() === 0)
    check('BY サイドバーの中身は触らない', inSb.ml() === 0)
    check('BY サイドバーのルート自身は触らない', sbRoot.ml() === 0)
    // ⚠️ インライン座標の2つ（popper / jsLeft）は**押す側**に回った（BY-2）。0 ではなく 2 が正しい。
    //    ここを 0 のままにすると、BY-2 を入れた瞬間に落ちて「退行した」と読み違える。
    check('BY 押す相手はインライン座標の2件だけ（他は抱え込まない）', nudgedCount() === 2,
        `管理数=${nudgedCount()}`)

    // --- ⑤-2 portal で body 直下／その子に差し込まれたもの（当たり判定に掛からなくても拾う） ---
    clearAllNudges()
    const portal = mkEl({ left: 0, top: 200, w: 400, h: 300 })
    const deep = mkEl({ left: 0, top: 600, w: 400, h: 300 })
    const holder = mkEl({ left: 0, top: 600, w: 400, h: 300, pos: 'static' })
    holder.children = [deep]
    run([], RESERVED, { bodyChildren: [portal, holder] }) // 当たり判定では一切見つからない
    check('BY 🔴 portal で body 直下に出たものは、採取点に当たらなくても拾う',
        portal.ml() === 360, `margin-left=${portal.ml()}`)
    check('BY portal の1階層下も拾う', deep.ml() === 360, `margin-left=${deep.ml()}`)

    // --- ⑤-3 掴んで動かしている最中は触らない（BY-2。利用者が実機で発見） ---
    clearAllNudges()
    // 🔴 **採取点に掛かる位置に置くこと。**far right（600 など）だと一度も観測されず、
    //    「触らない」ではなく「見ていない」で通る。前回位置を覚えている前提が崩れる。
    const dragged = mkEl({ left: 364, top: 200, w: 320, h: 180 })
    run([dragged])                                    // 帯の外に居る。押す必要なし
    check('BY-2 動かす前: 帯の外に居るので触らない', dragged.ml() === 0)
    check('BY-2 （空振り防止）動かす前にちゃんと観測している',
        collectFixedNearStrip(RESERVED, env([dragged]).doc, { innerHeight: VH }).has(dragged))

    // 掴んでサイドバーの裏へ運ぶ。**運んでいる最中に押すとカーソルから 360px 飛ぶ。**
    dragged._left = 300; run([dragged], RESERVED, { pointerActive: true })
    check('BY-2 🔴 掴んでいる間は押さない（小窓がカーソルから飛ぶ）', dragged.ml() === 0,
        `margin-left=${dragged.ml()}`)
    dragged._left = 40;  run([dragged], RESERVED, { pointerActive: true })
    check('BY-2 🔴 裏まで運ばれても、掴んでいる間は押さない', dragged.ml() === 0)

    // 離した。🔴 **離した瞬間の位置は、最後に記録した周期の位置とは違う**
    //    （周期は 500ms おき・離すのはその間）。ここを同じ位置で試すと
    //    「移動中」判定を素通りしてしまい、**穴が見えない。**
    dragged._left = 24
    run([dragged], RESERVED, { ignoreMoving: true }) // pointerup 相当
    check('BY-2 🔴 離したその場で裏から出てくる（次の周期を待たない）',
        dragged.getBoundingClientRect().left === 360,
        `margin-left=${dragged.ml()} 左端=${dragged.getBoundingClientRect().left}`)

    // ⚠️ 逆に、離していない（＝ふつうの周期）なら移動中として素通りすること。
    clearAllNudges()
    const still = mkEl({ left: 364, top: 200, w: 320, h: 180 })
    run([still]); still._left = 24; run([still])
    check('BY-2 ふつうの周期では、移動直後は押さない（ignoreMoving は離した時だけ）',
        still.ml() === 0, `margin-left=${still.ml()}`)

    // --- ⑤-4 動いている最中は触らない（他所が位置を計算し直しているものと押し合わない） ---
    clearAllNudges()
    const slide = mkEl({ left: 40, top: 200, w: 320, h: 180 })
    run([slide])                                      // 初見は「止まっている」扱い＝すぐ押す
    check('BY-2 初めて見た相手はすぐ押す（1周期＝最悪500ms 待たせない）', slide.ml() === 320,
        `margin-left=${slide.ml()}`)

    // 🔴 **裏を返すと「初めて帯に入ってきた相手が移動中か」は判別できない。**
    //    採取は帯の近くしか見ていないので、遠くから運ばれてきた相手には前回位置が無い。
    //    掴んで運ぶ場合は `pointerActive` が守る。**移動中ガードだけに頼らないこと。**
    clearAllNudges()
    const arriving = mkEl({ left: 24, top: 500, w: 320, h: 180 })
    run([arriving], RESERVED, { pointerActive: true })
    check('BY-2 🔴 遠くから掴んで運ばれてきた初見の相手も、掴んでいる間は押さない',
        arriving.ml() === 0, `margin-left=${arriving.ml()}`)
    clearAllNudges(); slide.style.marginLeft = ''
    run([slide]); slide._left = 100; run([slide])     // 2周期目で位置が変わった＝移動中
    check('BY-2 🔴 動いている最中は押し直さない（向こうと押し合わない）',
        slide.ml() === 320, `margin-left=${slide.ml()}`)
    run([slide])                                      // 止まった
    check('BY-2 止まったら押し直す', slide.ml() === 260, `margin-left=${slide.ml()}`)

    // --- ⑥ 帯の幅が変わったら追従する（開閉・ドラッグ） ---
    clearAllNudges()
    const modal = mkEl({ left: 0, w: 800, h: 500 })
    run([modal], 360)
    const at360 = modal.ml()
    run([modal], 500)
    check('BY 帯が広がったら押す量も増える（360→500）',
        at360 === 360 && modal.ml() === 500, `${at360} → ${modal.ml()}`)
    run([modal], 24) // 閉じた状態（ハンドルのぶんだけ）
    check('BY 閉じたら押す量も減る（ハンドルのぶんまで）', modal.ml() === 24, `margin-left=${modal.ml()}`)

    // --- ⑦ 全画面・連携OFF では全部戻す。裏タブでは戻さない ---
    clearAllNudges()
    const fs1 = mkEl({ left: 0, w: 800, h: 500 })
    run([fs1])
    const beforeFs = fs1.ml()
    run([fs1], RESERVED, { fullscreen: fs1 })
    check('BY 🔴 全画面表示に入ったら押した指定を全部戻す',
        beforeFs === 360 && fs1.ml() === 0 && nudgedCount() === 0, `${beforeFs} → ${fs1.ml()}`)

    clearAllNudges()
    const off = mkEl({ left: 0, w: 800, h: 500 })
    run([off])
    run([off], 0)
    check('BY 連携を切った（確保幅0）ら押した指定を戻す', off.ml() === 0 && nudgedCount() === 0)

    clearAllNudges()
    const bg = mkEl({ left: 0, w: 800, h: 500 })
    run([bg])
    run([bg], RESERVED, { hidden: true })
    check('BY 🔴 裏タブでは測らないが、押した指定は外さない（表に戻った瞬間に潜り込まない）',
        bg.ml() === 360, `margin-left=${bg.ml()}`)

    // --- ⑧ 自分で付けていない margin-left は奪わない ---
    clearAllNudges()
    // 🔴 **採取点に掛かる位置に置くこと。**left:400 だと 1本も当たらず、
    //    「触っていない」のではなく「見てすらいない」状態で通ってしまう（空振り）。
    // ⚠️ 自前の margin-left 40px ぶん右へ出る。**それを足した位置**が採取点に掛かるように置く。
    const theirs = mkEl({ left: 324, w: 300, h: 300 })
    theirs.style.marginLeft = '40px'
    const seen = collectFixedNearStrip(RESERVED, env([theirs]).doc, { innerHeight: VH }).has(theirs)
    run([theirs])
    check('BY （空振り防止）その相手を実際に見ている', seen)
    check('BY 🔴 Kick が自分で当てた margin-left は奪わない', theirs.style.marginLeft === '40px',
        `margin-left=${theirs.style.marginLeft}`)

    // --- ⑨ 消えた要素を握り続けない ---
    clearAllNudges()
    const gone = mkEl({ left: 0, w: 800, h: 500 })
    run([gone])
    gone.isConnected = false
    run([])
    check('BY DOM から消えた要素は管理から外す', nudgedCount() === 0, `管理数=${nudgedCount()}`)
    clearAllNudges()

    // --- ⑩ 呼び出し位置（構造） ---
    check('BY 定期の突き合わせから押している',
        /reconcileTimer\s*=\s*setInterval[\s\S]*?nudgeFixedOverlays\(/.test(kpc))
    check('BY 開閉でも押し直している（次の周期を待たない）',
        /function setOpen\([\s\S]*?nudgeFixedOverlays\(/.test(kpc))
    check('BY 🔴 連携を切る時に戻している（body の寄せを外すだけでは戻らない）',
        /isActive = false[\s\S]{0,400}clearAllNudges\(\)/.test(kpc))
    check('BY-2 ポインタの上下を見張っている',
        /addEventListener\('pointerdown'/.test(kpc) && /addEventListener\('pointerup'/.test(kpc))
    check('BY-2 🔴 離した時にその場で押し直す（次の周期を待たない）',
        /pointerActive = false[\s\S]{0,200}nudgeFixedOverlays\(/.test(kpc))
    // 🔴 渡していないと「移動中」で素通りし、**離しても次の周期まで出てこない。**
    check('BY-2 🔴 離した時の呼び出しには ignoreMoving を渡す',
        /pointerActive = false[\s\S]{0,200}ignoreMoving:\s*true/.test(kpc))
    check('BY-2 🔴 ウィンドウ外で離した取りこぼしを拾う（pointercancel / blur）',
        /pointercancel/.test(kpc) && /addEventListener\('blur'/.test(kpc))
    // ⚠️ `[^)]*` では `reservedWidth()` の ")" を跨げず、渡していても落ちる（実際に踏んだ）。
    check('BY-2 押す時に pointerActive を渡している',
        /nudgeFixedOverlays\([\s\S]{0,120}pointerActive/.test(kpc))
    // 🔴 ドラッグ中に毎フレーム走らせない。applyHostStyles は pointermove から呼ばれる。
    const ahs = kpc.match(/function applyHostStyles\(\)[\s\S]*?\n\}/)
    check('BY 🔴 applyHostStyles の中では押さない（ドラッグ中に毎フレーム走る）',
        !!ahs && !/nudgeFixedOverlays/.test(ahs[0]))
}

async function kickAutoNext() {
    const { readFileSync } = await import('fs')
    const rd = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8')
    const kpc = stripComments(rd('kickPage.js'))
    const ks = stripComments(rd('services/kickStatus.js'))
    console.log('=== BU kick.com の自動移動 ===')

    const { fetchKickChannelState, observeKickProgramEnd, KICK_LIVE, KICK_OFFLINE, KICK_UNKNOWN } =
        await import('../src/services/kickStatus.js')

    // --- 応答の読み方（実測した形をそのまま並べる。2026-08-07） ---
    const origFetch = globalThis.fetch
    const withBody = (body, ok = true, status = 200) => {
        globalThis.fetch = async () => ({ ok, status, json: async () => body })
    }
    try {
        withBody({ livestream: { id: 1, is_live: true, viewer_count: 3 } })
        check('BU livestream がオブジェクト → 配信中', await fetchKickChannelState('x') === KICK_LIVE)
        withBody({ livestream: null })
        check('BU livestream が null → 配信なし', await fetchKickChannelState('x') === KICK_OFFLINE)
        withBody({ livestream: { id: 1, is_live: false } })
        check('BU is_live が false なら配信なし', await fetchKickChannelState('x') === KICK_OFFLINE)

        // 🔴 ここが要。**分からない時に「配信なし」へ倒さないこと。**
        //    倒すと、回線が不安定なだけで勝手にページを移る。
        withBody({ id: 1, slug: 'x' }) // livestream キーそのものが無い＝仕様が変わった
        check('BU livestream キーが無い → 分からない（配信なしにしない）',
            await fetchKickChannelState('x') === KICK_UNKNOWN)
        withBody({}, false, 403)
        check('BU HTTP エラー → 分からない', await fetchKickChannelState('x') === KICK_UNKNOWN)
        globalThis.fetch = async () => { throw new Error('network') }
        check('BU 通信エラー → 分からない', await fetchKickChannelState('x') === KICK_UNKNOWN)
        globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json') } })
        check('BU JSON が壊れていても分からない扱い', await fetchKickChannelState('x') === KICK_UNKNOWN)
        check('BU slug が空なら聞きに行かない', await fetchKickChannelState('') === KICK_UNKNOWN)

        // --- 動いてよい場面・いけない場面 ---
        const runObserver = async (states, opts) => {
            let i = 0
            globalThis.fetch = async () => {
                const s = states[Math.min(i++, states.length - 1)]
                return { ok: true, status: 200, json: async () => ({ livestream: s === 'live' ? { is_live: true } : null }) }
            }
            let fired = 0
            const stop = observeKickProgramEnd(() => 'ch', () => { fired++ }, { intervalMs: 5000, ...opts })
            // 即時の1回ぶんだけ進める（setInterval は待たない）
            await new Promise((r) => setTimeout(r, 30))
            stop()
            return fired
        }
        check('BU 自分で開いたチャンネルが配信していないだけでは動かない',
            await runObserver(['offline'], {}) === 0,
            '動くと、配信前のチャンネルを開いた瞬間に連れて行かれる')
        check('BU 自動移動で飛んできた先が配信していなければ動く',
            await runObserver(['offline'], { arrivedByAutoNext: true }) === 1)
        check('BU 分からない時は動かない',
            await (async () => {
                globalThis.fetch = async () => ({ ok: false, status: 500 })
                let fired = 0
                const stop = observeKickProgramEnd(() => 'ch', () => { fired++ }, { intervalMs: 5000, arrivedByAutoNext: true })
                await new Promise((r) => setTimeout(r, 30))
                stop()
                return fired
            })() === 0)
        check('BU チャンネルページでなければ聞きに行かない',
            await (async () => {
                let calls = 0
                globalThis.fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ livestream: null }) } }
                const stop = observeKickProgramEnd(() => '', () => {}, { intervalMs: 5000, arrivedByAutoNext: true })
                await new Promise((r) => setTimeout(r, 30))
                stop()
                return calls
            })() === 0)
        // --- レイド（配信者が終了時にリスナーをまとめて別チャンネルへ送る機能）との干渉 ---
        // 🔴 向こうもモーダルとカウントダウンを出す。こちらが先に決着すると
        //    **配信者が決めた移動先を奪う。**
        const runTwice = async (states, opts) => {
            let i = 0
            globalThis.fetch = async () => {
                const s = states[Math.min(i++, states.length - 1)]
                return { ok: true, status: 200, json: async () => ({ livestream: s === 'live' ? { is_live: true } : null }) }
            }
            let fired = 0
            const stop = observeKickProgramEnd(() => 'ch', () => { fired++ }, { intervalMs: 5000, ...opts })
            await new Promise((r) => setTimeout(r, 30))   // 1回目（配信中）
            await new Promise((r) => setTimeout(r, 5030)) // 2回目（配信なし）
            stop()
            return fired
        }
        check('BU 目の前で終わった直後は動かない（レイドに先を譲る）',
            await runTwice(['live', 'offline'], { graceMs: 60000 }) === 0,
            'こちらが先に決着すると、配信者が決めたレイド先を奪う')
        check('BU 猶予を過ぎれば動く',
            await runTwice(['live', 'offline'], { graceMs: 0 }) === 1)
        // 飛んできた先が最初から配信なしの時はレイドが飛んでくる余地が無いので待たない
        check('BU 飛んできた先が配信なしなら猶予を待たない',
            await runObserver(['offline'], { arrivedByAutoNext: true, graceMs: 60000 }) === 1,
            '待つと、終わったチャンネルを延々と見せることになる')
    } finally {
        globalThis.fetch = origFetch
    }


    // --- 作りの縛り ---
    check('BU Kick の DOM を見ていない',
        !/querySelector|getElementsByClassName|MutationObserver/.test(ks),
        'kick.com の DOM に依存すると、向こうの実装変更で無言で壊れる')
    check('BU 不在（フォロー中一覧から消えた）で終了を導いていない',
        !/lastKickPrograms/.test(ks) && !/livestreams/.test(ks),
        'ニコ生側が事故を起こしてやめた形（doc/09 項目BF-2）')
    // ⚠️ 語の有無では駄目。代入だけ残して**門番の if を消しても通ってしまう**（実際にそうなった）。
    check('BU 取得を重ねない', /if \(stopped \|\| inFlight\) return/.test(ks),
        '応答は実測 1117ms まで伸びる。門番が無いと取得が積み上がる')
    check('BU ページ側のイベントを購読していない',
        !/addEventListener/.test(ks), 'visibilitychange 等を足さない方針（D6）')

    // --- kickPage 側の配線 ---
    check('BU kick.com が自動移動の監視を持つ', /startKickAutoNext\(\)/.test(kpc))
    check('BU 設定が ON の時だけ監視する', /options\.autoNextProgram !== 'on'\) return/.test(kpc))
    check('BU 設定の切り替えを受ける', /changes\.autoNextProgram/.test(kpc))
    check('BU 連携を切ったら監視も止める',
        /function teardown\(\)[\s\S]{0,200}?stopKickAutoNext\(\)/.test(kpc))
    // 🔴 印を読み切ってから監視を始めること。監視は開いた直後に1回聞くので、
    //    先に始めると「飛んできた先か」が未確定のまま最初の判定が走る。
    check('BU 飛んできた印を読み切ってから監視を始める',
        /await consumeAutoNextHopMark\([\s\S]{0,80}?startKickAutoNext\(\)/.test(kpc),
        '順序が逆だと、飛んできた先が配信していなくても1周期ぶん動かない')
    check('BU モーダルと移動先選びはニコ生と共有',
        /new AutoNextManager\(/.test(kpc) && /startWatcher\(/.test(kpc),
        '自前で作ると仕様が食い違う')
    // 予約パスの一覧を2つ持たない（watchTargetIdOf が唯一の定義）
    check('BU チャンネル判定は共有実装を使う',
        /watchTargetIdOf\(location\.href\)/.test(kpc) && !/'browse'/.test(kpc),
        '予約パスの一覧が2つあると片方だけ古くなる')

    // --- オリジンをまたぐ印 ---
    const st = stripComments(rd('services/status.js'))
    // ⚠️ 定数名で見ること。キーの文字列は宣言側にしか出ないので、`autoNextHop` を
    //    set の近くで探すと**書いてあっても見つからない**（実際に一度そうなった）。
    check('BU 飛んだ印は拡張のストレージにも置く',
        /function markAutoNextHop\([\s\S]{0,400}?chrome\.storage\.local\.set\(\{[\s\S]{0,80}?AUTO_NEXT_HOP_STORE_KEY/.test(st),
        'sessionStorage はオリジンごとなので、ニコ生 ⇄ kick.com では読めない')
    check('BU 印は飛び先の識別子で照合する',
        /mark\.to === currentId/.test(st),
        '照合しないと、残った印が後から自分で開いたページに効いてしまう')
    check('BU 印は1回で使い切る', /chrome\.storage\.local\.remove\(/.test(st))

    // --- 固定オーバーレイ（モーダル）がサイドバーの下へ潜り込まないか ---
    // 🔴 `position: fixed` はビューポート基準。幅の読み替えだけでは位置が直らない。
    //    実測（2026-08-07）: 暗幕は `fixed inset-0`、本体は `fixed … lg:left-[50%] translate-x-[-50%]`。
    const kickCss = cssRules(rd('styles/kickPage.css'))
    const backdrop = kickCss.find((r) => /\[class~="inset-0"\]/.test(r.sel))
    check('BU 画面いっぱいの固定オーバーレイを可視領域へ寄せる',
        !!backdrop && /left:\s*var\(--nns-kick-reserved\)\s*!important/.test(backdrop.body),
        'サイドバーの下へ潜り込む')
    const centered = kickCss.find((r) => /\[class\*="left-\[50%\]"\]/.test(r.sel))
    check('BU 中央寄せのダイアログは可視領域の中央へ',
        !!centered && /left:\s*calc\(50% \+ var\(--nns-kick-reserved\) \/ 2\)\s*!important/.test(centered.body),
        '可視領域は [reserved, 100vw] なので中心は 50% + reserved/2。左端が reserved/2 だけ隠れる')
    for (const r of [backdrop, centered]) {
        // ⚠️ **絞り込み（`:not(...)`）が増えるのは構わない。** 守りたいのは
        //    「`nns-kick-active` が前提であること」だけ。先頭の字面で縛ると、
        //    条件を足した時に意図と関係なく落ちる（実際に踏んだ）。
        check(`BU 連携が有効な間だけ当てる: ${r ? r.sel.slice(0, 40) : 'なし'}`,
            !!r && /^html\.nns-kick-active(:not\([^)]*\))?[\s.[]/.test(r.sel),
            '連携を切った後も Kick のモーダルを動かし続けてはいけない')
    }

    // --- レイドで移された時に引きはがさないか（AutoNextManager 側の関門） ---
    // 🔴 kick.com は SPA。レイドはページを破棄せず URL だけ変えるので、カウントダウンの
    //    タイマーが**生き残る**。関門が無いと、レイド先に着いた数秒後にこちらが引きはがす。
    const anm = stripComments(rd('managers/AutoNextManager.js'))
    check('BU 移動前に「まだ同じ配信を見ているか」を確かめる',
        /const startedAtId = watchTargetIdOf\(location\.href\)/.test(anm)
        && /const movedAway = \(\)/.test(anm))
    for (const [where, re] of [
        ['毎秒の見張り', /setInterval\(\(\) => \{[\s\S]{0,300}?if \(movedAway\(\)\) return abandon\(/],
        ['満了時', /!this\.appState\.autoNext\.canceled && !movedAway\(\)/],
        ['サムネクリック', /const goNow = \(\) => \{[\s\S]{0,300}?if \(movedAway\(\)\) return abandon\(/],
    ]) {
        check(`BU 関門がある: ${where}`, re.test(anm),
            'レイドで移された直後に、こちらが別の配信へ引きはがす')
    }
    // 取りやめは「利用者の取り消し」と別扱い。次の終了ではまた動けること。
    check('BU 取りやめても次の終了では動ける（取り消しとは別扱い）',
        /const abandon = \([\s\S]{0,300}?autoNext\.scheduled = false/.test(anm),
        'scheduled を立てたままにすると、そのページでは二度と動かない')
}

async function syncRender() {
    const { readFileSync } = await import('fs')
    const um = readFileSync(new URL('../src/managers/UpdateManager.js', import.meta.url), 'utf8')

    const s = um.indexOf('this.appState.update.isInserting = true;')
    const e = um.indexOf('this.appState.update.isInserting = false;', s)
    const block = s >= 0 && e > s ? um.slice(s, e) : ''
    check('AL DOM差し替え区間を特定できる', block.length > 100, `${block.length} 文字`)

    // コメント行は除く（⚠️の説明文に await などの語が入るため）
    const code = block.split('\n')
        .filter((l) => { const t = l.trim(); return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) })
        .join('\n')
    check('AL 差し替え区間に await が無い', !/\bawait\b/.test(code),
        '入れると updateThumbnail の早期returnが到達可能になり、サムネが無言で止まる')
    check('AL 差し替え区間に直接の rAF / setTimeout / .then が無い',
        !/requestAnimationFrame|setTimeout|\.then\(/.test(code),
        'flipReorder の内部で使うのは可（reorderFn は同期）。ここに直接書くのは不可')

    // 到達したら黙って通さず警告すること
    const guard = um.slice(um.indexOf('if (this.appState.update.isInserting) {'),
        um.indexOf('if (this.appState.update.isInserting) {') + 500)
    check('AL 到達したら警告を出す（黙って「完了」と嘘をつかない）',
        /console\.warn/.test(guard),
        'この分岐は onComplete を呼ぶので、無警告だと原因に辿り着けない')
    check('AL 警告は1回だけ（毎サイクル出して埋もれさせない）', /_warnedInserting/.test(guard))

    // --- ここから: 「DOM を唯一の真実にしておいてよい」根拠を機械で守る（項目AO） ---
    //
    // 根拠は2つ。どちらかが崩れたら、DOM から毎周期作り直す方式は成り立たなくなる。
    //   (1) DOM を読んでから差し替えるまでが**同期**（間に await が無い）
    //       → 読んだ内容が古くなりようがないので、作り直しがゼロコストで常に正しい
    //   (2) カードを増減させる経路が**あらかじめ決めた場所にしか無い**
    //       → 「どこかで勝手に増減している」経路が存在しない
    //
    // 🔴 **(2) を「1箇所だけ」で数えるのはやめた（2026-08-04）。** Kick 連携で
    //    ページが2本（ニコ生 / kick.com）になり、それぞれに差し替え地点ができた。
    //    数を数えるだけだと、増えたら緩めるしかなくなって検査が形骸化する。
    //    **許可した場所の一覧と完全一致するか**を見る形にした。
    //    新しい増減経路が増えれば「予期しない場所」として落ちるので、目的は保たれている。
    const rs = um.indexOf('const existingMap = new Map();')
    const re2 = um.indexOf('this.appState.update.isInserting = false;', rs)
    const region = rs >= 0 && re2 > rs ? um.slice(rs, re2) : ''
    check('AO 読み取り〜差し替えの全区間を特定できる', region.length > 1000, `${region.length} 文字`)
    const regionCode = stripComments(region)
    check('AO 読み取り〜差し替えの全区間が同期（await が無い）', !/\bawait\b/.test(regionCode),
        'ここに await が入ると、読んだ DOM の内容が差し替え時点で古くなりうる')
    check('AO 同区間に直接の rAF / setTimeout / .then が無い',
        !/requestAnimationFrame|setTimeout|\.then\(/.test(regionCode))

    const mutations = []
    for (const f of await listSrcFiles()) {
        const t = stripComments(readFileSync(f, 'utf8'))
        for (const m of t.matchAll(/\.(replaceChildren|removeChild)\(|\.remove\(\)|\.innerHTML\s*=/g)) {
            mutations.push(`${f.split(/[\\/]/).pop()} ${m[0]}`)
        }
    }
    // 許可した増減経路。**ここに無い場所で DOM を増減させたら落ちる。**
    // 増やす時は「なぜそこで増減してよいのか」を書いてから足すこと。
    const ALLOWED_MUTATIONS = [
        // ニコ生ページのリスト差し替え（唯一の描画地点）
        'UpdateManager.js .replaceChildren(',
        // kick.com ページのリスト差し替え（同上。ページが分かれているぶん2箇所目）
        'kickPage.js .replaceChildren(',
        // kick.com ページのサイドバー枠の組み立て・撤去。カードの増減ではない
        'kickPage.js .innerHTML =',
        'kickPage.js .innerHTML =',
        'kickPage.js .remove()',
        // 権限を外した直後に Kick のカードだけ撤去する。
        // 次の更新周期でも消えるが、それだと最大120秒残って「無効にしたのに消えない」に見える
        'optionsHandler.js .remove()',
        // ランキングの器の差し替え（ランキングの唯一の描画地点・doc/09 項目DM）。フォロー中の器には触らない
        'rankingTab.js .replaceChildren(',
        // 視聴履歴の一覧の画面の表の行（拡張のページ history.html・doc/09 項目DN）。サイドバーのカードではない
        'historyPage.js .replaceChildren(',
        // 同じ画面で、入力中に消えた行だけ外す（行を差し替えると入力中の欄の選択が外れるため・doc/09 項目DN のレビュー 3）
        'historyPage.js .remove()',
        // ランキングのカードの中の印（隠した理由・フォロー中）を外す。カードの増減ではない
        'rankingTab.js .remove()',
        'rankingTab.js .remove()',
    ].sort()
    const found = mutations.slice().sort()
    const missing = ALLOWED_MUTATIONS.filter((m) => !found.includes(m))
    const unexpected = found.filter((m) => !ALLOWED_MUTATIONS.includes(m))
    check('AO カードの増減は許可した場所だけで起きている',
        unexpected.length === 0 && missing.length === 0,
        unexpected.length ? `予期しない増減: ${unexpected.join(' , ')}`
            : missing.length ? `許可した経路が消えている: ${missing.join(' , ')}（差し替え自体が無くなっていないか）`
                : `${found.length}件すべて既知`)

    // --- AM: FLIP が空振りしない配線になっているか（静的側の網） ---
    const iFlip = um.indexOf('flipReorder(container')
    const iFrag = um.indexOf('createDocumentFragment')
    check('AM フラグメントの組み立ては flipReorder のコールバック内にある',
        iFlip >= 0 && iFrag > iFlip,
        iFrag >= 0 && iFrag < iFlip
            ? '外で組むと既存カードが container から抜けたあとに First を測ることになり、FLIP が毎回空振りする'
            : `flipReorder ${iFlip} / createDocumentFragment ${iFrag}`)
}

/** コメント行を落とす。⚠️の説明文に await などの語が入るため、これを忘れると嘘のNGが出る。 */
function stripComments(text) {
    return text.split('\n')
        .filter((l) => { const t = l.trim(); return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) })
        .join('\n')
}

/** src/ 配下の .js を全部集める */
async function listSrcFiles() {
    const { readdirSync, statSync } = await import('fs')
    const { fileURLToPath } = await import('url')
    const root = fileURLToPath(new URL('../src/', import.meta.url)).replace(/[\\/]$/, '')
    const out = []
    const walkDir = (d) => {
        for (const name of readdirSync(d)) {
            const p = d + '/' + name
            if (statSync(p).isDirectory()) walkDir(p)
            else if (name.endsWith('.js')) out.push(p)
        }
    }
    walkDir(root)
    return out
}

/**
 * 描画経路そのものを、**本物の updateSidebar** で検証する。
 *
 * ここまでの検証は updateSidebar を丸ごとスタブに差し替えていた（周期・セッション・二重実行は
 * それで足りる）。だが差分更新・構造変化判定・削除検知・並べ替え・FLIP は一度も自動検証されて
 * おらず、実際にその穴から**FLIP が本番で一度も動いていない**という欠陥が漏れていた（項目AM）。
 *
 * 差し替えるのは globalThis.fetch と DOM だけ。それ以外は実コードが動く。
 */
async function render() {
    const { buildRenderHarness, wireUpdateManager, apiProgram } = await import('./render-harness.mjs')
    // ⚠️ 必ず**過去**の時刻を基準にすること。calculateActivePoint は
    //    `Math.max(1, Math.floor((now - beginAt) / 60000))` で経過分を出すので、未来時刻だと
    //    全番組が 1 に潰れて active-point が視聴者数だけの関数になり、人気順の検証が骨抜きになる。
    //    固定の未来エポックを書くと、その日付が来た瞬間に挙動が変わって間欠NGになる。
    const T = Date.now() - 600000
    const h = buildRenderHarness({ intervalSec: 60, programsSort: 'newest' })
    const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)

    // updateSidebar はセッションを開けたまま返す（閉じるのは呼び出し元の役目）。
    // 閉じないと 60 秒後にタイムアウト警告が出て出力が汚れるので、毎回ここで閉じる。
    const run = async () => { const sid = await um.updateSidebar(); if (sid) loadingManager.finishSession(sid) }
    const ids = () => h.dom.ids()
    const transforms = () => h.dom.container.children.map((c) => c.style.transform || '')

    console.log('=== 描画経路（本物の updateSidebar をモックDOMで動かす）===')

    // --- 初回描画 ---
    h.state.followPrograms = [
        apiProgram({ id: 'lv100', beginAtMs: T + 3000 }),
        apiProgram({ id: 'lv200', beginAtMs: T + 2000 }),
        apiProgram({ id: 'lv300', beginAtMs: T + 1000 }),
    ]
    h.state.notifyRows = [{ id: 100, title: 'x' }]
    await run()
    check('初回描画: 放送開始が新しい順に並ぶ', ids().join(',') === '100,200,300', ids().join(','))
    check('初回描画: data-api-index が並び位置と一致',
        h.dom.container.children.map((c) => c.dataset.apiIndex).join(',') === '0,1,2')
    check('初回描画: タイトルと配信者名が入る',
        h.dom.container.children[0].querySelector('.program_title').textContent === '番組100' &&
        h.dom.container.children[0].querySelector('.provider_name').textContent === '配信者100')
    check('初回描画: 件数表示がカード数と一致',
        h.dom.getById('program_count').textContent === String(h.dom.container.children.length))
    check('初回描画では FLIP を出さない（比較対象が無いので動かしようがない）',
        transforms().every((t) => t === ''), transforms().join('|') || '(全て空)')

    // --- 変化なし ---
    const same = h.dom.container.children.slice()
    await run()
    check('変化なし: カードを作り直さない（同一オブジェクトのまま）',
        same.length === h.dom.container.children.length && same.every((el, i) => el === h.dom.container.children[i]))
    check('変化なし: 並べ替えもしない（FLIP が走らない）', transforms().every((t) => t === ''))

    // --- 新番組が先頭に入る（構造変化＋FLIP） ---
    // 🔴 これが項目AM の回帰テスト。フラグメントを flipReorder の外で組むと、
    //    既存カードが container から抜けたあとに First を測ることになり transform が空になる。
    const keep = h.dom.container.children.slice()
    h.state.followPrograms.unshift(apiProgram({ id: 'lv400', beginAtMs: T + 9000 }))
    await run()
    check('新番組: 先頭に入り既存は再利用される',
        ids().join(',') === '400,100,200,300' && keep.every((el) => h.dom.container.children.includes(el)),
        ids().join(','))
    check('AM 順位が下がった既存カードに FLIP の transform が入る',
        h.dom.container.children.slice(1).every((c) => /translate\(/.test(c.style.transform || '')),
        transforms().map((t, i) => `${ids()[i]}:${t || '空'}`).join(' '))
    check('AM 新規カードは動かさない（元位置が無いので）', (h.dom.container.children[0].style.transform || '') === '')

    // FLIP の後始末（rAF → transform 解除）が効くこと
    await sleep(30)
    check('AM FLIP は次フレームで transform を外す（Play フェーズ）',
        transforms().every((t) => t === ''), transforms().join('|') || '(全て空)')

    // --- 削除（フォローAPIも手放した番組が消えること。notifybox 経由の削除は項目BF で別に見る）---
    h.state.followPrograms = h.state.followPrograms.filter((p) => p.id !== 'lv200')
    // ⚠️ **lv100 の行は残すこと**（まだ放送中の設定）。空にすると項目BF の終了判定が働いて
    //    lv100 まで消え、「フォローAPI由来の削除」を見ているつもりが別の経路を見ることになる。
    h.state.notifyRows = [{ id: 100, title: 'x' }]
    await run()
    check('削除: 終了した番組のカードが消える', ids().join(',') === '400,100,300', ids().join(','))
    check('削除: 件数表示がカード数と一致',
        h.dom.getById('program_count').textContent === String(h.dom.container.children.length))

    // --- 両API失敗 ---
    const beforeFail = ids().join(',')
    h.state.followFails = true
    h.state.notifyFails = true
    await run()
    check('両API失敗: DOM を維持する（消さない）', ids().join(',') === beforeFail, ids().join(','))
    h.state.followFails = false
    h.state.notifyFails = false

    // --- フォローAPIだけ落ちて、notifybox は0件と答えた（2026-12-02 のレビュー・doc/09 項目DF） ---
    // 🔴 前回の一覧を土台にして、終了を確かめられた番組だけ外す（kick.com と同じ）。notifybox だけで組むと全部消えていた。
    const savedFollow = h.state.followPrograms
    const savedRows = h.state.notifyRows
    h.state.followFails = true
    h.state.notifyRows = []
    h.state.endedIds = new Set(['300'])   // 300 だけ本当に終わっている
    await run()
    check('🔴 フォローAPIだけ落ちて notifybox が0件の周期も、終わったと確かめられない番組は消さない',
        ids().join(',') === beforeFail.split(',').filter((x) => x !== '300').join(','), `${ids().join(',')}（前 ${beforeFail}）`)
    check('フォローAPIだけ落ちた周期でも、終わったと確かめられた番組は外れる', !ids().includes('300'), ids().join(','))
    h.state.followFails = false
    h.state.endedIds = new Set()
    h.state.followPrograms = savedFollow
    h.state.notifyRows = savedRows
    await run()

    // --- 放送中0件 ---
    h.state.followPrograms = []
    h.state.notifyRows = []
    await run()
    // 2026-12-02 利用者決定で変えた（doc/09 項目AN・DJ-9）。以前は残していて、終わった番組へ自動移動した。
    check('（空振り防止）放送中0件の前提: 直前までカードが並んでいる', beforeFail.split(',').filter(Boolean).length >= 2, beforeFail)
    check('放送中0件: 取得に成功して0件なら終わった番組のカードは消える', ids().length === 0, ids().join(',') || '（空）')
    check('放送中0件: 件数表示は 0 でカード数と一致する',
        h.dom.getById('program_count').textContent === '0' && h.dom.container.children.length === 0)

    // --- notifybox だけ生きている（和集合） ---
    h.state.notifyRows = [{
        id: 777, title: '速報だけの番組', community_name: '速報の配信者', provider_type: 'community',
        thumbnail_url: 'https://secure-dcdn.cdn.nimg.jp/nicoaccount/usericon/5255/52553742.jpg?1673509950',
    }]
    await run()
    check('和集合: フォローAPIが0件でも notifybox の番組が出る', ids().includes('777'), ids().join(','))
    check('和集合: 詳細が無くてもタイトルは出る',
        h.dom.getById('777').querySelector('.program_title').textContent === '速報だけの番組')

    // --- 項目AT: フォローAPIが拾う前でも配信者名・アイコン・繋ぎ画像が出る（実描画経路） ---
    const card777 = h.dom.getById('777')
    check('AT 新着カードに配信者名が出る（"配信者名不明" で立たない）',
        card777.querySelector('.provider_name').textContent === '速報の配信者',
        `"${card777.querySelector('.provider_name').textContent}"`)
    const icon777 = card777.querySelector('.provider img')
    check('AT 新着カードに配信者アイコンが付く', !!icon777 && icon777.src.includes('usericon'),
        icon777 ? icon777.src : '(img が無い)')
    check('AT アイコンには投稿者ページへのリンクが張られる',
        (card777.querySelector('.provider a') || {}).href === 'https://www.nicovideo.jp/user/52553742',
        (card777.querySelector('.provider a') || {}).href)
    const img777 = card777.querySelector('.program_thumbnail_img')
    check('AT サムネ生成までの繋ぎはローディング画像ではなく配信者アイコン',
        img777.src.includes('usericon'), img777.src)
    check('AT 繋ぎ画像の戻り先(data-src)もアイコン（loading.gif に固定されない）',
        (img777.getAttribute('data-src') || '').includes('usericon'), img777.getAttribute('data-src'))
    check('AT 繋ぎ画像は thumbLive=0（動くサムネが最新コマとして混ぜない）',
        img777.dataset.thumbLive === '0', `thumbLive="${img777.dataset.thumbLive}"`)
    check('AT 視聴ページへのリンクは lv 付きで張られる',
        (card777.querySelector('.program_thumbnail a') || {}).href === 'https://live.nicovideo.jp/watch/lv777',
        (card777.querySelector('.program_thumbnail a') || {}).href)

    // 繋ぎで立てたカードに、後からフォローAPIの実データが乗るか（カードは作り直さない）
    h.state.followPrograms = [apiProgram({ id: 'lv777', beginAtMs: T + 4000, name: '正式な配信者名' })]
    await run()
    check('AT 繋ぎで立てたカードは作り直されない（動くサムネ・TTLの状態を保つ）',
        h.dom.getById('777') === card777)
    check('AT 後からフォローAPIの配信者名で上書きされる',
        card777.querySelector('.provider_name').textContent === '正式な配信者名',
        `"${card777.querySelector('.provider_name').textContent}"`)
    check('AT 繋ぎのアイコンだった data-src が実サムネURLに差し替わる',
        (img777.getAttribute('data-src') || '').includes('/screenshot/'), img777.getAttribute('data-src'))

    // 🔴 **放送中の番組は notifybox にも載っているのが実際の姿。**
    //    片方にしか載せないと、項目BF-2 の終了確認が「notifybox に居ない＝疑い」として
    //    詳細APIに問い合わせる。**それは正しい動作**なので、下の「詳細APIを呼んでいない」
    //    （＝サムネ/名前の補完で呼んでいないこと）を見たい検証では、両方に載せて土台を揃える。
    const syncNotify = () => {
        h.state.notifyRows = h.state.followPrograms.map((p) => ({ id: String(p.id).replace(/^lv/, ''), title: p.title || 'x' }))
    }

    // --- channel のアイコン: フォローAPIは programProvider.icon を空で返す（socialGroup から拾う） ---
    // ⚠️ **ここでカウンタを0に戻す。** この検査が見たいのは「サムネ／名前の補完で詳細APIを
    //    呼んでいないこと」だけ。項目BF-2 の終了確認も同じAPIを使うので、通算で数えると
    //    別の経路の呼び出しまで拾ってしまう（実際にそれで落ちた）。区間ごとに見ること。
    h.state.calls.detail = 0
    h.state.followPrograms = [apiProgram({ id: 'lv555', beginAtMs: T + 5000, providerType: 'channel', name: 'チャンネルX' })]
    syncNotify()
    await run()
    const card555 = h.dom.getById('555')
    check('channel カードに配信者名（チャンネル名）が出る',
        card555.querySelector('.provider_name').textContent === 'チャンネルX',
        `"${card555.querySelector('.provider_name').textContent}"`)
    const icon555 = card555.querySelector('.provider img')
    check('channel カードのアイコンを socialGroup.thumbnailUrl から拾う',
        !!icon555 && icon555.src.includes('channel-icon'), icon555 ? icon555.src : '(img が無い)')
    check('channel のアイコンリンクはチャンネルページ',
        (card555.querySelector('.provider a') || {}).href === 'https://ch.nicovideo.jp/ch555',
        (card555.querySelector('.provider a') || {}).href)
    check('channel のアイコン補完で詳細APIを呼んでいない（socialGroup で足りている）',
        h.state.calls.detail === 0, `詳細API ${h.state.calls.detail} 回`)

    // --- 固定画像運用の番組: flipped からスクショを回収し、詳細APIを呼ばずに済むか（項目AW・実描画経路） ---
    // ⚠️ **ここでカウンタを0に戻す。** この検査が見たいのは「サムネ／名前の補完で詳細APIを
    //    呼んでいないこと」だけ。項目BF-2 の終了確認も同じAPIを使うので、通算で数えると
    //    別の経路の呼び出しまで拾ってしまう（実際にそれで落ちた）。区間ごとに見ること。
    h.state.calls.detail = 0
    h.state.followPrograms = [apiProgram({ id: 'lv666', beginAtMs: T + 6000, fixedImage: true })]
    syncNotify()
    await run()
    const img666 = h.dom.getById('666').querySelector('.program_thumbnail_img')
    check('AW 固定画像の番組でもライブサムネが入る（flipped から回収）',
        (img666.src || '').includes('/screenshot/'), img666.src)
    check('AW そのために詳細APIを呼んでいない（リスト描画が補完待ちで遅れない）',
        h.state.calls.detail === 0, `詳細API ${h.state.calls.detail} 回`)

    // --- ソート切替 ---
    // ⚠️ 盛り上がりは「前回取得からの増分 ÷ 経過時間」なので、**手順の順番が結果を決める**。
    //    ①基準の値で1回取得 → ②時間を進める → ③伸びた値で取得、の順でないと増分が計上されない。
    //    「値を変えてから時間を進める」と、変化が Δt<1秒の回に飲まれて何も起きない（実際に踏んだ）。
    // ⚠️ **ここでカウンタを0に戻す。** この検査が見たいのは「サムネ／名前の補完で詳細APIを
    //    呼んでいないこと」だけ。項目BF-2 の終了確認も同じAPIを使うので、通算で数えると
    //    別の経路の呼び出しまで拾ってしまう（実際にそれで落ちた）。区間ごとに見ること。
    h.state.calls.detail = 0
    h.state.followPrograms = [
        apiProgram({ id: 'lv100', beginAtMs: T + 3000, viewers: 1 }),
        apiProgram({ id: 'lv300', beginAtMs: T + 1000, viewers: 1 }),
        apiProgram({ id: 'lv400', beginAtMs: T + 9000, viewers: 1 }),
    ]
    syncNotify()
    await run()
    check('新着順: beginAt 降順', ids().join(',') === '400,100,300', ids().join(','))
    um.options.programsSort = 'active'
    h.ageStorage(60000)                       // ② 1分経ったことにする
    h.state.followPrograms = [                // ③ それぞれ違う伸び方をした
        apiProgram({ id: 'lv100', beginAtMs: T + 3000, viewers: 2 }),      // +1
        apiProgram({ id: 'lv300', beginAtMs: T + 1000, viewers: 99999 }),  // 爆伸び
        apiProgram({ id: 'lv400', beginAtMs: T + 9000, viewers: 50 }),     // そこそこ
    ]
    await run()
    check('人気順: 直近で伸びた順に並ぶ', ids().join(',') === '300,400,100', ids().join(','))
    um.options.programsSort = 'newest'

    // --- その場更新で後から埋まった情報が反映される（項目AK の実経路版） ---
    h.state.followPrograms = h.state.followPrograms.map((p) =>
        p.id === 'lv100' ? { ...p, title: '差し替え後タイトル', programProvider: { ...p.programProvider, name: '改名した配信者' } } : p)
    await run()
    check('AK その場更新でタイトルが反映される',
        h.dom.getById('100').querySelector('.program_title').textContent === '差し替え後タイトル')
    check('AK その場更新で配信者名が反映される',
        h.dom.getById('100').querySelector('.provider_name').textContent === '改名した配信者')

    check('この区間で詳細API(fetchProgramInfo)は呼ばれていない（補完待ちで描画が遅れない）', h.state.calls.detail === 0,
        `notifybox ${h.state.calls.notify} / フォローAPI ${h.state.calls.follow} / 詳細 ${h.state.calls.detail}`)

    h.restore()
}

/**
 * 項目AS: 「番組の増減が無く、順位だけが入れ替わる周期」でも FLIP が効くこと。
 *
 * render() が確かめているのは「新番組が挿入された時」の経路。こちらは
 * `_sortOrderChanged` → structuralChange という**別経路**で、人気順の定期更新がこれに当たる。
 * ソート設定によって発火頻度が全く違うので、両モードを固定しておく。
 */
async function flipOnReorder() {
    const { buildRenderHarness, wireUpdateManager, apiProgram } = await import('./render-harness.mjs')
    const T = Date.now() - 600000
    const moved = (h) => h.dom.container.children.filter((c) => /translate\(/.test(c.style.transform || '')).length

    console.log('=== AS 番組の増減が無く順位だけ入れ替わる周期の FLIP ===')

    // --- 人気順: active-point が動くので順位が入れ替わる ---
    {
        const h = buildRenderHarness({ programsSort: 'active' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.notifyRows = []
        const mk = (v100) => [
            apiProgram({ id: 'lv100', beginAtMs: T + 3000, viewers: v100 }),
            apiProgram({ id: 'lv200', beginAtMs: T + 2000, viewers: 200 }),
            apiProgram({ id: 'lv300', beginAtMs: T + 1000, viewers: 300 }),
        ]
        h.state.followPrograms = mk(100)
        await run()
        check('AS 前提: 人気順に並ぶ', h.dom.ids().join(',') === '300,200,100', h.dom.ids().join(','))
        const els = h.dom.container.children.slice()

        // ⚠️ 旧スコアは「経過時間で割る」形だったので、**数字が動かなくても時間が経つだけで**順位が
        //    入れ替わった（実測: 2分で70件中58件）。今のスコアは直近の増分レートなので、
        //    順位が動くのは**実際に伸びた時だけ**。時間だけ進めても動かない（下でそれも確かめる）。
        h.ageStorage(60000)                  // 1分経ったことにする（検証環境は実時間が進まない）
        h.state.followPrograms = mk(99999)   // 番組の増減は無し。lv100 だけ1分で +99899 → 1位へ
        await run()
        check('AS 人気順: 伸びた番組が上がる（順位が入れ替わる）', h.dom.ids().join(',') === '100,300,200', h.dom.ids().join(','))
        check('AS 人気順: 入れ替わった全カードに FLIP が入る', moved(h) === 3, `${moved(h)} / 3 枚`)
        check('AS 人気順: カードは作り直されない（動くサムネの状態が消えない）',
            els.every((e) => h.dom.container.children.includes(e)))
        await sleep(30)
        check('AS 人気順: 次フレームで transform が外れる', moved(h) === 0)

        await run()   // 何も変わらない周期
        check('AS 人気順: 順位が変わらない周期はアニメを出さない', moved(h) === 0, `${moved(h)} 枚`)
        h.restore()
    }

    // --- 新着順（既定）: data-api-index は beginAt 順なので、増減が無ければ順位も動かない ---
    {
        const h = buildRenderHarness({ programsSort: 'newest' })
        const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
        const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
        h.state.notifyRows = []
        h.state.followPrograms = [
            apiProgram({ id: 'lv100', beginAtMs: T + 3000, viewers: 1 }),
            apiProgram({ id: 'lv200', beginAtMs: T + 2000, viewers: 1 }),
        ]
        await run()
        h.state.followPrograms = [   // 視聴者数だけ激変させても新着順は動かない
            apiProgram({ id: 'lv100', beginAtMs: T + 3000, viewers: 1 }),
            apiProgram({ id: 'lv200', beginAtMs: T + 2000, viewers: 99999 }),
        ]
        await run()
        check('AS 新着順: 視聴者数が変わっても順位は動かない（＝アニメも出ない）',
            h.dom.ids().join(',') === '100,200' && moved(h) === 0, `${h.dom.ids().join(',')} / 動いた ${moved(h)} 枚`)

        h.state.followPrograms.unshift(apiProgram({ id: 'lv400', beginAtMs: T + 9000 }))
        await run()
        check('AS 新着順: 番組が増えた時はアニメが出る', h.dom.ids().join(',') === '400,100,200' && moved(h) === 2,
            `${h.dom.ids().join(',')} / 動いた ${moved(h)} 枚`)
        h.restore()
    }
}

/**
 * 項目AP: 遅れて着地した古い取得結果が、新しい描画を巻き戻さないこと。
 *
 * updateSidebar は3経路から呼ばれるが、AutoNext 経路（main.js）だけ _isUpdateInFlight() ガードが
 * 無いので、定期tickの取得中に別の updateSidebar が始まりうる。取得は「始めた時刻のスナップショット」
 * なので、遅い方が後から着地すると、その数秒間に始まった新番組を削除検知が「終わった番組」と
 * 誤判定して消す。
 */
async function raceRender() {
    const { buildRenderHarness, wireUpdateManager, apiProgram } = await import('./render-harness.mjs')
    const h = buildRenderHarness({})
    const { um, loadingManager } = wireUpdateManager({ AppState, LoadingManager, UpdateManager }, h)
    // active-point が「放送開始からの経過分」を使うので、必ず**過去**の時刻にする。
    // 未来時刻だと Math.max(1, ...) に潰れて人気順の検証が骨抜きになる。
    const T = Date.now() - 600000

    // フォローAPI応答に遅延を足す。呼ばれた瞬間の一覧をスナップショットしてから遅延させる
    // ＝実物の「取得に数秒かかる間に世界が進む」の再現。
    const base = globalThis.fetch
    let latency = 0
    globalThis.fetch = async (url) => {
        if (!String(url).includes('/front/api/pages/follow/')) return base(url)
        const snap = h.state.followPrograms.slice()
        await sleep(latency)
        const saved = h.state.followPrograms
        h.state.followPrograms = snap
        try { return await base(url) } finally { h.state.followPrograms = saved }
    }

    const run = async () => { const s = await um.updateSidebar(); if (s) loadingManager.finishSession(s) }
    h.state.notifyRows = []
    h.state.followPrograms = [apiProgram({ id: 'lv100', beginAtMs: T + 2000 }), apiProgram({ id: 'lv200', beginAtMs: T + 1000 })]
    await run()

    console.log('=== AP 遅れて着地した古い取得が新しい描画を巻き戻さないか ===')
    check('AP 前提: 初期描画ができている', h.dom.ids().join(',') === '100,200', h.dom.ids().join(','))

    latency = 300
    const A = run()                       // 遅い方（lv400 を知らない）
    await sleep(40)
    h.state.followPrograms = [apiProgram({ id: 'lv400', beginAtMs: T + 9000 }), ...h.state.followPrograms]
    latency = 0
    const B = run()                       // 速い方（lv400 を知っている）
    await B
    const afterB = h.dom.ids().join(',')
    check('AP 後発の取得が新番組を描画する', afterB === '400,100,200', afterB)
    await A
    const afterA = h.dom.ids().join(',')
    check('AP 先発（古い）取得が着地しても新番組が消えない', afterA === '400,100,200',
        afterA === '100,200' ? '消えた＝世代チェックが効いていない' : afterA)
    check('AP 件数表示も巻き戻らない', h.dom.getById('program_count').textContent === '3',
        h.dom.getById('program_count').textContent)

    globalThis.fetch = base
    h.restore()
}

// ============================================================
const real = process.argv.includes('--real')

if (real) {
    console.log('=== 実スケール: 間隔60秒 / 取得300ms（約4分）===\n')
    await d1(60, 300, 3)
} else {
    console.log('=== サイドバー常設ループ 自動検証（doc/10 ブロックD の D1〜D5）===\n')
    await d1(3, 200)
    await d1(3, 1800)
    await d2()
    await d3()
    await d4()
    await d5()
    await revive()
    await noDouble()
    await sessionOnClose()
    await d6Static()
    await fadeLayerStatic()
    console.log('')
    await invalidated()
    console.log('')
    await ac1()
    await ac2()
    console.log('')
    await r1()
    console.log('')
    await r3merge()
    console.log('')
    await flippedThumb()
    console.log('')
    await flippedTrap()
    console.log('')
    await recommendOrder()
    await windowedConcurrent()
    await seededRateReplacement()
    await webAccessibleResourcesScope()
    await thumbUrlSurvivesFailedFill()
    await newProgramThumb()
    console.log('')
    await twoDisplayPaths()
    console.log('')
    await loopKeepsUpWithManyCards()
    console.log('')
    await activePointOrdering()
    console.log('')
    await momentumRanking()
    console.log('')
    console.log('')
    await commentsDoNotAffectRanking()
    console.log('')
    await programEndConfirmation()
    await endedByAutoNextGroup()
    await liveStatisticsGroup()
    await kickEndedProgramsGroup()
    await kickNewProgramsGroup()
    await kickThumbNewHostGroup()
    await kickStyleParityGroup()
    await pageParityGroup()
    await watchCountGroup()
    await rankingGroup()
    await taintedFrameNotFed()
    await watchPointsResetGroup()
    await watchHistoryPageGroup()
    await elapsedTimeGroup()
    await cardSettingsGroup()
    await endedRecheckDoesNotRefetch()
    console.log('')
    await r1NoSpin()
    console.log('')
    await r7()
    console.log('')
    await r4()
    console.log('')
    await r5()
    console.log('')
    await flip()
    console.log('')
    await crossTab()
    console.log('')
    await inPlaceUpdate()
    console.log('')
    await cardIdentity()
    console.log('')
    await bothPagesSameSpec()
    await kickSidebarMovesAsOnePiece()
    await settingsSegmentOrder()
    await autoUpdateOff()
    await optionsPersistScope()
    await optionsSurviveWritebackFailure()
    await unwrapWrappedThumbnail()
    await concurrentEstimate()
    await serviceTabs()
    await cardSize()
    await autoNextTarget()
    await kickAutoNext()
    await fixedOverlayNudgeGroup()
    await gridColumnFixGroup()
    await widthRewriteSelectorGroup()
    await sidebarPlacementGroup()
    await viewerCountGroup()
    await kickPlaceholderIconGroup()
    await kickSessionNoticeGroup()
    await nicoUnreachableGroup()
    console.log('')
    await syncRender()
    console.log('')
    // 最後に置く。モックDOMを globalThis へ差し込むので、他のグループの最小スタブと混ぜない。
    await render()
    console.log('')
    await flipOnReorder()
    console.log('')
    await raceRender()
}

console.log(`\n${failures === 0 ? '全項目 合格' : `${failures} 項目が不合格`}`)
process.exit(failures === 0 ? 0 : 1)
