import { defineConfig } from 'vite'
import { resolve } from 'path'

/**
 * 視聴履歴の一覧の画面（history.html）用（3本目のバンドル・doc/09 項目DN）。
 *
 * 🔴 **なぜ設定ファイルを分けているか**は vite.kickpage.config.js と同じ（iife は複数エントリを出せない）。
 *    履歴の読み書き（services/watchHistory.js）をサイドバーと同じものにするため、static に手で書かずバンドルする。
 * ⚠️ `emptyOutDir: false` は必須（1本目・2本目の成果物を消さない）。
 */
export default defineConfig({
    build: {
        outDir: 'dist',
        emptyOutDir: false,
        rollupOptions: {
            input: { history: resolve(__dirname, 'src/historyPageMain.js') },
            output: {
                entryFileNames: '[name].js',
                chunkFileNames: '[name].js',
                assetFileNames: 'history.[ext]',
                format: 'iife',
                name: 'NiconamaSidebarHistory',
            },
        },
        target: 'es2015',
        minify: false,
        sourcemap: process.env.NODE_ENV !== 'production',
        cssCodeSplit: false,
    },
    publicDir: false,
})
