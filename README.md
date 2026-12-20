# 🔔 搶答器 Buzzer HK

主持人同參賽者全部用瀏覽器，唔使安裝 App。伺服器係裁判：搶答次序按伺服器收到訊號嘅先後判定，唔靠各部手機時鐘。

## 點用

1. 主持人開啟網址，按「我係主持人，開新房」。
2. 主持人畫面顯示 QR code 同 6 位房號；參賽者掃 QR（或輸入房號），填組名加入。
3. 主持人見到各組在線狀態，按「開始搶答」解鎖。未開始就撳掣會偷步鎖定（預設 3 秒，可調）。
4. 第一個撳掣嘅組別即時喺主持人畫面大字顯示，連同第 2、3 位次序同相差時間；其他組畫面自動鎖定。
5. 主持人按「答對加分」（預設 +10，可調）去下一題，或「答錯，開放下一位」俾排第二嘅組答；冇其他組撳過就自動重新開放搶答。
6. 分數、紀錄、移除組別、改分都喺主持人畫面處理。參賽者重新整理頁面會自動重返同一組。

## 兩版

### 雲端即時版（主持人 iPad 就得）

Cloudflare Workers + Durable Objects（每間房一個 Durable Object 做裁判），前端係 Workers 靜態資產。要有互聯網；同一 Wi-Fi 延遲更低。

部署：`npm install && npx wrangler deploy`，或 push 上 GitHub 由 Actions 自動部署（需 repo secrets `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`）。

### 本地網絡版（無互聯網後備）

主持人用一部電腦運行伺服器，其他人連同一 Wi-Fi 用瀏覽器開：

```bash
node local/server.mjs
```

畫面會印出主持人同參賽者要開嘅網址（例如 `http://192.168.1.10:8787`）。需要 Node.js 18+，唔使安裝任何套件。Mac 可雙擊 `start-local.command`，Windows 雙擊 `start-local.bat`。

## 測試

```bash
node test/test.mjs
```

涵蓋：開房、加入、重名拒絕、偷步鎖定、搶答次序同時間差、答錯開放下一位、答對加分、重返房間、雲端版防搶房。

## 注意

- 房號 6 位，主持人權限用隨機 token 保護；參賽者只知房號先入到。
- 雲端版房間資料存喺 Durable Object；本地版資料只喺伺服器記憶體，停機即消失。
- QR code 產生器：qrcode-generator by Kazuhiko Arase（MIT）。
