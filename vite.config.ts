import { defineConfig, type Plugin } from 'vite'
import { renderTermsHtml, renderPrivacyHtml } from './src/legal/publicLegal.mjs'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import path from 'path'
import fs from 'fs'

// どのビルドで起きたエラーかを特定するための識別子。
// 旧SW×新デプロイの食い違いは、これが無いと切り分けられない
const APP_BUILD = new Date().toISOString().slice(0, 16).replace('T', ' ')

/**
 * 配信中の最新ビルドを示す version.json を書き出す。
 * 端末は起動時にこれを見て、自分が古い版で動いていないかを確かめる
 * （HTMLごとキャッシュされていると、古い版のまま気づけないため）。
 */
function emitVersionJson() {
  return {
    name: 'emit-version-json',
    closeBundle() {
      const dir = path.resolve(__dirname, 'dist')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'version.json'),
        JSON.stringify({ build: APP_BUILD }),
        'utf-8',
      )
    },
  }
}

function emitPublicLegal(): Plugin {
  return {
    name: 'emit-public-legal',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'legal/terms.html', source: renderTermsHtml() })
      this.emitFile({ type: 'asset', fileName: 'legal/privacy.html', source: renderPrivacyHtml() })
    },
  }
}

export default defineConfig({
  define: {
    __APP_BUILD__: JSON.stringify(APP_BUILD),
  },
  plugins: [
    react(),
    emitVersionJson(),
    emitPublicLegal(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Con-sche - ネットワーク工程表',
        short_name: 'Con-sche',
        theme_color: '#1e3a8a',
        background_color: '#ffffff',
        display: 'standalone',
        icons: [
          { src: '/icon-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512x512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
      workbox: {
        // 規約とポリシーの直リンクでは、アプリの代わりに公開HTMLを返す。
        navigateFallbackDenylist: [/^\/(?:legal\/)?(?:terms|privacy)(?:[/?]|$)/],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        runtimeCaching: [
          {
            urlPattern: /\/api\//,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-cache', expiration: { maxEntries: 50, maxAgeSeconds: 300 } },
          },
          {
            urlPattern: /\.(js|css|png|svg|woff2?)$/,
            handler: 'CacheFirst',
            options: { cacheName: 'static-cache', expiration: { maxEntries: 100, maxAgeSeconds: 60 * 60 * 24 * 30 } },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    open: true,
    proxy: {
      // 登録API（開発時は wrangler dev のローカルWorkerへ）
      // 前方一致だと /api-docs ページまで飛んでしまうため "^/api/" に限定
      '^/api/': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
  optimizeDeps: {
    exclude: ['web-ifc'],
  },
  assetsInclude: ['**/*.wasm'],
  test: {
    globals: true,
    environment: 'node',
  },
})
