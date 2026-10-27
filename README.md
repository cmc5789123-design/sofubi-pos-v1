# SOFUBI POS v1

繁體中文註解版的展場 POS PWA 起始專案。支援 iPhone / iPad Safari，可加入主畫面。

## 功能
- 商品新增、編輯、照片（本機圖片 Data URL）
- 活動建立與切換
- 離線結帳、訂單明細、付款方式
- IndexedDB 持久化商品、活動、訂單、庫存異動
- CSV 匯出訂單明細
- 連線後同步到 Supabase（需設定環境變數及執行 SQL）
- 唯一訂單 ID 與雲端 upsert，避免同一訂單重複新增
- 顯示同步狀態

## 重要限制
1. 第一次載入網站、安裝 PWA 時需要網路。之後已快取的應用程式才可離線開啟。
2. 本機 IndexedDB 不是雲端備份；清除 Safari 網站資料可能刪除尚未同步的資料。
3. 多台裝置各自離線時，可能同時賣出最後一件商品。v1 會保存每筆銷售與庫存異動，並提供衝突提示的基礎；不能在裝置完全離線時保證跨裝置即時庫存一致。
4. 商品照片先以瀏覽器本機資料保存；v1 不會自動上傳照片到 Supabase Storage。
5. Supabase URL 與 anon key 可放在前端環境變數，但資料庫必須設定 RLS。不要把 service_role key 放進前端。

## 本機開發
需要 Node.js 20 或更新版本。

```bash
npm install
cp .env.example .env
npm run dev
```

## 雲端設定
1. 建立 Supabase 專案。
2. 在 SQL Editor 執行 `supabase/schema.sql`。
3. 在 `.env` 設定 `VITE_SUPABASE_URL` 與 `VITE_SUPABASE_ANON_KEY`。
4. 在 Supabase Dashboard → Authentication → Sign In / Providers（或 Auth Providers）開啟 Anonymous Sign-Ins。此版會自動建立匿名工作階段，無需登入畫面。若部署為公開網址，請注意這是便於單人測試的基礎權限；正式多人團隊使用前應加入團隊隔離與更嚴格 RLS。
5. 部署至支援 HTTPS 的靜態網站主機（例如 Netlify、Vercel 或 Cloudflare Pages），Build command：`npm run build`，Publish directory：`dist`。

## iPhone / iPad 安裝
1. 用 Safari 開啟已部署的 HTTPS 網址。
2. 點分享按鈕 →「加入主畫面」。
3. 首次開啟保持網路，待應用程式載入後即可測試離線。
4. 建議展前先連線同步、測試一筆小額訂單與 CSV 匯出。

## 註解導覽
- `src/db.ts`：IndexedDB 資料保存。
- `src/sync.ts`：待同步訂單上傳。
- `src/App.tsx`：主要操作畫面、結帳、商品與活動管理。
- `supabase/schema.sql`：雲端資料表與權限政策。


## v1 同步行為與注意事項
- 同步活動、商品、庫存異動與訂單；訂單與庫存異動採 UUID upsert，重試不會重複建立相同 ID。
- 目前商品庫存採「最後同步的商品主檔值」更新雲端，適合先以單一主要裝置測試。多台裝置同時離線銷售時，不能保證庫存不超賣；正式多裝置展售建議改為伺服器端交易／庫存預留流程。
- v1 將照片存於本機 IndexedDB，不上傳到雲端。要讓多台裝置看到同一張商品照片，需加上 Supabase Storage 上傳流程。
- 匿名登入適合封閉測試，不等於完整帳號系統。正式公開使用前，建議加上店家帳號、團隊資料隔離與備份。
