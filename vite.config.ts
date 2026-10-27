import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [],
      manifest: {
        name: 'SOFUBI POS',
        short_name: 'SOFUBI POS',
        description: '軟膠玩具展場銷售管理',
        theme_color: '#171717',
        background_color: '#f7f7f5',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        lang: 'zh-Hant',
        icons: []
      },
      workbox: {
        // 快取應用程式檔案；資料本身由 IndexedDB 保存。
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}']
      }
    })
  ]
})
