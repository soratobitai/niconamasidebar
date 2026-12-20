# 06. 機能インベントリ & 設定マッピング

ユーザー向け機能ごとに「実装コードパス」と「対応する設定項目・保存キー・デフォルト値」を対応付け。
機能追加/変更時の入口。

---

## 設定の全体像

- **既定値の定義元**: `src/main.js` の `defaultOptions`。すべて `chrome.storage.local` に永続化。
- **フォームUIの生成元**: `buildSidebarShell()`（`render/sidebar.js`）内の `optionHtml`。`#optionForm` に5ラジオグループ（表示順序/自動更新/オートオープン/自動移動/動くサムネ）＋末尾にテーマトグル。
- **フォームの初期反映・保存**: `handlers/optionsHandler.js`（`change` で `chrome.storage.local` へ保存。`programsSort` のみ保存＋即DOMソートの特別分岐）。
- **実行時反映**: `chrome.storage.onChanged`（`main.js`）が各キー変更を各機能へ配線。

### 🔴 既定値を変えても、すでに使っている利用者には届かない

`storage.getOptions` は `{ ...defaultOptions, ...stored }` をマージした結果を**その場で
storage へ書き戻す**（`pickOptionKeys` で `optionKeys` のキーだけ）。つまり**そのキーを持つ版を
一度でも動かした時点で、既定値が利用者の storage へ焼き付く。** 以後は `stored` が勝つので、
既定を変えて効くのは次の2種類だけ。

- 新規インストールの人
- そのキーがまだ無かった頃の版から、一気に更新した人

⚠️ **「新機能に気付いてもらうために既定をONにする」は成立しない**（2026-08-13 に検討して却下）。
**届いてほしい既存利用者にだけ届かない**という、いちばんかみ合わない形になる。
告知はウェブストアの更新内容か、設定側に印を付ける形で行うこと。
→ 2026-08-17 に実際にやった形が **doc/09 項目DA**（Kick連携のお知らせ・1.21.1 で撤去）。**保存キーは
`optionKeys` に入れていない**（設定ではなく一度きりのUI状態。入れると上の焼き付きに巻き込まれる）。
「新しい許可」の案内（項目DE・`permNoticeDismissedOrigins`）も同じ扱い。

⚠️ 逆に、`optionKeys` に**載せていない**キーは焼き付かないので、既定を変えると全員に効く。
  既定値を動かす前に、そのキーが `optionKeys`（`config/constants.js`）に在るか必ず見ること。
  実測（2026-08-13）: `defaultOptions` の14件は**全部** `optionKeys` に在る＝今はどれも焼き付く。

### 設定項目 × 保存キー × 既定 × フォームvalue 早見表
| 機能 | input name | value（ラベル） | 保存キー | 既定 | UI生成 | 反映 |
|------|-----------|----------------|---------|------|--------|------|
| 表示順序 | `programsSort` | `newest`(新着順)/`active`(人気順) | `programsSort` | `'newest'` | sidebar.js | onChanged＋即DOMソート |
| 自動更新間隔 | `updateProgramsInterval` | `30`/`60`/`120`秒 / `off` | `updateProgramsInterval` | `'120'` | sidebar.js | onChanged→開いていれば `resetSidebarSchedule` |
| オートオープン | `autoOpen` | `1`(ON)/`2`(OFF)/`3`(状態記憶) | `autoOpen` | `'3'` | sidebar.js | 初期判定（次回ロードで有効） |
| 自動移動 | `autoNextProgram` | `on`/`off` | `autoNextProgram` | `'off'` | sidebar.js | onChanged→watcher start/stop |
| 動くサムネ | `animatedThumbnail` | `on`/`off` | `animatedThumbnail` | `'off'` | sidebar.js | onChanged→`setAnimatedThumbnailEnabled` |
| サイドバー幅 | （フォーム外・ドラッグ） | — | `sidebarWidth` | `360` | — | onChanged |
| サイドバー開閉 | （フォーム外・ボタン） | — | `isOpenSidebar` | `false` | — | 他タブの開閉は受けない（次に開く時の記憶だけ・doc/09 項目DJ-3） |
| ライト/ダーク | （設定画面**末尾**のセグメント） | `dark`/`light` | `sidebarTheme` | `'light'` | sidebar.js（`#optionForm` 末尾 `input[name="sidebarTheme"]`） | onChanged→`applyTheme` |
| サムネ基準間隔（実質固定） | （UI/保存なし） | — | `updateThumbnailInterval`（既定に無し） | 20秒（定数。常設ループが更新完了後に置き直す基準間隔） | — | — |
| **Kick 連携 ON/OFF** | （フォーム外・**拡張のオプションページ**） | — | **保存しない**（`chrome.permissions.contains()` が唯一の真実） | 無効 | options.html | `permissions.onAdded/onRemoved` → SW が各タブへ `kick:stateChanged` |
| **追加の許可**（doc/09 項目DE） | （フォーム外・**拡張のオプションページ**の Kick 欄。連携が有効で、後から足した許可が足りない時だけ出る） | — | **保存しない**（同上） | — | options.html の「追加の許可について」＋［許可する］／**ニコ生ページと kick.com の両方**のサイドバー上部の「アップデートで新しい許可が必要になりました」［確認する］［×］（配線は `ui/permNotice.js` の `setupPermNotice` 1つ・doc/09 項目DH） | ［確認する］は設定ページを開くだけ（許可はそこでしか取れない）。［×］は `permNoticeDismissedOrigins`（`chrome.storage.local`・**optionKeys ではない**）に閉じた時点の origin を足す＝その origin では二度と出さない。許可されると `kick:stateChanged` で消える |
| **番組表示方法** | `kickDisplayMode` | `mixed`(統合表示)/`tabs`(タブで分ける) | `kickDisplayMode` | `'mixed'` | sidebar.js（**Kick 有効時のみ表示**） | onChanged→`syncServiceTabs`（再描画せず CSS で出し分け） |
| 見出しのタブ | `sidebarMainTab` | `follow`(フォロー中)/`ranking` | `sidebarMainTab` | `'follow'` | サイドバーの見出しの「フォロー中｜公式ランキング」 | クリックで保存（他タブには伝えない＝次に開く時の記憶）。一覧は `MAIN_TABS`（ui/rankingTab.js） |
| ランキングの種類 | `rankingKind` | `user`(ユーザー番組)/`official`(公式番組) | `rankingKind` | `'user'` | ランキングの中の切り替え | クリックで保存。一覧は `RANKING_KINDS`（services/rankingSource.js） |
| 選択中のタブ | `kickActiveTab` | `mixed`(統合)/`nicolive`/`kick` | `kickActiveTab` | `'nicolive'` | サイドバー上部のタブ（`tabs` の時だけ表示） | クリックで保存。一覧は `SERVICE_TABS`（sidebar.js）が唯一の定義 |
| **カードの大きさ** | `cardSize` | `small`/`medium`/`large` | `cardSize` | `'medium'` | sidebar.js（番組カードの設定の中） | onChanged→`setCardSize`＋`setProgramContainerWidth`（取得はしない） |
| **同時視聴者数** | `showViewerCount` | `on`/`off` | `showViewerCount` | `'off'` | sidebar.js（番組カードの設定の中） | onChanged→`applyShowViewerCount`（`<html>` の印を付け外し） |
| **経過時間** | `showElapsedTime` | `on`/`off` | `showElapsedTime` | `'off'` | sidebar.js（番組カードの設定の中） | onChanged→`applyShowElapsedTime` ＋ `startElapsedTicker` |
| **サイドバーの置き方** | `sidebarPlacement` | `push`(画面分割)/`overlay`(重ねる) | `sidebarPlacement` | `'push'` | sidebar.js | onChanged→`ui/placement.js`（判定と幅の書き込みは1箇所） |

