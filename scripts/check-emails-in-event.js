/**
 * Usage: node scripts/check-emails-in-event.js
 * Checks how many listed emails exist in event 6a905348ccc406798de26e84
 */
require('dotenv').config();
const mongoose = require('mongoose');

const EVENT_ID = '6a905348ccc406798de26e84';
const list = [
  ['羅', '德慧', 'chairperson@adultguardianship.org.hk'],
  ['陳', '瑞娟', 'agneschanoffice@gmail.com'],
  ['方', '浩澄', 'ddoh@dh.gov.hk'],
  ['CHOW', 'Frank', 'franklam@ponte16.com.mo'],
  ['朱', '偉年', 'welland.chu@speoc.com'],
  ['林', '偉喬', 'victorhku@gmail.com'],
  ['危', '施穎', 'angelngai@astri.org'],
  ['賀', '思敏', 'wendyho@astri.org'],
  ['衛', '志豪', 'swai@lscm.hk'],
  ['陳', '家成', 'adamschan@cic.hk'],
  ['何', '雪峰', 'hsf398a@ha.org.hk'],
  ['黃', '佩旋', 'liztwong@hkcaavq.edu.hk'],
  ['王', '昱', 'eric.wong@ha.org.hk'],
  ['黎', '慧賢', 'ed@cosh.org.hk'],
  ['劉', '慧慧', 'iogmhk@gmail.com'],
  ['李', '健', 'arthurklee@hkicpa.org.hk'],
  ['李', '炳權', 'pklee111@yahoo.com'],
  ['黃', '健威', 'albertwong@aitle.org.hk'],
  ['梁', '偉基', 'rickyleung@astri.org'],
  ['蘇', '海山', 'rhsso@hkma.gov.hk'],
  ['王', '虹虹', 'maura.wong@schsa.org.hk'],
  ['李', '岸', 'alanlee@kaitaksportspark.com.hk'],
  ['郭', '儀雅', 'eva.yn.kwok@hkicl.com.hk'],
  ['許', '健盛', 'skshui@sb.gov.hk'],
].map(([cs, cg, email]) => ({ cs, cg, email: email.toLowerCase() }));

(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  const oid = new mongoose.Types.ObjectId(EVENT_ID);
  const ev = await mongoose.connection.collection('events').findOne(
    { _id: oid },
    { projection: { name: 1, users: 1 } }
  );
  if (!ev) {
    console.log('Event not found');
    process.exit(1);
  }

  const users = ev.users || [];
  const byEmail = new Map();
  for (const u of users) {
    const e = String(u.email || '').trim().toLowerCase();
    if (!e) continue;
    if (!byEmail.has(e)) byEmail.set(e, []);
    byEmail.get(e).push(u);
  }

  const found = [];
  const missing = [];
  for (const row of list) {
    const hits = byEmail.get(row.email) || [];
    if (hits.length) {
      hits.forEach((u) => {
        found.push({
          list: row.cs + row.cg,
          email: row.email,
          db_zh: (u.chinesesurname || '') + (u.chinesegivenname || ''),
          nameMatch: (u.chinesesurname || '') === row.cs && (u.chinesegivenname || '') === row.cg,
        });
      });
    } else {
      const nameHits = users.filter(
        (u) => (u.chinesesurname || '') === row.cs && (u.chinesegivenname || '') === row.cg
      );
      missing.push({
        list: row.cs + row.cg,
        email: row.email,
        nameOnlyHits: nameHits.map((u) => u.email),
      });
    }
  }

  console.log('Event:', ev.name);
  console.log('List total:', list.length);
  console.log('Found by email (unique):', new Set(found.map((f) => f.email)).size);
  console.log('Missing:', missing.length);
  console.log('\n=== FOUND ===');
  found.forEach((f, i) => {
    console.log(`${i + 1}. ${f.list} | ${f.email} | DB: ${f.db_zh || '-'} | nameOK: ${f.nameMatch}`);
  });
  console.log('\n=== MISSING ===');
  missing.forEach((m, i) => {
    const extra = m.nameOnlyHits.length ? `| 同名唔同email: ${m.nameOnlyHits.join(',')}` : '';
    console.log(`${i + 1}. ${m.list} | ${m.email} ${extra}`);
  });

  await mongoose.disconnect();
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
