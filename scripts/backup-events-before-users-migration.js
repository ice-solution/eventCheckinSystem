/**
 * 遷移 Event.users → eventusers 前備份（rollback 用）
 *
 * Usage:
 *   node scripts/backup-events-before-users-migration.js
 *
 * Output:
 *   backups/event-users-migration-<stamp>/
 *     MANIFEST.json
 *     events/<eventId>.json   （完整 Event document，含 users）
 *     RESTORE.md
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

(async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGODB_URI_prod);
    const col = mongoose.connection.db.collection('events');

    const stamp = new Date()
        .toLocaleString('sv-SE', { timeZone: 'Asia/Hong_Kong', hour12: false })
        .replace(/[: ]/g, '-');
    const root = path.join(__dirname, '..', 'backups', `event-users-migration-${stamp}`);
    const eventsDir = path.join(root, 'events');
    fs.mkdirSync(eventsDir, { recursive: true });

    const events = await col.find({}).toArray();
    const manifest = {
        createdAt: new Date().toISOString(),
        createdAtHKT: stamp,
        dbName: mongoose.connection.name,
        eventCount: events.length,
        events: []
    };

    for (const ev of events) {
        const id = String(ev._id);
        const userCount = Array.isArray(ev.users) ? ev.users.length : 0;
        const guestCount = Array.isArray(ev.guestList) ? ev.guestList.length : 0;
        const file = path.join(eventsDir, `${id}.json`);
        fs.writeFileSync(file, JSON.stringify(ev));
        const size = fs.statSync(file).size;
        manifest.events.push({
            _id: id,
            name: ev.name || '',
            userCount,
            guestCount,
            file: `events/${id}.json`,
            bytes: size
        });
        console.log('backed up', id, ev.name, 'users=', userCount, 'bytes=', size);
    }

    fs.writeFileSync(path.join(root, 'MANIFEST.json'), JSON.stringify(manifest, null, 2));

    const restoreMd = `# Event users migration backup

Created: ${manifest.createdAt} (HKT folder: ${stamp})
DB: ${manifest.dbName}
Events: ${manifest.eventCount}

## Rollback（還原 Event.users）

1. **唔好**喺未確認 backup 完整前刪走 \`backups/\` 呢個目錄。
2. 用還原 script（會用呢份 backup 覆蓋各 event 嘅 \`users\` / \`guestList\`，並將 \`usersStorageMode\` 設返 \`embedded\`）：

\`\`\`bash
node scripts/rollback-event-users-from-backup.js ${path.basename(root)}
\`\`\`

3. 或者手動：對每個 \`events/<id>.json\`，用 Mongo 還原成個 document：

\`\`\`js
// mongosh / node：replaceOne by _id from backup JSON
\`\`\`

## 注意

- 呢份 backup 係遷移前嘅完整 Event snapshot。
- 遷移第一階段只會 **複製** users 去 \`eventusers\`，預設 **保留** \`Event.users\`（mode=\`dual\`）。
- 切去 \`collection\` 同清空 \`Event.users\` 係後續步驟，屆時仍可用本 backup rollback。
`;
    fs.writeFileSync(path.join(root, 'RESTORE.md'), restoreMd);

    console.log('\nBACKUP_ROOT', root);
    console.log('MANIFEST', path.join(root, 'MANIFEST.json'));
    await mongoose.disconnect();
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
