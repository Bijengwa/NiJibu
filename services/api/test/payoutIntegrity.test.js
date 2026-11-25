// Money-path integrity: one payout per payment under concurrency, one registration fee per worker, late / duplicate /
// mismatched provider payments become alerts instead of silent loss, and payout actions are authorised and recorded.
require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const db = require('../src/db');
const app = require('../src/app');
const { signToken } = require('../src/lib/token');
const provider = require('../src/services/paymentProvider');
const payments = require('../src/services/payments');
const registrationFee = require('../src/services/registrationFee');

const PREFIX = '2557995';
let server, base, boss, care, customer, worker, profile, service;
const realPayout = provider.payout;
const realCollect = provider.collect;
const realStatus = provider.status;

async function makeUser(name, phone, role = 'customer') {
  const [u] = await db('users').insert({ phone, name, role, password_hash: 'x', phone_verified_at: db.fn.now() }).returning('*');
  return { id: u.id, phone: u.phone, token: signToken(u) };
}
async function api(user, method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${user.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
let n = 0;
// A finished, paid job with a payout row not yet created (like the moment right after "paid")
async function paidPayment(extra = {}) {
  n += 1;
  const [r] = await db('requests').insert({ customer_id: customer.id, service_id: service.id, provider_id: profile.id, status: 'completed', lat: -6.67, lng: 39.22, agreed_price: 20000 }).returning('*');
  const [pay] = await db('payments').insert({ request_id: r.id, service_id: service.id, customer_id: customer.id, provider_id: profile.id, amount: 20000, fee_percent: 13, fee: 2600, payout: 17400, status: 'paid', paid_at: db.fn.now(), reference: `ZZ-ORDER-${PREFIX}-${n}`, ...extra }).returning('*');
  return pay;
}
async function cleanup() {
  const ids = db('users').select('id').where('phone', 'like', `${PREFIX}%`);
  const pays = db('payments').select('id').whereIn('customer_id', ids);
  const outs = db('payouts').select('id').whereIn('payment_id', pays);
  await db('payout_events').whereIn('payout_id', outs).del();
  await db('payment_alerts').where('reference', 'like', `ZZ-ORDER-${PREFIX}%`).del();
  await db('payment_alerts').where('reference', 'like', 'payment:%').whereIn('payment_id', pays).del();
  await db('payment_alerts').where('reference', 'like', 'payout:%').whereIn('payout_id', outs).del();
  await db('webhook_events').where('order_id', 'like', `ZZ-ORDER-${PREFIX}%`).del();
  await db('requests').whereIn('customer_id', ids).del();
  await db('registration_fees').where('phone', 'like', `${PREFIX}%`).del();
  await db('provider_profiles').whereIn('user_id', ids).del();
  await db('users').where('phone', 'like', `${PREFIX}%`).del();
}

test.before(async () => {
  await cleanup();
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  boss = await makeUser('Boss', `${PREFIX}00001`, 'superadmin');
  care = await makeUser('Care', `${PREFIX}00002`, 'support');
  customer = await makeUser('Cust', `${PREFIX}00003`);
  worker = await makeUser('Fundi', `${PREFIX}00004`);
  service = await db('services').where({ slug: 'dobi' }).first('id');
  [profile] = await db('provider_profiles').insert({ user_id: worker.id, verification_status: 'verified', lat: -6.67, lng: 39.22, payout_network: 'mpesa', payout_number: '712345678' }).returning('*');
});
test.afterEach(() => { provider.payout = realPayout; provider.collect = realCollect; provider.status = realStatus; });
test.after(async () => {
  await cleanup();
  await new Promise((r) => server.close(r));
  await db.destroy();
});

test('eight simultaneous payout triggers call the provider once and pay the fundi once', async () => {
  const pay = await paidPayment();
  let calls = 0;
  const keys = [];
  provider.payout = async ({ amount, idempotencyKey }) => { calls += 1; keys.push(idempotencyKey); await new Promise((r) => setTimeout(r, 150)); return { ok: true, reference: 'ZZ-OUT-1', amount }; };
  await Promise.all(Array.from({ length: 8 }, () => payments.sendPayout(pay.id)));
  assert.equal(calls, 1);
  assert.deepEqual(keys, [`NJO${pay.id}`]);
  const out = await db('payouts').where({ payment_id: pay.id });
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'sent');
  assert.equal(out[0].amount, 17400);
  const notes = await db('notifications').where({ user_id: worker.id, type: 'payment_received' }).whereRaw("body like '%17400%'");
  assert.equal(notes.length >= 1, true);
  const events = await db('payout_events').where({ payout_id: out[0].id }).orderBy('id');
  assert.deepEqual(events.map((e) => e.action), ['claim', 'sent']);
  await payments.sendPayout(pay.id); // a later retry of a sent payout does nothing
  assert.equal(calls, 1);
});

test('a failed payout can be retried and is then sent once; a payout in flight is not touched by a retry', async () => {
  const pay = await paidPayment();
  let calls = 0;
  provider.payout = async () => { calls += 1; return calls === 1 ? { ok: false, failure: 'DECLINED' } : { ok: true, reference: 'ZZ-OUT-2' }; };
  assert.equal((await payments.sendPayout(pay.id)).status, 'failed');
  const [a, b] = await Promise.all([payments.sendPayout(pay.id, boss.id), payments.sendPayout(pay.id, boss.id)]);
  assert.equal(calls, 2);
  assert.equal([a, b].filter((x) => x.status === 'sent').length >= 1, true);
  assert.equal((await db('payouts').where({ payment_id: pay.id }).first()).status, 'sent');
});

test('manual payout: refused while in flight, reference unique, authorised only for the superadmin, and recorded', async () => {
  const pay = await paidPayment();
  const [po] = await db('payouts').insert({ payment_id: pay.id, provider_id: profile.id, amount: 17400, status: 'processing', claimed_at: db.fn.now(), idempotency_key: `NJO${pay.id}` }).returning('*');
  assert.equal((await api(boss, 'POST', `/api/admin/payouts/${po.id}/mark-sent`, { reference: 'TXN1234' })).body.code, 'PROCESSING');

  for (const [m, p, b] of [['POST', `/api/admin/payouts/${po.id}/mark-sent`, { reference: 'TXN1234' }], ['POST', `/api/admin/payouts/${po.id}/retry`, {}], ['POST', `/api/admin/payouts/${po.id}/reset`, { note: 'checked' }], ['GET', '/api/admin/payment-alerts'], ['POST', '/api/admin/payment-alerts/1/resolve', { note: 'x' }]]) {
    assert.equal((await api(care, m, p, b)).status, 403, `care ${p}`);
    assert.equal((await api(customer, m, p, b)).status, 403, `customer ${p}`);
    assert.equal((await api(null, m, p, b)).status, 401, `anonymous ${p}`);
  }

  await db('payouts').where({ id: po.id }).update({ claimed_at: new Date(Date.now() - 30 * 60 * 1000) }); // interrupted long ago
  await payments.checkMoneyTrail();
  assert.equal((await db('payment_alerts').where({ kind: 'PAYOUT_STUCK', reference: `payout:${po.id}` })).length, 1);
  await payments.checkMoneyTrail(); // reported once
  assert.equal((await db('payment_alerts').where({ kind: 'PAYOUT_STUCK', reference: `payout:${po.id}` })).length, 1);
  assert.equal((await api(boss, 'POST', `/api/admin/payouts/${po.id}/retry`)).status, 200);
  assert.equal((await db('payouts').where({ id: po.id }).first()).status, 'processing', 'a stuck payout is never re-sent automatically');

  assert.equal((await api(boss, 'POST', `/api/admin/payouts/${po.id}/reset`, { note: 'x' })).status, 400);
  assert.equal((await api(boss, 'POST', `/api/admin/payouts/${po.id}/reset`, { note: 'checked the mobile money statement, no transfer' })).status, 200);
  assert.equal((await db('payouts').where({ id: po.id }).first()).status, 'failed');

  assert.equal((await api(boss, 'POST', `/api/admin/payouts/${po.id}/mark-sent`, { reference: 'TXN1234' })).status, 200);
  const pay2 = await paidPayment();
  const [po2] = await db('payouts').insert({ payment_id: pay2.id, provider_id: profile.id, amount: 17400, status: 'pending', idempotency_key: `NJO${pay2.id}` }).returning('*');
  assert.equal((await api(boss, 'POST', `/api/admin/payouts/${po2.id}/mark-sent`, { reference: 'TXN1234' })).body.code, 'DUPLICATE_REFERENCE');
  assert.equal((await api(boss, 'POST', `/api/admin/payouts/${po.id}/mark-sent`, { reference: 'TXN9999' })).body.code, 'ALREADY_SENT');
  const actions = (await db('payout_events').where({ payout_id: po.id }).orderBy('id')).map((e) => [e.action, e.actor_id]);
  assert.deepEqual(actions.map((a) => a[0]), ['reset', 'manual_sent']);
  assert.equal(actions.every((a) => a[1] === boss.id), true, 'the admin who acted is recorded');
});

test('a paid payment with no payout row is repaired by the safety net, and reported', async () => {
  const pay = await paidPayment({ paid_at: new Date(Date.now() - 10 * 60 * 1000) });
  provider.payout = async () => ({ ok: true, reference: 'ZZ-OUT-3' });
  await payments.checkMoneyTrail();
  assert.equal((await db('payouts').where({ payment_id: pay.id }).first()).status, 'sent');
  assert.equal((await db('payment_alerts').where({ kind: 'PAID_WITHOUT_PAYOUT', reference: `payment:${pay.id}` })).length, 1);
});

test('provider says paid late or twice: an alert (once), no second payout; wrong amount keeps the money waiting', async () => {
  // late success: we closed it as failed (timeout), then the provider says paid
  const [r1] = await db('requests').insert({ customer_id: customer.id, service_id: service.id, provider_id: profile.id, status: 'completed', lat: -6.67, lng: 39.22, agreed_price: 20000 }).returning('*');
  const [late] = await db('payments').insert({ request_id: r1.id, service_id: service.id, customer_id: customer.id, provider_id: profile.id, amount: 20000, fee_percent: 13, fee: 2600, payout: 17400, status: 'failed', failure: 'TIMEOUT', reference: null }).returning('*');
  await db('payment_attempts').insert({ payment_id: late.id, request_id: r1.id, customer_id: customer.id, amount: 20000, network: 'mpesa', phone: '255712345678', status: 'failed', reference: `ZZ-ORDER-${PREFIX}-late`, failure: 'TIMEOUT' });
  provider.status = async () => ({ state: 'paid' });
  let sent = 0;
  provider.payout = async () => { sent += 1; return { ok: true, reference: 'ZZ-OUT-X' }; };
  await payments.onProviderNotice(`ZZ-ORDER-${PREFIX}-late`);
  await payments.onProviderNotice(`ZZ-ORDER-${PREFIX}-late`); // the provider repeats itself
  assert.equal((await db('payment_alerts').where({ kind: 'LATE_SUCCESS', reference: `ZZ-ORDER-${PREFIX}-late` })).length, 1);
  assert.equal((await db('payments').where({ id: late.id }).first()).status, 'failed', 'we do not guess: a person decides');
  assert.equal(sent, 0);
  assert.equal((await db('webhook_events').where({ order_id: `ZZ-ORDER-${PREFIX}-late` })).length, 2);

  // duplicate: the request is already paid by another try
  const paid = await paidPayment();
  await db('payment_attempts').insert({ payment_id: paid.id, request_id: paid.request_id, customer_id: customer.id, amount: 20000, network: 'mpesa', phone: '255712345678', status: 'failed', reference: `ZZ-ORDER-${PREFIX}-dup`, failure: 'TIMEOUT' });
  await payments.onProviderNotice(`ZZ-ORDER-${PREFIX}-dup`);
  assert.equal((await db('payment_alerts').where({ kind: 'DUPLICATE_PAID', reference: `ZZ-ORDER-${PREFIX}-dup` })).length, 1);

  // replay of the order that did settle: no alert
  await payments.onProviderNotice(paid.reference);
  assert.equal((await db('payment_alerts').where({ reference: paid.reference })).length, 0);

  // amount mismatch: stays pending, the fundi is not paid
  const [r3] = await db('requests').insert({ customer_id: customer.id, service_id: service.id, provider_id: profile.id, status: 'completed', lat: -6.67, lng: 39.22, agreed_price: 20000 }).returning('*');
  const [pend] = await db('payments').insert({ request_id: r3.id, service_id: service.id, customer_id: customer.id, provider_id: profile.id, amount: 20000, fee_percent: 13, fee: 2600, payout: 17400, status: 'pending', pending_at: db.fn.now(), reference: `ZZ-ORDER-${PREFIX}-amt` }).returning('*');
  provider.status = async () => ({ state: 'paid', amount: 1000 });
  await payments.onProviderNotice(`ZZ-ORDER-${PREFIX}-amt`);
  assert.equal((await db('payments').where({ id: pend.id }).first()).status, 'pending');
  assert.equal((await db('payouts').where({ payment_id: pend.id })).length, 0);
  const alert = await db('payment_alerts').where({ kind: 'AMOUNT_MISMATCH', reference: `ZZ-ORDER-${PREFIX}-amt` }).first();
  assert.ok(alert);
  assert.equal((await api(boss, 'GET', '/api/admin/payment-alerts')).body.items.some((a) => a.id === alert.id), true);
  assert.equal((await api(boss, 'POST', `/api/admin/payment-alerts/${alert.id}/resolve`, { note: 'checked with Selcom' })).status, 200);
  assert.equal((await api(boss, 'GET', '/api/admin/payment-alerts')).body.items.some((a) => a.id === alert.id), false);
  // matching amount settles normally
  provider.status = async () => ({ state: 'paid', amount: 20000 });
  provider.payout = async () => ({ ok: true, reference: 'ZZ-OUT-Y' });
  await payments.onProviderNotice(`ZZ-ORDER-${PREFIX}-amt`);
  assert.equal((await db('payments').where({ id: pend.id }).first()).status, 'paid');
});

test('registration fee: simultaneous taps charge the worker once', async () => {
  const w = await makeUser('Fee Worker', `${PREFIX}00009`);
  let charges = 0;
  provider.collect = async ({ amount }) => { charges += 1; await new Promise((r) => setTimeout(r, 100)); return { ok: true, reference: `ZZ-FEE-${charges}`, amount }; };
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => registrationFee.pay({ id: w.id, phone: w.phone })));
  assert.equal(charges, 1);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length >= 1, true);
  const rows = await db('registration_fees').where({ phone: w.phone });
  assert.equal(rows.filter((r) => r.status === 'paid').length, 1);
  // later taps never charge again
  await registrationFee.pay({ id: w.id, phone: w.phone });
  assert.equal(charges, 1);
  // the database itself refuses a second paid fee
  await assert.rejects(db('registration_fees').insert({ phone: w.phone, pay_phone: w.phone, amount: 1000, status: 'paid' }), (e) => e.code === '23505');
});

test('changing the payout number tells the worker', async () => {
  const before = await db('notifications').where({ user_id: worker.id, type: 'payout_number_changed' }).count({ c: '*' }).first();
  assert.equal((await api(worker, 'PUT', '/api/provider/payout', { network: 'mpesa', number: '712345678' })).status, 200); // same number: no message
  assert.equal((await api(worker, 'PUT', '/api/provider/payout', { network: 'mixx', number: '655000111' })).status, 200);
  const after = await db('notifications').where({ user_id: worker.id, type: 'payout_number_changed' }).count({ c: '*' }).first();
  assert.equal(Number(after.c) - Number(before.c), 1);
});