⛔ **「人気順の基準（W）」は 2026-08-12 に廃止**（doc/09 項目CU）。W は固定値
（`defaultDwellMinutes`）になった。**同接を画面に出す以上、あれは推定値であって
好みで動かすつまみではない**という判断。⚠️ 設定として復活させないこと。
保存値を持つ環境だけ数字が変わる。

🔴 **「Kick を有効にするか」だけは設定値として保存していない。**
ユーザーは `chrome://extensions` からこの画面を通さずに権限を取り消せるため、
別に真偽値を持つと必ずズレる。`chrome.permissions.contains()` の結果を唯一の真実にしている。

🔴 **ON/OFF だけが拡張のオプションページにある。**`chrome.permissions.request()` は
コンテンツスクリプトから呼べず、サイドバー内の設定 UI はニコ生ページの DOM だから。
権限を伴わない「番組表示方法」はサイドバー内にある（利用者要望・2026-08-04）。


⚠️ 保存値は `mixed` のまま。**表示ラベルだけ**を「統合表示」にしてある（2026-08-04）。
値を変えると既存ユーザーの設定が既定へ落ちる。

---

## 1. サイドバー表示（DOM注入・レイアウト調整）
- 入口: `DOMContentLoaded` → `setup()`。`?popup=on` や `#root` 不在時は起動しない。
- 注入: `insertSidebar()` → `buildSidebarShell()`。`body` を `display:flex`、`#root` を `flex-grow:1` に。
- ニコ生本体の幅調整: `ui/layout.js` `adjustWatchPageChild`。カード列数: `setProgramContainerWidth`（幅で1〜8列）。
- リサイズ追従: `window.resize`(debounce30ms) / `ResizeObserver`×2 / theaterボタン click。
- 対応設定: 直接項目なし（`sidebarWidth` が列数計算に影響）。

## 2. サイドバー開閉
- 制御: `ui/sidebarControl.js` `createSidebarControl`。`#sidebar_button` click → `toggleSidebar()` → `setIsOpenSidebar()` 保存 → `handleSidebarOpenStateChange()`（タイマー起動/停止＋即時更新）。
- ✅ 2026-07-11修正（二重発火）: 開閉ボタンは直接 `handleSidebarOpenStateChange` を呼ぶが、`setIsOpenSidebar` の書込みで `chrome.storage.onChanged` が**自タブでも**発火して二度目が走り、開くたび `getLivePrograms` が2回になっていた。onChanged の `isOpenSidebar` 分岐に「自タブ（既に反映済み）ならスキップ」ガードを追加した。→ [09-gotchas S](./09-gotchas-and-techdebt.md)
- 2026-12-02: **他タブの開閉は受けない**ようにした（onChanged から外した）。以前は内部の状態だけ切り替わり、画面は開閉しないまま更新が止まった（doc/09 項目DJ-3）。
- 対応設定: **`isOpenSidebar`**（既定 `false`）。`autoOpen` が初期開閉に影響（§7）。

## 3. サイドバー幅ドラッグリサイズ
- 実装: `enableSidebarLine()`（`ui/lineDrag.js` の pointer イベント＋pointer capture・kick.com と共通）。下限 `sidebarMinWidth=180`・上限は画面幅 − 240 − 20（`ui/sidebarWidth.js`）。
- 保存: 離した時、**実際に動いた時だけ** `draggedWidthToKeep` で決めた幅を `setSidebarWidth()` → **`sidebarWidth`**（既定 `360`）。UIラジオ無し（ドラッグのみ）。
- 設定の幅と表示の幅は別。窓が狭い時は表示だけ収め、窓を広げれば設定の幅に戻る（doc/09 項目DJ の「設定より狭く開く」）。

