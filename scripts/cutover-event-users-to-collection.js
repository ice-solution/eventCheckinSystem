/**
 * 階段 3 Cutover：usersStorageMode=collection，並 $unset Event.users。
 * guestList 暫時保留（未拆）。
 *
 * 安全：
 *   1) 預設 --dry-run，只核對人數、唔改 DB
 *   2) 真跑要加 --confirm
 *   3) 建議先跑 backup script
 *
 * Usage:
 *   node scripts/cutover-event-users-to-collection.js
 *   node scripts/cutover-event-users-to-collection.js --eventId=6a9053...
 *   node scripts/cutover-event-users-to-collection.js --confirm
 *   node scripts/cutover-event-users-to-collection.js --eventId=... --confirm --resync
 *
 * --resync：cutover 前用 embedded users 再 upsert 一次 EventUser（擋 dual 期間漏 sync）
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Event = require('../model/Event');
const EventUser = require('../model/EventUser');

function parseArgs(argv) {
    const out = { eventId: null, confirm: false, resync: false, dryRun: true };
    for (const a of argv.slice(2)) {
        if (a === '--confirm') {
            out.confirm = true;
            out.dryRun = false;
        } else if (a === '--resync') out.resync = true;
        else if (a === '--dry-run') out.dryRun = true;
        else if (a.startsWith('--eventId=')) out.eventId = a.slice('--eventId='.length);
    }
    return out;
}

function toPlainUser(u) {
    if (!u) return null;
    return typeof u.toObject === 'function' ? u.toObject({ minimize: false }) : { ...u };
}

async function resyncFromEmbedded(eventId, users) {
    const ops = (users || []).map((u) => {
        const plain = toPlainUser(u);
        if (!plain || !plain._id) return null;
        const { _id, ...rest } = plain;
        return {
            replaceOne: {
                filter: { _id },
                replacement: {
                    _id,
                    eventId,
                    listType: 'rsvp',
                    ...rest
                },
                upsert: true
            }
        };
    }).filter(Boolean);

    const BATCH = 500;
    for (let i = 0; i < ops.length; i += BATCH) {
        await EventUser.bulkWrite(ops.slice(i, i + BATCH), { ordered: false });
    }
}

(async () => {
    const args = parseArgs(process.argv);
    const uri = process.env.MONGODB_URI || process.env.MONGODB_URI_prod;
    if (!uri) {
        console.error('Missing MONGODB_URI');
        process.exit(1);
    }

    await mongoose.connect(uri);
    console.log('Connected. dryRun=', args.dryRun, 'confirm=', args.confirm, 'resync=', args.resync);

    const filter = args.eventId
        ? { _id: args.eventId }
        : { usersStorageMode: { $in: ['dual', 'collection'] } };

    const events = await Event.find(filter).select({
        name: 1,
        users: 1,
        usersStorageMode: 1,
        usersMigratedAt: 1
    });
    console.log('Events to consider:', events.length);

    const report = [];
    let ok = 0;
    let fail = 0;

    for (const ev of events) {
        const eventId = ev._id;
        const embeddedCount = Array.isArray(ev.users) ? ev.users.length : 0;
        const colCount = await EventUser.countDocuments({ eventId, listType: 'rsvp' });
        const mode = ev.usersStorageMode || 'embedded';

        const row = {
            eventId: String(eventId),
            name: ev.name || '',
            mode,
            embeddedCount,
            colCount,
            status: 'pending'
        };

        console.log(`\n→ ${row.eventId} ${row.name}`);
        console.log(`  mode=${mode} embedded=${embeddedCount} eventusers=${colCount}`);

        if (mode === 'collection' && embeddedCount === 0) {
            row.status = 'already_collection';
            console.log('  already collection (users empty)');
            report.push(row);
            ok++;
            continue;
        }

        // 允許 EventUser 多過 embedded（dual 期間新報名可能只寫咗一邊，或 embedded 已部分清）
        // 唔允許 EventUser 少過 embedded（會丟資料）
        if (colCount < embeddedCount) {
            if (args.resync && embeddedCount > 0) {
                console.log('  resync from embedded → EventUser …');
                if (!args.dryRun) {
                    await resyncFromEmbedded(eventId, ev.users);
                }
                const after = args.dryRun ? embeddedCount : await EventUser.countDocuments({ eventId, listType: 'rsvp' });
                console.log('  after resync eventusers=', after);
                if (!args.dryRun && after < embeddedCount) {
                    row.status = 'FAIL_resync_count';
                    fail++;
                    report.push(row);
                    console.error('  VERIFY FAIL after resync');
                    continue;
                }
            } else {
                row.status = 'FAIL_count_mismatch';
                fail++;
                report.push(row);
                console.error('  FAIL: eventusers < embedded — 用 --resync 或先跑 migrate script');
                continue;
            }
        }

        if (args.dryRun) {
            row.status = 'dry_run_ok';
            console.log('  DRY-RUN OK（加 --confirm 先會 unset）');
            report.push(row);
            ok++;
            continue;
        }

        // 真 cutover
        if (args.resync && embeddedCount > 0) {
            console.log('  final resync before unset …');
            await resyncFromEmbedded(eventId, ev.users);
        }

        const verify = await EventUser.countDocuments({ eventId, listType: 'rsvp' });
        if (verify < embeddedCount) {
            row.status = 'FAIL_pre_unset';
            fail++;
            report.push(row);
            console.error('  abort: eventusers still < embedded', verify, embeddedCount);
            continue;
        }

        await Event.updateOne(
            { _id: eventId },
            {
                $set: {
                    usersStorageMode: 'collection',
                    usersMigratedAt: new Date()
                },
                $unset: { users: '' }
            }
        );

        const check = await Event.findById(eventId).select('users usersStorageMode').lean();
        const left = check && Array.isArray(check.users) ? check.users.length : 0;
        if (check.usersStorageMode !== 'collection' || left > 0) {
            row.status = 'FAIL_post_unset';
            fail++;
            report.push(row);
            console.error('  post-check FAIL', check.usersStorageMode, 'usersLeft=', left);
            continue;
        }

        row.status = 'cutover_ok';
        row.colCount = verify;
        row.embeddedCount = 0;
        ok++;
        report.push(row);
        console.log('  CUTOVER OK → collection, users unset; eventusers=', verify);
    }

    // 清本地 cache（若有）
    const cacheDir = path.join(__dirname, '..', 'tmp', 'event-doc-cache');
    if (!args.dryRun && fs.existsSync(cacheDir)) {
        for (const f of fs.readdirSync(cacheDir)) {
            if (!f.endsWith('.json')) continue;
            if (args.eventId && f !== `${args.eventId}.json`) continue;
            try {
                fs.unlinkSync(path.join(cacheDir, f));
                console.log('cleared cache', f);
            } catch (_) { /* ignore */ }
        }
    }

    console.log('\n======== SUMMARY ========');
    console.log('ok=', ok, 'fail=', fail, 'dryRun=', args.dryRun);
    report.forEach((r) => {
        console.log(`  ${r.status}\t${r.eventId}\t${r.name}\tembedded=${r.embeddedCount}\tcol=${r.colCount}`);
    });

    await mongoose.disconnect();
    process.exit(fail > 0 ? 2 : 0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
