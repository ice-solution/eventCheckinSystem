# PRD：Event.users 抽離為獨立 Collection

**狀態：** Draft（PM 階段，已補全影響面稽核）  
**日期：** 2026-12-10（修訂：全庫 users 觸點 + 非 happy-path 測試）  
**觸發原因：** production `solution-nvl` error log 大量 `VersionError`；`/events/:id` 載入慢（單 document 嵌入数百～上千 RSVP）。  
**範圍產品：** EventCheckinSystem（Node.js + Express + MongoDB）  
**本 PRD 唔包含：** UI 視覺重設計；OCPP／CitrineOS（與本系統無關）。  
**強制配套文件：** `docs/TEST_PLAN.md`（未通過唔可以標 task `[DONE]`）

---

## 1. 問題陳述

而家每位活動嘅 RSVP 來賓全部嵌喺 `Event.users[]`（同一 MongoDB document）。

後果：

1. **並發寫入衝突（VersionError）**  
   Application 補填、簽到、匯入、排座 companion、付款回寫等，全部係「讀成份 Event → 改一個 user → `event.save()`」。多人同時操作會搶 `__v`，後到者失敗。
2. **讀取／頁面慢**  
   `/events/:id` 每次拉成份 Event（含全部 users）再 SSR 成大表（千人級可達 MB 級 HTML），同 index 無關。
3. **擴展性差**  
   Document 越大，任何小更新成本越高；接近 BSON 上限風險上升。

目標：將 RSVP user **抽離成獨立 collection**，寫入只改單一 user document，讀取可分頁／按需查詢，從根減少 VersionError 同頁面慢。

---

## 2. 目標（Goals）

| ID | 目標 | 成功標準 |
|----|------|----------|
| G1 | 消除（或大幅減少）因改單一 RSVP 引起嘅 Event `VersionError` | Application 補填、簽到、單人欄位更新改為更新 User collection；高峰並發下 VersionError 次數接近 0（改 Event 本體嘅操作除外） |
| G2 | `/events/:id`（RSVP 列表）可接受效能 | 首屏可於合理時間載入（建議首屏 ≤ 200～500 列或 server-side 分頁）；唔再一次 SSR 全部 users HTML |
| G3 | 保留現有業務行為 | 報名、application、簽到、抽獎、徽章、郵件／SMS、支付回寫、iPad API、linked check-in、排座 `userIds` 仍可用；**user `_id` 遷移後保持不變** |
| G4 | 可回滾／可分階段上線 | 雙寫或 feature flag；遷移腳本可重跑、可驗證筆數 |

---

## 3. 非目標（Non-Goals）— 第一期不做

- 唔拆 `guestList`（可留 Event 內；第二期再考慮）
- 唔拆 `winners`／`scanPointUsers`／`PaymentTickets`／Vote document（Vote 有自己 VersionError，另案處理）
- 唔一次過改晒全部前端 DataTables 為全新 SPA
- 唔做跨 event 全域「同一 email 一個帳號」（仍係 per-event RSVP）
- 唔喺本階段優化 luckydraw Socket 協議

---

## 4. 建議資料模型

### 4.1 新 Collection：`EventUser`（名稱暫定；實作時可叫 `RsvpUser`／沿用擴充 `User`）

每個 document = 一個活動嘅一位 RSVP。

**必填／核心欄位：**

- `_id`：ObjectId（**必須沿用**原 `Event.users[]._id`，避免破壞 seating／transaction／winner／emailRecord 參照）
- `eventId`：ObjectId，ref Event，**indexed**
- 現有 userSchema 欄位：`name`, `email`, `phone`, `company`, `isCheckIn`, `checkInAt`, `create_at`, `modified_at`, `role`, `paymentStatus`, `applicationCompleted`, `badgeConfigId`, 以及 `strict: false` 動態 form 欄位
- 可選：`source`（`register`｜`import`｜`admin`｜`payment`｜`application`）方便稽核

**建議 Index：**

