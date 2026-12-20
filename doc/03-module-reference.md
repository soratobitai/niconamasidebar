# 03. モジュール別リファレンス

各ファイルの役割・エクスポート・主要な内部挙動・注意点。関数シグネチャは実コードに準拠。

- 表記: `★` = そのファイルの中心、`⚠️` = 改修時に注意（詳細は [09-gotchas](./09-gotchas-and-techdebt.md)）。

---

## config/constants.js

全モジュール共通の定数。**チューニングはまずここ**。

| 定数 | 値 | 意味 |
|------|----|------|
| `notifyboxAPI` | `https://papi.live.nicovideo.jp/api/relive/notifybox.content.php` | フォロー中の放送中番組リストAPI。**新着検知の速さ担当**（user番組はフォローAPIより20〜101秒速い）。⚠️ 並び順の元では**ない**（並びは `beginAt` 降順） |
| `liveInfoAPI` | `https://api.cas.nicovideo.jp/v1/services/live/programs` | 番組**詳細**API（末尾に `/lv{id}`）。フォローAPIがライブサムネを返さない番組（配信者が固定画像を設定／放送直後で未生成）だけに叩く**選択的フォールバック専用**。全番組には使わない（旧方式の重さ回避） |
| `watchPageBaseUrl` | `https://live.nicovideo.jp/watch/` | 視聴ページのベースURL（末尾に lv 番号 or 数値ID） |
| `sidebarMinWidth` | `180` | サイドバー最小幅(px) |
| `maxSaveProgramInfos` | `200` | localStorage `programInfos` の最大件数 |
| `updateThumbnailInterval` | `20`（秒） | サムネ更新の基準間隔（常設ループが、更新完了後にこの時間だけ先へ期限を置き直す。**延ばさない方針**＝ニコ生側の実更新が最速20秒のため） |
| `newProgramFastPollMs` | `180000`（3分） | 空サムネ番組のライブサムネ追撃（詳細API）を「放送開始からこの時間内の若い番組」だけに限定するゲート。過ぎたら追撃せずスクレイプ `fillMissingDetails`（60〜180秒）に委譲。旧A1「8回打ち切り」の代替 |
| `thumbnailTtlMs` | `10000` | サムネ成功後この時間は再取得しない（フリッカ抑制） |
| `thumbnailRetryBaseMs` | `2000` | サムネ失敗時の再試行ベース間隔（指数バックオフの基数） |
| `thumbnailRetryMaxMs` | `60000` | サムネ再試行の最大間隔 |
| `loadingSessionTimeoutMs` | `60000` | ローディングセッションの強制終了タイムアウト |
| `manualThumbWaitMaxMs` | `30000` | 手動更新がサムネ反映の完了通知を待つ上限（背景タブへ回ると rAF が止まり通知が永久に来ないため。doc/09 AC-1） |
| `autoNextListWaitMaxMs` | `15000` | 自動移動が番組終了検知後に最新リストを待つ上限。無制限だと `selectingNext` が立ったまま残り、以後そのページで自動移動が二度と動かない（doc/09 項目AU） |
| `autoNextCountdownMs` | `10000` | 自動移動のカウントダウン。⚠️ 残り秒数は**この値と現在時刻から毎回計算**する（1秒ずつ引かない）。裏タブのタイマー間引きで10秒が最大10分に化けるため（doc/09 項目AX） |
| `reorderFlipDurationMs` | `300` | 並べ替え FLIP アニメの時間(ms)。**0 にすれば実質無効** |
| `animIngestWaitMaxMs` | `2000` | 静止サムネの表示が「動くサムネへの給餌」を待つ上限。🔴 性能調整ではなく**依存を切るための上限**。給餌は IndexedDB を触るので応答が返らないことがあり、待ち続けると**そのカードのサムネがページ再読込まで固まる**（doc/09 項目BA） |
| `animatedThumbnailFrameCount` | `5` | 🧪実験(branch)。動くサムネのリングバッファ保持枚数 |
| `animatedThumbnailCaptureIntervalMs` | `20000` | 🧪実験。⚠️ **フレーム取得の間隔ではない**（取得は①からの給餌に一本化済み）。消えた番組のバッファを解放する**定期メンテ**の周期 |
| `animatedThumbnailPlayIntervalMs` | `700` | 🧪実験。ホバー時の1コマ表示時間(ms) |
| `animatedThumbnailPersistTtlMs` | `1800000` | 🧪実験。保存フレームの復元TTL(30分, updatedAt基準)。超過は復元せず削除。静止番組が誤削除されないよう長め |
| `animatedThumbnailPersistMaxEntries` | `300` | 🧪実験。保存する番組レコード数の上限（古い順に掃除） |

---

## core/AppState.js ★

アプリ全体の状態を1つに集約するクラス。`main.js` で `const appState = new AppState()` として生成。

### 状態フィールド
[02-architecture.md §2.5](./02-architecture.md) の表を参照。

### メソッド
| メソッド | 説明 |
|---------|------|
| `setTimer(name, timer)` / `getTimer(name)` | タイマー登録/取得。`name` は `timers` のキー（現在は **`autoNext` のみ**）。更新ループ2本は `UpdateManager` が内部で持ち、ここには載せない（外部から殺されないため） |
| `clearTimer(name)` | 値が数値なら `clearTimeout`＋`clearInterval` 両方呼び null化 |
| `clearAllTimers()` | 全タイマークリア |
| `setObserver/disconnectObserver/disconnectAllObservers` | ResizeObserver 等の管理。`disconnect()` を安全に呼ぶ |
| `setHandler(name)/getHandler(name)` | イベントハンドラ参照の保持（削除は呼び出し側責任） |
| `isLoading()` | **`loading.updateSession !== null`** を返す（＝セッション方式が真実） |
| `startUpdateSession()` | `update_{Date.now()}_{Math.random()}` のIDを発行しセット。返り値=ID |
| `finishUpdateSession(id)` | 現行IDと一致した時のみ null化（後発セッションを誤終了しない） |
| `cleanup()` | 全タイマークリア＋全オブザーバー切断＋`onResize`解除＋`autoNext.liveStatusStopper()` 実行。ページ離脱時に `main.js` の `cleanup()` から呼ばれる |

---

## services/api.js ★

ニコ生 notifybox API（リスト）＋番組詳細API（**選択的フォールバック専用**）の fetch。**in-flight 重複排除**（同一リクエストが飛んでいる間は同じ Promise を返す）を持つ。

