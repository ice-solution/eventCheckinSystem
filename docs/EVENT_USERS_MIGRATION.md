# Event.users → `eventusers` collection 遷移

## 目標

把嵌喺 `Event.users[]`（同日後 `guestList`）嘅 RSVP 用戶拆去獨立 collection `eventusers`，避免每次簽到／開頁都拉成份 1MB+ Event document。

## 階段

| 階段 | 狀態 | 內容 |
|------|------|------|
| 0 Backup | ✅ script | `scripts/backup-events-before-users-migration.js` |
| 1 DB copy | ✅ script | 複製去 `eventusers`，`usersStorageMode=dual`，**保留** `Event.users` |
| 2 Code dual-read/write | ✅ | 讀寫 call site 改走 `utils/eventUsers.js` helpers（dual 仍 dual-write） |
| 3 Cutover | ✅ | `usersStorageMode=collection`，`$unset` Event.users（2026-12-19） |
| Rollback | ✅ script | `scripts/rollback-event-users-from-backup.js` |

## 安全原則

1. **一定先 backup** 再 migrate。
2. 第一階段只 **複製**，唔刪 `Event.users` → 舊 code 仍然可以跑。
3. Rollback：用 backup 覆蓋返 `users` / `guestList`，mode 設返 `embedded`；可選 `--drop-eventusers`。

## 指令

```bash
# 1) Backup
node scripts/backup-events-before-users-migration.js
# → backups/event-users-migration-<stamp>/

# 2) Copy to eventusers（dual）
node scripts/migrate-event-users-to-collection.js

# 3) Cutover（先 dry-run，再 --confirm）
node scripts/cutover-event-users-to-collection.js
node scripts/cutover-event-users-to-collection.js --confirm --resync

# Rollback（用返 backup 資料夾名）
node scripts/rollback-event-users-from-backup.js event-users-migration-<stamp>
# 連 eventusers collection 都 drop：
node scripts/rollback-event-users-from-backup.js event-users-migration-<stamp> --drop-eventusers
```

### Cutover 完成後必做

1. **Deploy 已改 EventUser 讀寫嘅 code**（否則舊 code 讀 `Event.users` 會空）。
2. 清 `tmp/event-doc-cache/`（script 會清；server 亦要清／重啟）。
3. Smoke：`/events/list`、賓客頁、iPad GET users、抽樣簽到／改資料。

## 新 model

- `model/EventUser.js` → collection `eventusers`
- 欄位：原 embedded user 全部（`strict: false`）+ `eventId` + `listType`（`rsvp`|`guest`）
- **保留原 `_id`**（winners / stationCheckIns / seating 引用唔變）

## Event 新欄位

- `usersStorageMode`: `embedded` | `dual` | `collection`
- `usersMigratedAt`: Date

## 為什麼拆咗 EventUser 仲係慢？

**根因唔係 3000 人太多，而係 dual 期間 `Event.users` 仍然嵌喺 Event document（Main ~1.6MB）。**

- 多數後台頁以前用 `Event.findById(eventId)` **無** `.select('-users')` → 每次開頁都由 Atlas 拉成份 1.6MB（可 10s+）。
- EventUser 只幫到已改走 `getEventLean` 嘅路徑（賓客表、iPad list）；獎品／Badge／FormConfig／設定頁唔使名單都照拉 users。
- 修法：唔使名單嘅頁用 `getEventMeta()`（永遠 `-users -guestList`）；真正要名單先 `getEventLean`／EventUser。
- 最終要快：cutover `usersStorageMode=collection` 並 `$unset` Event.users，大 document 先會消失。

## 讀寫層（階段 2）

| API | 用途 |
|-----|------|
| `utils/eventUsers.js` | `listRsvpUsers` / `loadEventLeanWithUsers` / `updateRsvpUserFields` / `upsertRsvpUser` / dual sync helpers |
| `utils/eventDocCache.getEventLean` | dual/collection 時由 EventUser hydrate `users` |
| `utils/linkedCheckIn` | locate／list／`$set` 更新走 EventUser + dual-write |
| create／delete | `addUserToEvent`、payment、import、iPad delete、batch delete → sync EventUser |

**階段 2 helpers**：`addRsvpUser`／`removeRsvpUsers`／`updateRsvpUserFields`／`getRsvpUsers`／`replaceRsvpUsers`／`findRsvpUserInEvent` 等。Cutover（階段 3）前確認 production smoke：報名、簽到、import、抽獎、遊戲積分。

## 注意

- 舊 `model/User.js` 係另一套（全域 email unique），**唔好**同 `EventUser` 撈亂。
- `backups/` 已加入 `.gitignore`，唔會 push 上 git；請自行留低本機／server 副本。
- Deploy 後建議清一次 `eventDocCache`（或等 TTL），避免舊 cache 仍係 embedded-only snapshot。