## 4. ライブサムネイル表示・遅延更新
- カード初期src: `makeProgramElement`（user=スクショ`?cache=`、channel=大サイズ）。
- 定期更新: `UpdateManager.startThumbnailLoop`（**常設ループ1本＋番組ごとの期限表**）。`_thumbDueAt` Map（id→次に更新してよい時刻）が唯一の正で、`_thumbTick` が「期限の来た1件の `<img>` を更新→画像の読み込み完了(`updateThumbnailsFromStorage` の **`onSettled`**)を待って→**完了してから** `updateThumbnailInterval`(**20秒**)先へ期限を置き直す」を回す。周期＝20秒＋その回の作業時間なので、読み込み時に一斉に始まっても少しずつ自然にズレる（**ドリフト**＝「リストが一斉に切り替わるのが気持ち悪い」というUX要望に沿ったもの）。実処理 `updateThumbnailsFromStorage`（TTL10秒・失敗バックオフ2〜60秒・プリロード成功時のみ差替・**コンテナ内の全img対象**。旧・可視限定(IntersectionObserver)は撤去）。新規/削除カードは `_refreshThumbSchedule`→`_syncThumbDueAt`（`updateSidebar` 末尾）が期限表を追従させる。読み込み時の一斉更新は `performManualUpdate` が担う（定期 `updateSidebarInterval` の全件 `updateThumbnail()` 呼び出しは撤去）。
- **ネットワーク詳細取得は最小限**: このループは storage に保存済みの**安定したライブサムネURL＋キャッシュバスター**で `<img>` を更新するだけ。例外として、ライブサムネ空かつ放送開始から `newProgramFastPollMs`=3分以内の若い user 番組だけ各サイクルで詳細API(`fetchProgramInfo`)を1回追撃する（`_fetchLiveThumbIfPendingYoung`。旧A1の別建てバッチ `_retryPendingLiveThumbnails`／`THUMB_RETRY_MAX_ATTEMPTS`/`PER_CYCLE` は撤去し各サイクルに統合）。3分超の空番組はスクレイプ `fillMissingDetails`（60〜180秒）に委譲。プリロード成功画像は動くサムネ②へも給餌される（§15）。
- **背景（非表示）タブ**: `_thumbTick` は `document.hidden` の間は画像更新を行わず次の期限だけ置き直す（rAF が止まり `onSettled` が来ないため）。可視復帰後は通常サイクルへ戻り、一斉更新は `performManualUpdate` が担う。停止は `destroyThumbnailLoop`（`cleanup`＝ページ離脱**のみ**。サイドバーを閉じても止めない）。⚠️ **リスト更新側は背景タブを見ない**（意図的な非対称。doc/09 項目AH のポリシー表）。旧・60秒しきい値（`visibilityFullRefreshMs`）による「軽量/しっかり更新」の区別は廃止（詳細は毎回フロントAPIで全件更新されるため）。
- **差し替えはクロスフェード**（`crossfadeThumbnail`／`thumbnailCrossfadeMs`=500ms・2026-08-02）: 新しい絵に切り替わる瞬間がパッと変わらないよう、**古い絵を `.thumb_fade_layer` に載せて不透明で覆ってから** `img.src` を差し替え、新しい絵が `decode()` できたら覆いを薄れさせる。0 にするとフェード無し（従来どおり瞬時）。
  - 🔴 **覆いと差し替えは同じ処理の中で済ませる**（間に `await`/`setTimeout` を挟まない）。挟むと描画が入りうるので、覆う前に新しい絵が出てフェードが無意味になる。同期で並んでいる限り2行の前後関係自体はどちらでもよい。
  - 🔴 **「新しい絵を上でフェードイン→baseへ確定」の向きにしない**。確定処理が走らないと古い絵が残る＝更新が止まって見える。今の向きなら base には常に最新が入っており、フェードがどう失敗しても最悪「瞬時に切り替わる」までしか壊れない。
  - 🔴 **フェードの開始は `decode()` を待つ**。待たずに始めると新しい絵が出るより先に覆いが薄れ、途中で絵がボンと入れ替わる（ここが「ふわっと」の実質）。
  - 非表示タブでは `decode()` が返らないことがあるため、必ずタイマー（フェード時間＋1秒）で蹴り出す。フェード後は `src` を手放す（デコード済み画像をカードの数だけ抱えないため）。
  - 動くサムネ(§15)のホバーオーバーレイは `z-index:1` でこの上に来るので干渉しない。`img.src` は覆っている間に最新へ入るため、末尾スロットの判定（`getLiveStaticSrc`）にも影響しない。
  - ⚠️ **もう1本の表示経路（`applyProgramInfoToCard` の直接代入。doc/09 項目BB）はフェードしない。** あちらは「サムネが出ない」の安全網なので、見た目のためにこの関数へ依存させない。フェード側が何かで詰まっても復帰経路まで巻き添えにしないための線引き。
- 対応設定: **直接のUI項目なし**（フォームのヘルプに「サムネは設定と無関係に20〜60秒で自動更新」と明記）。`updateThumbnailInterval` 保存キーは既定に無く実質固定20秒。

## 5. 定期自動更新（番組リスト＋詳細）
- タイマー: `UpdateManager` の**常設ループ** `_sidebarTick`（`updateProgramsInterval` 秒ごと。setTimeout方式なので**初回も1周期後**）。サイドバーを閉じている間はスキップ。**タブ非表示中はスキップしない**（655df9c で可視ガードを意図的に全撤去。開いている間は裏タブでも取得を続ける）。
- 取得→描画: `updateSidebar()`。**リスト（notifybox）と 詳細（フォロー中ページのフロントAPI）を `Promise.all` で並列取得**し、
  詳細を先に storage へ upsert（`fetchFollowedProgramsViaPage` → `upsertProgramInfos`）してから、
  リストと突き合わせてカードを組み、`programsSort` でソート → カウント更新。詳細がカード生成時点で揃っているので**初回描画から人気度が確定**する。失敗時 `#api_error`。
