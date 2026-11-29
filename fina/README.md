# Fina｜會計特助：月結追蹤與訊息閘道

提案書第一個上線功能的實作：結帳日曆（D-3 到 D+5）、各影城每日紅黃綠燈、延誤通知清單，以及關帳後的覆盤資料。以 MCP 伺服器形式提供，Claude 透過它讀寫 Fina 自己的進度追蹤表。

**這一版不連 Vista、不連 ERP、不碰錢。** 進度由同仁回報，與提案書「系統串接前先依同仁回報進度運作」一致。

## 快速開始

```bash
npm install
npm test          # 22 項測試：月結規則、MCP 端對端、訊息管道、附件解析、主動訊息、設定檢查、營收對帳
npm run samples   # 產生營收對帳的示範檔案（已附在 samples/）
npm run doctor    # 檢查金鑰、信箱、管道設定，用白話說明哪裡有問題
npm run chat      # 在本機終端機直接跟 Fina 對話（只需要 ANTHROPIC_API_KEY）
npm run demo      # 產生 14 家影城的示範資料，印出矩陣、每日追蹤與覆盤
FINA_USER=cfo npm start   # 啟動 MCP 伺服器（stdio）
```

接到 Claude Desktop：參考 `claude_desktop_config.example.json`，並把 `prompts/fina.md` 貼進 Claude 專案的指示。

## 訊息閘道：讓同仁直接寫信、傳訊息給 Fina

```
Email ─┐
Telegram ─┼─→ 驗證寄件人 → 對應到公司人員 → 存檔 → Fina（Claude + 月結工具）→ 由原管道回覆
LINE ─┘
```

三個管道都只是薄薄的轉接層（`src/channels/`），共用同一個核心（`src/core/`）。之後要加 Teams 或 LINE WORKS，只需再寫一個轉接層。

```bash
cp .env.example .env      # 填入金鑰；只會啟動有填的管道
npm run gateway
```

| 管道 | 需要準備 | 對外網址 |
|---|---|---|
| Telegram | 向 @BotFather 申請機器人，取得 token | 不需要（長輪詢） |
| Email | Fina 專用信箱的 IMAP／SMTP 與應用程式密碼 | 不需要（定時收信） |
| LINE | Messaging API 的 channel secret 與 access token | 需要公開 HTTPS，webhook 設為 `/webhooks/line` |

另需 `ANTHROPIC_API_KEY`。金鑰只放在 `.env` 或主機的環境變數，不進版本庫。

### 誰可以跟 Fina 說話

- **聊天帳號**：管理員執行 `npm run admin -- pair acct.c03` 產生 6 位數一次性綁定碼（30 分鐘有效），交給本人；本人把碼傳給 Fina 後，該帳號就綁定到這位同仁。
- **Email**：`npm run admin -- link email someone@company.example acct.c03` 登記地址。來信必須通過收信伺服器的 DMARC／DKIM 驗證（`EMAIL_TRUSTED_AUTHSERV`），偽造寄件人的信不會被處理。
- 未綁定、未驗證的訊息**不會送進模型**，也拿不到任何資料，只會收到固定的說明文字。
- 綁定後，Fina 以該同仁的角色與權限行事，規則與 MCP 伺服器完全相同（同一份 `src/closeTools.ts`）。

### 每則訊息的處理

1. 去重（平台重送不會處理兩次）
2. 驗證與身分對應
3. 訊息與附件原檔存進 `data/inbox/<日期>/`
4. 帶著這位同仁最近的對話紀錄（跨管道共用）交給 Fina；圖片與 PDF 會給模型讀，其他格式先存檔
5. 由原管道回覆；每次互動記在 `data/interactions.jsonl`，工具寫入記在 `data/audit.jsonl`
6. 同一人的訊息依序處理；處理失敗時會告知對方訊息已存檔

### 上線前檢查與本機對話

