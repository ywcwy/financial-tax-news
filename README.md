# 財稅情報員

公開內容搜尋服務。目前配置台灣財稅，涵蓋財政部、金管會、銀行局、證期局及保險局的九個公開欄目。搜尋時不呼叫模型 API。

## 規格

- [財稅情報員搜尋規格與來源清單](docs/specs/SPEC.md)

## 開發

需要 Node.js 22.18 以上。

```sh
npm ci
npm start
```

啟動後在瀏覽器開啟 [財稅情豹員](http://127.0.0.1:3000)。

CLI 預設搜尋所有官方來源。時間窗包含起訖兩日，台灣財稅設定使用 `Asia/Taipei`。

```sh
npm run search -- --start 2026-12-02 --end 2026-12-08
```

官方搜尋預設啟用全部九個官方來源。媒體搜尋預設啟用聯合新聞網、經濟日報、今週刊與商業周刊。工商時報及中時新聞網預設停用。CLI 的每個選取媒體來源會查全部 57 個唯一關鍵字。

在 [search-sources.json](search-sources.json) 中將來源 ID 設為 `true` 或 `false`，即可啟用或停用。CLI 每次執行時讀取設定，HTTP 服務在啟動時讀取官方與媒體來源設定。CLI 省略 `--source` 時搜尋全部已啟用來源，指定 `--source` 時可選取其中一部分。`--help` 會列出目前已啟用與已停用的來源。

可用 `SEARCH_SOURCES_CONFIG` 指定另一份 JSON，只列出需要覆寫的來源。例如設定檔內容為 `{ "chinatimes-news": true }` 就會加開中時新聞網，其餘來源沿用預設值。

```sh
npm run search:media -- --start 2026-12-02 --end 2026-12-08
```

本機第一次執行含聯合新聞網的媒體搜尋前，安裝 Playwright Chromium：

```sh
npx playwright install chromium
```

當 UDN 初始 HTML 顯示需要續載時，程式會用 Chromium 開啟同一搜尋網址，依序捲動或操作「載入更多」，載至發布日期早於時間窗起日、頁面不再載入結果，或達到安全上限。經濟日報使用站內分頁網址逐頁讀取，不使用站內「一週內」篩選，並以每篇文章的刊登日期篩選；同一關鍵字分頁間依文章路徑去重。商業周刊以 HTTP 讀取站內全文搜尋分頁，依文章刊登日期篩選。每個關鍵字最多讀 20 頁，未讀完時會保留已確認結果並標示部分完成。媒體來源的 HTTP 請求、瀏覽器操作或 `site:` 查詢之間均隨機等待 1–3 秒。`site:` 補查需由可替換的網路搜尋工具提供；未設定供應者時，程式會標示待補查。大量補查前會停止並等待使用者決定。

工商時報啟用後使用 `www.ctee.com.tw/search/{關鍵字}`，讀取前及遇到錯誤時檢查 `robots.txt`。2026-12-10 實測站內搜尋回傳 HTTP 403，因此當時無法核對結果清單、續載及刊登日期欄位。站內搜尋受限時會保留已確認的結果並標示部分完成。

啟用 `chinatimes-news` 後，可用 `--source chinatimes-news` 搜尋 Free News API 索引中的 `www.chinatimes.com` 文章。程式依原文網域篩選，同網域的其他發布者也可收錄。缺少可核對的刊登日期時，採用 API 的 `published_at`，報告會標示日期回退。時間窗最多七個台北日曆日，包含起訖日。單次完整查詢至少送出 57 次請求，分頁另計。可將 `FNA_KEY` 設在執行環境，或依 `.env.example` 把金鑰加進專案根目錄的 `.env`。選取此來源時，CLI 會在未設定環境變數的情況下讀取 `.env`。

中時新聞網的結果必須在 API 提供的標題、摘要或內文中命中完整關鍵字。報告會標示命中欄位，並記下 API 候選中未見完整關鍵字的筆數。若 API 缺少摘要或內文，僅出現在缺少欄位中的命中也會被排除。

```sh
npm run search:media -- --source chinatimes-news --start 2026-12-02 --end 2026-12-08
```

若站內搜尋的 HTTP 403 回應明確指出工商時報已封鎖自動化存取，程式會重新讀取 `robots.txt`，停止工商時報站內請求及需回本站驗證原文的補查，並記錄待補查關鍵字。

媒體搜尋可透過 `--site-search-endpoint` 使用自備搜尋端點。端點須接受 HTTP GET 的 `q` 參數，並回傳含 `title` 和 `url` 的 JSON 陣列。程式會對需要補查的關鍵字送出 `site:{完整允許 host} {關鍵字}`，並到 robots 規則允許的原文頁確認刊登日期。工商時報只有一個關鍵字待補查時會自動查詢。多個關鍵字待補查時，可用可重複的 `--ctee-fallback-keyword` 選擇要補查的關鍵字。

```sh
npm run search:media -- --source ctee-news --start 2026-12-02 --end 2026-12-08 \
  --site-search-endpoint https://search.example.test/lookup --ctee-fallback-keyword 所得稅
```

今週刊使用 `/group_search/article?keywords={關鍵字}&sortBy=latest`，依 `page` 分頁並核對刊登日期。遇到缺頁、日期無法核實或達到 20 頁上限仍無法確認涵蓋範圍時，會保留已確認結果並列出待補查項目。今週刊也可使用 `--site-search-endpoint`。有多個關鍵字待補查時，以可重複的 `--businesstoday-fallback-keyword` 明確指定要送出的 `site:www.businesstoday.com.tw` 查詢。

輸出目錄包含 `search-report.md` 和 `search-results.json`。CLI 與 HTTP 將搜尋執行存到同一個 `DATA_DIR/search.sqlite`（預設為 `./data/search.sqlite`）。結束碼 `0` 表示所有選定來源都完成，`2` 表示部分完成，`1` 表示指令或輸出錯誤。

預設目錄為 `output/official` 和 `output/media`，可用 `OUTPUT_DIR` 設定輸出根目錄。只選部分來源時，依搜尋設定的來源順序用 ID 建立子目錄，多個 ID 以 `+` 相連，例如 `output/official/mof-news+mof-law` 和 `output/media/money-udn-news`。可用 `--output` 覆寫這次的輸出目錄。

### 回填既有搜尋歷史

```sh
npm run migrate:publications
npm run migrate:publications -- --apply
```

第一條指令唯讀預覽，第二條將回填結果寫入 `DATA_DIR/search.sqlite`。指令讀取已保存的服務 SQLite、`OUTPUT_DIR` 下的舊 CLI SQLite 和 JSON。摘要列出搜尋執行數、新增內容、新增命中、合併及無法對應的筆數。自訂輸出路徑可透過 `OUTPUT_DIR` 指向後再執行。

同一搜尋來源中的同一篇報導或公告只儲存一筆發布內容，各次搜尋仍保有自己的命中與輸出。去重時忽略已知追蹤參數，保留像財政部 `cntId`、商周 `strId` 這類內容識別。回填可以重跑，原本的封存檔案採唯讀方式處理，全程使用已保存的資料。

CLI 會在終端機即時顯示搜尋來源、關鍵字、頁次和完成狀態。透過 HTTP 提交搜尋時，伺服器的 console 會即時顯示進度，網頁則每 3 秒更新「開始搜尋」按鈕下方的搜尋紀錄。

政府來源逐頁依序讀取，每次請求前隨機等待 1–3 秒。

經濟日報會先用站內搜尋的「指定期間」查詢，再逐筆比對刊登日期。若回應出現窗外文章，或頁碼與筆數不一致，會改以不限期間查詢。

用 `--source mof-news` 只查財政部本部新聞，或用 `--source mof-law` 只查財政部法規最新訊息。用 `npm run search -- --help` 查看所有來源 ID。可重複傳入 `--source` 選取多個來源，例如 `--source mof-news --source mof-law`。來源依搜尋目錄的順序執行。

```sh
npm run search -- --source mof-law --start 2026-11-21 --end 2026-11-27
```

法規共用系統以列表「資料日期」篩選，銀行局金融法規使用列表「發文日期」。搜尋結果保留民國日期原文。財政部與金管會法規共用系統的「最新訊息」只提供近三個月資料。若讀到末頁卻未跨過起日，報告標示部分完成，提醒另行補查。

## 瀏覽器介面與 HTTP API

在介面選擇起訖日與來源，可把官方與媒體來源放在同一筆搜尋執行。媒體關鍵字預設全選。主題預設收合，點擊主題名稱可展開各個關鍵字和「全勾／全刪」，整區也有「全部勾選／全部清除」。同一關鍵字在各主題的勾選狀態會同步。輸入篩選文字時會展開符合的主題，清除篩選後會回到原本的收合狀態。搜尋媒體時須保留至少一個關鍵字。服務依來源顯示搜尋進度，重新整理頁面可回到同一筆執行。若已有搜尋進行中，頁面會保留目前條件並提供執行中搜尋的連結。

可在「歷史來源」篩選搜尋執行，並從「搜尋執行歷史」依時間選擇。歷史合併服務的 SQLite 紀錄及 `OUTPUT_DIR` 下的 CLI 輸出（預設為 `./output`）。同一執行 ID 以 SQLite 保存的輸出為準。只有 JSON 的執行可瀏覽，並可從 HTTP 路徑下載 JSON，開始時間標示為未知。若啟用中時新聞網，請在服務環境提供 `FNA_KEY`。

以下請求會搜尋全部已啟用的官方來源。若要選定來源，請在 JSON 中加上 `sourceIds` 字串陣列。選到媒體時，同時提供 `keywords` 字串陣列，值限於 `GET /search-options` 列出的關鍵字。

```sh
curl -i http://127.0.0.1:3000/search-runs \
  -H 'Content-Type: application/json' \
  -d '{"start":"2026-12-02","end":"2026-12-08"}'
```

回傳 `202 Accepted`，`Location` 指向 `/search-runs/<runId>`。

| 方法與路徑                                     | 用途                                                        |
| ---------------------------------------------- | ----------------------------------------------------------- |
| `GET /search-options`                         | 來源啟用狀態及主題關鍵字                                     |
| `GET /search-runs`                            | 依開始時間排序的搜尋歷史                                     |
| `GET /healthz`                                 | 服務健康檢查                                                |
| `GET /search-runs/<runId>`                     | 整體與各來源狀態、最後頁次，以及最近一次 HTTP 執行的 `progressLog` |
| `GET /search-runs/<runId>/results`            | 依搜尋來源與發布內容合併的結果和待補查項目                   |
| `GET /search-runs/<runId>/search-report.md`    | 下載搜尋報告                                                |
| `GET /search-runs/<runId>/search-results.json` | 下載可交給 dot 的搜尋結果                                   |

結果畫面優先從共用 SQLite 的發布內容和搜尋命中讀取標題、網址、刊登日期及該次搜尋的關鍵字。搜尋快照提供當時的來源資訊、可對應的日期依據及待補查項目。尚未回填的歷史搜尋仍可從原有快照查閱。

搜尋完成（`complete`）或部分完成（`partial`）時，可下載兩份輸出。等待輸出期間，下載回傳 `409`。服務目前同時執行一筆搜尋，忙碌時的新建請求回傳 `409`，並提供 `activeRunId` 和 `Location`。服務啟動時，會復原中斷的服務搜尋及執行租約已到期的 CLI 搜尋，依當次選定來源和已儲存的結果重建輸出。中斷或尚未開始的來源會列入待補查。

JSON 的 `items` 包含各來源的搜尋結果，每筆保有發布者 `publisher`、來源和日期依據。`keywordSearches` 記錄媒體關鍵字的查詢過程。`announcements` 保留官方結果的相容格式。這些欄位固定輸出陣列，沒有對應資料時為空陣列。`source` 在單一來源時提供來源摘要，多來源時為 `null`。

官方列表的 `sources[].pages` 記錄要求頁碼、回傳頁碼與實際讀到的筆數。網站有提供時，也記錄網站公布的總頁數 `reportedLastPage` 和總筆數 `reportedTotal`。

`completedKeywords` 列出本次已完成的媒體搜尋關鍵字，每筆包含 `sourceId` 和 `keyword`。確認涵蓋時間窗後，即使找到零筆也會列入。沒有已完成的關鍵字時，欄位為空陣列。

CLI 與 HTTP 共用[搜尋執行模組](src/search-runs.ts)，由該模組依[搜尋目錄](src/search-catalog.ts)選擇工具、依序執行並彙整結果。`npm run check` 執行型別與格式檢查，`npm test` 執行離線測試。

`src/tools/` 集中放置[共用工具介面](src/tools/search-tool.ts)與各種工具的實作。目前的[分頁列表工具](src/tools/paginated-listing/index.ts)包含[翻頁與完成判準](src/tools/paginated-listing/scan.ts)，以及各官網的列表轉接器。

### 本次搜尋的新聞篩選

切到「新聞篩選」頁籤，按「篩選新聞」，依當次搜尋保存的結果逐篇判定。可切換查看全部文章、保留、明確排除或待確認，並查閱理由、排除標籤、使用的資料與規則版本。服務使用 `GEMINI_API_KEY` 呼叫 Gemini 3.1 Flash-Lite。重新開啟歷史搜尋時，可直接查看已保存的判定與該輪模型用量。用量包含 AI 請求、重試與 Gemini 回報的 token。最大單次輸入是該輪已回報的最大輸入量。

停止或失敗時，已保存的判定保留。「錯誤紀錄」保存在共用 SQLite 的 `news_filter_errors`，可查閱目前這輪失敗嘗試的文章、階段、錯誤類型、Gemini HTTP 狀態碼及重試結果。「繼續篩選」沿用該輪的規則，只處理該輪尚未完成的文章。「重新篩選全部」使用現行規則重判每篇文章。

新聞篩選、事件分群和評估批次定版共用同一個 Gemini 請求佇列。每次呼叫的起始時間預設至少間隔 6.5 秒，可透過 `GEMINI_REQUEST_INTERVAL_MS` 設定，重啟服務後生效。Gemini 回傳 HTTP `429` 時，整個佇列會依建議時間等待，沒有建議時等待 30 秒。篩選最多自動重試一次。若建議等待超過 60 秒，服務會顯示建議的等待時間，之後可按「繼續篩選」。

已有篩選判定的文章都可按「人工改判」，選擇「保留」或「明確排除」並填寫理由。明確排除須至少選一個排除標籤。SQLite 保存人工判定、改判時間和原 AI 判定。人工改判適用於這次搜尋，直到重新篩選產生該篇的新 AI 判定。同輪再次改判或重篩後，都可在該篇的「歷次人工改判」查閱舊紀錄。

選擇「明確排除」後，可以選既有標籤、請 AI 依文章內容推薦，或按「手動新增標籤」自行填寫名稱和適用說明。新標籤預設只用於這篇改判。要在其他文章重用時，可勾選「加入篩選規則，供之後重用」。到「管理共用排除標籤」可以修改已存的適用說明或停用自訂標籤。

| 方法與路徑 | 用途 |
| ---------- | ---- |
| `GET /search-runs/<runId>/news-filter` | 讀取最新篩選狀態及各篇目前判定 |
| `POST /search-runs/<runId>/news-filter/start` | 首次篩選 |
| `POST /search-runs/<runId>/news-filter/stop` | 停止篩選 |
| `POST /search-runs/<runId>/news-filter/resume` | 繼續中斷的篩選 |
| `POST /search-runs/<runId>/news-filter/rerun` | 使用現行規則重新篩選全部 |
| `POST /search-runs/<runId>/news-filter/override` | 儲存人工改判，傳入 `sourceId`、`articleKey`、`filterRunId`、`outcome`（`keep` 或 `exclude`）、`reason` 和 `tags` |

### 新聞事件分群 API

在歷史查詢選好一筆搜尋後，切到「事件分群」頁籤，再按「產生事件群」。網頁使用 `POST /search-runs/<runId>/news-events`，只分群這次搜尋結果中的新聞。「本次搜尋」保留原有逐篇列表與標籤篩選。「事件分群」顯示代表文章及可展開的其他報導，各篇保留自己的標籤。SQLite 保存每筆搜尋最後一次成功的分群結果及可重用的向量。再次開啟這筆搜尋時，網頁透過 `GET /search-runs/<runId>/news-events` 直接載入已存結果，也可以按「重新分群」更新。取消或失敗時會保留上次完成的結果。

已執行過新聞篩選的搜尋，須等最新一輪篩選完成才能產生事件群。分群只納入有效判定為「保留」的文章，包括人工改判為保留的文章。改判後可按「重新分群」，把最新判定套用到事件群。

「分群紀錄」會逐篇顯示是否重用快取向量或請求新向量，並在完成後顯示統計。按「停止分群」會取消當次工作，已寫入快取的向量可在下次重用。分群會顯示向量模型、實際請求次數及 Gemini 有回報的輸入 token。重用或共用向量的文章另列於快取統計。API 呼叫端可加上 `Accept: application/x-ndjson` 接收逐行 JSON 進度和 `usage` 紀錄，完成結果也包含 `embeddingUsage` 和 `modelUsage`。

在 HTTP 服務的執行環境設定 `GEMINI_API_KEY`。若使用本機 `.env`，可執行 `node --env-file=.env src/server.ts`。查詢使用共用 SQLite 已儲存的發布內容，可涵蓋多次 CLI 與 HTTP 搜尋執行。日期包含起訖兩日，`sourceIds` 必須明確列出至少一個已登錄來源，也可選擇已停用來源的歷史資料。

```sh
curl http://127.0.0.1:3000/news-events \
  -H 'Content-Type: application/json' \
  -d '{"start":"2026-12-04","end":"2026-12-08","sourceIds":["mof-news","money-udn-news"],"threshold":0.15}'
```

`threshold` 是允許合併的最大 cosine distance，範圍為 0 至 2，預設暫定為 0.15。從跨搜尋批次或尚未執行篩選的搜尋產生事件群時，官方發布內容須至少有一個已儲存的內容標籤。服務優先使用來源摘要，再嘗試讀取允許存取的原文導言。分群請求將每篇的標題與可用導言送到 Gemini，並依模型與輸入內容在 SQLite 快取向量。 [Gemini embedding 文件](https://ai.google.dev/gemini-api/docs/embeddings)

回傳 `model`、`window`、`sourceIds`、`threshold` 和 `groups`。每群包含 `representative` 與 `articles`，其中各篇保有 `url` 和 `contentTags`。`titleOnly: true` 表示僅使用標題，單篇事件也會回傳。未設定金鑰時回傳 `503`，無法取得有效向量時回傳 `502`。再次請求會重用已成功快取的向量。

### 評估批次與人工事件標註

在「歷史查詢」選取一筆已完成最新一輪新聞篩選的搜尋，再按「從本次搜尋建立評估批次」。可以指定批次用途、刊登日期和搜尋來源。系統保留當時有效判定為「保留」的文章，包含人工改判。每篇可建立或加入事件群，或填寫排除原因。獨立驗證批次也可以排除門檻調整批次已標註的事件。

從「評估批次」可重新開啟已保存的標註。候選清單和人工標註存於 `OUTPUT_DIR/event-evaluation.sqlite`（預設為 `./output/event-evaluation.sqlite`），原文透過連結查閱。執行離線瀏覽器測試需安裝 Playwright Chromium，並使用 `RUN_BROWSER_TESTS=1 node --test tests/news-filter.test.ts`。

所有文章都已標註或排除後，按「定版評估批次」。服務優先重用同一模型與輸入的快取向量，只在缺少向量時使用 Gemini。若中途失敗，可以接續重試。定版後，這份 SQLite 資料庫即可離線讀取已保存的批次、標註、向量輸入和向量。

### 離線評估事件分群

從兩個已定版批次的網址取得 `batch` 後面的 ID，先填門檻調整批次，再填與它配對的獨立驗證批次。兩批使用同一向量模型，人工標註的事件互不重疊。

```sh
npm run evaluate:events -- <門檻調整批次ID> <獨立驗證批次ID>
```

指令只讀取 `OUTPUT_DIR/event-evaluation.sqlite`，可在離線、沒有 Gemini 金鑰的環境執行。預設在 `OUTPUT_DIR/evaluations/` 下依批次 ID 建立報表目錄，輸出 `event-evaluation.md` 和 `event-evaluation.json`。也可用 `--output <報表目錄>` 指定位置。

階層式分群在調整批次中選擇合併正確率至少 95%、且找回最多同事件配對的門檻，再用同一門檻跑獨立驗證。若沒有候選達標，報表以 `0.15` 提供診斷比較。K-means 使用相同向量與相同群數。報表附上文章連結，可以核對錯合併和同事件拆分。要統計無法讀原文的篇數，標註時選「排除（無法查閱原文）」。

用合成資料重現整個流程時，先執行下列指令，在隔離的暫存目錄中建立已定版的批次。

```sh
demo_dir=$(mktemp -d)
node --disable-warning=ExperimentalWarning tests/fixtures/event-evaluation.ts "$demo_dir"
```

將上一步印出的兩個 ID 依序帶入 CLI，並把 `OUTPUT_DIR` 指向同一目錄。

```sh
OUTPUT_DIR="$demo_dir" npm run evaluate:events -- <第一個ID> <第二個ID>
```

## 容器部署

```sh
docker build -t financial-tax-news .
docker run --rm -p 127.0.0.1:3000:3000 \
  -v financial-tax-news-data:/data \
  -v "$PWD/output:/app/output" financial-tax-news
```

部署一個服務實例，並將 `DATA_DIR` 掛到可寫入的持久磁碟，讓 SQLite 中的執行紀錄和兩份輸出能跨重啟保留。若 CLI 在容器外執行，將它的 `DATA_DIR` 指向同一份資料庫，或在容器中執行 CLI 並為 CLI 匯出提供可寫入的目錄。主機環境預設 `HOST=127.0.0.1`、`PORT=3000`、`DATA_DIR=./data`，容器預設 `HOST=0.0.0.0`、`PORT=3000`、`DATA_DIR=/data`。此版本的 API 沒有身分驗證，部署在私有網路或由具身分驗證的閘道對外提供。

使用評估批次時，將 `OUTPUT_DIR`（容器預設為 `/app/output`）掛到容器使用者可寫入的持久目錄。