- `{ eventId: 1, create_at: -1 }`
- `{ eventId: 1, email: 1 }`
- `{ eventId: 1, isCheckIn: 1 }`
- 唯一約束（可選、第二期）：`{ eventId: 1, email: 1 }` unique sparse（要處理共用公司 email，未必第一期上）

### 4.2 Event document 變化

- **過渡期：** 仍可保留 `users[]`（雙寫或只讀快取），加 flag 例如 `usersStorage: 'embedded' | 'collection' | 'dual'`
- **完成期：** 移除或清空 `Event.users`；Event 只保留活動設定、seating、winners（仍存 userId 參照）、票券等

### 4.3 受影響參照（必須保持 `_id` 穩定）

| 位置 | 用法 |
|------|------|
| `seatingArrangement.tables[].userIds` | 字串／ObjectId 指 RSVP |
| `seatingArrangement.seatStartByUserId` / `companionByUserId` | key = userId |
| `winners[]._id` | 中獎者 |
| `Transaction.userId` | 付款對應 RSVP |
| `EmailRecord.userId` | 郵件追蹤 |
| Linked check-in | 跨 event 找同一 userId |
| Badge／iPad／QR | `/events/:eventId/badges/:userId` |

---

## 5. 架構方針

```
寫入熱路徑（單人）          讀取熱路徑（列表）
─────────────────          ─────────────────
Application 補填    ──►    EventUser.updateOne
簽到／改欄位        ──►    EventUser.updateOne
公開報名／匯入      ──►    EventUser.insertMany / create
支付 webhook 建人   ──►    EventUser.create

/events/:id 列表    ──►    EventUser.find({eventId}).skip().limit()
                              或 DataTables serverSide ajax
抽獎候選人          ──►    EventUser.find({eventId, …filter})
iPad 搜人           ──►    EventUser.find({eventId, $or: […]})
```

**原則：**

1. **Adapter 層**（例如 `services/eventUserStore.js`）：業務 controller 唔直接假設 `event.users`；統一 `getUsersByEvent`、`getUserById`、`updateUser`、`createUser`。
2. **先雙讀／雙寫，再切讀，再停寫 embedded，最後清資料。**
3. 改 Event 本體（名、設定、seating 整表儲存）仍用 Event.save；但**唔好**再為咗改一個 RSVP 而 save 成份 Event。

---

## 6. 遷移策略

### Phase A — 準備
- 新增 `EventUser` model + indexes
- Adapter 介面；feature flag `USERS_COLLECTION_ENABLED`

### Phase B — 遷移現有資料
- 腳本：每個 Event，將 `users[]` upsert 去 `EventUser`（保留 `_id`、寫入 `eventId`）
- 驗證：每 event `Event.users.length === EventUser.countDocuments({eventId})`
- 抽樣比對 email／isCheckIn／applicationCompleted

### Phase C — 雙寫
- 所有 create／update／delete RSVP 同時寫 collection +（暫）embedded
- 讀：flag 控制仍讀 embedded 或改讀 collection

### Phase D — 切讀
- `/events/:id`、iPad、luckydraw list、report、badge test users 改讀 collection
- 列表改分頁或 server-side DataTables（見 DESIGN_SPEC）

### Phase E — 停雙寫 + 清理
- 只寫 collection
- 清空 `Event.users`（或 archive）；監控錯誤率
- 文件更新（CLAUDE.md／API docs）

**回滾：** flag 切回讀 embedded；雙寫期間 embedded 仍新。

---

## 7. 功能需求（Functional）

| ID | 需求 |
|----|------|
| F1 | 公開報名／免費票／付費成功後建立 RSVP → 寫入 EventUser |
| F2 | Application token 補填 → `updateOne` 該 EventUser，唔 `event.save()` 整份 |
| F3 | 後台改欄位、簽到、batch check-in → 更新 EventUser |
| F4 | Import／Guest→RSVP → bulk insert EventUser |
| F5 | 刪除 user／batch delete → 刪 EventUser，並清理 seating 參照（與而家行為一致） |
| F6 | 列表、匯出 report、抽獎名單、徽章測試用戶、linked check-in 查詢改經 Adapter |
| F7 | 遷移腳本 + dry-run + 驗證報告 |
| F8 | Feature flag 可按環境開關 |

