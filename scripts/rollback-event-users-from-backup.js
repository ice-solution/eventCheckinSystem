/**
 * 由 backups/event-users-migration-<stamp>/ 還原 Event.users / guestList，
 * 並將 usersStorageMode 設返 embedded。
 *
 * Usage:
 *   node scripts/rollback-event-users-from-backup.js event-users-migration-2026-12-18-...
 *   node scripts/rollback-event-users-from-backup.js event-users-migration-... --drop-eventusers
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

(async () => {
    const stampOrDir = process.argv[2];
    const dropEventUsers = process.argv.includes('--drop-eventusers');
    if (!stampOrDir) {
        console.error('Usage: node scripts/rollback-event-users-from-backup.js <backup-folder-name> [--drop-eventusers]');
        process.exit(1);
    }

    const root = path.isAbsolute(stampOrDir)
        ? stampOrDir
        : path.join(__dirname, '..', 'backups', stampOrDir);
    const manifestPath = path.join(root, 'MANIFEST.json');
    if (!fs.existsSync(manifestPath)) {
        console.error('MANIFEST not found:', manifestPath);
        process.exit(1);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    console.log('Restoring from', root, 'events=', manifest.eventCount);

    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGODB_URI_prod);
    const col = mongoose.connection.db.collection('events');

    for (const item of manifest.events || []) {
        const file = path.join(root, item.file);
        const ev = JSON.parse(fs.readFileSync(file, 'utf8'));
        const id = ev._id;
        // restore users + guestList + clear migration flags
        const $set = {
            users: ev.users || [],
            guestList: ev.guestList || [],
            usersStorageMode: 'embedded',
            modified_at: new Date()
        };
        const $unset = { usersMigratedAt: '' };
        const r = await col.updateOne(
            { _id: typeof id === 'string' ? new mongoose.Types.ObjectId(id) : id },
            { $set, $unset }
        );
        console.log(
            'restored',
            item._id,
            item.name,
            'users=',
            (ev.users || []).length,
            'matched=',
            r.matchedCount,
            'modified=',
            r.modifiedCount
        );
    }

    if (dropEventUsers) {
        const names = (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name);
        if (names.includes('eventusers')) {
            await mongoose.connection.db.collection('eventusers').drop();
            console.log('Dropped collection eventusers');
        } else {
            console.log('eventusers collection not present');
        }
    } else {
        console.log('Kept eventusers collection (pass --drop-eventusers to drop)');
    }

    console.log('ROLLBACK done. Restart/reload app if needed.');
    await mongoose.disconnect();
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
