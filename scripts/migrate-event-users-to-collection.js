/**
 * 將 Event.users / guestList 複製到 eventusers collection。
 * 保留原 user._id；Event.users **唔刪**（usersStorageMode=dual）。
 *
 * Usage:
 *   node scripts/migrate-event-users-to-collection.js
 *   node scripts/migrate-event-users-to-collection.js --eventId=6a9053...
 *   node scripts/migrate-event-users-to-collection.js --force   # 已有 eventusers 亦再 upsert
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Event = require('../model/Event');
const EventUser = require('../model/EventUser');

function parseArgs(argv) {
    const out = { eventId: null, force: false };
    for (const a of argv.slice(2)) {
        if (a === '--force') out.force = true;
        else if (a.startsWith('--eventId=')) out.eventId = a.slice('--eventId='.length);
    }
    return out;
}

function toPlainUser(u) {
    if (!u) return null;
    const o = typeof u.toObject === 'function' ? u.toObject({ minimize: false }) : { ...u };
    return o;
}

(async () => {
    const args = parseArgs(process.argv);
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGODB_URI_prod);

    const filter = args.eventId ? { _id: args.eventId } : {};
    const events = await Event.find(filter).select({ name: 1, users: 1, guestList: 1, usersStorageMode: 1 });
    console.log('Events to migrate:', events.length, args);

    let inserted = 0;
    let upserted = 0;
    let skipped = 0;

    for (const ev of events) {
        const eventId = ev._id;
        const existing = await EventUser.countDocuments({ eventId, listType: 'rsvp' });
        if (existing > 0 && !args.force) {
            console.log('SKIP (already has eventusers)', String(eventId), ev.name, 'count=', existing, '— use --force to upsert');
            skipped++;
            // still ensure mode dual if users present
            if (ev.usersStorageMode !== 'dual' && ev.usersStorageMode !== 'collection') {
                ev.usersStorageMode = 'dual';
                ev.usersMigratedAt = ev.usersMigratedAt || new Date();
                await ev.save();
            }
            continue;
        }

        const rsvp = (ev.users || []).map(toPlainUser).filter(Boolean);
        const guests = (ev.guestList || []).map(toPlainUser).filter(Boolean);
        console.log('\n→', String(eventId), ev.name, 'rsvp=', rsvp.length, 'guest=', guests.length);

        const docs = [];
        for (const u of rsvp) {
            const { _id, ...rest } = u;
            docs.push({
                _id: _id, // preserve
                eventId,
                listType: 'rsvp',
                ...rest
            });
        }
        for (const u of guests) {
            const { _id, ...rest } = u;
            docs.push({
                _id: _id,
                eventId,
                listType: 'guest',
                ...rest
            });
        }

        if (!docs.length) {
            ev.usersStorageMode = 'dual';
            ev.usersMigratedAt = new Date();
            await ev.save();
            console.log('  (empty users)');
            continue;
        }

        // bulkWrite upsert by _id
        const ops = docs.map((doc) => ({
            replaceOne: {
                filter: { _id: doc._id },
                replacement: doc,
                upsert: true
            }
        }));

        const BATCH = 500;
        for (let i = 0; i < ops.length; i += BATCH) {
            const slice = ops.slice(i, i + BATCH);
            const r = await EventUser.bulkWrite(slice, { ordered: false });
            upserted += (r.upsertedCount || 0) + (r.modifiedCount || 0);
            inserted += r.upsertedCount || 0;
            console.log(`  batch ${i}-${i + slice.length}: upserted=${r.upsertedCount} modified=${r.modifiedCount}`);
        }

        const verify = await EventUser.countDocuments({ eventId });
        const expect = rsvp.length + guests.length;
        if (verify !== expect) {
            console.error('  VERIFY FAIL count', verify, 'expected', expect);
            throw new Error(`Count mismatch for event ${eventId}`);
        }
        console.log('  VERIFY OK', verify);

        ev.usersStorageMode = 'dual';
        ev.usersMigratedAt = new Date();
        await ev.save();
        console.log('  usersStorageMode=dual');
    }

    console.log('\nDONE inserted≈', inserted, 'upserted/modified≈', upserted, 'skippedEvents=', skipped);
    console.log('Event.users 仍然保留（dual）。清空要等 code cutover。');
    await mongoose.disconnect();
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
