/**
 * サムネ更新の常設ループ。**ニコ生ページと kick.com の両方がこの1つを使う**（2026-12-02・利用者と合意して1つにまとめた）。
 *
 * 【なぜ1つにしたか】
 * 以前は UpdateManager（ニコ生ページ）にあるループを、kick.com が手で写して持っていた。
 * 写しの側だけで不具合が2件出た（手動更新が重なると全件を2回取る・手動更新の間ずっとサムネが止まる）。
 * 「開いた直後に2回取る」の直しも両方に別々に入れる必要があった。写しは片方だけ直る形でずれていく（doc/09 項目DJ）。
 *
 * 【使い方】ループの状態（initThumbLoopState）とメソッド（installThumbLoop）を「持ち主」に入れる。
 * 持ち主は次の「口」を用意する。ページごとに違うのは口だけで、ループの判断はここにしか書かない。
 *   _isSidebarOpen()            … サイドバーが開いているか（閉じている間は素通り）
 *   _isBackgroundTab()          … 背景（非表示）タブか（rAF が止まって1枚も反映できないので素通り）
 *   _currentThumbCycleMs()      … ニコ生のサムネの周期（ms）。Kick のカードは thumbCycleMsFor が60秒にする
 *   _thumbIsAlive()             … 拡張が生きているか（死んでいたら張り直さない）
 *   _thumbIsManualUpdating()    … 手動更新（全件の取り直し）の最中か（新しいカードの期限を先へ置く）
 *   _thumbContainer()           … カードの器（#liveProgramContainer）
 *   _fetchLiveThumbIfPendingYoung(id) … 1枚を更新する前の追撃（若くてライブサムネが空のニコ生の番組）。
 *                                       返り値（下ごしらえ）はそのまま _thumbUpdateOne の prepared へ渡る
 *   _thumbUpdateOne(id, onSettled, prepared) … 1枚の更新（読み込みが落ち着いたら onSettled）
 * ニコ生ページは UpdateManager が持ち主。kick.com は kickPage.js の thumbHost が持ち主。
 *
 * ⚠️ メソッドの名前は UpdateManager にあった時のまま（検査が名前で触っている）。説明の中の performManualUpdate は
 *    ニコ生ページの手動更新のこと。kick.com では manualRefresh が同じ役。
 * 🔴 **ページの側にループの判断を書き戻さないこと。** 写しに戻すと、また片方だけ直る。
 */
import { thumbCycleMsFor, syncThumbDueTable, pickDueThumb, thumbNextDelayMs } from './thumbSchedule.js';

/**
 * ループの状態を持ち主に用意する。持ち主の生成時に1回呼ぶ。
 * @param {object} host
 */
export function initThumbLoopState(host) {
    host._thumbLoopTimer = null;    // 常に高々1本。clear してから set する
    host._thumbLoopRunning = false; // 二重開始ガード（tick 実行中は _thumbLoopTimer が null になる）
    host._thumbLoopStopped = false; // destroyThumbnailLoop で true。開き直しで復帰しうる
    host._thumbDueAt = new Map();   // id -> 次に更新してよい時刻(epoch ms)。ドリフトはここで表現する
    host._thumbInFlight = new Set(); // 取得中の番組（完了を待たずに次へ進むので、同じ番組を二重に走らせないための印）
    host._pendingGuards = new Set(); // _updateOneThumbnailAndWait の安全ガード（破棄時に一括で終わらせるため追跡）
    host._thumbTickBusy = false;
    // まだ1枚も期限を配っていない（＝読み込み直後の一斉配布を待っている）か。
    // 🔴 **表が空かどうかで推さないこと**（2026-12-02 のレビュー）。放送中0件でカードを全部消すようにしたので、
    //    途中でも表が空になる。そこで「初回」と読むと、次に始まった番組のサムネを1周期遅らせていた。
    host._thumbFirstAssignPending = true;
}

/**
 * ループのメソッドを持ち主に入れる（クラスなら prototype、ただのオブジェクトならそのもの）。
 * @param {object} target
 */