- **詳細取得はフロントAPIに一本化**: 従来の「1番組=詳細API×N」＋レート制限キューは廃止（`queue.js` / `ProgramInfoQueue` 削除）。フロントAPIを通常1リクエスト（100件超はページングで数リクエスト）叩いて全放送中フォロー番組の詳細を取得する。→ [04-data-flow](./04-data-flow.md) / [05-external-api](./05-external-api.md)
- 対応設定: **`updateProgramsInterval`**（既定 `'120'`、選択肢 30/60/120秒 と `'off'`）。変更時、開いていれば `resetSidebarSchedule`。
  - `'off'` は**タイマーを張らない**。判定は `autoUpdateIntervalMs()`（sidebar.js）が唯一の定義で、OFF なら `null` を返す。弾くのは `_scheduleSidebarTick` の1箇所。
  - **サムネ更新と自動移動は `'off'` でも動く**（別ループ）。止まるのは番組リストの取得と終了確認。
  - 旧 `'180'` は廃止。`storage.js` の `migrateOptions` が `'120'` へ寄せる。
- **拡張が無効化されたら自分で止まる**（2026-08-02・doc/09 項目BK）: 拡張を再読み込み/更新/無効化しても content script は動き続ける。`_sidebarTick` / `_thumbTick` の先頭で `checkExtensionAlive()`（`chrome.runtime.id`）を見て、消えていたら**張り直さずに打ち切り**、`cleanup('invalidated')` を1回だけ走らせる。これが無いと取り残されたタブがニコ生への取得を続ける（実測: 無効化後60秒で サムネ+9回・follow+1・notifybox+1）。🔴 `_sidebarTick` は **`try` に入る前に return**（try 内だと `finally` が次を張って生き残る）。

## 6. ソート（表示順序）
- 実体: `utils/sorting.js` `sortPrograms`（比較器は `utils/programOrder.js`）。`active`=`active-point`降順（人気順）、`newest`=**`beginAt` 降順**（新着順。`data-api-index` 昇順として実装）。
- 旧実装は lv番号(ID)降順でソートしていたが、**lv番号は予約/作成順で放送開始順とズレる**（予約枠など）ため新着順が崩れていた。→ `updateSidebar` の `_orderByBeginAtDesc` が **`beginAt` 降順**で並べ、その位置を各カードの `data-api-index` に書く。`newest` はそれを昇順に並べる。同時刻/欠落時のみ lv番号降順フォールバック。
- 人気順の第1キー: **推定同時視聴者数**（`utils/momentum.js`。材料の来場者履歴を書くのは storage の upsert）。`applyRankAttributes` が `active-point` 属性（と同点用の `data-begin-at`）へ書き込み、`sortPrograms` の `active` がそれを降順に並べる。⚠️ 属性名は「盛り上がり」だった頃の名残（2026-08-04 に人数へ変わった）。
- ⚠️ **コメントは順位に一切影響しない。** 2026-08-04 まで第1キーは「勢い」で、コメントに弾幕補正の重みが掛かっていた。推定同接へ移行した後は使われず、2026-08-13 に計算ごと撤去した（[09 項目CM-2](./09-gotchas-and-techdebt.md)）。
- 変更時: `optionsHandler` が `programsSort` 変更を検知 → APIを叩かず即DOMソート。
- 対応設定: **`programsSort`**（既定 `'newest'`）。
- ✅ **初回描画から順位確定（整列確定機構は不要に）**: 詳細（視聴者数/コメント）が**リストと同時にフロントAPIで storage へ載る**ため、
  カード生成時点で人気度が確定している。よって**最初のペイントから正しい順序で表示**され、
  「詳細が揃うまで新着順で待って出揃ったら人気順へ並べ替える」**整列確定（settling）機構は撤去した**
  （旧 `AppState.update.settling` / `settlingNeedsNewest` / `getEffectiveSortType` / `performInitialLoad` などは全て廃止）。
  新着順は `beginAt` 降順（`data-api-index` 昇順）で、同じ番組集合なら常に同じ順序になる。詳細は [04-data-flow](./04-data-flow.md)。

> 🔴 **「FLIP は撤去した」と読まないこと。** ここで撤去したのは上の**整列確定機構**であって、
> **並べ替えを目で追えるようにする FLIP アニメーションは 2026-07-29 に別途導入されている**（下記）。

### 並べ替えのアニメーション（FLIP・2026-07-29 導入 / 07-30 修正）

定期更新で順位が入れ替わったとき、カードは瞬間移動せず**旧位置から新位置へスライド**する（既定300ms＝`reorderFlipDurationMs`）。
位置が変わったカードだけが動き、新規カードは動かない（元位置が無いため）。

| ソート設定 | 定期更新で順位が動くか | アニメが出る場面 |
|---|---|---|
| `active`（人気順） | **数字が伸びた時だけ動く**（2026-07-31〜）。旧スコアは経過分で割っていたため、**データが変わらなくても**分母の増え方の違いだけで動いていた（実測: 2分経過で70件中58件） | 番組が伸び縮みした時 |
| `newest`（新着順・既定） | **動かない**。同じ番組集合なら `beginAt` 降順は常に同じ | 番組が**増減した時だけ** |

入れ替わり自体はアニメの有無に関係なく起きている。アニメは動きを足すのではなく、**既に起きている瞬間移動を目で追える形にする**もの。
設定でユーザー自身が並び順を変えた時は**通さない**（瞬時に切り替わる方がよい）。

> ⚠️ 2026-07-29 の初回配線では**一度も動いていなかった**（フラグメントを `flipReorder` の外で組んでいたため、
> 位置の実測時にコンテナが空だった）。例外もログも出ない壊れ方だったので、詳細は [09 項目AM](./09-gotchas-and-techdebt.md) を必ず読むこと。

## 7. オートオープン（自動でサイドバーを開く）
- 初期判定: `setup()` の `shouldOpenAtStart = (autoOpen=='1') || (autoOpen=='3' && isOpenSidebar)`。
  - `'1'`=常にON / `'2'`=常にOFF / `'3'`=前回の `isOpenSidebar` を記憶して復元。
- 対応設定: **`autoOpen`**（既定 `'3'`）。変更は次回ロードで有効。