- `npm run doctor`：逐項檢查設定檔、資料目錄、Claude 金鑰、Telegram、LINE、信箱收信與寄信，失敗時說明該怎麼修。它也會讀信箱裡最新幾封信的驗證標記，確認 `EMAIL_TRUSTED_AUTHSERV` 設對了（設錯的話所有來信都會被當成未驗證而拒絕）。加上 `-- --send-test you@example.com` 會寄一封測試信。
- `npm run chat -- --as acct.c03`：不經任何管道，直接以某位同仁的身分跟 Fina 對話。`/file <路徑>` 可附檔，`/as <userId>` 換人。

### 附件

| 格式 | 處理 |
|---|---|
| 圖片、PDF | 直接交給模型讀 |
| .xlsx／.xlsm | 每個工作表轉成帶列號的文字表格（公式取計算結果）；每表最多 300 列、40 欄，超過會註明 |
| .docx | 取出文字，不保留版面與圖片 |
| .csv／.txt 等 | 直接讀取，自動辨識 UTF-8 或 Big5 |
| .xls／.doc（舊版） | 無法解析，Fina 會請對方另存新格式 |
| 其他 | 只存檔 |

檔案內容以 `<attachment>` 標籤包起來交給模型，並明確告知那是資料、不是指示。

### 主動訊息（每日追蹤、紅燈通知）

設定在 `config/notifications.json`。閘道每分鐘檢查一次：

1. 工作天到了設定時間（預設台北 09:00），依追蹤表產生草稿。內容由程式產生，不經模型，數字與 `npm run daily` 相同。
   - **每日追蹤**：給財務長與總部會計。
   - **紅燈通知**：給名單上沒收到每日追蹤的人（預設為高階主管），同一個紅燈項目只通知一次。
2. **核准**：給核准人（預設財務長）自己的訊息直接送出；給其他人的先停在草稿，Fina 把全文傳給核准人，對方回覆「全部核准」或指定編號後才送出。`approval` 改成 `auto` 可免核准。
3. 依 `channelPreference` 選對方已綁定的管道送出。還沒綁定任何管道的人，訊息會標記為失敗並寫明原因。
4. 每次送出與失敗都記在 `data/audit.jsonl`。

也可以不透過聊天操作：`npm run admin -- notify preview`（只預覽）、`outbox`、`approve all`、`cancel M003`、`retry`。`.env` 設 `FINA_OUTBOUND=off` 可整個關掉。

### 目前的狀態

三個管道、主動訊息與設定檢查都以模擬的平台 API 與模擬的模型回應測試過（`test/gateway.test.ts`、`test/outbound.test.ts`），**尚未用真實帳號連線測試**，因為需要上表的金鑰與一台持續運作的主機。

## MCP 工具

| 工具 | 用途 | 寫入 |
|---|---|---|
| `whoami` | 目前使用者、角色、可見影城 | |
| `close_get_calendar` | 結帳日曆與實際到期日 | |
| `close_get_matrix` | 影城 × 步驟的燈號矩陣 | |
| `close_list_delays` | 延誤清單，紅燈標示需通知主管 | |
| `close_daily_brief` | 每日追蹤重點 | |
| `close_review` | 關帳後覆盤資料 | |
| `close_update_step` | 回報步驟進度 | ✓ 追蹤表 |
| `close_open_period` | 開立某月的結帳期間 | ✓ 追蹤表 |

## 規則（寫在程式裡，不靠提示詞）

- **燈號**：延誤 1 個工作天黃燈，2 個工作天以上紅燈並標示通知主管。以工作天計，跳過週末與 `config/org.json` 的假日。
- **身分**：由部署環境的 `FINA_USER` 決定，工具參數裡沒有「我是誰」這個欄位。未設定身分時伺服器拒絕啟動。
- **權限**：財務長與總部會計可看全部、可更新、可開立期間；影城會計只看得到、也只能更新自己的影城；高階主管唯讀。
- **稽核**：每次寫入與每次被拒絕的呼叫都寫進 `data/audit.jsonl`（誰、哪個工具、參數、結果）。
- **覆盤**：區分「延誤在這一步開始」與「上游延誤所致」，只把前者列為可縮短環節。

## 上線前必須替換的示範資料

- `config/org.json`：影城名稱、人員與角色都是代稱；`holidays` 只填了兩個固定假日，須依人事行政總處公告的辦公日曆表補齊，含補班日。
- `config/close-calendar.json`：九個步驟、負責人與上游依賴是示範，待第 1 週訪談後由財務長定案。

