#!/usr/bin/env node
/**
 * VIP event: list users where source is empty OR Upload, with created_at.
 * Usage: node scripts/list-vip-source-empty-upload.js [eventId]
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Event = require('../model/Event');

const eventId = process.argv[2] || '6ae843bbe362903cb7b3aa1a';
const t = (v) => String(v == null ? '' : v).trim();

(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 60000 });
  const e = await Event.findById(eventId).select({ name: 1, users: 1 });
  if (!e) {
    console.error('Event not found:', eventId);
    process.exit(1);
  }

  const dist = {};
  const empty = [];
  const upload = [];

  for (const u of e.users || []) {
    const src = t(u.source);
    dist[src || '(empty)'] = (dist[src || '(empty)'] || 0) + 1;

    const created = u.create_at || u.created_at || (u._id && u._id.getTimestamp && u._id.getTimestamp());
    const createdIso = created ? new Date(created).toISOString() : '';
    const createdHk = created
      ? new Date(created).toLocaleString('zh-HK', { timeZone: 'Asia/Hong_Kong', hour12: false })
      : '';

    const row = {
      _id: String(u._id),
      email: u.email || '',
      name: u.name || '',
      zh: t(u.chinesesurname) + t(u.chinesegivenname),
      en: [t(u.englishgivenname), t(u.englishsurname)].filter(Boolean).join(' '),
      source: src || '(empty)',
      created_at: createdIso,
      created_at_hk: createdHk,
      isCheckIn: !!u.isCheckIn
    };

    if (!src) empty.push(row);
    if (/^upload$/i.test(src)) upload.push(row);
  }

  empty.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  upload.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));

  const outDir = path.join(__dirname, '..', 'tmp');
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, 'vip-source-empty-upload.json');
  const csvPath = path.join(outDir, 'vip-source-empty-upload.csv');

  const out = {
    event: e.name,
    eventId,
    totalUsers: (e.users || []).length,
    sourceDistribution: dist,
    totals: { sourceEmpty: empty.length, sourceUpload: upload.length },
    emptyUsers: empty,
    uploadUsers: upload
  };
  fs.writeFileSync(jsonPath, JSON.stringify(out, null, 2));

  const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const header = ['group', 'created_at_hk', 'created_at', 'zh', 'en', 'email', 'name', 'source', '_id', 'isCheckIn'];
  const lines = [header.join(',')];
  for (const r of empty) {
    lines.push(['empty', r.created_at_hk, r.created_at, r.zh, r.en, r.email, r.name, r.source, r._id, r.isCheckIn].map(esc).join(','));
  }
  for (const r of upload) {
    lines.push(['Upload', r.created_at_hk, r.created_at, r.zh, r.en, r.email, r.name, r.source, r._id, r.isCheckIn].map(esc).join(','));
  }
  fs.writeFileSync(csvPath, lines.join('\n'), 'utf8');

  console.log(JSON.stringify({
    event: out.event,
    totalUsers: out.totalUsers,
    sourceDistribution: out.sourceDistribution,
    totals: out.totals,
    jsonPath,
    csvPath
  }, null, 2));

  await mongoose.disconnect();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
