# 財稅雷達

公開內容搜尋服務。目前配置台灣財稅，涵蓋財政部、金管會、銀行局、證期局及保險局的九個公開欄目。搜尋時不呼叫模型 API。

## 規格

- [財稅雷達搜尋規格與來源清單](docs/specs/SPEC.md)

## 開發

需要 Node.js 22.18 以上。

```sh
npm ci
npm start
```

CLI 預設搜尋目前設定中的所有來源。時間窗包含起訖兩日，台灣財稅設定使用 `Asia/Taipei`。

```sh
npm run search -- --start 2026-12-02 --end 2026-12-08 --output output
```

媒體搜尋使用獨立設定與輸出目錄，目前支援聯合新聞網。每次搜尋會查全部主題的唯一關鍵字；預設輸出到 `output/media`。

```sh
npm run search:media -- --start 2026-12-02 --end 2026-12-08
```

本機第一次執行媒體搜尋前，安裝 Playwright Chromium：

```sh
npx playwright install chromium
```

當 UDN 初始 HTML 顯示需要續載時，程式會用 Chromium 開啟同一搜尋網址，依序捲動或操作「載入更多」，載至發布日期早於時間窗起日、頁面不再載入結果，或達到安全上限。每次 UDN 請求及續載操作之間隨機等待 1–3 秒。若瀏覽器無法確認結果完整性，`site:` 補查需由可替換的網路搜尋工具提供；目前尚未設定供應者，因此會回報待補查，不會假稱已完成。大量補查前會停止並等待使用者決定。

輸出目錄包含 `search-report.md`、`search-results.json` 和保存搜尋紀錄的 `search.sqlite`。結束碼 `0` 表示所有選定來源都完成，`2` 表示部分完成，`1` 表示指令或輸出錯誤。

用 `--source mof-news` 只查財政部本部新聞，或用 `--source mof-law` 只查財政部法規最新訊息。用 `npm run search -- --help` 查看所有來源 ID。可重複傳入 `--source` 選取多個來源，例如 `--source mof-news --source mof-law`。來源依搜尋目錄的順序執行。

```sh
npm run search -- --source mof-law --start 2026-11-21 --end 2026-11-27 --output output/mof-law
```

法規共用系統以列表「資料日期」篩選，銀行局金融法規使用列表「發文日期」。搜尋結果保留民國日期原文。財政部與金管會法規共用系統的「最新訊息」只提供近三個月資料。若讀到末頁卻未跨過起日，報告標示部分完成，提醒另行補查。

預設服務位址為 `http://127.0.0.1:3000`。以下請求會搜尋所有支援來源。

```sh
curl -i http://127.0.0.1:3000/search-runs \
  -H 'Content-Type: application/json' \
  -d '{"start":"2026-12-02","end":"2026-12-08"}'
```

回傳 `202 Accepted`，`Location` 指向 `/search-runs/<runId>`。

| 方法與路徑                                     | 用途                                                        |
| ---------------------------------------------- | ----------------------------------------------------------- |
| `GET /healthz`                                 | 服務健康檢查                                                |
| `GET /search-runs/<runId>`                     | 整體狀態，以及 `sources` 內各來源的狀態、停止原因和最後頁次 |
| `GET /search-runs/<runId>/search-report.md`    | 下載搜尋報告                                                |
| `GET /search-runs/<runId>/search-results.json` | 下載可交給 dot 的搜尋結果                                   |

搜尋完成（`complete`）或部分完成（`partial`）時，可下載兩份輸出。等待輸出期間，下載回傳 `409`。服務目前同時執行一筆搜尋，忙碌時的新建請求也會回傳 `409`。服務重啟時，會依當次選定來源和已儲存的結果重建輸出。中斷或尚未開始的來源會列入待補查。

JSON 的 `items` 包含各來源的搜尋結果，每筆保有發布者 `publisher`、來源和日期依據。舊的 `announcements` 欄位仍提供政府來源結果，供既有讀取端使用。

CLI 與 HTTP 共用[搜尋執行模組](src/search-runs.ts)，由該模組依[搜尋目錄](src/search-catalog.ts)選擇工具、依序執行並彙整結果。`npm run check` 執行型別與格式檢查，`npm test` 執行離線測試。

`src/tools/` 集中放置[共用工具介面](src/tools/search-tool.ts)與各種工具的實作。目前的[分頁列表工具](src/tools/paginated-listing/index.ts)包含[翻頁與完成判準](src/tools/paginated-listing/scan.ts)，以及各官網的列表轉接器。

## 容器部署

```sh
docker build -t financial-tax-news .
docker run --rm -p 127.0.0.1:3000:3000 \
  -v financial-tax-news-data:/data financial-tax-news
```

部署一個服務實例，並將 `DATA_DIR` 掛到可寫入的持久磁碟，讓 SQLite 中的執行紀錄和兩份輸出能跨重啟保留。環境變數為 `HOST`、`PORT`、`DATA_DIR`；一般啟動預設 `127.0.0.1`、`3000`、`./data`，容器預設 `0.0.0.0`、`3000`、`/data`。此版本的 API 沒有身分驗證，部署在私有網路或由具身分驗證的閘道對外提供。
