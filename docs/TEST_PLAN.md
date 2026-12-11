# TEST PLAN：Event.users → EventUser 抽離

**依據：** `docs/PRD.md` §13–14、`docs/TASKS.md`  
**規則：** Happy path **唔夠**。P0／P1 未全綠 → 唔可以 production；唔可以將相關 task 標 `[DONE]`。  
**缺陷追蹤：** 失敗寫入 `docs/BUGS.md`（現象／重現／嚴重級／關聯 task）。

---

## 0. 測試環境同資料

| 項目 | 要求 |
|------|------|
| 環境 | staging／本機連 **副本** DB；禁止未演練就直改 prod |
| 旗標 | 可切 `USERS_COLLECTION_MODE=off\|dual\|collection` |
| Fixture A | 細 event（<50 users）— 快速回歸 |
| Fixture B | 大 event（≥500，理想用 rsvp 論壇級）— 效能＋遷移 |
| Fixture C | 特製：重複 email 2+ 人、無 name 動態欄、applicationCompleted、已有 seating／winner／transaction.userId、badgeConfigId |
| 工具 | curl／Postman（`docs/iPad_API.postman_collection.json`）、Playwright（列表／報名）、並發腳本（下方） |

每次大階段（遷移後、dual、collection、回滾）留下：**筆數報告、抽樣 diff、關鍵 API latency、VersionError 計數**。

---

## 1. 優先級定義

| 級 | 意思 | 上線門檻 |
|----|------|----------|
| **P0** | 資料錯／錢／簽到／契約／不可回滾 | 必須全過 |
| **P1** | 營運常用功能壊 | 必須全過 |
| **P2** | 邊緣／體驗 | 記錄或豁免簽名 |

---

## 2. 遷移同資料完整性（P0）

| ID | 案例 | 步驟 | 預期 |
|----|------|------|------|
| M-01 | Dry-run | 遷移 `--dry-run` | 無寫入；報告筆數 |
| M-02 | 全量遷移 Fixture B | upsert 保留 `_id` | `count(Event.users)==count(EventUser)` per event |
| M-03 | `_id` 穩定 | 遷移前後抽 50 個 `_id` | 集合相等 |
| M-04 | 欄位抽樣 | email、name、isCheckIn、checkInAt、applicationCompleted、動態 form 欄、badgeConfigId | 逐欄一致 |
| M-05 | 重跑冪等 | 再跑一次遷移 | 無重複 document；count 不變 |
| M-06 | 空 users event | users=[] | 不炸；count 0 |
| M-07 | 損壞／缺 name 舊資料 | Fixture C | 腳本策略明確（skip／補名）；有報告 |
| M-08 | Reconcile | dual 一陣後跑 diff | 差異列表；上 collection 前必須空 |

---

## 3. 寫入路徑 — Happy + 負向（P0／P1）

### 3.1 報名／Application

| ID | 案例 | 預期 |
|----|------|------|
| W-01 | 公開免費報名成功 | EventUser 有新行；flag=dual 時 embedded 一齊有 |
| W-02 | Application 補填成功 | 只改該 user；`applicationCompleted=true` |
| W-03 | **並發** 20～50 人同時 submitApplication | **VersionError≈0**；每人最終 completed；無靜默丟資料 |
| W-04 | 已 completed 再提交 | 409／拒絕；資料唔被覆蓋 |
| W-05 | token 過期／偽造 | 403；無寫入 |
| W-06 | 關閉報名後 POST application | 403 REGISTRATION_CLOSED |
| W-07 | 鎖定欄位（已有值）被惡意改 | 伺服器拒絕覆寫 |

### 3.2 簽到／後台更新

| ID | 案例 | 預期 |
|----|------|------|
| W-10 | 單人 check-in／取消 | isCheckIn／checkInAt 正確 |
| W-11 | batch-checkin 混合已簽／未簽 | 計數正確；唔爆 |
| W-12 | **並發** 兩裝置改同一人不同欄 | 最後寫入可解釋；無整份 Event 鎖死其他人 |
| W-13 | 更新不存在 userId | 404 |
| W-14 | 缺 name 新增（validation） | 400／明確錯誤；唔寫半截 |
| W-15 | 刪除 user | EventUser 冇；seating userIds 清理行為與舊版一致 |

### 3.3 支付

| ID | 案例 | 預期 |
|----|------|------|
| W-20 | Stripe／Wonder 成功 webhook | Transaction paid + EventUser 建立；userId 寫回 |
| W-21 | 重放同一 webhook | 唔建立第二個 RSVP（冪等） |
| W-22 | $0／promo 免費票 | 有 EventUser；唔經閘道或走免費路徑 |
| W-23 | 同一 email 已有兩人時付款 | **用 transaction 對應資料新建／對準 userId**；唔亂 merge 去另一人 |

### 3.4 Import／Guest

| ID | 案例 | 預期 |
|----|------|------|
| W-30 | Excel 新增＋更新混合 | 筆數／欄位對；dual reconcile 空 |
| W-31 | Guest→RSVP email 已存在 | 與舊行為一致（拒絕或更新）— 要對現網行為 |
| W-32 | Import 中斷重跑 | 無災難性重複（定義清楚） |