---

## 8. 非功能需求

| ID | 需求 |
|----|------|
| NF1 | 單人更新 P95 明顯低於而家整份 Event save |
| NF2 | 遷移可於維護窗重跑；唔丟失 `_id` |
| NF3 | 唔破壞現有 QR／userId 深連結 |
| NF4 | 錯誤要有明確 log（eventId、userId、操作），方便對照 VersionError 是否消失 |

---

## 9. 風險同緩解

| 風險 | 緩解 |
|------|------|
| 漏改某條 `event.users` 路徑 | 見 §13 觸點清單；完工前強制 `rg` gate；Adapter 為唯一寫入口 |
| seating／winner／transaction 斷參照 | 遷移**必須保留** `_id`；對照 TEST_PLAN 參照完整性 |
| 雙寫不一致 | reconcile 腳本；切 `collection` 前差異必須 = 0 |
| 列表 UI 大改影響營運 | 先 API 分頁、DataTables serverSide，版面盡量不變 |
| iPad／Postman 契約 silently 變 | URL／欄位保持兼容；文件 + Postman 同步；契約測試 |
| 共用 email 用 email 搵人搵錯 | 一律優先 `_id`／`transaction.userId` |
| 只測 happy path 就上線 | **禁止**；必須跑完 `docs/TEST_PLAN.md` |
| guestList 仍嵌入 | 第一期接受；第二期另開 PRD |
| 現有 `model/User.js`（email unique 全域）撞名 | **唔好**直接 reuse；用新 model `EventUser` |

---

## 10. 驗收標準（Acceptance）

1. 選定測試 event（≥500 users）遷移後筆數一致、抽樣欄位一致。
2. 並發模擬 N 人同時 application／簽到：因單人 RSVP 引起嘅 Event VersionError ≈ 0。
3. `/events/:id` 首屏載入時間明顯改善（記錄 before／after）。
4. **`docs/TEST_PLAN.md` 全部 P0／P1 通過**（含負向、並發、回滾、iPad Postman）；P2 有記錄或豁免。
5. Flag 可回滾到 embedded 讀取；回滾演練做過一次。
6. 完工 `rg` gate：業務路徑唔再未經 Adapter 直接 `users.push`／成份 save 改單人（flag=off shim 除外）。

---

## 11. 建議工序總覽

1. **PM** → PRD + TASKS + TEST_PLAN
2. **UI/UX** → `docs/DESIGN_SPEC.md`
3. **Dev** → TASKS T0→T5
4. **QA** → 執行 TEST_PLAN；`docs/BUGS.md` 直至 `[DONE]`

---

## 12. 開放決策（實作前確認）

1. Collection 命名：建議 **`EventUser`**（唔用現有 `model/User.js`）
2. 列表：建議 server-side DataTables，唔整頁重寫
3. Unique email index：第一期 **否**（共用公司 email）
4. `guestList`：第二期

---

## 13. 全庫影響面稽核（Impact Matrix）— 2026-12-10

> 凡讀寫 RSVP 來賓都要經 Adapter。漏一條 = 雙寫漂移或上線後搵唔到人。

### 13.1 後台 RSVP List／Check-in（P0）

| 觸點 | 路徑／檔案 | 未改後果 |
|------|------------|----------|
| RSVP 列表 SSR | `GET /events/:eventId` → `getEventUsersByEventID` → `users.ejs` | 仍然慢；讀舊資料 |
| Users JSON | `GET /events/:eventId/users/data` | 空／舊 |
| 單人／批量簽到 | `PUT .../checkin`、`batch-checkin`、`PUT .../users/:id` | 簽到失敗／VersionError |
| 刪除／批量刪 | delete APIs | 只刪一邊 |
| 掃瞄簽到頁 | `views/admin/scan_checkin.ejs` | 名單錯 |
| 文件 | `CHECKIN_API_DOCUMENTATION.md` | 文件脫節 |