| 関数 | シグネチャ | 説明 |
|------|-----------|------|
| `fetchLivePrograms` | `(rows=100) => Promise<false \| Array>` | `notifyboxAPI?rows=100` を `credentials:'include'` で取得。`meta.status===200` かつ `data.notifybox_content` があれば**その配列を返す**。失敗時 `false`。`liveProgramsInFlight`(Map) で `rows` をキーに重複排除 |
| `fetchProgramInfo` | `(liveId) => Promise<any \| undefined>` | 1番組の**詳細**を `liveInfoAPI/lv{liveId}`（`lv` 無しのID）で取得。`meta.status===200` かつ `data` があれば `data` を返す。失敗時 `undefined`。`programInfoInFlight`(Map) で `liveId` をキーに重複排除。⚠️ **用途限定**：フォローAPIがライブサムネを返さない番組の補完（[followPageSource.js](#servicesfollowpagesourcejs-) の `fillMissingDetails`）だけが呼ぶ。全番組には叩かない |
| `fetchProgramInfoWithStatus` | `(liveId) => Promise<{data, metaStatus}>` | 終了確認専用の入口。**404（番組が無い）と 0（答えが得られない）を区別する**ために応答 JSON の `meta.status` を返す。`fetchProgramInfo` と in-flight を共有 |
| `interpretProgramInfoResponse` | `(json) => {data, metaStatus}` | **詳細APIの応答の読み方（両ページ共通の1関数）。**`meta.status` が数値でなければ 0、200 でも `data` が無ければ `data: undefined`。ニコ生ページは自分で叩いた応答を、kick.com は SW が中継した応答（`nico:programInfo`）を、どちらもここで読む（doc/09 項目DE）。🔴 各ページで読み方を書かないこと |
| `mapNotifyboxRowToInfo` | `(row, beginAtIso) => object \| null` | notifybox の1行を内部 programInfo 形へ写像（`_mergeSources` が新着番組に使う）。**notifybox は id と title だけではない**: `community_name`（＝配信者名）と `thumbnail_url`（＝配信者アイコン）と `provider_type` を持つ。⚠️ アイコンは `contentOwner.icon` に入れ、**`thumbnailUrl` には入れない**（ライブサムネ誤登録＝項目AA の再発）。配信者IDはアイコンURL（`…/usericon/…/<id>.jpg` / `…/channel-icon/…/ch<id>.jpg`）から復元する |
| （内部）`warnIfNotifyboxShapeChanged` | — | notifybox の応答から `community_name`/`thumbnail_url` が消えていたら**1回だけ** `console.warn`（鳴る罠）。正常時は無言。名前とアイコンが黙って消える壊れ方はエラーが出ないので、ここでしか気付けない |

- 失敗は `handleError` に記録し、例外は投げず false / undefined を返す方針。
- 番組**詳細を一括取得**する経路（並びと突き合わせる本流）はフロントAPI方式（[followPageSource.js](#servicesfollowpagesourcejs-)）。`fetchProgramInfo` はそこから漏れた「ライブサムネが空の番組」だけを埋める補助であり、旧「全番組×詳細API」ではない。

---

## services/endedPrograms.js ★

**終了した番組をリストから外す判断。ニコ生ページ（`UpdateManager._dropEndedPrograms`）と kick.com（`refreshProgramsInner`）が同じものを使う**（doc/09 項目BF-2・DE）。
2026-09-23 まではニコ生ページにしか無く、kick.com では終わった番組がフォローAPIの手放すまで（実測 40〜240秒）残っていた。

| エクスポート | 説明 |
|-------------|------|
| `EndedProgramFilter` | `new EndedProgramFilter({ fetchStatus })`。`fetchStatus(liveId)` は **lv を外した数字**を受けて `{data, metaStatus}` を返す（throw しない）。ニコ生ページは `fetchProgramInfoWithStatus`、kick.com は SW 経由の `fetchProgramInfoViaSw` を渡す |
| `.apply(programs, notifyList, isKnownEnded?)` | notifybox（`notifyList`）に居ない番組だけ詳細APIに聞き、`ended`／404 と**確認できた**番組を除いて返す。`notifyList` が `false`（失敗・kick.com で権限なし）の周期は**新たに聞かない**（確認済みの番組は外したまま）。1周期の問い合わせは `endCheckMaxPerCycle` 件まで。疑いが**全員404**（3件以上）の周期は1件も消さない。`isKnownEnded` は自動移動で離れた番組（聞かずに外す・鳴る罠の対象外） |
| `.confirmed` | 詳細APIが終了と答えた番組id の Set。notifybox に戻ってきたら印を落として1回だけ警告（鳴る罠） |

---

## services/newPrograms.js ★

**新しく始まった番組を早く出す部品。ニコ生ページ（`UpdateManager` の `_mergeSources` / `_seedNewProgramsToStorage` /
`_fetchLiveThumbIfPendingYoung`。名前だけ残した入口）と kick.com（`refreshProgramsInner` とサムネの周期）が同じものを使う**（doc/09 項目DF）。

| エクスポート | 説明 |
|-------------|------|
| `mergeProgramSources(notifyList, fetched, getStored)` | notifybox とフォローAPIの和集合。優先順位は「フォローAPI ＞ storage の前回値 ＞ notifybox の最小レコード（`mapNotifyboxRowToInfo`・名前とアイコンつき）」。`notifyList` が `false` なら `fetched` をそのまま返し、storage も読まない。**`fetched` に混じった仮のレコード**（`_source:'notifybox'`。フォローAPIだけ落ちた周期に前回の一覧を渡した時）は、storage に本物があればそちらを使う（別のタブの本物を仮で上書きしない・doc/09 項目DJ の6回目） |
| `seedNewProgramsToStorage(programs)` | `_source==='notifybox'` の最小レコードだけ storage に upsert（追撃の前提・次の周期から前回値として拾われる）。**書く直前に storage を読み直し、本物（仮でないレコード）が入っている番組は蒔かない**（和集合から蒔くまでの間に別のタブが書くことがある・doc/09 項目DJ の6回目の見直し） |
| `createLiveThumbChaser(fetchDetail)` | **追撃の受け持ち（両ページ共通・2026-12-04）。**`{ needed(id, stored), chaseOne(id, stored), chaseNew(ids, stored, onPatched) }` を返す。描いた直後の新しいカード（`chaseNew`・取れた id の Set を `onPatched` へ）とサムネのループ（`needed`・`chaseOne`）が同じものを使い、**同じ番組を同時に2回聞かない**（追撃中の印は番組ごと） |
| `chaseLiveThumbIfYoung(id, fetchDetail)` | storage のレコードが「user・非会員・サムネ空・開始から `newProgramFastPollMs`（3分）以内」の時だけ `fetchDetail(id)`（詳細APIの `data`）を呼び、ライブスクショ形の URL なら `patchProgramThumbnail` で書き戻す。書き換えたら true。ニコ生ページは `fetchProgramInfo`、kick.com は SW 経由を渡す |

---

## services/thumbLoop.js ★（サムネ更新の常設ループ・両ページで1つ）

**ニコ生ページ（UpdateManager）と kick.com（kickPage.js の `thumbHost`）が同じループを使う**（2026-12-02・doc/09 項目DJ「サムネのループを1つにまとめた」）。
以前は kick.com が UpdateManager のループを手で写して持っていて、写しの側だけで不具合が出た。

| エクスポート | 説明 |
|-------------|------|
| `initThumbLoopState(host)` | ループの状態（`_thumbDueAt`・`_thumbInFlight`・`_pendingGuards`・タイマーと印）を持ち主に用意する |
| `installThumbLoop(target)` | ループのメソッド（`startThumbnailLoop`・`_thumbTick` など。名前は UpdateManager にあった時のまま）を持ち主へ入れる。**同じ名前が既にあれば入れずに console.error で知らせる**（黙って上書きしない。⚠️ 例外は投げない＝読み込みで投げるとサイドバーが丸ごと出なくなる） |
| `thumbLoopMethods` | メソッドの本体。持ち主は「口」を用意する: `_isSidebarOpen`・`_isBackgroundTab`・`_currentThumbCycleMs`・`_thumbIsAlive`・`_thumbIsManualUpdating`・`_thumbContainer`・`_fetchLiveThumbIfPendingYoung(id)`・`_thumbUpdateOne(id, onSettled, prepared)`。`_fetchLiveThumbIfPendingYoung` の返り値はそのまま `_thumbUpdateOne` の `prepared` へ渡る（kick.com: 追撃しなかった時に読んだ保存データ。1枚につき1回だけ読む） |

- `_resyncThumbSchedule()` … 期限表の更新＋目覚まし。**止めたループは張り直さない**（kick.com が一覧を描いた直後に使う）。`_refreshThumbSchedule()` はこれに「止めたループの張り直し」を足したもの（ニコ生ページで開いた時・描いた直後）。
- `_updateOneThumbnailAndWait(id)` … **追撃（詳細API）も見張り（2周期）の中で待つ**。見張りが切れた・止めた後は更新しない。例外でも見張りをその場で終える。
- 「読み込み直後の一斉配布（1周期先）」は印 `_thumbFirstAssignPending` で持つ。**期限表が空かで決めないこと**（放送中0件でカードを全部消すので途中でも空になり、次の新着を1周期遅らせた・doc/09 項目DJ の5回目のレビュー）。
- カードは器の子から探す（`_thumbCardIn`）。kick.com はサイドバーが body の後ろにあるので、`getElementById` だとページの同じ id の要素を拾う。
- 期限の計算（配る・選ぶ・寝る時間・周期）は `services/thumbSchedule.js`（時刻の計算だけ）。

---

## services/rankingSource.js ★（ニコ生公式のランキング・両ページ共通・2026-12-20）

ランキングのページの HTML に埋め込まれた一覧を読む（API は無い・doc/09 項目DM・[05 §1-2b](./05-external-api.md)）。

| エクスポート | 説明 |
|-------------|------|
| `RANKING_KINDS` | `['user', 'official']`（サイトのタブと同じ。保存値もこの名前。先頭が既定） |
| `parseRankingHtml(html)` | `{ok:true, user:[...], official:[...]}` か `{ok:false, reason:'parse'}`。**形が違う・埋め込みが無いページは失敗**（0件にしない）。1件ずつフォローAPIの形に直して `mapApiProgramToInfo` を通し、`rank`（並びの位置）・`masked`（`'sensitive'`/`'muted'`/`''`）・`_source:'ranking'` を足す。隠す番組はライブサムネの URL を持たせない（定期更新の対象から外す） |
| `mapRankingProgram(item, rank, ctx)` | 1件の変換。⚠️ 公式・チャンネルは supplier（運営会社）ではなく socialGroup を配信者にする |
| `fetchRankingViaPage(fetchImpl?)` | ニコ生ページから取る（同じサイト・cookie つき・キャッシュ無し）。kick.com は kickPage.js の `fetchRankingViaSw`（SW の `nico:ranking` が HTML を返し、ここの `parseRankingHtml` で読む） |

## ui/rankingTab.js ★（ランキングのタブ・両ページ共通・2026-12-20）

`createRankingTab(deps)` がタブの切り替え・取得・描画を受け持つ。ページは口だけを渡す（取り方・開いているか・更新ボタンの表示・
サムネのループへの知らせ・カードの幅・保存）。
見出しのタブを押すと設定を閉じる。取ったら次の定期をそこから数え直す。失敗の知らせの文は `RANKING_ERROR_TEXTS`（前の一覧がある時は `stale`）。

| 返り値のメソッド | 説明 |
|---------|------|
| `attach()` | サイドバーを差し込んだ後に呼ぶ（kick.com は差し込み直すたび）。タブを配線し、状態を DOM に当て、覚えている一覧を描く |
| `setState({main, kind})` | 保存されていた状態を当てる（知らない値は既定のまま）。kick.com は最初の差し込みで**開く前に**呼ぶ |
| `isActive()` / `container()` / `thumbInfos()` | サムネのループ用。`thumbInfos` の id はカードの id（r＋番号） |
| `refresh()` / `manualRefresh()` / `refreshIfStale()` | 取得（重ねない・60秒で見捨てる・止めた後と古い取得の結果は描かない）。`refreshIfStale` はランキングを開いていて1分より古い時だけ |
| `restartTimer()` / `stop()` | 自動更新の間隔で取り直す（OFF は張らない）／後始末 |

- `rankingCardIdOf(info)` = `'r' + 番組番号`。`decorateRankingCard` が順位・来場者数とコメント数・隠した理由を付ける（何度呼んでも同じ形。「フォロー中」の印は付けない）。
- `updateThumbnailsFromStorage` に `container`（描く器）を足した。ランキングは `container: ランキングの器`。動くサムネへの給餌はどちらの器でもする。
- 出し分けの印（`data-main-tab`）は `#sidebar_container` に付ける（タブは見出し・器は本文）。
- `render/animatedThumbnail.js` はホバーのリスナーと消えたカードのコマの片付けを両方の器（`CONTAINER_IDS`）で行う。

## services/watchHistory.js ★（よく見る順の視聴履歴・両ページと一覧の画面で共通）

保存は `chrome.storage.local` の `watchCounts`（配信者キー → `{ points, lastAt }`）と `watchOwners`（配信者キー → `{ name, icon }`・2026-12-20 から）。
🔴 **書き換えは必ずここの関数で**（直前に読み直し、その1件だけ書く・同じタブの中は1つずつ＝他のタブが足した点を消さない）。

| エクスポート | 説明 |
|---------|------|
| `ownerKeyOf(info)` | programInfo から配信者キー（`nico:<id>` / `kick:<slug>`）。記録側とカード側で同じ文字列にする唯一の場所 |
| `loadWatchHistory()` / `startWatchHistorySync(onChanged)` | 読み込み（描画より前）／別のタブ・一覧の画面の変化を反映して並べ直す（名前だけの変化では並べ直さない） |
| `getWatchPoints(key)` | 点数（同期・並べ替え用） |
| `recordWatch(key, amount)` / `startDwellPoints` ほか | 見た分を足す（開いた時1点・見続けると6分ごと） |
| `setWatchPoints(key, points)` / `addWatchPoints(key, delta)` / `removeWatchEntry(key)` | 一覧の画面から直す・消す。**最後に見た日時は変えない**（直した時刻は `editedAt`＝上限超えで落とす順にだけ使う）。0 以下は消す（名前も）。`addWatchPoints` は引く時に1点で止める（消さない）。変わらない値は書かない。上限 `WATCH_POINTS_EDIT_MAX`（99999）。履歴に無い配信者は作らない |
| `clearWatchHistory()` | 全部消す（名前も）。2つのキーを1回で消し、書き込みの列に並べ、消せたかを返す。並べ替え直しは onChanged の道に任せる |
| `noteOwner(key, { name, icon })` / `flushOwners()` | 名前とアイコンを覚える（履歴にある配信者だけ・変わった時だけ・1秒待ってまとめて・空の値では上書きしない・アイコンは https だけ）。呼ぶのは `applyRankAttributes` とニコ生の視聴ページ |
| `readWatchHistoryEntries()` / `watchHistoryEntriesFrom()` / `ownerPageUrlOf(key)` | 一覧の画面用（今の保存の姿・配信者のページ・問い合わせた時刻 `lookedUpAt`） |
| `saveOwners(list)` | 一覧の画面がニコ生に問い合わせた名前とアイコンを書く（取れなかった配信者は `lookedUpAt` だけ）。履歴に居る配信者だけ・空の値では上書きしない |
| `currentOwnerOnNicoPage()` / `currentOwnerKeyOnNicoPage()` / `currentOwnerKeyOnKickPage()` | 今見ている配信者（ニコ生は名前とアイコンも。素人は `supplier.name`・`supplier.icons`、チャンネルは `socialGroup.name`・`socialGroup.thumbnailImageUrl`） |

## services/ownerLookup.js（配信者の名前とアイコンの問い合わせ・2026-12-20）

一覧の画面を開いた時に、名前かアイコンが無いニコ生の配信者の分を「配信者の過去の配信」の API（`userBroadcastHistoryAPI`）に問い合わせる（doc/09 項目DN）。
許可は要らない（拡張のページから通る）。ログインの情報は送らない（`credentials: 'omit'`）。

| エクスポート | 説明 |
|---------|------|
| `lookupTargetOf(key)` | `nico:<数字>` → 素人／`nico:ch<数字>` → チャンネル。それ以外（Kick など）は null（問い合わせない） |
| `readOwnerFromBroadcastHistory(json, target)` | 素人は `programProvider`、チャンネルは `socialGroup` から名前とアイコン（`kind: 'ok'`）。配信が無い＝`none`。meta.status・項目名・ID 不一致・名前もアイコンも無い＝`shape`（形の変化。印を付けない） |
| `lookupOwner(key, fetchImpl?, timeoutMs?)` | 1人ぶん問い合わせる（10秒で時間切れ）。`{ok, name, icon}` か `{ok:false, reason}`（`none`・`shape`・`http`・`network`・`unsupported`） |

## ui/historyPage.js（視聴履歴の一覧の画面・2026-12-20）

`createHistoryPage(deps)` が history.html の中身を描く。入口は `src/historyPageMain.js`（3本目のバンドル `dist/history.js`）。
読み書きは deps（watchHistory.js の関数）で受け取り、chrome.storage を直接書かない。変化は `deps.subscribe`（storage.onChanged）から戻ってくる。
点数が変わっても並べ替えない・並びが同じなら行を差し替えない・入力中の欄は上書きしない（doc/09 項目DN）。
まとめ（数・合計・いちばん見ている配信者）・順位（点数で決まる）・アイコン（無い時は頭文字・`fillAvatar`）・点数の棒・「◯前」（`formatRelative`・`relativeTickMs` で進める）・
サービスの絞り込み（`HISTORY_SERVICES`）。開いた時に名前とアイコンを問い合わせる（`fillMissingOwners`・1人ずつ・直前にまだ一覧に居るかを確かめる・問い合わせられない状態が3回続いたら止める・`#fill_status` に進み具合）。
点数の欄は普通の文字の欄（数字専用にしない）で、打った時だけ確定する。入力中は行を差し替えない（並べ直しは欄を離れた後）。

## services/followPageSource.js ★

番組**詳細を一括取得**するデータソース。旧「1番組=詳細API×N＋レート制限キュー」を、フォロー中ページが
「もっと見る」で叩く**公開フロントJSON API**への直接呼び出しに置換したもの（＝旧SSR HTMLスクレイプ／DOMParserも置換済み）。

フォロー中の放送中番組ページが使う公開フロントAPI（`followApiUrl`）を直接呼ぶ:
`GET https://live.nicovideo.jp/front/api/pages/follow/v1/programs?status=onair&offset=<0始まりページ番号>&limit=100`
を `credentials:'include'`（Cookie）で取得。応答は `{ data: { programs: [...], total: N } }`。各 program は
`{ id:"lv...", title, listingThumbnail, flippedListingThumbnail?, watchPageUrl, providerType:"community"|"channel"|"official",
liveCycle, beginAt(ミリ秒エポック), endAt, isFollowerOnly, isPayProgram, programProvider:{id,name,icon,iconSmall},
socialGroup?:{id,name,thumbnailUrl}, statistics:{watchCount,commentCount}, timeshift }`。watchページと同一オリジンなので content script から取得できる。
`socialGroup` は **channel のみ**（チャンネルID・チャンネル名・チャンネルアイコン）。`programProvider` は channel だと id とアイコンが空なので、`contentOwner` はこの2つを合成して作る。
⚠️ リストは notifybox と**和集合**にする。並び順は notifybox 由来ではなく、ここが返す `beginAt` の降順で決める。

| エクスポート | 説明 |
|-------------|------|
| `fetchFollowedProgramsViaPage()` ★ | 放送中フォロー番組の詳細を**ページングして全件**取得し、内部 programInfo 形の**配列**で返す。`fetchOnePage(offset)` を offset=0,1,2… と回し、`id` で重複排除しつつ `total` に達するまで蓄積（安全上限 `MAX_PAGES`）。集めた各番組を `mapApiProgramToInfo` で変換 → 穴のある番組を `fillMissingDetails` で補完 → 返す。失敗（未ログイン/仕様変更/通信エラー、`res.ok` 偽含む）時は `null`。`UpdateManager._refreshDetailsViaScrape` が結果を `upsertProgramInfos` で storage へ一括投入する |
| `mapApiProgramToInfo(p)` | フロントAPIの1番組を、詳細API相当の内部 programInfo 形（`id="lv..."`, `title`, `providerType`, `contentOwner`, `viewers`(watchCount), `comments`(commentCount), `isMemberOnly`(isFollowerOnly), `onAirTime.beginAt`(beginAt(ms)→ISO), サムネURL群, `status`, `watchPageUrl`, `_source:'followApi'`）へ変換。`makeProgramElement`/`resolveLiveThumbnailBaseUrl`/`calculateActivePoint` がそのまま読めるshape。`p.id` が無ければ `null` |
| `fetchOnePage(offset)`（内部） | 1ページ取得。`?status=onair&offset=<0始まりページ番号>&limit=PAGE_LIMIT` を `credentials:'include'` で fetch し、`{ programs, total }` を返す。`res.ok` が偽なら throw（→ `fetchFollowedProgramsViaPage` の catch で `null`） |
| `fillMissingDetails(programs)`（内部） | **選択的フォールバック**。①`thumbnailUrl` が空の **user** 番組（放送直後で未生成／flipped が包まれた形）→ライブサムネを補完 ②配信者名が空のまま（想定外の応答）→`contentOwner` を補完。`fetchProgramInfo`（詳細API）を叩いて**破壊的に補完**。空の少数だけ・上限 `MAX_DETAIL_FALLBACK` 件まで。全番組には叩かない（＝旧「全番組×詳細API」の重さを避けたまま穴だけ埋める）。個別失敗は空のまま（次サイクル再挑戦）。⚠️ channel のアイコンはここではなく `socialGroup.thumbnailUrl` から拾う（この条件は名前が埋まっていると発火しない） |
| `isLiveScreenshotUrl(u)`（内部） | ライブスクショURLかどうか（配信者設定の**固定画像**と区別）。`/screenshot/` を含む or `dlive.nicovideo.jp` 形なら true。`mapApiProgramToInfo`（listingThumbnail / flippedListingThumbnail の採否）と `fillMissingDetails`（補完候補の採否）で使う |
| （内部）`warnIfFlippedThumbMissing` | 固定画像の番組が居るのに `flippedListingThumbnail` から1件も回収できなかった時だけ**1回だけ** `console.warn`（鳴る罠）。回収できていれば無言。フィールドが消えても**詳細APIでの補完が静かに復活するだけで画面は何も変わらない**ので、ここでしか気付けない |
| `followApiUrl` | `https://live.nicovideo.jp/front/api/pages/follow/v1/programs` |
| （グローバル）`window.__testFollowScrape()` | 実ページのConsoleから取得結果を件数＋表(`console.table`)で確認するデバッグ用（`debugTestFollowScrape`。現在はAPI経路を叩く） |

- **定数（モジュール内）**：`PAGE_LIMIT=100`（1リクエストあたり件数。notifybox の rows=100 に対応）、`MAX_PAGES=5`（ページング安全上限＝最大500件）、`MAX_DETAIL_FALLBACK=30`（1サイクルで詳細APIを呼ぶ上限）。
- **ページング実装済み**：`offset` は「0始まりのページ番号」（ページNは items[N×limit .. N×limit+limit)）。通常は1リクエストで済む（limit=100 が放送中フォロー100件未満をカバー）。同時放送中のフォローが**100件を超えても**offsetを進めて全件の詳細を取得する。
- サムネ枠は**2つ**（`listingThumbnail` と `flippedListingThumbnail`）。ライブスクショ形のときだけ、この順で採用する（`isLiveScreenshotUrl` フィルタ）。**固定画像運用の番組はライブスクショが flipped 側に入っている**ので、ここで拾えば詳細APIの補完がほぼ不要になる（2026-07-31 実測: user 67件中22件が固定画像運用、22件すべてが flipped を持つ）。どちらも通らない番組だけ上記 `fillMissingDetails` へ回す。⚠️ 包まれた形（listing-thumbnail プロキシ経由）を拾おうとして判定を緩めないこと（→ [09 項目AA/AW](./09-gotchas-and-techdebt.md)）。
- 失敗時は `handleError` に記録して `null` を返すのみ。**本流の一括取得に失敗した周は詳細が古い/欠けるだけ**（意図的。全体フォールバックは無い）。

---

## services/status.js

watch ページ上の「**番組終了ガイド**」を検知して自動移動をトリガする。

| 関数 | 説明 |
|------|------|
| `detectProgramEndGuide()`（内部） | `[class*="program-end-guide"]` を探し、その中に **`announcement` ＋ `next-action-area` が揃う**（視聴者が見る通常の形）か、**満足度アンケートパネル**（配信者本人にだけ出る形）があれば true。ハッシュ付きクラス名に部分一致、テキストは見ない。🔴 **`broadcast-request-send-button` を条件に戻さないこと**（チャンネル/公式番組や、放送リクエストを無効にしている配信者では出ないため、自動移動が番組によって毎回不発になる。→ [09 項目AU](./09-gotchas-and-techdebt.md)） |
| `observeProgramEnd(onEnded)` ★ export | `document.body` を `MutationObserver`（childList/subtree/attributes[class]）で監視し、終了ガイド表示中に `onEnded()`。即時チェックも実施。✅ **スロットル(2026-07-11)**：`onEnded`→`updateSidebar` の `replaceChildren` が変異を撒き「変異→onEnded→更新→変異」の自己駆動ループ（getLivePrograms 暴走）になるのを防ぐため、ガイド表示中は最小 `PROGRAM_END_RECHECK_MIN_INTERVAL_MS`(20秒) 間隔でのみ再発火し、ガイド消滅で再武装（次番組ジャンプの初回1発は保証）。返り値は**停止関数**（`AppState.autoNext.liveStatusStopper` に保持される） |

⚠️ ニコ生のDOM/クラス名変更に弱い（部分一致で緩和はしている）。

---

## services/storage.js ★

設定と番組キャッシュの永続化。**設定=`chrome.storage.local`**、**番組=ページの`localStorage`**の2系統。

| 関数 | ストレージ | 説明 |
|------|-----------|------|
| `getOptions(defaultOptions={})` | chrome.storage.local | 全取得→ `{...defaults, ...stored}` マージ→**マージ結果を書き戻し**て返す（欠損キー補完）。失敗時は defaults を返す |
| `saveOptions(options)` | chrome.storage.local | 保存（Promise） |
| `setIsOpenSidebar(bool)` | chrome.storage.local | `isOpenSidebar` のみ保存 |
| `setSidebarWidth(width)` | chrome.storage.local | `sidebarWidth` のみ保存 |
| `setSidebarTheme(theme)` ✅新規 | chrome.storage.local | `sidebarTheme`（`'dark'`/`'light'`）のみ保存 |
| `getProgramInfos()` | localStorage | `programInfos` を JSON parse（失敗時 `[]`） |
| `setProgramInfos(list)`（内部専用・未export） | localStorage | JSON保存。**QuotaExceeded 時は後半半分に減らして再試行**。`upsertProgramInfo` から内部利用 |
| `upsertProgramInfo(info)` ★ | localStorage | `id` 一致で置換、無ければ push。`maxSaveProgramInfos`(200) 超過は先頭から shift。**保存時に `_fetchedAt`(取得時刻) を付与**（引数は汚さず浅いコピーを保存） |
| `upsertProgramInfos(list)` ★ | localStorage | **一括版**。スクレイプは毎サイクル全番組を書き戻すため、`upsertProgramInfo` を件数分呼ぶ O(N²) を1回の read/merge/write に畳む。`Map(id→info)` で既存idは delete→再setして**更新レコードを末尾（=最新）へ移動**（上限トリムの先頭shiftが今回更新されなかった古い＝放送終了済みレコードから落ちるように）。各レコードに `_fetchedAt` 付与。`UpdateManager._refreshDetailsViaScrape` から使用 |
| `patchProgramThumbnail(id, fields)` ★ | localStorage | 1番組の**ライブサムネ関連フィールドだけ**を、最新レコードに再read→マージして書き込む。A1追撃（`_fetchLiveThumbIfPendingYoung`）の書き戻し用。フルレコード置換だと詳細API await を跨いだ古いスナップショットで最新の視聴者数等を巻き戻す(lost update)ため、サムネ欄だけ上書きする。対象id無しなら `false` |

> ⚠️ 設定は `chrome.storage.local` に入るが、`main.js` の `chrome.storage.onChanged` リスナーは
> `changes.xxx` を直接見ており、`local` / `sync` の area 判定はしていない（このプロジェクトでは local しか使わないので実害なし）。

---

## managers/UpdateManager.js ★★（更新の司令塔）

2系統タイマー（`thumbnail`/`sidebar`）の起動/停止と、実際の描画更新を担う中核クラス。

コンストラクタ: `(appState, loadingManager, options, elems, loadingImageURL)`。

**データ取得の役割分担**:
- リスト: notifybox（`fetchLivePrograms`）とフォローAPIの**和集合**（`_mergeSources`）。notifybox は新着検知が速く、フォローAPIは詳細・並び順・100件超を担う
- 並び順: `_orderByBeginAtDesc` が **`beginAt` 降順**で決める（`data-api-index` はその位置）
- 詳細（視聴者数/コメント/ライブサムネURL/配信者/会員限定/開始時刻）: フォロー中ページのフロントJSON API **1回**（`_refreshDetailsViaScrape`）で全番組ぶんを storage へ一括 upsert
- サムネ画像の再取得: **常設ループ1本**（`startThumbnailLoop`→`_thumbTick`）＋番組ごとの期限表（`_thumbDueAt`）が、各カードの `<img>` を保存済みURL＋キャッシュバスターで更新。
  **ループの実体は `services/thumbLoop.js`**（kick.com と共通）。UpdateManager は持ち主として「口」（`_thumbIsAlive`・`_thumbIsManualUpdating`・`_thumbContainer`・`_thumbUpdateOne` など）を持ち、`installThumbLoop(UpdateManager.prototype)` でメソッドを入れる。下の表のメソッドは名前が UpdateManager の上に残っている

詳細はリストと**同時**（`updateSidebar` 内で `Promise.all` 並列）に storage へ載るため、カード生成時点で人気度（active-point）が確定している。よって旧「詳細が揃うまで新着順で待つ」整列確定機構（settling 等）は**不要**になり撤去された。

| メソッド | 説明 |
|---------|------|
| `startThumbnailLoop()` | サムネ更新の**常設ループ**を開始（setup から1回だけ）。以後**作り直さない**ので孤児化・二重化が構造上起こらない。冪等（`_thumbLoopRunning` で判定。`_thumbLoopTimer` は tick 実行中 null になるため使わない） |
| `destroyThumbnailLoop()` | 常設ループを止める（`cleanup` ＝ページ離脱時のみ）。**「閉じたら止める」には使わない**（閉じている間は `_thumbTick` が素通りする）。`_refreshThumbSchedule` から再武装できる |
| `_syncThumbDueAt()`（内部） | 現在のカードと期限表 `_thumbDueAt` を突き合わせ、新規カードに初回期限を配り、消えたカードの期限を捨てる。初回は**均等配置しない**（2026-08-01 の利用者判断）。読み込み直後・手動更新中は「今＋周期」、途中で増えたカードは「今すぐ」。⚠️ **この関数はタイマーを張らない**（tick から呼ばれるので張ると二重実行になる） |
| `_refreshThumbSchedule()`（内部） | `_syncThumbDueAt()` ＋ 目覚ましの張り直し。ループの**外**からの呼び出し用（`updateSidebar` 末尾・サイドバーを開いた時） |
| `_thumbTick()`（内部） | ループ1回ぶん。`isOpen` → **背景タブ** → 期限の来た最古の1件、の順で判定。空＆若い番組なら詳細API追撃（`_fetchLiveThumbIfPendingYoung`）→ `<img>` を1件更新して読み込み完了を待つ（`_updateOneThumbnailAndWait`）→ **完了してから** `now + 20秒` へ期限を置き直す＝周期20秒＋作業時間で自然ドリフト。`finally` で必ず次を張る。⚠️ 素通りした周は基準間隔ぶん待つこと（期限が過去のままだと0ms再帰で**2秒間に180回**回る。項目AE） |
| `_updateOneThumbnailAndWait(id)`（内部） | その番組の `<img>` を1件更新し、画像の読み込み（全プリロード）が settle するまで待つ Promise。`updateThumbnailsFromStorage` の `onSettled` で検知。画像がハングしても基準間隔の2倍で安全にタイムアウトして前進 |
| `_fetchLiveThumbIfPendingYoung(id)`（内部）★A1統合 | 中身は `this._thumbChaser.chaseOne`（`createLiveThumbChaser`・kick.com と共通。描いた直後の追撃が走っている番組は重ねない）。「user・非会員・ライブサムネ空」かつ `onAirTime.beginAt` が `newProgramFastPollMs`(3分)以内の若い番組だけ、詳細API `fetchProgramInfo` で1回追撃し、取れたら `patchProgramThumbnail` でサムネ欄だけをマージ更新（await 跨ぎの lost update 回避）。3分超の空番組は追撃せずスクレイプ `fillMissingDetails` に委譲。旧「別建てA1バッチ `_retryPendingLiveThumbnails`／8回打ち切り／10件/回上限」は撤去済み |
| `startSidebarLoop()` | 常設ループを開始（`main.js` の setup から1回だけ）。以後**作り直さない**ので孤児化・二重化が構造上起こらない。冪等（`_sidebarLoopRunning` で判定。`_sidebarLoopTimer` は tick 実行中 null になるため使わない） |
| `destroySidebarLoop()` | 常設ループを止める（`cleanup` ＝ページ離脱時のみ）。**「閉じたら止める」には使わない**。完全な片道にはせず `resetSidebarSchedule` から再武装できる（bfcache 復帰・遷移キャンセルでページが生き残る場合があるため） |
| `resetSidebarSchedule()` | 次回取得の期限を「今から1周期後」に置き直すだけ（旧 `restartSidebarUpdate` 相当）。ループは作らない。呼ばれるのは**サイドバーを開いた時／手動更新の完了後／更新間隔の変更時**の3箇所で、いずれも `isOpen` ガード付き |
| `_sidebarTick()` | ループ1回ぶん。毎回 `isOpen` → 期限（`_sidebarNextDueAt`） → `isLoading()` の順で判定して素通りする。**裏タブ判定は無い**（655df9c の意図的決定。`document.hidden` を見るのはサムネ側だけ）。取得したら**自分が始めたセッションだけ**を `finishSessionWithMinDuration(1000, sessionId)` で閉じる。`finally` で必ず次を張るのでループが死ぬ経路は destroy だけ。周期は「この回が終わった時点＋1周期」＝旧の自己再帰と同じく **interval＋作業時間**。**サムネの全件同時更新は呼ばない**（一斉感を無くすため。反映は各番組の自己連鎖サイクル任せ。新規/削除カードは `updateSidebar` 末尾の `_refreshThumbSchedule` が拾う） |
| `performManualUpdate()` ★ | 手動更新（サイドバーを開いた時＝読み込み時に開く場合を含む・更新ボタンで**共通**。⚠️ タブ復帰では呼ばれない）。`updateSidebar()`→`updateThumbnail(true)`→最低1秒ローディング→（開いていれば）`resetSidebarSchedule()`。詳細は毎回スクレイプで全件更新されるためTTLや「軽量/しっかり」の区別は無い。**多重防止**：冒頭 `isPerformingManualUpdate` in-flight ガードで、開閉と更新ボタンが重なった時の二重取得を直列化。拡張が無効化された後は何もしない。リストの取得は `_manualListWaitMs`（60秒・kick.com と同じ）で見捨てて先へ進む |
| `updateSidebar()` | リスト＋詳細を取得して描画。**開始したローディングセッションIDを返す**（呼び出し元が自分のぶんだけ閉じられるように）。既に別のセッションが動いている時は**新しく立てず相乗りし `null` を返す** — `startSession` は前セッションを finish せず上書きするため、素直に立てると持ち主からロックを奪い、それを閉じると持ち主がまだ走っているのに `isLoading()` が false へ落ちる |
| `_refreshDetailsViaScrape()` | `fetchFollowedProgramsViaPage()`（メソッド名は据え置き。実体はスクレイプではなくJSON API）→ 成功時のみ `upsertProgramInfos` で storage へ全件書き戻し。失敗時は何もしない＝その周は詳細が古いまま（**フォールバック無し**） |
| `updateSidebar()` ★★ | ①セッション開始（動いていれば相乗り）②**描画世代を採番**（`++_renderGen`）③`Promise.all([fetchLivePrograms(100), _refreshDetailsViaScrape()])` ④**世代チェック** — 後発の取得が既に描画済みなら**ここで降りる**（項目AP）⑤`_mergeSources` で和集合 → `_orderByBeginAtDesc` で `beginAt` 降順 ⑥既存カードは**その場更新**（`applyProgramInfoToCard`＝タイトル/リンク/配信者名/アイコン/`data-src`＋`active-point`/`data-api-index`）、新規は `makeProgramElement` ⑦**構造が変わった時だけ**（追加・削除・`_sortOrderChanged`）`flipReorder` のコールバック内でフラグメントを組んで `replaceChildren` →ソート ⑧カラム幅→番組数→`_refreshThumbSchedule()`。番組ごとに try/catch で1件失敗しても全体は描画。**両方**失敗時は前回を据え置く（既存DOM維持）。和集合が空（取得成功・放送中0件）ならカードを全部外す（項目DJ-9）。⑨（2026-12-04）描画の後、新しいニコ生のカードを `this._thumbChaser.chaseNew` に渡し、若くてサムネが空の番組をその場で追撃する（取れた絵は `_drawChasedThumbs` が裏タブでも描く） |
| `updateThumbnail(force, onComplete, onlyIds, onSettled)` | 挿入中(`isInserting`)なら**1回だけ警告を出して**即完了扱い（🔴 現状**到達不能**。差し替え区間は同期なので観測できない。到達したら描画が非同期化された印＝項目AL）→ `getProgramInfos()`→ `updateThumbnailsFromStorage` に委譲。`onlyIds` 指定時はその番組だけ更新（常設ループの1件更新）、未指定なら全件（読み込み時の一斉更新）。`onSettled` は画像の読み込み完了(settle)で発火し、各番組サイクルが「作業完了後に次の20秒を張る」ために使う |
| `sortProgramsInContainer(container)` | `sortPrograms(container, options.programsSort)`（詳細が揃っているので設定どおりのソートを最初から適用） |
| `_sortOrderChanged(container)`（内部） | 今のDOM順が、あるべき順と食い違うか（＝並べ替えが要るか）を**DOMを触らずに**判定。比較器は `utils/programOrder.js` の `orderComparator` を使う。🔴 **ここに比較器を書き直さないこと**（実際の並べ替えと食い違うと、全カードが毎周期スライドするか、必要な並べ替えが永久にスキップされる） |
| `_mergeSources(notifyList, fetched)`（内部） | 2つの取得元の**和集合**。フォローAPIの結果を優先し、notifybox にしか無い番組は storage のキャッシュ、無ければ最小限の仮データでカード化する |
| `_orderByBeginAtDesc(programs)`（内部） | `beginAt` 降順（同時刻は lv番号降順）。この位置が `data-api-index` になる |
| `updateProgramCount(count)` | `#program_count` の数字更新 |
| `_currentUpdateIntervalMs()`（内部） | `Number(options.updateProgramsInterval) * 1000`。リスト＋詳細サイクルの周期 |

> ⚠️ サイクル間隔（`_currentThumbCycleMs`）は `options.updateThumbnailInterval` を参照するが、
> このキーはデフォルトオプションにもUIにも存在しない（常に定数 `updateThumbnailInterval`=20秒が使われる）。

---

## managers/LoadingManager.js

「更新セッション」単位でローディング表示(更新ボタンのスピナー)を制御。

コンストラクタ: `(appState, loadingSessionTimeoutMs)`。

| メソッド | 説明 |
|---------|------|
| `startSession()` | `appState.startUpdateSession()` でID発行→`updateLoadingState()`→`loadingSessionTimeoutMs`(60秒)後に強制 `finishSession()` するタイムアウト設定 |
| `finishSession()` | セッション終了。10秒超は警告。タイムアウトタイマー解除→`appState.finishUpdateSession`→`updateLoadingState()` |
| `finishSessionWithMinDuration(minDuration=1000)` | 経過が `minDuration` 未満なら差分だけ待ってから `finishSession()`（スピナーが一瞬で消えないように） |
| `updateLoadingState()` | `#reload_programs` に `.loading` を付/外し（`pointer-events` も制御）。`isLoading()` = `appState.isLoading()` |
| `getCurrentSessionId()` / `isLoading()` | 現行セッション取得 / ローディング判定 |

---

## managers/AutoNextManager.js ★

番組終了時の自動移動（モーダル→10秒カウントダウン→次番組へ遷移）。

コンストラクタ: `(appState)`。

| メソッド | 説明 |
|---------|------|
| `ensureModal()` | `#auto_next_modal` を（無ければ）`createElement` で生成。backdrop/dialog/title/message(`#auto_next_count`)/preview(`#auto_next_provider`,`#auto_next_thumb`,`#auto_next_title`)/actions(`#auto_next_cancel`) 構造 |
| `showModal(seconds, preview, onCancel)` | カウント初期値・プレビュー(thumb/title/provider)設定→`.show`付与→キャンセルボタンに `{once:true}` でハンドラ（`autoNext.canceled=true`＋onCancel） |
| `hideModal()` | `.show` 除去 |
| `scheduleNavigation(nextHref, preview)` ★ | 既存カウントダウン停止→`remaining=10`→`showModal`→`setInterval(1s)`で減算表示。canceled で中断、0で `location.assign(nextHref)`。タイマーは `timers.autoNext` |
| `startWatcher(updateSidebarFn=null)` ★ | `observeProgramEnd` で終了監視開始。終了時: 多重進入抑止(`scheduled`/`selectingNext`)→**サイドバー更新**→`#liveProgramContainer` のリンクから**現在番組と異なる先頭番組**を選び、プレビュー抽出して `scheduleNavigation`。stopper を `appState.autoNext.liveStatusStopper` に保持 |
| `stopWatcher()` | 監視停止・カウントダウン停止・モーダル閉じ・フラグリセット |

> ✅ **修正済み(2026-07-11)**: `startWatcher(updateSidebarFn)` は `main.js` から注入された更新関数のみを使う。
> `main.js` の `startLiveStatusWatcher()` が `autoNextManager.startWatcher(updateSidebar)` と関数を渡すため、
> 終了検知時に最新リストを取得してから次番組を選定する。（旧: `typeof updateSidebar` のグローバル参照がIIFEで未解決だった）→ [09-gotchas A](./09-gotchas-and-techdebt.md)

---

## render/sidebar.js ★★（DOM生成・サムネ更新）

番組カードのDOM生成と、ライブサムネの賢い更新ロジック。

| エクスポート | 説明 |
|-------------|------|
| `makeProgramElement(data, loadingImageURL)` ★ | 番組データ→カードDOM（`createElement`ベース、XSS配慮）。`div.program_container#{数字ID}` に `provider`(icon/provider_name) + `program_thumbnail`(img: `src`=ライブサムネ, `data-src`=静的サムネ, **error時フォールバック配線済み**) + `program_title`。`providerType` で user/channel を出し分け（user=`liveScreenshotThumbnailUrls.middle?cache=`, channel=`large1280x720ThumbnailUrl`）。**サムネが無い間の繋ぎは配信者アイコン**（→ 無ければ `loading.gif`）で、その時は `dataset.thumbLive='0'` を立てる |
| `calculateActivePoint(data)` | 人気順の第1キー（DOM属性 `active-point`）を返す。実体は **`estimateConcurrentViewers`＝推定同時視聴者数**（`utils/momentum.js`。材料の来場者履歴を書くのは `storage.upsertProgramInfos`）。⚠️ **名前が実体と合っていない**（2026-08-04 に「勢い」から人数へ変わった）。CSS・検査・保存済みDOMが読む名前なので据え置き。⚠️ 旧式 `(viewers+1 + comments+1) / 経過分` に戻さないこと（doc/09 項目AY）。🔴 `Date.now()` をここで渡す＝**取得が無くても描画のたびに値が変わる**（古い到着ほど軽くなるため） |
| `_dropEndedByNotifybox(programs, notifyList)` (UpdateManager) | **notifybox から消えた番組を終了とみなして外す**（項目BF）。🔴 不在を根拠にするのは「取得成功」「応答が要求件数未満」「その番組が以前 notifybox に載っていた」の3条件が揃った時だけ。1つでも外すと**生きている番組が黙って消える** |
| `applyRankAttributes(el, data)` | 並べ替えが読む属性を**まとめて**書く**唯一の書き手**（人気順の `active-point` と同点用の `data-begin-at`、よく見る順の `data-watch-count`。タブ分離が読む `data-service`）。⚠️ **読み手のない属性を足さないこと** — 覗き窓の `data-total`・`data-comment-weight`・`data-comment-ratio` は誰も読まないまま毎周期書かれ続けていた（2026-08-13 に撤去・項目CM-2）。🔴 **個別に書かないこと** — 以前は生成時とその場更新の2箇所で個別に書き、「片方だけ書くと同点時の並びが古い値で決まる」を⚠️コメントで守っていた（doc/09 項目BE） |
| （内部）`handleThumbnailError` | サムネ読み込み失敗時のフォールバック（`data-src`→loading.gif）。✅ 2026-07-11に `makeProgramElement` で各imgへ直接配線（旧 `attachThumbnailErrorHandlers` は未使用のため削除） |
| `updateThumbnailsFromStorage(programInfos, {force,onComplete,onlyIds,onSettled})` ★★ | ⚠️ ライブサムネを持たない番組（チャンネル等）では `syncStaticThumb` が**唯一の表示経路**（`applyProgramInfoToCard` は `img.src` を触らないため）。「loading.gif の時だけ戻す」にすると絵が永久に出なくなる（項目AZ）。 localStorageの番組情報を元に各サムネを更新。既定は**コンテナ内の全 `.program_thumbnail_img`**（✅ 可視限定は撤去）。`onlyIds` 指定時はその id 集合の番組だけ更新（番組ごと自己連鎖サイクルで使う）。`computeNext` でURL決定（memberOnlyはスキップ）。**TTL**(`thumbnailTtlMs`)内かつ同キーは skip（**作る時にキャッシュよけ付きで読んだカード**＝`makeProgramElement` が付ける `dataset.freshAt` も、同キーなら **force でも** TTL の間は skip。Kick のカードには付けない）、失敗は**指数バックオフ**(`nextTryAt`)。`new Image()` でプリロード成功時のみ差し替え（フリッカ防止）。50件チャンク＋`requestAnimationFrame`。**`onSettled`** は全プリロードが settle したら1回だけ発火し、`_updateOneThumbnailAndWait` がこれを待って次サイクルを張る（＝作業時間ぶん自然にドリフトする） |
| `sortProgramsByActivePoint(container)` | `active-point` 降順に並べ替え（人気順の実体）。比較器は `utils/programOrder.js` の `compareByActivePoint` |
| `resolveLiveThumbnailBaseUrl(info)` | ライブサムネのベースURLを provider 別に選ぶ純関数（user=`liveScreenshotThumbnailUrls.middle` / channel=`large1280x720ThumbnailUrl`） |
| `deriveCardFields(data)` | 番組データ→カードに書く値一式（id/リンク/配信者名/サムネURL/アイコン/タイトル）を導出する純関数。`makeProgramElement` と `applyProgramInfoToCard` の**共通の土台**。`data.id` は `lv` 有無どちらでも受ける（カードDOM id は数値・視聴URLは `lv` 付き、という規約の唯一の生成点） |
| `applyProgramInfoToCard(card, data)` ★ | **既存カードを作り直さずにその場で更新**（タイトル/リンク先/配信者名/アイコン/`data-src`）。⚠️ `img.src` は**触らない**（サムネ更新ループの担当。触ると動くサムネの状態が壊れる）。項目AK の修正本体 |
| `setAnimThumbnailFeed(feed)` | 動くサムネ(②)への給餌フックを注入。①が `crossOrigin` で読んだ画像を②へ渡し、**②が返したコマをそのまま静止サムネにも表示する**（同じ1枚を共有＝「静止サムネ＝最新コマ」が構造的に成立。項目AV） |
| （内部）`safeRuntimeUrl(path)` | 拡張が無効化された後でも投げない `chrome.runtime.getURL`。🔴 **この当て木を外さないこと。** 実測で `Uncaught Error: Extension context invalidated` を出していたのは `handleThumbnailError`（imgのerrorリスナ）と `syncStaticThumb`（rAF内＝uncaughtになる）の2箇所だけで、どちらもここを通る。無効化の検知と全ループ停止は `checkExtensionAlive` の仕事で、これは検知が走るまでの隙間（最大1周期）を埋めるもの（doc/09 項目BK） |
| （内部）`showThumbnail(img, url, frame)` | 静止サムネの表示を確定。②のコマがあればそれを出して `dataset.thumbSeq` を記録、無ければ取得URLを出して記録を消す。blob URL の所有者はこちらで、**1世代遅れで** revoke する（表示中のものを消さないため） |
| （内部）`crossfadeThumbnail(img, next)` | 差し替えをふわっと見せる。**古い絵を `.thumb_fade_layer` に載せて不透明で覆ってから** `img.src=next`、新しい絵が `decode()` できたら Web Animations で覆いを 1→0 へ（`thumbnailCrossfadeMs`=500ms、0でフェード無し）。🔴 覆いと差し替えは同期で続ける（間に await/setTimeout を挟まない。順序自体はどちらでもよい）／🔴 逆向き（新しい絵を上でフェードイン→baseへ確定）にしない＝確定が走らないと古い絵が残る／🔴 フェード開始は `decode()` を待つ（待たないと途中で絵がボンと入れ替わる）。非表示タブで `decode()` が返らない事故に備えタイマーで必ず蹴り出し、フェード後は `src` を手放す。進行中フェードは `thumbFades`(WeakMap) で持ち、連続差し替え時に前のアニメを `cancel()` してから覆い直す（アニメは `style.opacity` より強いので消さないと覆えない） |
| `releaseThumbnailBlobs(card)` | リストから外れるカードが抱えている blob URL を解放（`updateSidebar` の差し替え直前に呼ぶ）。外れた要素はDOMから辿れなくなるため、ここで手放さないとページ滞在中ずっと残る |
| `flipReorder(container, reorderFn, duration=300)` | FLIPアニメで並べ替えを滑らかに見せる。First(位置記録)→`reorderFn()`で同期並べ替え→Invert(旧位置へtransform)→Play(rAFでtransition付きで新位置へ)→後始末(setTimeout)。移動量0はスキップ。**`UpdateManager.updateSidebar` から現役で呼ばれている**（定期更新の並べ替えアニメ本体）。🔴 `reorderFn` の中でフラグメントを組むこと。外で組むと既存カードが親から外れた状態で First を測ることになり、**毎回空振りする**（項目AM） |
| `buildSidebarShell({reloadImageURL, optionsImageURL})` ★ | サイドバー枠HTML(`sidebarHtml`)・境界線(`sidebarLine`)・オプションフォーム(`optionHtml`)の文字列を返す。`main.js` が body に挿入。オプションフォームの全ラジオ(表示順序/自動更新/オートオープン/自動移動)はここに定義 |

> データキー: サムネURLの `key` は user=`u|{base}`, channel=`c|{base}`。ユーザー配信のみ `?cache={now}` を付与してキャッシュ回避。

---

## ui/layout.js ★

視聴ページ**本体側**の幅を、サイドバー分だけ詰めて破綻させないための調整。

| 関数 | 説明 |
|------|------|
| `adjustWatchPageChild(elems)` ★ | プレイヤー/番組情報/フッター等の子要素幅を、`watchPage` 幅と画面モードに応じて px 指定。`isScreenSizeAuto()`（自動サイズ）と `isFullScreen()` を見て分岐。フルスクリーンは100%。`data-player-layout-mode` 時は leoPlayer 高さを 16:9 で算出。ニコ生の細かいレイアウト仕様に依存したマジックナンバー多数 |
| `setProgramContainerWidth(elems, sidebarWidth)` ★ | サイドバー幅に応じて `.program_container` の列数を1〜8段階で切替（300/500/700/900/1100/1300/1500px 境界）。幅が広いほど多カラム |
| `isScreenSizeAuto()`（内部） | `localStorage.LeoPlayer_ScreenSizeStore_kind` に `auto` を含むか（ニコ生プレイヤーの設定を覗く） |
| `isFullScreen()`（内部） | `<html data-browser-fullscreen>` の有無 |

---

## ui/sidebarControl.js ★

サイドバーの開閉・幅ドラッグ・本体(root)幅追従。`createSidebarControl(elems, state)` がクロージャで各関数を返す。

`state` = `{ sidebarWidth:{value}, isOpenSidebar:{value} }`（`main.js` とのブリッジ用の参照オブジェクト）。

| 返り関数 | 説明 |
|---------|------|
| `setRootWidth()` | `#root` の幅を `innerWidth - sidebar幅 - nicoContentGap(20)` に設定（RAFで実幅確定後に） |
| `openSidebar()` | **設定の幅を画面に収めて表示**（`clampSidebarWidth`。設定の幅そのものは縮めない＝窓を広げれば戻る）、矢印/カーソルクラス付与、`setRootWidth` |
| `closeSidebar()` | 幅0に、クラス除去、`setRootWidth` |
| `toggleSidebar()` | 開閉トグル→`setIsOpenSidebar`（storage保存） |
| `enableSidebarLine()` | 境界線 `#sidebar_line` のドラッグでリサイズ（`ui/lineDrag.js` の `attachLineDrag`＝pointer イベント＋pointer capture）。上下限は `clampSidebarWidth`。掴んでいる間は設定の幅を書き換えず、**実際に動いた時だけ**離した時に `draggedWidthToKeep` で残すか決めて `setSidebarWidth` |
| `applyWidthFromOtherTab(px)` | 他のタブで変えた幅を覚えて表示へ当てる（掴んでいる最中は覚えるだけ・閉じていれば覚えるだけ） |
| `refitWidth()` | 窓の大きさが変わった時に、設定の幅から表示の幅を収め直す（設定の幅は変えない） |

## ui/sidebarWidth.js ★（サイドバーの幅の上下限・両ページ共通）

| エクスポート | 説明 |
|-------------|------|
| `maxSidebarWidth(viewportWidth, gap)` | 上限＝画面幅 − ページに残す最小幅（`PAGE_MIN_WIDTH`=240）− 境目の余白（ニコ生 `nicoContentGap`=20・kick.com `kickContentGap`=24） |
| `clampSidebarWidth(px, viewportWidth, gap)` | 表示する幅（下限 `sidebarMinWidth`・上限 `maxSidebarWidth`）。**表示にだけ使い、設定の幅へ書き戻さない**（doc/09 項目DJ の「設定より狭く開く」） |
| `draggedWidthToKeep({startWidth,endWidth,rawEnd,preferred,maxWidth})` | 離した時に設定として残す幅（動いていない・元へ戻した・上限に押し当てただけ、は残さない＝null） |

## ui/lineDrag.js（境目のドラッグ・両ページ共通）

`attachLineDrag(line, { canStart, onStart, onMove(dx), onEnd(moved) })`。pointerdown で pointer capture を取り、
ウィンドウの外で離しても終わる。`onEnd` の `moved` は「実際に横へ動いたか」（クリックの手ぶれで設定を保存しない）。

## utils/kickChannel.js（kick.com のチャンネルの判定・自動移動とよく見る順で共通）

| エクスポート | 説明 |
|-------------|------|
| `KICK_SITE_PATHS` | チャンネルではないサイトのページの名前（実際にページを開いて決めた。API では区別できない・doc/09 項目DK） |
| `kickChannelSlugOf(url)` | チャンネルページならチャンネル名（小文字）、それ以外は空 |
| `kickChannelContextOf(url)` | そのページがどのチャンネルに属するか（同じチャンネルの動画・概要タブも同じチャンネル。自動移動の張り直しに使う） |

> ⚠️ `openSidebar/closeSidebar` 内で **`sidebar_arrow`**（グローバル）を id 参照している（`elems` 経由でない）。
> `#sidebar_arrow` が存在する前提のブラウザの「id→window プロパティ」挙動に依存。

---

## handlers/optionsHandler.js

オプションフォームの初期反映と変更保存。`setupOptionsHandler(options, sortPrograms)`。

- 起動時にラジオを現設定に合わせる（`programsSort`/`updateProgramsInterval`/`autoOpen`/`autoNextProgram`、および存在すれば `animatedThumbnail`）。
- `#optionForm` の `change` で `saveOptions()`（`chrome.storage.local` へ）。
- **ソート変更(`programsSort`)時のみ特別扱い**: 取得を伴わず、保存＋既存DOMを `sortPrograms(container)` で即ソート。
- 保存自体は `chrome.storage.local` へ。変更は `main.js` の `chrome.storage.onChanged` が拾って各挙動へ反映（[04-data-flow](./04-data-flow.md) 参照）。

---

## utils/momentum.js ★

**推定同時視聴者数（人気順の第1キー）の唯一の定義。**

⚠️ **ファイル名が実体と合っていない。** 元は「盛り上がり」（`momentum`）を計算する場所だった。
2026-08-04 に第1キーが推定同接へ移り、**2026-08-13 に勢いの計算を撤去**した（項目CM-2）。
改名は import 4箇所と doc に波及するので据え置いている。

| 関数 | 説明 |
|------|------|
| `estimateConcurrentViewers(info, now, dwellMinutes)` | 人気順の第1キー。Kick は実測値をそのまま返す（推定しない）。ニコ生は下の式で推定 |
| （内部）`estimateFromArrivals(info, now, W)` | 推定の本体。滞在時間を**平均 W の指数分布**とみなし、来た人を「まだ居る確率 `exp(-経過/W)`」で数え上げる。**場合分けの無い1本の式**（項目CQ） |

- 材料は**来場者の履歴 `viewerSamples` だけ**。書くのは `storage.upsertProgramInfos`（新旧が出会う唯一の場所）で、ここは読むだけ。
- 🔴 **観測より前に来た人を必ず足すこと。** 履歴にあるのはサイドバーが見ていた間の到着だけ。足さないと**表示が「その番組を何分見ているか」で5倍変わる**（項目CQ に実測）。
- 🔴 **場合分けを戻さないこと。** 「放送が W より若ければ累計そのもの」という枝があった頃は、経過が W をまたぐ瞬間に段差が出た（実測 300 → 186）。
- 🔴 **取得が止まっている間は時計を進めない。** `now` が進むだけで全項が減るので、通信断の間じゅう推定値が独りでに溶けていた（実測 85 → 24 → 1 →「—」）。
- 🔴 **累計来場者を超えないこと**（2026-08-10・利用者報告）。
- ⚠️ **コメントは順位に一切入らない。** 弾幕補正（`commentWeight` ほか）は 2026-08-13 に撤去済み。検査 BE が「コメントだけ変えて推定同接が動かないこと」を固定している。

---

## utils/providerType.js

**配信主体の種別（`'user'`/`'channel'`）への写像の唯一の定義**（2026-07-31 新設）。

| 関数 | 説明 |
|------|------|
| `mapProviderType(pt)` | `'channel'`/`'official'`→`'channel'`、それ以外（`'community'`/`'user'`/未知）→`'user'` |

取得元が3つ（フォローAPI `providerType` / notifybox `provider_type` / 詳細API `providerType`）あっても
語彙は共通なので写像は1つに集約する。`'community'` は**旧コミュニティ時代の名残**で、実体はユーザー生放送。

---

## utils/programOrder.js ★

**並び順の比較器の唯一の定義**（2026-07-30 新設）。

| 関数 | 説明 |
|------|------|
| `compareByActivePoint(a, b)` | 人気順（`active-point` 降順 → 同点は `data-begin-at` 降順＝放送開始が新しい順）。静かな番組は勢い0で並ぶため第2キーが要る（2026-07-31）。🔴 第2キーは 2026-08-04 に `data-total` から差し替えた（累計はコメントを含み、Kick は常に 0 になって必ず下へ沈む）。旧: tie-break 無し＝同点は現状順を保つ（`parseFloat` の NaN との比較が常に false になることと `sort` の安定性による） |
| `compareByApiIndex(a, b)` | 新着順（`data-api-index` 昇順＝放送開始が新しい順）。第2キーは lv番号降順だが、`data-api-index` はカード間で常に一意なので**実際には効いていない**（属性欠けの保険） |
| `orderComparator(sortType)` | 設定値から比較器を選ぶ。`'active'` なら人気順、それ以外は新着順 |

> 🔴 **比較器をここ以外に書かないこと。** 従来は3箇所（`sorting.js`／`sortProgramsByActivePoint`／`UpdateManager._sortOrderChanged`）に重複しており、
> 「実際に並べ替える処理」と「並べ替えが要るかの判定」が食い違うと、**毎周期 `replaceChildren` が走って全カードが毎回スライドする**か、
> 逆に**必要な並べ替えが永久にスキップされる**。詳細は [09 項目AR](./09-gotchas-and-techdebt.md)。

> ⚠️ tie-break を「改善」しないこと。見た目が変わる。

---

## utils/sorting.js

| 関数 | 説明 |
|------|------|
| `sortPrograms(container, sortType)` | `sortType==='active'` → `sortProgramsByActivePoint`（人気順）。それ以外(=`newest`) → `compareByApiIndex`（`utils/programOrder.js`）で `data-api-index` 昇順に並べる。この属性は `updateSidebar` が **`beginAt` 降順**で並べた位置を書き込んだもの（lv番号は予約/作成順で放送開始順とズレるため主キーには不採用） |

---

## utils/dom.js

| 関数 | 説明 |
|------|------|
| `debounce(fn, delay)` | 標準的なデバウンス。`main.js` のリサイズ(30ms)で使用 |

---

## utils/extensionAlive.js ★（拡張の無効化検知・2026-08-02 新設）

拡張を再読み込み/更新/無効化しても、注入済みの content script は動き続ける。放置すると
**ニコ生への取得が止まらない**（実測: 無効化後60秒で サムネ+9回・follow+1・notifybox+1）。doc/09 項目BK。

| 関数 | 説明 |
|------|------|
| `isExtensionAlive()` | `chrome.runtime.id` があるか。参照自体が投げることがあるので try で包む |
| `onExtensionInvalidated(fn)` | 無効化を検知した時の後始末を登録。`main.js` が `cleanup('invalidated')` を登録する |
| `checkExtensionAlive()` | 生死を確かめ、死んでいたら登録済みの後始末を**1回だけ**走らせる。生きていれば `true`。各ループの tick 先頭から呼ぶ（専用タイマーを増やさず、止めたい対象そのものが検知点になる） |
| `_resetExtensionAliveForTest()` | 検知済みフラグと登録を戻す（検証用） |

🔴 **`_sidebarTick` では `try` に入る**前に** return すること。** try の中で返すと `finally` が
次の目覚ましを張り、**止めたつもりでループが生き残る**（取得は0回なので見た目では気付けない）。
🔴 **無効化での後始末に `cleanup()` を素で呼ばないこと。** 冒頭の関門4診断が必ず誤検知する
（「後始末が走ったのにページが生き残っている」＝無効化では正常）。`cleanup('invalidated')` で飛ばす。
🔴 **`verify:loop` の chrome スタブに `runtime.id` を残すこと。** 無いと全ループが即死して14項目落ちる。

---

## utils/error.js

エラーの分類・ログ・リトライ戦略。実運用は `handleError` 一本。

| シンボル | 説明 |
|-------------|------|
| `ErrorType`（内部専用・未export） | `API/NETWORK/DOM/STORAGE/VALIDATION/UNKNOWN` |
| `ErrorLevel`（内部専用・未export） | `INFO/WARNING/ERROR/CRITICAL` |
| `class ErrorManager`（内部専用・未export） | `handle(error, context)` でエラー情報生成→ログ(最大100件)→コンソール出力。`_classifyError`（メッセージ文字列から種別推定）、`_determineLevel`、`getLogs`、`isRetryable`、`calculateRetryDelay`（指数バックオフ）を持つ |
| `handleError(error, context)` ★ **唯一のexport** | モジュールローカルの `errorManager` へ委譲。**全layerの失敗経路がここに集まる** |

> ⚠️ `_detectDevelopmentMode()` は「chrome.runtime があれば常に true（開発時）」＝**本番でも console 出力が有効**。
> リトライ機構(`isRetryable`/`calculateRetryDelay`)は定義のみで、現状どこからも呼ばれていない。

---

## render/animatedThumbnail.js 🧪（実験機能 / `feature/animated-thumbnail`）

「動くサムネ」（ホバー中のみ）。**設定でON/OFF（既定OFF）**（2026-11-30 に β を外した）（`main.js` setup で `setAnimatedThumbnailEnabled(options.animatedThumbnail === 'on')`、onChangedで反映）。詳細は [06-features §15](./06-features.md)。

| エクスポート | 説明 |
|-------------|------|
| `setAnimatedThumbnailEnabled(on)` | 有効/無効の切替（冪等）。有効時: 委譲hoverリスナ付与＋20秒間隔の `pruneAbsentBuffers`（バッファ掃除）開始＋計測リセット。無効時: タイマー/リスナ停止＋全blob解放 |
| `teardownAnimatedThumbnails()` | `setAnimatedThumbnailEnabled(false)` に委譲（cleanupから呼ぶ） |
| `ingestAnimatedThumbnailFrame(id, img)` | **①(通常サムネ更新)からの給餌口**。①がcrossOriginで読んだ画像を受け取り再取得せずフレーム化（`storeFrameFromImage`）。**戻り値は `Promise<{url,seq}\|null>`＝①が静止サムネに出すべき画像**（null ならURL表示）。ガード: `!enabled / captureUnsupported / !id / !img` |
| `isAnimatedThumbnailEnabled()` | ①が「crossOriginで読んで給餌するか」を判断するフラグ。`enabled && !captureUnsupported`（taint後はfalse→①はURL表示へ自動フォールバック） |

内部の要点:
- **取得は①へ一本化（給餌方式）**: ②は自前取得しない。①(`sidebar.js updateThumbnailsFromStorage`)がプリロード成功画像を `ingestAnimatedThumbnailFrame` へ渡し、**返ってきたコマをそのまま静止サムネにも表示する**。配線は `main.js` の `setAnimThumbnailFeed`（②→①ではなく、①が②のフックを呼ぶ形＝循環import無し）。
  - 🔴 これにより「静止サムネ＝最新コマ」が**構造的に**成立する。以前は①が同じURLをもう1回ダウンロードして表示しており、2回の取得が食い違うと最新がアニメに含まれなかった（→ [09 項目AV](./09-gotchas-and-techdebt.md)）。②ON時のライブサムネ取得も1周期2回→1回になった。
- `storeFrameFromImage(id,img,b)`: 16×16知覚ハッシュ(`computeSignature`)→`signatureDiffers` で**変化時のみ** `canvas.toBlob`→`createObjectURL` をリングバッファ(N=5)に追加、超過分は `revokeObjectURL`（アニメ表示中カードは遅延revoke）。追加前に `ensureHydrated`→追加→`persistBuffer`。**戻り値は表示用ハンドル**（`displayHandleOf`＝最新コマの blob から**新しい object URL** を作る。リングバッファ側のURLを貸すと eviction や機能OFFの revoke で表示中の画像を消してしまう）。重複で保存しなかった時も**既存の最新コマ**を返す（見た目が同一なので不変条件は保てる）。
- `frameSeq`（モジュールスコープ）: フレームの通し番号。**バッファをまたいで単調増加・再利用しない**（IndexedDBからの復元分も採番し直す）。静止サムネ側の `dataset.thumbSeq` と突き合わせて末尾スロットの要否を決める。
- `pruneAbsentBuffers`: 20秒周期。フレーム取得はせず、リストから消えた番組を `releaseBuffer` でpruneするのみ（メモリ保持）。器はフォロー中とランキングの両方。
  絵を隠したカード（`data-masked`）は「ある」に数えない（コマを持たない）。保存したコマの掃除（`cleanupFrames`）も5分ごとにここから（以前は有効にした時だけ）。
- 絵を隠したカード（`data-masked`）は `setHoverCard` の入口で止める（ホバーしても動かさない・保存したコマも読まない）。
- ホバー: `setHoverCard`/`tryStartAnim`/`stopAnim`。`.anim_thumb_overlay` 内の**2レイヤーを opacity でクロスフェード**巡回（開始は**2枚**から）。DOM再構築・枚数不足・非enabled時は停止（`document.contains`ガード）。
- 計測: `window.showAnimThumbStats()`（無条件公開）。ingested(①給餌)/loaded/stored/dupDiscarded/taintStops。enableごとリセット。※自前取得の計数(fetches/periodic/hover/errors)は、②の自前取得経路の撤去に伴い**常に0を表示するだけ**になっていたため削除した。
- 防御: taint検出時 `captureUnsupported=true`（`isAnimatedThumbnailEnabled()`→false で①をURL表示へ戻す）。①のcrossOrigin失敗時は①が平文で表示だけ確保し②へは渡さない。IndexedDB不可でも try/catch でメモリのみ継続。

### services/animFrameStore.js 🧪（動くサムネのフレーム永続化）
IndexedDB(`niconamasidebar`/`animFrames`, keyPath:`id`) に blob をそのまま保存。エラー時は静かに no-op/null（グレースフル）。

| エクスポート | 説明 |
|-------------|------|
| `saveFrames(id, {frames:[{blob,sig}], lastSig, updatedAt})` | put で置換保存 |
| `loadFrames(id)` | レコード取得（無ければ null） |
| `cleanupFrames(ttlMs, maxEntries)` | TTL失効を削除＋上限超過を削除（**ランキングのコマ（r＋番号）から**・古い順）。SW が消した番組を返し、その番組だけ「送り済み」の記録を捨てる |
| `forgetSentFrames(id)` | 番組のコマを手放した時に「送り済み」の記録も捨てる（`releaseBuffer` から。ランキングの入れ替わりで増え続けないように） |

## main.js ★★★（エントリ／オーケストレータ）

最大ファイル。**初期化順序の制御・イベント配線・各層への委譲**が仕事。詳細な起動シーケンスは [04-data-flow.md](./04-data-flow.md)。

### トップレベル
- 全モジュールを import、`appState` を生成。
- `defaultOptions`（下記）・`options`・`elems` を用意し `appState.config/elements` に接続。
- `localStorage.programInfos` 未初期化なら `[]` で初期化。

### defaultOptions（既定設定）
```js
{
  programsSort: 'newest',        // 新着順
  autoOpen: '3',                 // ページを閉じる前の状態を記憶
  updateProgramsInterval: '120', // 秒（番組リスト自動更新）
  sidebarWidth: 360,
  isOpenSidebar: false,
  autoNextProgram: 'off',        // 自動移動OFF
}
```

### 主な関数（多くは Manager への委譲ラッパー）
| 関数 | 説明 |
|------|------|
| `setElems()` | ニコ生ページの各要素を `elems` に収集（`[class*="..."]` 部分一致でハッシュ付きクラスに対応） |
| `DOMContentLoaded` ハンドラ | `?popup=on` なら終了。`getOptions()`→`appState` へ反映→`setElems()`→`#root` 無ければ終了→**`setup()`（1回のみ）** |
| `setup()` ★ | サイドバー挿入→`reflectOptions()`→**3 Manager（Loading/AutoNext/Update）生成**→レイアウト調整→resize/ResizeObserver/theaterボタン/更新ボタン/オプションポップアップ/サイドバーボタン/境界線ドラッグを配線→**初期開閉状態を適用**→`autoNextProgram==='on'` なら watcher 開始→`beforeunload/pagehide`で`cleanup`（⚠️ `visibilitychange` の監視は**していない**＝655df9c で撤去） |
| `cleanup()` | `appState.cleanup()`＋`UpdateManager.destroyThumbnailLoop()`＋`destroySidebarLoop()`（更新ループ2本を停止）＋onResize解除＋モーダル閉じ |
| `handleSidebarOpenStateChange(open)` ★ | 開: `resetSidebarSchedule()` → `_refreshThumbSchedule()` → `performManualUpdate()` を RAF/フォールバックで実行。**ループの起動はしない**（setup で起動済み）。**閉: 何もしない**（2026-07-31。閉じて止まるのは2つの取得だけで、それは各 tick が `isOpen` を見て素通りする形に一本化。⚠️ ここに `clearTimer('autoNext')` を書き戻すと `scheduled` が残って自動移動が二度と動かなくなる＝項目AF。verify:loop が機械で見ている） |
| `updateSidebar`（ラッパー） | AutoNextManager へ注入される番組終了時のリスト更新。`updateManager.updateSidebar()` の戻り値が非 null の時だけ、**自分が始めたセッションを自分で閉じる**（旧実装では誰も閉じず、定期チェーンの無条件 finish が偶然の回収役になっていた） |
| `hideAutoNextModal`, `start/stopLiveStatusWatcher` | AutoNextManager へ委譲（`ensure/showModal`・`scheduleNavigation` は AutoNextManager が内部で直接呼ぶため main.js ラッパーは 2026-07-11 整理で削除） |
| `chrome.storage.onChanged` リスナー ★ | 設定変更を `options` に反映し、`isOpenSidebar`→開閉処理、`updateProgramsInterval`→タイマー再起動、`autoNextProgram`→watcher開始/停止 |
| `resetSidebarSchedule` | UpdateManager へ委譲（次回取得の期限を置き直すだけ。ループは作らない） |
| `getOptions()` | `storage.getOptions(defaultOptions)` |
| `insertSidebar()` ★ | `buildSidebarShell` の結果を `body` 先頭に挿入、`#optionContainer` に設定HTMLを挿入（**body直下へは移動しない＝サイドバー内に保持**）、`elems.sidebar` 等を確定、body を `display:flex` に、`#root` を `flexGrow:1` に |
| `applyTheme(theme)` ✅新規 | `document.body` に `nicosidebar-light` クラスをトグル（`theme==='light'`）。CSS変数(`--sb-*`)が切り替わる。setup時＋onChangedで適用。`input[name="sidebarTheme"]` のラジオで `dark`⇄`light`、`setSidebarTheme` で保存 |
| `finishLoadingSession`, `performManualUpdate`, `updateSidebar` | 各 Manager への委譲ラッパー（実処理は各 Manager のメソッドが担う） |
| `sortPrograms(container)` | `sortProgramsUtil(container, options.programsSort)` |
| `reflectOptions()` | `setupOptionsHandler(options, sortPrograms)` |

### 設定パネルの表示（setup内）
`#setting_options`（歯車）クリックで `.sidebar_body` に `.show-settings` をトグル → **番組リストと設定を入れ替え**（CSSで `#liveProgramContainer`/`#api_error` を隠し `#optionContainer` を表示）。設定内の `#settings_close`（×）または Esc で番組リストへ戻る。ポップアップの `placePopup`/`onDocClick` 等は廃止。

> ✅ 死んでいた `clearTimer('queueRestart')`（未宣言キー）は `stopAllTimers` から削除済み（2026-07-11）。その `stopAllTimers` 自体も、閉じた時に止めるものが無くなったため撤去した（2026-07-31・項目AX）。
> ✅ `AppState.handlers` に `reloadBtn` を宣言追加したため、更新ボタンの `setHandler('reloadBtn', ...)` が実効化（2026-07-11）。
