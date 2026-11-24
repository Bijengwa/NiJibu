// Audit F-02 stop-gap: an account with job or payment history is kept; a clean one can be deleted.
require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const app = require('../src/app');
const { signToken } = require('../src/lib/token');

const PHONES = ['799920001', '799920002'].map((p) => `255${p}`);
let server, base;

const cleanup = async () => {
  const ids = (await db('users').whereIn('phone', PHONES).select('id')).map((u) => u.id);
  if (ids.length) await db('requests').whereIn('customer_id', ids).del();
  await db('users').whereIn('phone', PHONES).del();
};
const make = async (phone) => {
  const [u] = await db('users').insert({ phone, name: 'Del Test', password_hash: await bcrypt.hash('secret123', 4), phone_verified_at: db.fn.now() }).returning('*');
  return { u, token: signToken(u) };
};
const del = (token, password) => fetch(`${base}/api/me`, {
  method: 'DELETE',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ password }),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

test.before(async () => {
  await cleanup();
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
test.after(async () => {
  await cleanup();
  await new Promise((r) => server.close(r));
  await db.destroy();
});

test('a customer with a request is not deleted, their records stay', async () => {
  const { u, token } = await make(PHONES[0]);
  const service = await db('services').first();
  await db('requests').insert({ customer_id: u.id, service_id: service.id, status: 'no_provider', lat: -6.67, lng: 39.22 });
  assert.equal((await del(token, 'wrongpass1')).body.code, 'WRONG_PASSWORD');
  const r = await del(token, 'secret123');
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'DELETE_BLOCKED');
  assert.ok(await db('users').where({ id: u.id }).first());
  assert.equal((await db('requests').where({ customer_id: u.id })).length, 1);
});

test('an account with no history is deleted', async () => {
  const { u, token } = await make(PHONES[1]);
  const r = await del(token, 'secret123');
  assert.equal(r.status, 200);
  assert.equal(await db('users').where({ id: u.id }).first(), undefined);
});
