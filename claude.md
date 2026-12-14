# Vercel Deployment Architecture

## 目標

此專案的正式執行環境是 Vercel，因此必須採用單一 Next.js 部署拓樸，不再依賴額外常駐的 Express API 服務。

## 執行拓樸

```mermaid
flowchart LR
  A[Browser / PWA] --> B[Next.js App Router Pages]
  A --> C[/api/prices/* Route Handlers/]
  C --> D[src/lib/server/moa.ts]
  D --> E[MOA Open Data API]
```

## 請求流程

1. 使用者從首頁、搜尋頁或作物詳情頁發出請求。
2. 前端一律呼叫同網域的 `/api/prices/*`。
3. Route Handlers 透過 `src/lib/server/moa.ts` 呼叫農業部 API。
4. 共用資料層處理 ROC/ISO 日期轉換、逾時中止、資料正規化與休市日補點。
5. 若外部 API 失敗，端點會回傳明確錯誤訊息與狀態碼，前端顯示空狀態或重新載入入口。

## Route Handlers 對照

| Route | 用途 | 回傳策略 |
| --- | --- | --- |
| `/api/prices` | 搜尋與列表頁資料 | 回傳聚合後均價、交易量與真實 `priceChange`；`region=北部` 只取該區市場（`src/lib/marketRegion.ts`），`group=crop` 改為每個品名一列的全國／區域均價（附 `marketCount`） |
| `/api/prices/overview` | 首頁市場總覽 | 以當日與前一日資料計算均價/量能變化 |
| `/api/prices/overview/trend` | 首頁市場週趨勢 | 回傳最近數日的市場均價走勢 |
| `/api/prices/movers` | 首頁波動榜 | 以今日/昨日資料比對最大波動作物 |
| `/api/prices/markets` | 作物跨市場比價 | 回傳同一作物在不同市場的即時均價與漲跌 |
| `/api/prices/history` | 作物歷史走勢 | 正常回傳 `data`、`closedDays`；失敗時回傳錯誤與空資料 |
| `/api/assistant` | 農時價助理（POST） | 只回答批發行情問題；每題最多 50 字（`MAX_MESSAGE_LENGTH`，輸入框用同一個上限，最多長到三行再框內捲動）；依頁面正在看的品項／市場（`src/lib/client/assistantView.ts`）與問題中的品名，從 `fetchSearchRecords`／`fetchMarketData` 取最新行情再交給 OpenRouter（`src/lib/server/openrouter.ts`）。沒設 `OPENROUTER_API_KEY` 或模型失敗時改用行情摘要回答。每日額度見 `src/lib/server/assistantQuota.ts`：簽章匿名 cookie 每天 10 題、每個 IP 每天 30 題，存在 Neon `assistant_usage`（只存雜湊），需 `ASSISTANT_QUOTA_SECRET` 與 `DATABASE_URL`，缺一則只剩每分鐘限制 |

## 休市日與圖表策略

- `fetchMarketData` 會生成完整日期序列。
- 無資料日期會標記為 `isClosed: true`，並將均價/交易量設為 `null`。
- 前端 `PriceLineChart` 已啟用 `connectNulls`，所以休市日只會留下提示，不會讓折線斷裂。

## Vercel 部署重點

- `next.config.ts` 不再把 `/api/*` rewrite 到外部 Express 服務。
- `next-env.d.ts` 必須存在，確保 Next 型別與 build pipeline 完整。
- `SITE_URL` 會優先讀取 `NEXT_PUBLIC_SITE_URL`，否則回退到 Vercel 提供的專案網址。
- `MOA_FETCH_TIMEOUT_MS` 建議設定在 Vercel function 可承受的時間內，預設 10 秒。

## 維護建議

- 新增 API 端點時，優先擴充 `src/lib/server/moa.ts`，避免在 Route Handler 內重複寫 fetch 與日期轉換。
- PWA 快取策略如需調整，請優先修改 `public/sw.js`，避免把快取邏輯散落到 React 元件內。
- 為了減少 Vercel edge requests：`/fonts/*` 是一年 immutable（靠 `?v=` 換版，由 `icons:sync` 自動寫入），`/images/*`、`/favicon.ico` 快取一週（同檔名覆蓋要等快取過期，最好換新檔名），`/sw.js` 快取 1 小時。全站常駐的連結（底部導覽、頁尾）用 `IntentLink`（觸控 / 滑過才預載），不要改回會在進入畫面時預載的 `<Link>`；指向非頁面（如 `/llms.txt`）的連結用 `<a>`。
- Material Symbols 圖示字型是自架的子集（`public/fonts/material-symbols-outlined.woff2`）。新增圖示名稱後執行 `npm run icons:sync` 重建，否則圖示會顯示成英文字；`scripts/icon-font.test.js` 會擋下漏掉的名稱。聯盟推廣（affiliates 資料表）的 `icon` 是資料不是程式碼，只能用 `src/lib/iconFont.ts` 的 `DATA_ICON_CHOICES`，其他名稱會被 `iconOrFallback` 換成 `storefront`。
- 使用者偏好若要新增欄位，請同步更新 `src/lib/preferences.ts` 與 `src/app/globals.css` 的套用規則。

## Agent skills

### Issue tracker

Issues are tracked as GitHub Issues in `tommy771004/TW_veggieprice-`, using the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default label vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout — `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.