export function installThumbLoop(target) {
    for (const [name, fn] of Object.entries(thumbLoopMethods)) {
        // 🔴 同じ名前が既にあれば入れずに知らせる（2026-12-02 のレビュー）。黙って上書きすると、ページの側に書いた同名のメソッドが
        //    効かないまま気付けない。ページごとに変えたい所は「口」で渡すこと（上の説明）。
        // ⚠️ 例外は投げない。読み込みの時に投げると、そのページのサイドバーが丸ごと出なくなる。検査（DJ-6）が本物の持ち主で確かめる。
        if (name in target) {
            console.error(`[thumbLoop] ${name} は既にある（ループのメソッドと同じ名前）。入れずに残す`);
            continue;
        }
        // 列挙しない・書き換えは許す（検査が持ち主ごとに差し替えて数えるため）
        Object.defineProperty(target, name, { value: fn, writable: true, configurable: true, enumerable: false });
    }
}

export const thumbLoopMethods = {
    /**
     * サムネ更新の常設ループを開始する（setup から1回だけ）。
     *
     * 「全番組を同時に一斉更新」だとリストがいっぺんに切り替わって気持ち悪い、というUX要望が起点。
     * 番組ごとに「次に更新してよい時刻」を持ち、更新が完了してからその時刻を20秒先へ置き直す。
     * 周期＝20秒＋その回の作業時間になり、作業時間が毎回わずかに違うため時間とともに位相がばらける
     * （自然ドリフト）。**タイマーは1本**で、ドリフトは期限の持ち方だけで表現している。
     * ※読み込み時の一斉更新は、ニコ生ページは performManualUpdate が担う。kick.com は起動時に一覧だけ取り、
     *   カードを作る時に新しい絵を読む（ニコ生はキャッシュよけ付き・Kick の画像は max-age=10・doc/09 項目DG）。ここは以後の更新を受け持つ。
     */
    startThumbnailLoop() {
        // 二重開始は _thumbLoopTimer では判定できない（tick 実行中は null になるため）。専用フラグで判定する。
        if (this._thumbLoopRunning) return;
        this._thumbLoopRunning = true;
        this._thumbLoopStopped = false;
        this._refreshThumbSchedule(); // 現在のカードに初回の期限を配り、目覚ましを張る
    },

    /**
     * サムネ更新の常設ループを止める（ページ離脱時のみ）。
     * 「閉じたら止める」には使わないこと（閉じている間は _thumbTick が isOpen を見て素通りする）。
     * サイドバー側 destroySidebarLoop と同じく完全な片道にはしない（bfcache 復帰等でページが生き残るため）。
     */
    destroyThumbnailLoop() {
        this._thumbLoopStopped = true;
        this._thumbLoopRunning = false;
        if (this._thumbLoopTimer !== null) {
            clearTimeout(this._thumbLoopTimer);
            this._thumbLoopTimer = null;
        }
        this._thumbDueAt.clear();
        this._thumbInFlight.clear();
        // 張り直した時（bfcache 復帰など）は、また読み込み直後と同じに扱う
        this._thumbFirstAssignPending = true;
        if (this._pendingGuards) {
            // 各待機を finish() で解決（ガードclear＋Promise resolve）＝await で宙吊りのフレーム
            // （detachedカード参照ごと）を解放する。単に clearTimeout だけだと未resolveでリークする。
            for (const e of Array.from(this._pendingGuards)) { try { e.finish(); } catch (_e) { /* noop */ } }
            this._pendingGuards.clear();
        }
    },

    /**
     * カード1枚ぶんのサムネ更新周期。**サービスごとに違う。**
     *
     * ニコ生は20秒、Kick は60秒（2026-08-04 実測: 平均約57秒でしか絵が変わらない）。
     * 同じ20秒で叩くと Kick は3回に2回が同じ絵の取り直しになる。
     *
     * ⚠️ スケジューラ本体（`_thumbNextDelayMs` / `_thumbTick`）には手を入れないこと。
     *    「いちばん早い期限まで寝る」という作りなので、**期限を配る側だけ**を変えれば
     *    番組ごとに違う周期が自然に成立する。
     * ⚠️ **要素を渡すこと（id で引き直さない）。** ページ全体の `getElementById` は、kick.com では器の外の
     *    同じ id の要素を拾う（5回目のレビュー 9）。器の中から探すのは `_thumbCardIn`。
     *    要素が無い（null）時はニコ生の周期になる。
     * @param {HTMLElement|null} el カードの要素
     */
    _thumbCycleMsFor(el) {
        // 周期の決め方は thumbSchedule.js の1関数（doc/09 項目DJ-6）。
        return thumbCycleMsFor(el, this._currentThumbCycleMs());
    },

    /**
     * 現在のカードと「次に更新してよい時刻」の表を突き合わせる。
     * 新しく現れたカードには初回の期限を配り、消えたカードの期限は捨てる。
     * 初回の配り方は下のコメントのとおり（**均等配置はしない**。読み込み直後・手動更新中は「今＋周期」、途中で増えたカードは「今すぐ」）。
     * 読み込み直後の一斉更新は手動更新（ニコ生ページの performManualUpdate／kick.com の manualRefresh）が担うため、ここでは間隔を空けてよい。
     * 開始時と updateSidebar の後（新規/削除カードの後）に呼ぶ。
     */
    _syncThumbDueAt() {
        if (!this._thumbLoopRunning) return;
        const container = this._thumbContainer();
        if (!container) return;
        // 読み込み直後の初回一斉配布か（印で持つ・initThumbLoopState の説明）。途中で増えた新着カードとは扱いを分ける。
        const initialAssignment = this._thumbFirstAssignPending;
        // 期限の配り方は2通りだけ。**機械的な位相分散はしない**（利用者判断・2026-08-01）。
        //
        //   ・読み込み直後の一斉配布 / 手動更新中 → `今 + 20秒`
        //     この2つの場面では、全カードの絵を取り終えている（ニコ生ページは performManualUpdate・kick.com の手動更新は
        //     manualRefresh が全件を取り直す。kick.com の起動時はカードを作る時に新しい絵を読む）。
        //     ここで「今すぐ」を配ると、同じ <img> に2本目の取得が重なる（新規カードは
        //     dataset.lastSuccessAt/key が未設定なので TTL ガードが素通りする）。
        //   ・途中で増えた新着カード → `今すぐ`
        //     一斉取得は走っていないので待つ理由が無い。他の番組の期限は未来なので、
        //     新着が「いちばん古い期限」になり次の起床で真っ先に処理される。
        //
        // 以前は周期内へ均等配置していたが、それは「同時に取ると帯域を分け合って遅くなる」
        // という前提の細工だった。実際の重さは回線ではなく相手の応答待ちで、重ねても問題ない
        // （doc/09 項目BD）。ズレは「各番組の取得が終わってから20秒」で自然に生まれる。
        const deferred = initialAssignment || this._thumbIsManualUpdating();
        // 配り方・消えた番組の期限の解放は thumbSchedule.js の1関数（doc/09 項目DJ-6）。
        // 要素をそのまま渡す（引き直さない）。
        syncThumbDueTable(this._thumbDueAt, container.children, {
            now: Date.now(),
            deferNew: deferred,
            cycleMsFor: (el) => this._thumbCycleMsFor(el),
        });
        // 1枚でも配ったら、初回の一斉配布は済んだ
        if (this._thumbDueAt.size > 0) this._thumbFirstAssignPending = false;
    },

    /**
     * 期限表を更新し、目覚ましを張り直す（ループの外から呼ぶ用）。
     *
     * ⚠️ **`_syncThumbDueAt` 自体はタイマーを張らないこと。** tick の中から呼ばれるため、
     * そこで張ると tick が await している間に発火して**二重実行**になる（実装中に実際に踏んだ）。
     * 張り直しは tick の finally か、この関数のようにループ外の呼び出し元だけが行う。
     */
    _refreshThumbSchedule() {
        // 破棄済みでもページが生き残っていればここで再武装する。
        // cleanup は beforeunload / pagehide で走るが、どちらも**ページが破棄されずに生き残る**
        // 場合がある（bfcache 復帰・遷移のキャンセル）。サイドバー側 resetSidebarSchedule と
        // 同じく、再武装の入口を必ず1つ用意しておく（doc/09 項目AB-2 の復旧経路と同じ理由）。
        if (this._thumbLoopStopped) {
            this._thumbLoopStopped = false;
            this._thumbLoopRunning = true;
        }
        this._resyncThumbSchedule();
    },

    /** 器の中から id のカードを探す（見つからなければ null）。 */
    _thumbCardIn(container, id) {
        for (const el of container.children) if (el && el.id === id) return el;
        return null;
    },

    /**
     * 期限表を更新し、目覚ましを張り直す。**止めたループは張り直さない**（_refreshThumbSchedule との違い）。
     * 一覧を描いた直後など、撤収・無効化の後に呼ばれうる所から使う（kick.com・2026-12-02 のレビュー）。
     * ループが止まっていれば何もしない（_syncThumbDueAt も _scheduleThumbTick も止まっていれば素通り）。
     */
    _resyncThumbSchedule() {
        this._syncThumbDueAt();
        this._scheduleThumbTick(this._thumbNextDelayMs());
    },

    /**
     * 手動更新（開いた時・更新ボタン）が全件をまとめて取り直す前に、今の期限を全部「今＋周期」へ送る。
     *
     * 🔴 **送らないと、同じサムネを2回取る**（2026-12-02・利用者「サムネを２回取るのも直してください」）。
     *    閉じている間はループが素通りするので、期限は過ぎたまま残る。開くと `_refreshThumbSchedule` が
     *    「いちばん早い期限まで」＝0ms で起こし、過ぎたカードをループが1枚ずつ取る。その直後に手動更新が
     *    全件を取り直す。更新ボタンでも、手動更新の間に期限が来たカードは同じことになる。
     *    kick.com の手動更新（manualRefresh）も、これを始める時に1回だけ呼ぶ。
     * ⚠️ 取得中の番組は、取り終えた時点で期限が「今＋周期」に置き直されるので触らなくてよい。
     * ⚠️ 手動更新が取り直せなかった時（背景タブなど）は、1周期後にループが取る（取りこぼしはしない）。
     */
    _deferThumbsForManualUpdate() {
        const now = Date.now();
        const container = this._thumbContainer();
        for (const id of Array.from(this._thumbDueAt.keys())) {
            this._thumbDueAt.set(id, now + this._thumbCycleMsFor(container ? this._thumbCardIn(container, id) : null));
        }
        this._scheduleThumbTick(this._thumbNextDelayMs());
    },

    /** 目覚ましを張り直す。常に「clear してから set」なので同時に2本存在しない。 */
    _scheduleThumbTick(delayMs) {
        if (this._thumbLoopStopped || !this._thumbLoopRunning) return;
        if (this._thumbLoopTimer !== null) clearTimeout(this._thumbLoopTimer);
        this._thumbLoopTimer = setTimeout(() => { this._thumbTick(); }, Math.max(0, delayMs));
    },

    /**
     * 次の起床までの遅延＝「いちばん早い期限」まで。期限を毎回見直すので、
     * カードが増減しても resetSidebarSchedule 相当の割り込みがあっても結果が食い違わない。
     * 対象が無ければ1周期後に様子を見に来る（暴走しない）。
     */
    _thumbNextDelayMs() {
        // 🔴 取得中の番組を数に入れない（0ms 再起床の無限ループ・doc/09 R-1）。中身は thumbSchedule.js の1関数。
        return thumbNextDelayMs(this._thumbDueAt, this._thumbInFlight, Date.now(), this._currentThumbCycleMs());
    },

    /**
     * ループの1回ぶん。**期限が来ている番組を1件だけ**処理する。
     *
     * 1件ずつにしているのは、1番組の画像がハング（最大2×間隔のガード）しても
     * 他の番組を巻き添えにしないため。まとめて処理すると1件の遅延が全体を止める。
     * 期限切れが複数あれば次の tick が遅延0で連続して回るので、総処理量は変わらない。
     *
     * ドリフト（番組ごとに更新タイミングがばらける）は「**完了した時点＋20秒**」を
     * 次の期限にすることで表現される。タイマーの本数とは無関係なので、1本のループでも保たれる。
     */
    async _thumbTick() {
        this._thumbLoopTimer = null; // 自分は発火済み
        if (this._thumbLoopStopped) return;
        // 拡張が再読み込み/更新/無効化されていたら、ここで打ち切る（**張り直さない**）。
        // 放っておくと取り残された content script が取得を続ける（実測: 無効化後60秒でサムネ+9回）。
        if (!this._thumbIsAlive()) return;
        // 先行の tick が await 中なら重ねない。重なると同じ番組を連続更新して暴走する。
        // （先行側が finally で必ず張り直すので、ここは何もせず戻ってよい）
        if (this._thumbTickBusy) return;
        this._thumbTickBusy = true;

        // 何もできずに素通りした回か。素通り時は「いちばん早い期限まで」で再スケジュールしてはいけない。
        // 閉じている間・背景タブの間も _thumbDueAt の期限は過去のまま残るので、
        // _thumbNextDelayMs() が 0 を返し **0ms 再スケジュールの無限ループ**になる（実測: 2秒で180回）。
        // 更新回数だけを数えるテストでは検出できない（更新は0回のまま暴走する）。
        let idled = false;
        try {
            // 閉じている間は更新しない（旧実装の stopThumbnailUpdate 相当。ループは生かしたまま素通り）
            if (!this._isSidebarOpen()) { idled = true; return; }
            // 背景タブは rAF が止まり onSettled が来ない＝更新しても1枚も反映できない。
            // ガード40秒の空回しを避けるため素通りする。⚠️ 表に戻った時に起こす処理は無い（両ページとも）。
            // 期限の過ぎたカードは、次の起床（素通りした周は1周期後）でループが取る。
            if (this._isBackgroundTab()) { idled = true; return; }

            this._syncThumbDueAt(); // カードの増減を期限表へ反映

            // 期限が来ているもののうち、いちばん古いものを1件選ぶ（取得中の番組は選ばない。thumbSchedule.js の1関数）
            const target = pickDueThumb(this._thumbDueAt, this._thumbInFlight, Date.now());
            if (target === null) return;

            const container = this._thumbContainer();
            // 🔴 カードは**器の中から**探す（2026-12-02 のレビュー）。kick.com はサイドバーが body の後ろにあるので、
            //    getElementById だとページに同じ id の要素があればそちらを拾い、毎回消して配り直す＝0ms で回り続けた。
            const card = container ? this._thumbCardIn(container, target) : null;
            if (!container) { idled = true; return; } // コンテナごと消えている＝様子見
            if (!card || !container.contains(card)) { this._thumbDueAt.delete(target); return; }

            // 🔴 **ここで完了を待たないこと。**
            //
            // 以前は `await` で1件の画像が届くまでループを止めていた。ドリフト（番組ごとに
            // タイミングがばらける）を「完了してから20秒」で作るための待ちだったが、
            // **ズレを作ることと、1件ずつ順番にやることは別**である。待った結果、
            //   一周の時間 ＝ 番組数 × 1件あたりの所要時間
            // となり、番組が増えるほど各番組の更新間隔が20秒から伸びていた
            // （実測: 18番組で一周60秒以上。新着カードは行列の最後尾で62秒待たされた）。
            // 取得の大半は「相手の返事待ち」なので、重ねれば隠せる（doc/09 項目BD）。
            //
            // 各番組の期限は**その番組の取得が終わった時点＋20秒**で置き直す。これはこの下の
            // 完了ハンドラの仕事であり、ループ全体が止まる必要はない。
            this._thumbInFlight.add(target);
            (async () => {
                try {
                    // 追撃（空＆若い番組だけ詳細API）→ <img>更新、までを1つの見張り（2周期）の中で待つ（_updateOneThumbnailAndWait）。
                    await this._updateOneThumbnailAndWait(target);
                } catch (_e) { /* 個別失敗は無視して次へ */ }
                this._thumbInFlight.delete(target);
                // 「完了した時点」から次の期限を数え直す＝作業時間ぶん自然にドリフトする。
                // カードが消えていたら期限も消す（復活時は _syncThumbDueAt が配り直す）。
                if (this._thumbDueAt.has(target)) {
                    this._thumbDueAt.set(target, Date.now() + this._thumbCycleMsFor(card));
                }
                // 飛行中は選ばれないので、終わった時点で起床予定を取り直す
                // （寝すぎ・起きすぎのどちらも防ぐ）。
                this._scheduleThumbTick(this._thumbNextDelayMs());
            })();
        } catch (error) {
            console.error('[thumbTick] エラー:', error);
        } finally {
            this._thumbTickBusy = false;
            // 素通りした回は必ず1周期空ける（上の idled のコメント参照）。
            // 処理できた回だけ「いちばん早い期限まで」で詰める＝期限切れが複数あれば連続で捌ける。
            this._scheduleThumbTick(idled ? this._currentThumbCycleMs() : this._thumbNextDelayMs());
        }
    },

    /**
     * その番組のサムネ<img>を1件だけ更新し、画像の読み込み(全プリロード)が settle するまで待つ Promise。決して reject しない。
     * 万一画像が固まっても、基準間隔の2倍で安全にタイムアウトして次サイクルへ進む。
     *
     * 🔴 **更新の前の追撃（_fetchLiveThumbIfPendingYoung）も、この見張りの中で待つ**（2026-12-02 のレビュー）。
     *    追撃は詳細APIを聞くので返らないことがある（kick.com は SW 経由で、SW の fetch には期限が無い）。見張りの外で待つと、
     *    そのカードは「取得中」のまま止まり、二度と更新されなくなる。前の kick.com の写しはこの形で、まとめる時に一度抜けた。
     * 🔴 **見張りが切れた・止められた後は更新しない**（done）。止めた後（撤収・無効化）に画像を取りに行かないため。
     * ⚠️ 更新が同期で例外を投げても、その場で見張りを終わらせる（見張りのタイマーと記録を残さない）。
     */
    _updateOneThumbnailAndWait(id) {
        return new Promise((resolve) => {
            let done = false;
            let guard;
            const entry = {};
            // finish は「ガードclear＋Set除去＋resolve」を1回だけ行う。stop時にもこれを呼ぶことで
            // 待機Promiseを確実に解決し、await で宙吊りの _runThumbCycle フレームを解放する。
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(guard);
                if (this._pendingGuards) this._pendingGuards.delete(entry);
                resolve();
            };
            entry.finish = finish;
            guard = setTimeout(finish, this._currentThumbCycleMs() * 2); // 画像や追撃がハングしても2×間隔で必ず前進
            if (this._pendingGuards) this._pendingGuards.add(entry);      // stop時に一括 finish するため追跡
            (async () => {
                // A1統合（空＆若い番組だけ詳細API追撃）。返り値は持ち主が「更新でもそのまま使える」と判断した下ごしらえ
                // （kick.com: 追撃しなかった時に読んだ保存データ）。無ければ undefined で、更新の側で読む。
                const prepared = await this._fetchLiveThumbIfPendingYoung(id);
                if (done) return;                              // 見張りが切れた・止められた後は更新しない
                this._thumbUpdateOne(id, finish, prepared);    // 全プリロード settle でも finish
            })().catch(() => finish());
        });
    },
}