---

## 4. 讀取路徑 — RSVP List／Report（P0／P1）

| ID | 案例 | 預期 |
|----|------|------|
| R-01 | `/events/:id` 首屏 Fixture B | 可接受時間；有 before／after 數字 |
| R-02 | DataTables 下一頁／最後一頁 | 資料正確；唔重複／唔缺 |
| R-03 | 搜尋 0 結果／特殊字元 | 空表；唔 500 |
| R-04 | 篩選已簽到 | 與 DB count 一致 |
| R-05 | Report 匯出含 seating_table／number | 與排座畫面一致 |
| R-06 | `/users/data` | JSON 完整或分頁契約（依 DESIGN_SPEC）與列表一致 |
| R-07 | 複製活動 | 新 event users 空；**唔刪**來源 EventUser |

---

## 5. iPad API + Postman（P0）

用 `docs/iPad_API.postman_collection.json` **全套跑**（login → users → CRUD → checkin → badge → stations → luckydraw）。

| ID | 案例 | 預期 |
|----|------|------|
| I-01 | GET users 列表 | 200；結構與文件一致；大名单可接受或已定分頁 |
| I-02 | GET／PUT／DELETE 單人 | 與後台同一人資料一致 |
| I-03 | POST 現場新增 | EventUser 可見於後台列表 |
| I-04 | PUT isCheckIn true／false | 進場狀態同步 |
| I-05 | GET badge | 圖有正確姓名／公司；錯 userId → 404 |
| I-06 | available-people | 不含已中獎（若舊邏輯如此）；來源係新 collection |
| I-07 | luckydraw 中獎／取消 | winners._id 仍對到 EventUser |
| I-08 | 分站 checkin 未進場 | 拒絕；已進場成功 |
| I-09 | 無 JWT／錯 event 權限 | 401／403 |
| I-10 | 文件 vs 實作 | `IPAD_API_DOCUMENTATION.md` 已更新且例子可跑 |

---

## 6. 抽獎／遊戲／郵件／排座／徽章／投票（P1）

| ID | 案例 | 預期 |
|----|------|------|
| X-01 | 後台 luckydraw 名單 | 人數合理；抽中後 winner 顯示正確 |
| X-02 | Game API 帶 eventUserId | `GAME_API_DOCUMENTATION` 路徑仍 work |
| X-03 | 發 welcome／invitation 用 userId | 寄對人；重覆 email 唔寄錯 |
| X-04 | 排座：有位 user 刪除後 | 座位／lookup 唔指屍；唔 500 |
| X-05 | Badge 測試用戶下拉／出圖 | 大名单可選；圖正確 |
| X-06 | Vote 用 email 搵人 | 重複 email 行為有文件／測試註明 |

---

## 7. 雙寫／模式切換／回滾（P0）

| ID | 案例 | 預期 |
|----|------|------|
| F-01 | mode=off | 行為與改前一致（基線） |
| F-02 | mode=dual 寫入 | collection 與 embedded 一致（reconcile 0） |
| F-03 | dual 下只修一邊模擬漂移 | reconcile 報出；有修補手順 |
| F-04 | 切 collection 讀 | 列表／iPad 只靠 EventUser |
| F-05 | **回滾演練** collection→off／dual 讀 embedded | 服務可恢復；資料唔丟（dual 期間） |
| F-06 | 清 embedded 之後誤設 off | 有保護／明確錯誤；唔靜默空名單 |

---

## 8. 效能同穩定（P1）

| ID | 案例 | 預期 |
|----|------|------|
| P-01 | Fixture B 列表 TTFB／全載 | 優於 baseline；記錄數字 |
| P-02 | 並發簽到 50 請求 | 無雪崩；錯誤率可接受 |
| P-03 | Import 1000 行 | 完成時間可接受；記憶體唔爆 |

---

## 9. 並發腳本要求（最低）

提交 Application／簽到並發時至少：

```text
- 預先建立 N 個未 completed application users（或 N 個未簽到）
- 同時 fire N 個 HTTP 請求（N≥20，建議 50）
- 統計：HTTP 500 數、VersionError log 數、最終 DB completed／checked-in 數
- 通過標準（collection／dual 單人 update 路徑）：VersionError = 0；最終狀態人數 = N
```

腳本可放 `tests/` 或 `scripts/load/`；QA 要留執行 log。

---

## 10. 簽核清單（Definition of Done）

- [ ] M-＊ P0 全過  
- [ ] W-＊ P0 全過（含 W-03 並發）  
- [ ] R-＊、I-＊ P0 全過（Postman 全綠）  
- [ ] F-05 回滾演練做過並記錄  
- [ ] PRD §13.8 grep gate 清乾淨或豁免有簽名  
- [ ] `IPAD_API_DOCUMENTATION.md` + Postman 已更新  
- [ ] `docs/BUGS.md` 無未關閉 P0  
- [ ] 產品／技術負責人簽名同意上線  

**未完成以上任何一項 = 未完成。**