## 8. 番組自動移動（自動次番組）
- 管理: `AutoNextManager`。終了検知 `observeProgramEnd`（MutationObserver）→ `updateSidebar` → 現在と異なる先頭番組を選定 → `scheduleNavigation`（モーダル＋10秒カウントダウン → `location.assign`）。キャンセル可。
- ✅ **サムネクリックで即移動（2026-07-13）**: モーダルのプレビューサムネ枠(`.preview .thumb`)クリックでカウントダウンを待たず即 `location.assign(nextHref)`。`scheduleNavigation` が `showModal(..., onConfirm=goNow)` を渡し、`goNow` がタイマー停止→遷移。枠は使い回すため `onclick` 上書き（重複防止）。`.is-clickable` でカーソル/ホバー枠、`.hint` で「サムネイルをクリックすると今すぐ移動します」を表示。
- 起動/停止: `setup()` で `on` なら開始、onChanged で on/off に応じて start/stop。
- 対応設定: **`autoNextProgram`**（既定 `'off'`）。
- ✅ 2026-07-11修正: 終了時の `updateSidebar` は `main.js` から注入され、**実際に最新リストを取得**してから次番組を選定する（旧: IIFEビルドで未解決だった）。→ [09-gotchas A](./09-gotchas-and-techdebt.md)
- ✅ 2026-07-11修正（暴走ループ）: `observeProgramEnd` の MutationObserver がデバウンス無しで毎変異 `onEnded`→`updateSidebar` を叩き、`replaceChildren` の変異で自己駆動ループ化して `getLivePrograms` が暴走していた。終了ガイド表示中は**20秒スロットル**で再発火を制限（`status.js`）。→ [09-gotchas S](./09-gotchas-and-techdebt.md)

## 9. 手動更新ボタン（リロード）
- `#reload_programs` click → `isLoading()` なら無視 → **`performManualUpdate()`**（サイドバーを開いた時と共通の入口。タブ復帰では呼ばれない）:
  `updateSidebar()`（リスト＝notifybox＋詳細＝フロントAPIを並列取得して再描画・ソート）→ **サムネを強制更新**（`updateThumbnail(true)`＝10秒TTL・エラーバックオフをバイパス、コンテナ内全サムネ対象。ただし作って10秒以内のカードは取り直さない＝`freshAt`）→ 最低1秒ローディング → 定期タイマー再起動。
  詳細は毎回フロントAPIで**全件更新**されるため、TTL無視の `forceRefetch` や「新着順への一時退避」「人気順への整列確定」は不要になった（撤去済み）。
  ※ここで言う「整列確定」は旧 settling 機構のこと。**並べ替えを見せる FLIP アニメーションとは別物**で、そちらは現役（上の6章を参照）。
- ローディング表示: `LoadingManager` が `.loading` ＋ `pointer-events:none`（60秒タイムアウト）。
- 対応設定: なし（機能ボタン）。

## 10. 設定パネル（サイドバー内・番組リストと入替）
- `#setting_options`（歯車）click → `.sidebar_body` に `.show-settings` をトグル → **番組リスト(`#liveProgramContainer`)と設定(`#optionContainer`)を入れ替え表示**（ポップアップ廃止）。設定内の×ボタン（`#settings_close`）または Esc で番組リストへ戻る。
- 設定は `.sidebar_body` 内に配置（body直下へは移動しない＝`insertSidebar` の appendChild 廃止）。
- UI: 「設定」ヘッダー＋×、各項目は**セグメント型（`.opt-segment`：ラジオを隠しラベルをボタン化、選択は `--sb-accent`）**、テーマはトグルスイッチ。ヘルプ「?」は維持（β版バッジは 2026-12-04 に全部外した）。
- フォーム同期・保存: `setupOptionsHandler`（ラジオは非表示だが機能は同じ）。
- 対応設定: フォーム内の6項目（表示順序/自動更新/オートオープン/自動移動/動くサムネ/テーマ）。`sidebarWidth`/`isOpenSidebar` はフォーム外。データ取得方式トグル（旧・実験：API/ページ取得/自動）は撤去済み（詳細取得はフロントAPIに一本化＝§14）。

## 11. API失敗表示（ログイン誘導）
- `#api_error`（ログインリンク付き）。**notifybox とフォローAPIの両方**に失敗した時だけ `block`、片方でも成功すれば `none`。
- 対応設定: なし。

## 12. 別窓くん連携 / ポップアップ抑止
- `?popup=on` の時は `DOMContentLoaded` の先頭で即 `return` し、`setup()` にも入らず**一切起動しない**（姉妹ツール「別窓くん」のポップアップ内で二重起動しないため）。判定は `new URL(location.href).searchParams.get('popup') === 'on'`（`main.js`）。
- モジュール直下で走るのは無害な一度きりの処理のみ（`localStorage.programInfos` の初期化と、`followPageSource.js` の副作用インポートによる `window.__testFollowScrape` デバッグ関数の登録＝いずれもタイマー未起動。関数名は据え置きだが実体はフロントAPI取得を叩く＝§13）。定期監視の `setInterval` は張られない（旧 `apiStats` は撤去済み・§13）。

## 15b. ライト/ダークモード（テーマ切替）
- サイドバーは既定**ライト**。**ダークモード**にも対応。
- 切替UI: **設定パネル内の「テーマ」セグメント**（`input[name="sidebarTheme"]`＝`#sidebarThemeLight` / `#sidebarThemeDark`、`#optionForm` の**末尾**）。クリックで即切替。`applyTheme` はサイドバー挿入前に実行しちらつきを回避。
- 実装: CSSカスタムプロパティ（`--sb-*`）を `body`（ダーク既定）と **`body.nicosidebar-light`**（ライト）で切替。`main.js` の `applyTheme(theme)` が body クラスをトグル、`storage.js` の `setSidebarTheme` で `chrome.storage.local` に保存、`onChanged` で他タブにも反映。
- ✅ ライト時、本サイト背景が白でも境目が分かるよう、**サイドバー左端のライン/開閉ボタン(`#sidebar_line`/`#sidebar_button`)に色**（`--sb-line`=ダーク`#111`/ライト`#d5d9df`（薄め））。
- 対応設定: **`sidebarTheme`**（既定 **`'light'`**）。設定パネル内のトグルで保存。
- ✅ **サイドバーの置き方（2026-08-08）**: 設定「サイドバーの置き方」で **寄せる**（既定・今までどおりページを右へ寄せる）と **重ねる**（場所を空けずページの上に乗せる）を切り替え。両ページ対応。判定と印は `ui/placement.js` に1つ（`<html>` の `nns-overlay`）。kick は寄せ幅を 0 にするだけで、読み替え・固定要素の押し出し・列数の決め直しがすべて降りる。詳細は doc/09 項目CE。
- テーマ対象: サイドバー本体（背景/文字/ヘッダー/アイコン/サムネ枠/スピナー/左端ライン）＋設定パネル（セグメント含む）。自動移動モーダルは元から明色。

