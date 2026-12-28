// The Usage app's totals, against a local database built from the migrations: npm run test:local
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db;
after(() => db?.end());
test('totals for members, nothing for others', async () => {
  db = await buildDatabase('potluck_usage_db');
  const alex = await db.addMember('alex');
  const t = await db.call('usage_totals', {}, { user: alex });
  assert.deepEqual(Object.keys(t).sort(), ['database', 'files', 'people']);
  assert.ok(t.database > 0);
  await assert.rejects(db.call('usage_totals', {}, {}));
});
