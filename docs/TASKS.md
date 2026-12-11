# TASKS：Event.users 抽離為獨立 Collection

依據：`docs/PRD.md`（含 §13 Impact Matrix）、`docs/TEST_PLAN.md`  
格式：`- [ ] [TODO] …` → Dev 完成後 `[READY_FOR_QA]` → **通過 TEST_PLAN 對應項** 先可以 `[DONE]`

**硬性規則：** Happy path 通過 **唔等於** DONE。每個 task 嘅「QA 門檻」要勾。

---

## 任務列表（請按順序）

- [ ] [TODO] **T0 — 觸點鎖定（Inventory freeze）**  
  以 PRD §13 為準，產出／更新「檔案×操作」清單（可附喺本檔或 `docs/USERS_TOUCHPOINTS.md`）；對每個觸點標 `read`／`write`／`delete`／`docs`。Dev 開始改碼前 review 一次。  
  **完成定義：** 清單覆蓋 RSVP list、check-in API、application、webhook、import、iPad+Postman、luckydraw、game、email、seating、station、badge、report、維運腳本、copyEvent。  
  **QA 門檻：** 無（文件 task）；但漏項之後發現要補回清單並加 TEST_PLAN case。

- [ ] [TODO] **T1 — EventUser model + Adapter + feature flag**  
  新增 `EventUser`（**唔 reuse** 現有全域 `model/User.js`）；indexes；`services/eventUserStore.js`；`USERS_COLLECTION_MODE=off|dual|collection`。`off` 行為與改前一致。  
  **完成定義：** 單元測試：off／dual／collection 基本 CRUD；接口唔強迫 controller 碰 `event.users`。  
  **QA 門檻：** TEST_PLAN F-01；單元測試綠。

- [ ] [TODO] **T2 — 遷移腳本 + 驗證報告**  
  Upsert 保留 `_id`；`--dry-run`；每 event count＋欄位抽樣；冪等重跑。  
  **完成定義：** Fixture B 報告通過。  
  **QA 門檻：** TEST_PLAN M-01～M-08（M-08 可喺 dual 後再跑）。

- [ ] [TODO] **T3 — 寫入熱路徑改經 Adapter（雙寫）**  
  **必須改盡 PRD §13.2–13.4 寫入點：** application、addUser、check-in／batch、delete、import、guest→RSVP、free ticket、paid webhook、ipad POST/PUT/DELETE users。Embedded 唔再靠「成份 Event save 搶 version」作為唯一寫法（dual 可用原子更新或可接受短期雙寫策略，但要測並發）。  
  **完成定義：** §13 寫入表逐項打勾；grep 裸 `users.push` 只剩 shim／migration。  
  **QA 門檻：** TEST_PLAN W-01～W-32 中所有 **P0**（尤其 **W-03 並發**、W-20～W-23 支付）；I-03／I-04。

- [ ] [TODO] **T4 — 讀取熱路徑 + RSVP 列表分頁 + iPad／文件**  
  讀經 Adapter：`/events/:id`、`users/data`、report、badge test users、luckydraw available-people、station、game、email 搵人、seating 校驗。列表 server-side（`DESIGN_SPEC.md`）。更新 `IPAD_API_DOCUMENTATION.md` + `docs/iPad_API.postman_collection.json` + `CHECKIN_API_DOCUMENTATION.md`（如契約有變要注明兼容）。  
  **完成定義：** Fixture B 列表明顯加快；Postman collection 可跑。  
  **QA 門檻：** TEST_PLAN R-＊ P0、I-01～I-10 全套、X-01～X-05 P1、P-01。

- [ ] [TODO] **T5 — 停雙寫、清空 embedded、grep gate、監控**  
  預設 `collection`；停寫 embedded；清／archive；reconcile；回滾手順文件化；`CLAUDE.md` 更新。跑 PRD §13.8 grep gate。  
  **完成定義：** 新流量只靠 EventUser；回滾演練記錄存檔。  
  **QA 門檻：** TEST_PLAN F-04～F-06、§10 簽核清單全部勾選；`docs/BUGS.md` 無未關 P0。

---

## 階段關卡（Orchestrator）

| 階段 | 文件 | 狀態 |
|------|------|------|
| PM | `docs/PRD.md` + `docs/TASKS.md` + `docs/TEST_PLAN.md` | ✅ 本輪完成 |
| UI/UX | `docs/DESIGN_SPEC.md` | ⏳ 下一步（列表分頁＋iPad 回應 shape） |
| Dev | T0→T5 | ⏳ |
| QA | 執行 TEST_PLAN + `docs/BUGS.md` | ⏳ |

---

## 下一步提示

1. 請 **`/uiux-agent`** 寫 `docs/DESIGN_SPEC.md`（RSVP list server-side、iPad GET users 是否維持全量陣列兼容）。  
2. 之後 **`/dev-agent`** 由 **T0** 開始；每個 task 變 READY_FOR_QA 時，QA **必須**跟 TEST_PLAN 門檻，禁止只報 happy path。