## 13. デバッグ機能
- `window.__testFollowScrape()` で、フォロー中ページ・フロントAPI方式の取得結果を件数＋所要ms＋表でコンソール表示（`followPageSource.js` が副作用インポートで登録）。**関数名はスクレイプ時代のまま据え置き**だが、実体は現行のフロントAPI取得（`fetchFollowedProgramsViaPage`＝ページング込み）を叩く。詳細取得（視聴者数/コメント/サムネURL/配信者/会員限定/開始時刻）が正しく拾えているかの確認用。
  - ※旧 `window.showApiStats()`（API呼び出し統計・5分ごとの異常頻度警告）は**撤去済み**（`src/debug/apiStats.js` 削除）。詳細APIをN回叩くキュー自体が無くなったため。
- `window.showAnimThumbStats()`（モジュール読込時に無条件公開。content scriptのisolated worldに定義されるためコンソールは拡張コンテキストを選ぶ）で②の統計を表示: **①給餌数(ingested)**・②自前取得(fetches＝主にホバー)・解析/新規保存/重複破棄・CORS汚染(taintStops)。給餌方式(§15)の効き目確認用で、**ingestedが主・fetchesがホバーのみ・taintStops=0が正常**。`setAnimatedThumbnailEnabled(true)` のたびにリセット。
- 定期の自動ログは**リリース向けに廃止**（計測で一本化を検証済みのため。2026-07-13）。統計は `window.showAnimThumbStats()` の手動呼び出しで確認する。
- **CORS汚染時のみ警告**: 万一 crossOrigin 画像が canvas を汚染して解析不可になった場合、`computeSignature` で**1回だけ** `console.warn`（`⚠️ 動くサムネ: CORS汚染で…`）を出し、以降①は平文取得へ自動フォールバック。`console.warn` はコンソールのコンテキスト選択に関係なく `top` にも表示されるため、実機テスト中もこの重要シグナルは見逃さない。

## 15. 動くサムネ（実験機能・ホバー中のみ / `feature/animated-thumbnail` ブランチ）
- 目的: サムネにホバーすると、直近数枚のライブサムネを切り替えてアニメ表示する。
- 実装: `src/render/animatedThumbnail.js`（`setAnimatedThumbnailEnabled` / `teardownAnimatedThumbnails`）。
  - ライブサムネは**同一URLで内容が時間変化**するため、取得した瞬間の画像を保持する必要がある。
  - **CORS対応が確認済み**なので `crossOrigin='anonymous'` で読み込み → 16×16の**知覚ハッシュ**で前フレームと比較し、
    **変化した時だけ** blob URL のリングバッファ（N=`animatedThumbnailFrameCount`=5）に追加（重複排除。ニコ生の可変更新間隔でも「同じ画像が複数コマ」にならない）。
  - 取得方式（**給餌方式・2026-07-13**）: 最新サムネの取得は①(通常サムネ更新 `updateThumbnailsFromStorage`)へ**一本化**。②ON時、①はプリロードを `crossOrigin='anonymous'` で読み、成功画像を `ingestAnimatedThumbnailFrame(cardId, img)` へ渡す（**再取得なし**）。②は定期の自前取得をせず、**ホバー即時取得のみ**自前で行う。対象は①が更新する**サイドバー内の全カード（可視/画面外を問わず）**。保持枚数 N=`animatedThumbnailFrameCount`=**5**、最大幅480pxに縮小保存。
    - ✅ 2026-07-13(a): 旧 `isCardVisible` の可視ゲートを撤去し全カード対象に（画面下の番組もフレームが貯まるよう均一化、`isCardVisible`削除）。
    - ✅ 2026-07-13(b): ①②が同一サムネを別々に取得する**二重通信を解消**。②の定期自前取得(`captureVisibleFrames`)を廃止し①からの給餌に一本化（②は `storeFrameFromImage` を共通化、`ingestAnimatedThumbnailFrame`/`isAnimatedThumbnailEnabled` を追加。②の定期処理は `pruneAbsentBuffers`＝消えた番組のバッファ解放のみ）。①のcrossOrigin配線は `main.js` の `setAnimThumbnailFeed({ isEnabled, ingest })`。①側は `sidebar.js` に `setAnimThumbnailFeed` フック＋プリロードの `feeding` 分岐（成功で `ingest`、CORS失敗は平文フォールバック）。
    - ✅ 2026-07-31: **②が返したコマをそのまま静止サムネにも表示する**ようにした（`ingest` の戻り値＝表示用ハンドル）。以前は①が同じURLを**もう1回ダウンロードして**表示しており、2回の取得が食い違うと「画面に出ている絵がアニメのどのコマにも無い」状態になっていた（→ [09 項目AV](./09-gotchas-and-techdebt.md)）。これで**②ON時のライブサムネ取得も1周期2回→1回**になった。
  - ※ 「読み込み中はキャプチャをスキップ」という旧仕様は**存在しない**（自前取得を撤去した時点で `isSidebarLoading()` はどこからも呼ばれない死にコードになっていた。2026-07-31 に削除）。
  - **ホバー中のカードだけ**、`.anim_thumb_overlay`（2レイヤー）を重ねて `animatedThumbnailPlayIntervalMs`(700ms) 間隔で**クロスフェード**巡回。**2枚**貯まれば開始（保持中に2枚目が来れば自動開始）。
  - blob は eviction/prune/無効化/teardown で `revokeObjectURL`。`beforeunload`/`pagehide` の cleanup で全解放。
  - ✅ **永続化(IndexedDB)**: 新フレームを `services/animFrameStore.js` で番組IDキーに保存し、**リロード/番組移動後**にそのカードへ触れた時に復元→即アニメ（サイドバーの番組はページ間で同じなので有効）。TTL `animatedThumbnailPersistTtlMs`(30分, `updatedAt`=最後に異なるフレームが出た時刻 基準)超過は復元せず、起動時に `cleanupFrames`(上限 `animatedThumbnailPersistMaxEntries`=300)で掃除。※静止しがちな番組が誤って掃除されないよう長め。IndexedDB不可環境ではメモリのみで動作継続。
