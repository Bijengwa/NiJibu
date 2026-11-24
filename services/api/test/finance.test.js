// Financial management: permissions, the Spaceship domain record, actual vs annualized vs estimated, payment safety.
require('dotenv').config();
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const db = require('../src/db');
const app = require('../src/app');
const { signToken } = require('../src/lib/token');

let server, base, boss, care, cust;
const PREFIX = '2557997';
const PROV = 'ZZ Test Provider';

async function makeUser(phone, role) {
  const [u] = await db('users').insert({ phone, name: `T ${phone}`, role, password_hash: 'x', phone_verified_at: db.fn.now() }).returning('*');
  return { id: u.id, token: signToken(u) };
}
async function api(user, method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${user.token}` } : {}) },
    body: body && method !== 'GET' ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const cleanup = async () => {
  const prov = await db('providers').where({ name: PROV }).first('id');
  if (prov) {
    const exps = db('expenses').where({ provider_id: prov.id }).select('id');
    const subs = db('subscriptions').where({ provider_id: prov.id }).select('id');
    const invs = await db('invoices').where({ provider_id: prov.id }).select('file_name');
    for (const i of invs) if (i.file_name) fs.rmSync(path.join(__dirname, '../private/finance', i.file_name), { force: true });
    await db('subscription_renewals').whereIn('subscription_id', subs).del();
    await db('subscription_renewals').whereIn('expense_id', exps).del();
    await db('subscriptions').where({ provider_id: prov.id }).del();
    await db('invoices').where({ provider_id: prov.id }).del();
    await db('expense_payments').whereIn('expense_id', exps).del();
    await db('expenses').where({ provider_id: prov.id }).del();
    await db('providers').where({ id: prov.id }).del();
  }
  await db('budget_periods').where({ name: 'ZZ test budget' }).select('id').then(async (b) => {
    await db('budget_allocations').whereIn('budget_period_id', b.map((x) => x.id)).del();
    await db('budget_periods').where({ name: 'ZZ test budget' }).del();
  });
  await db('exchange_rates').where({ source: 'zz test' }).del();
  await db('service_usage').where({ tag: 'zz-finance-test' }).del();
  await db('users').where('phone', 'like', `${PREFIX}%`).del();
};

test.before(async () => {
  await cleanup();
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  boss = await makeUser(`${PREFIX}00001`, 'superadmin');
  care = await makeUser(`${PREFIX}00002`, 'support');
  cust = await makeUser(`${PREFIX}00003`, 'customer');
});
test.after(async () => {
  await cleanup();
  await new Promise((r) => server.close(r));
  await db.destroy();
});

test('only the superadmin can read or change finance; care, customers and anonymous callers cannot', async () => {
  const routes = [['GET', '/summary'], ['GET', '/expenses'], ['GET', '/invoices'], ['GET', '/subscriptions'], ['GET', '/budgets'], ['GET', '/exchange-rates'],
    ['POST', '/expenses'], ['POST', '/invoices'], ['POST', '/providers'], ['POST', '/exchange-rates'], ['POST', '/expenses/1/payments'], ['GET', '/invoices/1/file']];
  for (const [m, r] of routes) {
    const url = `/api/admin/finance${r}`;
    assert.equal((await api(null, m, url, {})).status, 401, `anonymous ${m} ${r}`);
    assert.equal((await api(cust, m, url, {})).status, 403, `customer ${m} ${r}`);
    assert.equal((await api(care, m, url, {})).status, 403, `care ${m} ${r}`);
  }
  assert.equal((await api(boss, 'GET', '/api/admin/finance/summary')).status, 200);
});

test('the Spaceship domain is recorded: USD 23.17 paid, 2 years, renews 2028-10-30, annualized 11.585', async () => {
  const exp = (await api(boss, 'GET', '/api/admin/finance/expenses')).body.items.find((e) => e.description.startsWith('nijibu.app'));
  assert.equal(exp.provider, 'Spaceship');
  assert.equal(exp.amount_minor, 2317);
  assert.equal(exp.paid_minor, 2317);
  assert.equal(exp.status, 'paid');
  assert.equal(exp.expense_date, '2026-10-30');
  assert.equal(exp.period_end, '2028-10-30');
  const inv = (await api(boss, 'GET', '/api/admin/finance/invoices')).body.items.find((i) => i.invoice_number === '9A-202610300658924');
  assert.equal(inv.status, 'paid');
  const s = (await api(boss, 'GET', '/api/admin/finance/summary')).body;
  assert.equal(s.actual_paid.USD >= 2317, true);
  assert.equal(s.annualized_costs.USD >= 1158.5, true);
  assert.equal(s.subscriptions_price_unconfirmed >= 1, true); // the renewal price is not invented
  assert.ok(s.upcoming_renewals.some((r) => r.due_on === '2028-10-30' && r.amount_minor === null));
  assert.equal(s.payments_without_tzs_value >= 1, true); // no exchange rate was recorded, so no TZS value is claimed
});

test('cash paid and annualized cost are separate, and reported usage never becomes actual spend', async () => {
  const before = (await api(boss, 'GET', '/api/admin/finance/summary')).body;
  await db('service_usage').insert({ service: 'google_maps', operation: 'map_load', units: 500000, tag: 'zz-finance-test' });
  const after = (await api(boss, 'GET', '/api/admin/finance/summary')).body;
  assert.deepEqual(after.actual_paid, before.actual_paid);
  assert.deepEqual(after.annualized_costs, before.annualized_costs);
  assert.equal(after.estimated.source.includes('not verified'), true);
  assert.ok(after.estimated.usage_this_month_tzs >= before.estimated.usage_this_month_tzs);
});

test('expense and payment rules: whole minor units, no overpayment, no duplicate reference, cancel only without payments', async () => {
  const prov = (await api(boss, 'POST', '/api/admin/finance/providers', { name: PROV, kind: 'hosting' })).body.item;
  const cat = (await api(boss, 'GET', '/api/admin/finance/categories')).body.items.find((c) => c.code === 'hosting');
  const mk = (extra) => api(boss, 'POST', '/api/admin/finance/expenses', { provider_id: prov.id, category_id: cat.id, description: 'ZZ server', currency: 'USD', amount_minor: 10000, expense_date: '2026-11-01', term_months: 12, ...extra });

  assert.equal((await mk({ amount_minor: 23.17 })).status, 400); // dollars written as cents
  assert.equal((await mk({ amount_minor: -5 })).status, 400);
  assert.equal((await mk({ currency: 'EUR' })).status, 400);
  assert.equal((await mk({ expense_date: '2026-02-30' })).status, 400);
  const e = (await mk({})).body.item;
  assert.equal(e.status, 'planned');
  assert.equal(e.period_end, null); // no period start given, so no period is invented

  const pay = (b) => api(boss, 'POST', `/api/admin/finance/expenses/${e.id}/payments`, b);
  assert.equal((await pay({ amount_minor: 20000, paid_on: '2026-11-02' })).status, 409); // over the amount
  assert.equal((await pay({ amount_minor: 4000, paid_on: '2026-11-02', reference: 'REF-1' })).status, 201);
  assert.equal((await pay({ amount_minor: 1000, paid_on: '2026-11-02', reference: 'REF-1' })).status, 409); // same reference twice
  assert.equal((await api(boss, 'POST', `/api/admin/finance/expenses/${e.id}/status`, { status: 'cancelled' })).status, 409);
  const last = await pay({ amount_minor: 6000, paid_on: '2026-11-03', reference: 'REF-2' });
  assert.equal(last.body.item.expense_status, 'paid');
  assert.equal((await api(boss, 'GET', `/api/admin/finance/expenses/${e.id}`)).body.expense.status, 'paid');

  // concurrent identical payments: exactly one wins
  const e2 = (await mk({ description: 'ZZ race' })).body.item;
  const race = await Promise.all(Array.from({ length: 5 }, () => api(boss, 'POST', `/api/admin/finance/expenses/${e2.id}/payments`, { amount_minor: 10000, paid_on: '2026-11-04', reference: 'RACE' })));
  assert.equal(race.filter((r) => r.status === 201).length, 1);
  assert.equal(race.filter((r) => r.status === 409).length, 4);

  const audit = await db('finance_audit').where({ entity: 'expense', entity_id: e.id }).count({ n: '*' }).first();
  assert.equal(Number(audit.n), 3); // create + 2 payments; refused attempts write nothing
});

test('TZS value comes only from a recorded exchange rate', async () => {
  const prov = await db('providers').where({ name: PROV }).first();
  const cat = (await api(boss, 'GET', '/api/admin/finance/categories')).body.items[0];
  const e = (await api(boss, 'POST', '/api/admin/finance/expenses', { provider_id: prov.id, category_id: cat.id, description: 'ZZ fx', currency: 'USD', amount_minor: 1000, expense_date: '2026-11-05' })).body.item;
  assert.equal((await api(boss, 'POST', '/api/admin/finance/exchange-rates', { rate: -1, effective_on: '2026-11-05', source: 'zz test' })).status, 400);
  const rate = (await api(boss, 'POST', '/api/admin/finance/exchange-rates', { rate: 2600.5, effective_on: '2026-11-05', source: 'zz test' })).body.item;
  assert.equal((await api(boss, 'POST', '/api/admin/finance/exchange-rates', { rate: 2601, effective_on: '2026-11-05', source: 'zz test' })).status, 409);
  const p = (await api(boss, 'POST', `/api/admin/finance/expenses/${e.id}/payments`, { amount_minor: 1000, paid_on: '2026-11-05', exchange_rate_id: rate.id })).body.item;
  assert.equal(p.tzs_minor, 2600500);
});

test('invoices: duplicate numbers refused, only real PDF/PNG/JPEG attach, files are private', async () => {
  const prov = await db('providers').where({ name: PROV }).first();
  const mk = (n) => api(boss, 'POST', '/api/admin/finance/invoices', { provider_id: prov.id, invoice_number: n, currency: 'USD', amount_minor: 500, issued_on: '2026-11-06' });
  const inv = (await mk('ZZ-1')).body.item;
  assert.equal((await mk('ZZ-1')).status, 409);

  const send = (buf, type) => {
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type }), 'x.pdf');
    return fetch(`${base}/api/admin/finance/invoices/${inv.id}/file`, { method: 'POST', headers: { Authorization: `Bearer ${boss.token}` }, body: fd });
  };
  assert.equal((await send(Buffer.from('<html>not a pdf</html>'), 'application/pdf')).status, 400); // wrong bytes, claimed type ignored
  assert.equal((await send(Buffer.from('%PDF-1.4 test'), 'application/pdf')).status, 200);

  const dl = (user) => fetch(`${base}/api/admin/finance/invoices/${inv.id}/file`, { headers: user ? { Authorization: `Bearer ${user.token}` } : {} });
  assert.equal((await dl(null)).status, 401);
  assert.equal((await dl(care)).status, 403);
  const ok = await dl(boss);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'application/pdf');
  assert.match(ok.headers.get('content-disposition'), /attachment/);
  const row = await db('invoices').where({ id: inv.id }).first();
  assert.equal((await fetch(`${base}/uploads/finance/${row.file_name}`)).status, 404); // not under the public folder
  assert.equal((await api(boss, 'POST', `/api/admin/finance/invoices/${inv.id}/void`, { reason: 'test' })).status, 200);
});

test('subscriptions: paying a renewal books the expense and payment and schedules the next one', async () => {
  const prov = await db('providers').where({ name: PROV }).first();
  const cat = (await api(boss, 'GET', '/api/admin/finance/categories')).body.items[0];
  const sub = (await api(boss, 'POST', '/api/admin/finance/subscriptions', { provider_id: prov.id, category_id: cat.id, name: 'ZZ plan', currency: 'USD', amount_minor: 1200, cycle_months: 12, started_on: '2026-11-01', renews_on: '2027-11-01' })).body.item;
  const list = (await api(boss, 'GET', '/api/admin/finance/subscriptions')).body.items.find((s) => s.id === sub.id);
  assert.equal(list.renewals.length, 1);
  assert.equal((await api(boss, 'POST', `/api/admin/finance/subscriptions/${sub.id}/renewals/${list.renewals[0].id}/pay`, { paid_on: '2027-10-30' })).status, 400); // price must be stated
  const r = await api(boss, 'POST', `/api/admin/finance/subscriptions/${sub.id}/renewals/${list.renewals[0].id}/pay`, { amount_minor: 1300, paid_on: '2027-10-30', reference: 'ZZ-REN' });
  assert.equal(r.status, 200);
  assert.equal(r.body.next_renewal, '2028-11-01');
  assert.equal((await api(boss, 'POST', `/api/admin/finance/subscriptions/${sub.id}/renewals/${list.renewals[0].id}/pay`, { amount_minor: 1300, paid_on: '2027-10-30', reference: 'ZZ-REN' })).status, 409); // already settled
  const after = (await api(boss, 'GET', '/api/admin/finance/subscriptions')).body.items.find((s) => s.id === sub.id);
  assert.equal(after.renews_on, '2028-11-01');
  assert.equal(after.renewals.length, 2);
});

test('budgets: allocations are compared with payments made in the period', async () => {
  const cat = (await api(boss, 'GET', '/api/admin/finance/categories')).body.items.find((c) => c.code === 'domain');
  const b = (await api(boss, 'POST', '/api/admin/finance/budgets', { name: 'ZZ test budget', period_start: '2026-10-01', period_end: '2026-12-31', currency: 'USD' })).body.item;
  assert.equal((await api(boss, 'POST', `/api/admin/finance/budgets/${b.id}/allocations`, { category_id: cat.id, amount_minor: 5000 })).status, 200);
  assert.equal((await api(boss, 'POST', `/api/admin/finance/budgets/${b.id}/allocations`, { category_id: cat.id, amount_minor: 6000 })).status, 200); // update, not duplicate
  const got = (await api(boss, 'GET', '/api/admin/finance/budgets')).body.items.find((x) => x.id === b.id);
  assert.equal(got.allocations.length, 1);
  assert.equal(got.allocations[0].amount_minor, 6000);
  assert.equal(got.allocations[0].spent_minor >= 2317, true); // the domain payment on 2026-10-30
});