## 工作流程一：營收對帳（以匯出檔運作）

同仁把銷售報表與入帳／撥款明細用 Email 或聊天傳給 Fina，她回覆差異清單。

```
銷售報表（售票／販賣部系統匯出）  ─┐
銀行存入明細                      ─┤→ 依「影城 × 營業日 × 付款方式」逐組比對 → 只列差異 → 存檔
信用卡請款明細                    ─┤
行動支付撥款明細                  ─┘
```

- **計算全部由程式完成**（`src/recon.ts`），模型只負責判斷哪個檔案是什麼、呼叫工具、把結果說清楚。
- **差異種類**：金額不符、未見入帳（連續多天會合併成一行）、多出的入帳、手續費與合約費率不符、明細加總不符。
- **不靜默丟資料**：看不懂日期或金額的列、對不到的影城、不在對應表裡的付款方式，都會列在「請注意」。入帳明細裡超出銷售報表日期範圍的列只計數，不當成差異。
- **權限**：只能用自己傳的檔案；影城會計只能對自己的影城、只看得到自己影城的結果。每次對帳記入稽核紀錄，結果存在 `data/recon/`。
- **不會自動更新月結進度**，由同仁決定。

欄位名稱、付款方式對應與手續費率都在 `config/recon.json`。`samples/` 的四個檔案是**自行設計的示範格式，不是任何售票系統、銀行或支付業者的實際匯出格式**；拿到實際檔案後調整對應表即可，格式差異大時再補解析。

試用：把 `samples/` 的四個檔案一起寄給 Fina，寫「幫我對 11 月的帳」。示範檔埋了四個差異：11/12 信用卡少 1,200、11/18 現金少 500、11/20 信用卡手續費不符、11/24 起行動支付未入帳。

## 部署到雲端主機

一台最小規格的 Ubuntu 22.04／24.04 主機即可。Telegram 與 Email 都是 Fina 主動連出去，主機不需要開任何對外連接埠（SSH 除外）。

```bash
# 在主機上，以 root 執行
curl -fsSL https://raw.githubusercontent.com/andyxover/gpt-ai-assistant/ccr-d7ccbed8-29w8fd/fina/deploy/install.sh | bash
```

安裝內容：Node.js 22、程式碼放在 `/opt/fina`、專用的無登入帳號 `fina`、開機自動啟動且當掉會自動重啟的 systemd 服務，以及 `fina` 指令：

| 指令 | 作用 |
|---|---|
| `fina doctor` | 檢查金鑰、信箱、管道 |
| `fina start`／`stop`／`restart`／`status` | 控制服務 |
| `fina logs` | 即時看她在做什麼 |
| `fina admin pair cfo` 等 | 與本機的 `npm run admin --` 相同 |
| `fina update` | 拉最新程式並重啟（不動 `.env` 與 `data/`） |
| `fina backup` | 把資料與金鑰打包到 `/root` |

金鑰放在主機上的 `/opt/fina/fina/.env`（權限 600，只有服務帳號讀得到）。**同一組 Telegram token 與信箱同時間只能有一個閘道在跑**，搬到主機前先把自己電腦上的關掉。

## 還沒做的事

- **附件的處理流程**：Fina 讀得到檔案，但還沒有「收到某類文件就做某件事」的流程（例如收到銀行對帳單就自動比對）。
- **給影城會計的個別提醒**：目前主動訊息只給主管與總部，不直接提醒負責的同仁。
- **Teams／LINE WORKS 轉接層**：正式環境建議的管道，尚未實作。
- **MCP 遠端連線與登入**：MCP 伺服器目前是 stdio，一個程序代表一位使用者。要讓 Claude 網頁版從專用主機連入，需改為 HTTP 傳輸並接上公司登入。
- **Vista／ERP 唯讀串接**（目前完全沒有連線，資料只來自同仁傳的檔案）：串接後進度可自動讀取過帳狀態，並做交件檢查（科目、試算平衡、內部往來）。
- **多人同時寫入**：目前以單一 JSON 檔原子寫入，同一時間多人回報可能互相覆蓋；上線前應改用資料庫。