- **設定でON/OFF（既定OFF）**（2026-11-30 に β を外した）。`main.js` setup で `setAnimatedThumbnailEnabled(options.animatedThumbnail === 'on')`、`onChanged`で反映。ホバー中のみ動作。OFF時は一切動作せず（リスナ/タイマー/fetchなし）＝初回負荷ゼロ。UIは「動くサムネ」＋ヘルプ。
- ✅ **二重取得は解消済み（給餌方式）**: 最新サムネは①のみが取得し②へ給餌、**その画像を静止サムネにも出す**ので、②ONでもライブサムネの取得は1周期1回。②は自前でネットに出ない。①の `crossOrigin` が失敗する環境では①が**平文で表示だけ確保**し（表示は無傷）②へは渡さない（アニメのみ休止）＝コア表示は無リスク。
- 🔎 **一本化の記録（2026-07-13・実装済み）**: 検討時は A案（①を常時crossOrigin化＝全ユーザーにCORSリスク・非推奨）/ B案（②が唯一fetchで表示も駆動＝①のTTL/バックオフ再実装が必要）/ C案（キャッシュトークン共有＝crossOriginと平文でキャッシュキーが別のため無効）を比較。実測(`showAnimThumbStats`)で **crossOrigin取得の失敗率0%**（72回中0）を確認しリスク小と判断。最終的に**「①を取得役のまま残し、②ON時だけ①がcrossOriginで読んで②へ給餌／CORS失敗は平文フォールバック」**を採用（①の枯れたTTL/バックオフ/フル更新を再実装せず活かせるA/B折衷）。※ニコ生サムネの実更新は時間帯変動で最速20秒のため**取得間隔は延ばさない**（重複DLは想定内）→ [[nicolive-thumbnail-update-cadence]]。計測の見方は§13。
- 制約: フレーム蓄積はニコ生のスクショ更新間隔（数十秒）に依存＝“ゆっくりした紙芝居”（N=5満タンには数分）。追加権限/Service Workerは不要。
- 採用済み（**既定OFF**。不具合や重さを感じたら設定でOFFにできる。β版の印は 2026-11-30 に外した）。
- ⚠️ **他拡張との共存**: 姉妹拡張「別窓くん」はサムネホバーで別窓ボタン(`.nicolive_link_button_wrap`, `z-index:2`)を出す。
  オーバーレイの `z-index` を **1**（ボタンより下）にして覆い隠さないようにしている（main.css）。オーバーレイを作り直す際も、
  必ず「ベースサムネの上・ホバーボタンの下」を維持すること。

## 16. ランキングのタブ（2026-12-20・doc/09 項目DM）
- サイドバーの見出しが「**フォロー中（件数）｜公式ランキング**」のタブ（見出しとタブを1つにした。以前の見出し「フォロー中の番組」のフォロー中ページへのリンクは無い）。
  約340px 以上で1行。狭いとタブは1行のまま右のアイコンが次の行へ、さらに狭いとタブ単位で次の行へ（言葉の途中では折らない）。ランキングはニコ生公式のランキング（放送中）で、中で「ユーザー番組｜公式番組」を切り替える（サイトと同じ2つ）。
  今の「ニコ生｜Kick」の切り替えはフォロー中の中に残る。**両ページ**（ニコ生の視聴ページ・kick.com）に出る。
- 取得: `services/rankingSource.js`（ページの HTML に埋め込まれた一覧を読む・API は無い・[05 §1-2b](./05-external-api.md)）。kick.com は SW 経由。
  **取りに行くのはランキングのタブを開いている間だけ**。間隔は「自動更新」の設定（既定120秒。OFF なら開いた時と更新ボタンだけ）。
  タブを開いた時・サイドバーを開いた時は、1分より古ければ取り直す（順位は1分ごとに大きく動く）。種類の切り替えでは取り直さない。
  取得は重ねず、60秒で見捨てる。取ったら次の定期をそこから数え直す。失敗しても前の一覧を出したまま、上に「更新できませんでした。前の順位を表示しています。」
  （一度も取れていない時は「取得できませんでした」）。見出しのタブを押すと、設定を開いていても閉じる。
- 表示: **フォロー中とは別の器**（`#rankingProgramContainer`）。出し分けは `#sidebar_container[data-main-tab]` と CSS（見出しと本文を両方含む）。
  カードは今のもの＋左上に順位（15px・1〜3位は 21px で色付き）・タイトルの下に来場者数とコメント数（「フォロー中」の印は付けない・利用者）。
  推定同接は出さない。センシティブな番組（表示を許可していない人）とミュートした配信者の番組は**サイトと同じく絵を隠す**。
  🔴 カードの DOM id は「r＋番組番号」（フォロー中のカードと同じ id にしない）。
- サムネ: 共通のループが「見えている器」を更新する（ランキングを開いている間はランキングの器）。動くサムネもランキングで動く（ホバーと消えたカードのコマの片付けは両方の器・コマはカードの id ごと）。
  絵を隠した番組は動かさない。保存したコマの掃除は定期（5分）にも走り、上限を超えたらランキングのコマから消す。
