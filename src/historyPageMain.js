/**
 * 視聴履歴の一覧の画面（history.html）の入口。3本目のバンドル（vite.history.config.js → dist/history.js）。
 * 画面の中身は ui/historyPage.js、履歴の読み書きは services/watchHistory.js（サイドバーと同じもの）。
 * doc/09 項目DN。
 */
import { createHistoryPage } from './ui/historyPage.js'
import {
    readWatchHistoryEntries, setWatchPoints, addWatchPoints, removeWatchEntry, clearWatchHistory, saveOwners,
    WATCH_HISTORY_STORAGE_KEYS, WATCH_POINTS_EDIT_MAX,
} from './services/watchHistory.js'
import { lookupOwner, lookupTargetOf } from './services/ownerLookup.js'
import { watchPointIntervalMs, watchPointMaxPerVisit, ownerLookupDelayMs, ownerLookupRetryMs } from './config/constants.js'

const page = createHistoryPage({
    doc: document,
    read: readWatchHistoryEntries,
    // 自分で直した時も、別のタブで見た・直した時も、ここから画面へ戻ってくる（道は1本）
    subscribe: (cb) => {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && changes && WATCH_HISTORY_STORAGE_KEYS.some((k) => changes[k])) cb()
        })
    },
    setPoints: setWatchPoints,
    addPoints: addWatchPoints,
    remove: removeWatchEntry,
    clearAll: clearWatchHistory,
    // 名前とアイコンが無い配信者の分を、開いた時にニコ生へ問い合わせる（ID だけ・ログインの情報は送らない・doc/09 項目DN）
    lookupOwner: (key) => lookupOwner(key),
    canLookup: (key) => !!lookupTargetOf(key),
    saveOwners,
    lookupDelayMs: ownerLookupDelayMs,
    rules: {
        intervalMin: Math.round(watchPointIntervalMs / 60000),
        maxPerVisit: watchPointMaxPerVisit,
        maxPoints: WATCH_POINTS_EDIT_MAX,
        lookupRetryMs: ownerLookupRetryMs,
    },
})
page.start()
