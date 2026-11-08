// One-off: team tags are no longer unique (the CSV import can create a second
// team with a tag that already exists). Mongoose never drops an existing
// unique index by itself, so this replaces `teamTag_1` on the teams
// collection with a plain (non-unique) one. Safe to run more than once.
//   Run: NODE_ENV=test node scripts/drop-teamtag-unique.js
const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']); // local resolver refuses Atlas SRV lookups
const mongoose = require('mongoose');
const config = require('../config');

(async () => {
  await mongoose.connect(config.MONGODB_URI);
  const teams = mongoose.connection.db.collection('teams');
  const before = await teams.indexes();
  const old = before.find(i => i.name === 'teamTag_1');
  console.log('before:', old ? JSON.stringify(old) : 'no teamTag_1 index');
  if (old?.unique) {
    await teams.dropIndex('teamTag_1');
    console.log('dropped unique teamTag_1');
  }
  if (!old || old.unique) {
    await teams.createIndex({ teamTag: 1 }, { name: 'teamTag_1' });
    console.log('created non-unique teamTag_1');
  }
  const after = (await teams.indexes()).find(i => i.name === 'teamTag_1');
  console.log('after:', JSON.stringify(after));
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error('failed:', err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
