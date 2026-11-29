# Fina｜會計特助：月結追蹤與訊息閘道

提案書第一個上線功能的實作：結帳日曆（D-3 到 D+5）、各影城每日紅黃綠燈、延誤通知清單，以及關帳後的覆盤資料。以 MCP 伺服器形式提供，Claude 透過它讀寫 Fina 自己的進度追蹤表。

**這一版不連 Vista、不連 ERP、不碰錢。** 進度由同仁回報，與提案書「系統串接前先依同仁回報進度運作」一致。

## 快速開始

```bash
npm install
npm test          # 14 項測試：月結規則、MCP 端對端、三個訊息管道的模擬收發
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

### 目前的狀態

三個管道都以模擬的平台 API 與模擬的模型回應測試過（`test/gateway.test.ts`），**尚未用真實帳號連線測試**，因為需要上表的金鑰與一台持續運作的主機。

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

## 還沒做的事

- **主動發訊與排程**：閘道目前只回覆收到的訊息。每天自動寄出追蹤訊息、紅燈通知主管，會建在同一組轉接層上。目前 `npm run daily` 可印出同樣內容。
- **附件的處理流程**：收到的檔案已存檔並可讀圖片與 PDF，但還沒有「收到某類文件就做某件事」的流程；Excel 等格式尚未解析。
- **Teams／LINE WORKS 轉接層**：正式環境建議的管道，尚未實作。
- **MCP 遠端連線與登入**：MCP 伺服器目前是 stdio，一個程序代表一位使用者。要讓 Claude 網頁版從專用主機連入，需改為 HTTP 傳輸並接上公司登入。
- **Vista／ERP 唯讀串接**：串接後進度可自動讀取過帳狀態，並做交件檢查（科目、試算平衡、內部往來）。
- **多人同時寫入**：目前以單一 JSON 檔原子寫入，同一時間多人回報可能互相覆蓋；上線前應改用資料庫。