- 更新ボタン: ランキングを開いている時はランキングを取り直し、ランキングのサムネをまとめて取り直す。
- 入れないもの: 自動移動の行き先・よく見る順・保存（programInfos）。

## 17. 視聴履歴の一覧（2026-12-20・doc/09 項目DN）
- よく見る順は、配信者ごとの点数（番組を開くと1点・見続けると6分ごとに1点・1回の視聴で10点まで）の高い順に並べる。点数は端末の中（`chrome.storage.local` の `watchCounts`）にだけある。
- 設定の表示順序で「よく見る順」を選ぶと「履歴を見る」が出る。押すと拡張のページ（history.html）が新しいタブで開く。
- 一覧: 上にまとめ（配信者の数・点数の合計・いちばん見ている配信者）。各行に順位（1〜3位は色付き）・アイコン（無い時は頭文字）・名前（配信者のページへのリンク）・ID・
  点数の棒・最後に見た日時（「3時間前」）・点数・リセット。絞り込み（名前・ID・ニコ生／Kick）と並び（点数の多い順・最後に見た順・名前順）。全部リセットは一番下の「まとめて消す」。
- 点数は直接入力と＋／−で直せる（−は1点まで＝素早く押しても・2つのタブで押しても消えない・0 を打つとその配信者の履歴を消す）。リセットは1件ずつと全部（どちらも2段階）。
  直しても最後に見た日時は変えない。直した点数は開いているサイドバーの並びにすぐ反映される（storage.onChanged）。
- 名前とアイコンは見た時（ニコ生の視聴ページ）と、サイドバーに出た時（フォロー中・ランキング）に覚える（`watchOwners`）。
  加えて、一覧を開いた時に名前かアイコンが無いニコ生の配信者の分を自動でニコ生に問い合わせる（履歴にある配信者の ID・ログインの情報は送らない・1人ずつ・許可は要らない・
  問い合わせられない状態が続けば止めて、次に開いた時にもう一度試す）。アイコンの画像はニコ生と Kick から読み込む。点数はどこにも送らない。
  配信が1件も無い配信者は取れない（30日は問い合わせない）。Kick はチャンネル名で出す。分からない間は ID と頭文字。
- 以前の設定の「履歴をリセット」（全部消す）は、この画面の「全部リセット」へ移した。

## 14. 番組詳細の取得（フロントAPI一括・ページング対応）
- 番組詳細（視聴者数/コメント/ライブサムネURL/配信者/providerType/会員限定/開始時刻）は、**フォロー中ページが「もっと見る」で叩く公開フロントAPI**を直接呼んで全放送中フォロー番組ぶんを一括取得し、`upsertProgramInfos` で localStorage `programInfos` に保存（`_fetchedAt` 付与）。実装は `src/services/followPageSource.js`。SSR埋め込みデータ（`embedded-data`）のスクレイプは廃止した。
  - エンドポイント: `GET https://live.nicovideo.jp/front/api/pages/follow/v1/programs?status=onair&offset=<0始まりページ番号>&limit=100`（`credentials: include`）。応答は `{ data: { programs: [...], total: N } }`。詳細は [05-external-api](./05-external-api.md)。
- 各 `programs[]` 要素を `mapApiProgramToInfo()` が内部 programInfo 形へ変換（`beginAt`（msエポック）→`onAirTime.beginAt` ISO、`watchCount`→viewers、`commentCount`→comments、`providerType` `community`→`'user'` など）。従来の詳細APIと同じshapeなので `makeProgramElement` / `resolveLiveThumbnailBaseUrl` / `calculateActivePoint` がそのまま読める。
- ✅ **ページング対応済み**: `fetchFollowedProgramsViaPage()` が `offset`=0,1,2,… とページ番号を進め（ページNは `items[N*100 .. N*100+100)`）、id重複を除きつつ `total` 件に達するまで取得する（安全上限 `MAX_PAGES=5`＝最大500件）。`limit=100` なので同時放送中フォローが100件未満なら通常**1リクエスト**で完了し、100件超でも全番組の詳細が揃う（旧・約70件で頭打ちの制約は解消）。
- 常に**ライブスクショ**（時間変化する実サムネ）を優先し、配信者設定の固定画像は使わない。フロントAPIは `listingThumbnail` の1枠しか返さず、固定画像配信者ではそこに固定画像が入るため、`isLiveScreenshotUrl` でライブスクショ形のときだけ採用し、それ以外は `thumbnailUrl=''`（表示しない）。
- ✅ **固定画像配信者のサムネ補完（選択的フォールバック）**: ライブサムネが空の番組（固定画像配信者／放送直後で未生成）だけ、`fillMissingDetails()` が番組ごと詳細API（`fetchProgramInfo`）を叩いて `liveScreenshotThumbnailUrls` を補完する。**空の番組だけ**が対象（通常0〜数件）で上限 `MAX_DETAIL_FALLBACK=30`／サイクル。旧方式の「全番組×詳細API」の重さは避けたまま穴だけ埋める。
- ✅ **旧・詳細APIキュー方式は撤去**: 「1番組=詳細API×N＋4件/秒レート制限キュー（`ProgramInfoQueue`）＋直近60秒スキップの独立TTL（`programInfoTtlMs`）」は全廃。詳細は毎周期フロントAPIで**全件フルレコード**が書き戻されるため、番組ごとの再取得判定（TTL）も `forceRefetch` も不要。詳細API（`fetchProgramInfo` / `liveInfoAPI`）は上記のサムネ補完でのみ限定利用する。
- **フォールバックなし**: フロントAPI取得が失敗した周期は、その周のみ詳細が古い/欠落する（意図的）。旧・全件を詳細APIで取り直す方式には戻さない。番組ごとの `updateSidebar` try/catch と `makeProgramElement` の `String(id)` 変換でクラッシュは防御。
- 対応設定: なし（内部の取得方式）。関連: [04-data-flow](./04-data-flow.md)、[05-external-api](./05-external-api.md)。