### 13.2 公開報名／Application／Custom form（P0）

| 觸點 | 檔案／路由 | 未改後果 |
|------|------------|----------|
| 公開免費報名 | `publicRegister` → `addUserToEvent` | 新人唔入 collection |
| Application 開表／提交 | `renderApplicationForm`／`submitApplicationForm` | VersionError 重災；補填失敗 |
| Custom form | FormConfig／websites | 漏寫 |
| Success／QR | `routes/websites.js` `users.id` | 成功頁壊 |

### 13.3 支付回寫（P0）

| 觸點 | 檔案 | 未改後果 |
|------|------|----------|
| Stripe／Wonder → 建 RSVP | `users.push` in checkout／webhook | 付咗錢無 RSVP |
| $0 免費票 | `completeFreePaymentTicketRegistration` | 同上 |
| Transaction.userId | `model/Transaction.js` | 重覆 email 對錯人 |
| 文件 | `STRIPE_WEBHOOK_SETUP.md`、`WONDER_PAYMENT.md` | 過期 |

### 13.4 Import／Guest／Report／腳本（P0/P1）

| 觸點 | 檔案 | 未改後果 |
|------|------|----------|
| Excel import | `importController.js` | 只寫一邊 |
| Guest → RSVP | `addGuestToRSVP` | 轉換失敗 |
| Report | `buildEventCheckInReportData` | 報告缺人 |
| 維運腳本 | `update-users-remarks-from-xlsx.js`、`send_welcome_emails.js`、`export-event-to-db.js` | 改錯庫 |

### 13.5 iPad API + Postman（P0 契約）

必須保持 URL 兼容並跑 Collection：

| 方法 | URL |
|------|-----|
| GET | `/api/ipad/events/:eventId/users` |
| GET/PUT/DELETE | `/api/ipad/events/:eventId/users/:userId` |
| POST | `/api/ipad/events/:eventId/users` |
| GET | `.../users/:userId/badge` |
| GET | `.../luckydraw/available-people` |
| POST/DELETE | `.../luckydraw` |
| 分站 checkin | 依賴已 `isCheckIn` 嘅 RSVP |

同步更新：`docs/iPad_API.postman_collection.json`、`IPAD_API_DOCUMENTATION.md`。

### 13.6 抽獎／遊戲／積分／徽章／郵件／投票／排座／複製（P0/P1）

| 觸點 | 檔案 |
|------|------|
| Luckydraw／winners | `eventsController`、`ipadApi` |
| Game | `gameController.js`（`event.users.id`） |
| Leaderboard／points | `eventsController` |
| Badge | `badgeController.js` |
| Email 預覽／發送 | `emailTemplateController.js` |
| Vote by email | `voteController.js`（共用 email 邊界） |
| Seating userId 校驗 | seating controllers |
| Station check-in | `stationCheckinController.js` |
| copyEvent | 確認 `users: []` 唔誤傷 collection |
| Template vars | `replaceTemplateVariables.js` |

### 13.7 第一期唔搬但要知

- `guestList`、`winners`、`scanPointUsers`、`PaymentTickets`
- Vote document VersionError（另案）
- Socket 協定本身（資料源要改）

### 13.8 完工 Grep Gate

```bash
rg -n "users\.push|users\.splice|event\.users\.id|eventDoc\.users" controllers routes utils
```

每個 hit：已 Adapter／刻意豁免／測試檔。未清唔標 T5 DONE。

---

## 14. 測試策略

詳見 **`docs/TEST_PLAN.md`**。禁止只交 happy path。必須含並發、雙寫漂移、回滾、重複 email、缺 name、application 已完成再交、付款後無 user、刪人後 seating／winner、iPad Postman、分頁邊界。
