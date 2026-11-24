// Financial management (see migrations/..._finance.js). Everything here is ACTUAL money: expenses, payments, invoices.
// The pay-per-call usage estimates (serviceReport) are shown beside it in summary() but are never mixed into the totals.
// Amounts are whole minor units (USD cents, TZS). Only expense_payments mean cash was paid.
const db = require('../db');
const { HttpError } = require('../lib/httpError');
const usageReport = require('./serviceReport');

const CURRENCIES = ['USD', 'TZS'];
const EXPENSE_STATUS = ['planned', 'invoiced', 'paid', 'cancelled'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const bad = (m) => { throw new HttpError(400, 'VALIDATION', m); };
const num = (v) => Number(v) || 0;

// ---- input readers: each returns a clean value or throws a 400 ----
const text = (v, name, max, required = true) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return required ? bad(`${name} is required`) : null;
  return s.length > max ? bad(`${name} is too long (max ${max})`) : s;
};
const date = (v, name, required = true) => {
  if (v === undefined || v === null || v === '') return required ? bad(`${name} is required`) : null;
  const ok = DATE.test(String(v)) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  return ok ? v : bad(`${name} must be a real date (YYYY-MM-DD)`);
};
const currency = (v) => (CURRENCIES.includes(v) ? v : bad('Currency must be USD or TZS'));
// whole minor units, never negative; a decimal like 23.17 is refused so dollars and cents cannot be confused
const minor = (v, name, { min = 0, required = true } = {}) => {
  if (v === undefined || v === null || v === '') return required ? bad(`${name} is required`) : null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > 1e13) bad(`${name} must be a whole number of minor units (USD cents, TZS), at least ${min}`);
  return n;
};
const id = (v, name) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : bad(`${name} is invalid`));
const addMonths = (d, n) => {
  const [y, m, day] = d.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(day, last));
  return t.toISOString().slice(0, 10);
};

async function write(actor, action, entity, entityId, detail, trx = db) {
  await trx('finance_audit').insert({ actor_id: actor, action, entity, entity_id: entityId, detail: detail ? JSON.stringify(detail) : null });
}
const found = (row, what = 'Record') => row || (() => { throw new HttpError(404, 'NOT_FOUND', `${what} not found`); })();

// ---- reference lists ----
const listProviders = () => db('providers').orderBy('name');
async function addProvider(actor, b) {
  const row = { name: text(b.name, 'Name', 80), kind: text(b.kind || 'other', 'Kind', 20), website: text(b.website, 'Website', 200, false), note: text(b.note, 'Note', 300, false) };
  return db.transaction(async (trx) => {
    const [r] = await trx('providers').insert(row).returning('*').catch((e) => { throw e.code === '23505' ? new HttpError(409, 'DUPLICATE', 'This provider already exists') : e; });
    await write(actor, 'create', 'provider', r.id, row, trx);
    return r;
  });
}
const listCategories = () => db('expense_categories').where({ active: true }).orderBy('name');

// ---- exchange rates (history; a payment only gets a TZS value from a rate you recorded) ----
const listRates = () => db('exchange_rates').orderBy('effective_on', 'desc');
async function addRate(actor, b) {
  const rate = Number(b.rate);
  if (!(rate > 0) || rate > 1e6) bad('Rate must be a positive number');
  const row = { base: 'USD', quote: 'TZS', rate, effective_on: date(b.effective_on, 'Effective date'), source: text(b.source, 'Source', 120), created_by: actor };
  return db.transaction(async (trx) => {
    const [r] = await trx('exchange_rates').insert(row).returning('*').catch((e) => { throw e.code === '23505' ? new HttpError(409, 'DUPLICATE', 'A rate for that date already exists') : e; });
    await write(actor, 'create', 'exchange_rate', r.id, row, trx);
    return r;
  });
}

// ---- expenses and payments ----
async function listExpenses() {
  const rows = await db('expenses as e')
    .leftJoin('providers as p', 'p.id', 'e.provider_id').join('expense_categories as c', 'c.id', 'e.category_id')
    .select('e.*', 'p.name as provider', 'c.name as category',
      db.raw('coalesce((select sum(amount_minor) from expense_payments where expense_id = e.id),0)::bigint as paid_minor'))
    .orderBy([{ column: 'e.expense_date', order: 'desc' }, { column: 'e.id', order: 'desc' }]);
  return rows.map(shape);
}
const shape = (r) => ({ ...r, amount_minor: num(r.amount_minor), paid_minor: r.paid_minor === undefined ? undefined : num(r.paid_minor) });

async function addExpense(actor, b, trx = db) {
  const row = {
    provider_id: b.provider_id ? id(b.provider_id, 'Provider') : null,
    category_id: id(b.category_id, 'Category'),
    description: text(b.description, 'Description', 160),
    currency: currency(b.currency),
    amount_minor: minor(b.amount_minor, 'Amount'),
    expense_date: date(b.expense_date, 'Expense date'),
    term_months: b.term_months ? minor(b.term_months, 'Term (months)', { min: 1 }) : null,
    period_start: date(b.period_start, 'Period start', false),
    period_end: date(b.period_end, 'Period end', false),
    status: 'planned', // only payments move it to paid
    note: text(b.note, 'Note', 300, false),
    created_by: actor,
  };
  if (row.period_start && row.period_end && row.period_end < row.period_start) bad('Period end is before period start');
  if (row.term_months && row.period_start && !row.period_end) row.period_end = addMonths(row.period_start, row.term_months);
  const run = async (t) => {
    const [r] = await t('expenses').insert(row).returning('*');
    await write(actor, 'create', 'expense', r.id, row, t);
    return shape(r);
  };
  return trx === db ? db.transaction(run) : run(trx);
}

// Cancelling is the only way to take an expense out of the totals; rows are never deleted.
async function setExpenseStatus(actor, expenseId, status, note) {
  if (!['planned', 'invoiced', 'cancelled'].includes(status)) bad('Status can be set to planned, invoiced or cancelled; payments set paid');
  return db.transaction(async (trx) => {
    const cur = found(await trx('expenses').where({ id: expenseId }).forUpdate().first(), 'Expense');
    const paid = num((await trx('expense_payments').where({ expense_id: expenseId }).sum({ s: 'amount_minor' }).first()).s);
    if (status === 'cancelled' && paid > 0) throw new HttpError(409, 'HAS_PAYMENTS', 'This expense has payments; record a refund instead of cancelling it');
    await trx('expenses').where({ id: expenseId }).update({ status });
    await write(actor, 'status', 'expense', expenseId, { from: cur.status, to: status, note: text(note, 'Note', 300, false) }, trx);
  });
}

// A payment is the only thing that moves money into "actual". Idempotent on (expense, reference).
async function addPayment(actor, expenseId, b) {
  return db.transaction(async (trx) => {
    const exp = found(await trx('expenses').where({ id: expenseId }).forUpdate().first(), 'Expense');
    if (exp.status === 'cancelled') throw new HttpError(409, 'CANCELLED', 'This expense is cancelled');
    const cur = currency(b.currency || exp.currency);
    if (cur !== exp.currency) bad('The payment currency must match the expense currency');
    const amount = minor(b.amount_minor, 'Amount', { min: 1 });
    const paidBefore = num((await trx('expense_payments').where({ expense_id: expenseId }).sum({ s: 'amount_minor' }).first()).s);
    if (paidBefore + amount > num(exp.amount_minor)) throw new HttpError(409, 'OVERPAID', 'Payments would exceed the expense amount');
    let rate = null;
    if (b.exchange_rate_id) rate = found(await trx('exchange_rates').where({ id: id(b.exchange_rate_id, 'Rate') }).first(), 'Exchange rate');
    const row = {
      expense_id: expenseId, currency: cur, amount_minor: amount, paid_on: date(b.paid_on, 'Paid on'),
      method: text(b.method, 'Method', 40, false), reference: text(b.reference, 'Reference', 120, false),
      exchange_rate_id: rate ? rate.id : null,
      tzs_minor: cur === 'TZS' ? amount : rate ? Math.round(amount * Number(rate.rate)) : null,
      created_by: actor,
    };
    const [p] = await trx('expense_payments').insert(row).returning('*').catch((e) => { throw e.code === '23505' ? new HttpError(409, 'DUPLICATE', 'This payment reference is already recorded') : e; });
    const full = paidBefore + amount === num(exp.amount_minor);
    if (full) {
      await trx('expenses').where({ id: expenseId }).update({ status: 'paid' });
      await trx('invoices').where({ expense_id: expenseId, status: 'unpaid' }).update({ status: 'paid' });
    }
    await write(actor, 'payment', 'expense', expenseId, row, trx);
    return { ...p, amount_minor: num(p.amount_minor), tzs_minor: p.tzs_minor === null ? null : num(p.tzs_minor), expense_status: full ? 'paid' : exp.status };
  });
}

async function getExpense(expenseId) {
  const e = found(await db('expenses').where({ id: expenseId }).first(), 'Expense');
  const [payments, invoices] = await Promise.all([
    db('expense_payments').where({ expense_id: expenseId }).orderBy('paid_on'),
    db('invoices').where({ expense_id: expenseId }).orderBy('issued_on'),
  ]);
  return { expense: shape(e), payments, invoices };
}

// ---- invoices (files are stored privately; see routes/adminFinance.js) ----
async function listInvoices() {
  return (await db('invoices as i').join('providers as p', 'p.id', 'i.provider_id')
    .select('i.*', 'p.name as provider').orderBy([{ column: 'i.issued_on', order: 'desc' }, { column: 'i.id', order: 'desc' }]))
    .map((r) => ({ ...r, amount_minor: num(r.amount_minor), has_file: Boolean(r.file_name) }));
}
async function addInvoice(actor, b) {
  const row = {
    provider_id: id(b.provider_id, 'Provider'), expense_id: b.expense_id ? id(b.expense_id, 'Expense') : null,
    invoice_number: text(b.invoice_number, 'Invoice number', 80), currency: currency(b.currency),
    amount_minor: minor(b.amount_minor, 'Amount'), issued_on: date(b.issued_on, 'Issued on'), due_on: date(b.due_on, 'Due on', false),
    status: 'unpaid', created_by: actor,
  };
  return db.transaction(async (trx) => {
    if (row.expense_id) {
      const e = found(await trx('expenses').where({ id: row.expense_id }).first(), 'Expense');
      if (e.currency !== row.currency) bad('The invoice currency must match the expense currency');
    }
    const [r] = await trx('invoices').insert(row).returning('*').catch((e) => { throw e.code === '23505' ? new HttpError(409, 'DUPLICATE', 'This invoice number is already recorded for the provider') : e; });
    if (row.expense_id) await trx('expenses').where({ id: row.expense_id, status: 'planned' }).update({ status: 'invoiced' });
    await write(actor, 'create', 'invoice', r.id, row, trx);
    return { ...r, amount_minor: num(r.amount_minor) };
  });
}
async function voidInvoice(actor, invoiceId, reason) {
  return db.transaction(async (trx) => {
    const inv = found(await trx('invoices').where({ id: invoiceId }).forUpdate().first(), 'Invoice');
    if (inv.status === 'paid') throw new HttpError(409, 'PAID', 'A paid invoice cannot be voided');
    await trx('invoices').where({ id: invoiceId }).update({ status: 'void' });
    await write(actor, 'void', 'invoice', invoiceId, { reason: text(reason, 'Reason', 300, false) }, trx);
  });
}
async function attachInvoiceFile(actor, invoiceId, fileName, fileType) {
  return db.transaction(async (trx) => {
    const inv = found(await trx('invoices').where({ id: invoiceId }).forUpdate().first(), 'Invoice');
    await trx('invoices').where({ id: invoiceId }).update({ file_name: fileName, file_type: fileType });
    await write(actor, 'file', 'invoice', invoiceId, { file_type: fileType }, trx);
    return inv.file_name; // the old file name, so the caller can remove it
  });
}
const invoiceFile = async (invoiceId) => found(await db('invoices').where({ id: invoiceId }).first('file_name', 'file_type', 'invoice_number'), 'Invoice');

// ---- subscriptions and renewals ----
async function listSubscriptions() {
  const subs = await db('subscriptions as s').join('providers as p', 'p.id', 's.provider_id').select('s.*', 'p.name as provider').orderBy('s.renews_on');
  const renewals = await db('subscription_renewals').whereIn('subscription_id', subs.map((s) => s.id)).orderBy('due_on');
  return subs.map((s) => ({ ...s, amount_minor: s.amount_minor === null ? null : num(s.amount_minor), renewals: renewals.filter((r) => r.subscription_id === s.id).map((r) => ({ ...r, amount_minor: r.amount_minor === null ? null : num(r.amount_minor) })) }));
}
async function addSubscription(actor, b) {
  const row = {
    provider_id: id(b.provider_id, 'Provider'), category_id: id(b.category_id, 'Category'), name: text(b.name, 'Name', 120), currency: currency(b.currency),
    amount_minor: minor(b.amount_minor, 'Amount', { required: false }), cycle_months: minor(b.cycle_months, 'Cycle (months)', { min: 1 }),
    started_on: date(b.started_on, 'Start date'), renews_on: date(b.renews_on, 'Renewal date'), auto_renew: b.auto_renew === true,
    note: text(b.note, 'Note', 300, false), created_by: actor,
  };
  return db.transaction(async (trx) => {
    const [s] = await trx('subscriptions').insert(row).returning('*');
    await trx('subscription_renewals').insert({ subscription_id: s.id, due_on: s.renews_on, amount_minor: row.amount_minor });
    await write(actor, 'create', 'subscription', s.id, row, trx);
    return { ...s, amount_minor: s.amount_minor === null ? null : num(s.amount_minor) };
  });
}
// Paying a renewal books an expense + payment for the new term and schedules the next renewal, in one transaction.
async function payRenewal(actor, subscriptionId, renewalId, b) {
  return db.transaction(async (trx) => {
    const sub = found(await trx('subscriptions').where({ id: subscriptionId }).forUpdate().first(), 'Subscription');
    const ren = found(await trx('subscription_renewals').where({ id: renewalId, subscription_id: subscriptionId }).forUpdate().first(), 'Renewal');
    if (ren.status !== 'due') throw new HttpError(409, 'NOT_DUE', 'This renewal is already settled');
    if (sub.status !== 'active') throw new HttpError(409, 'INACTIVE', 'This subscription is not active');
    const amount = minor(b.amount_minor, 'Renewal amount', { min: 1 }); // the real price charged, never guessed
    const paidOn = date(b.paid_on, 'Paid on');
    const exp = await addExpense(actor, {
      provider_id: sub.provider_id, category_id: sub.category_id, description: `${sub.name} renewal`, currency: sub.currency, amount_minor: amount,
      expense_date: paidOn, term_months: sub.cycle_months, period_start: ren.due_on,
    }, trx);
    await addPayment.inTrx(trx, actor, exp.id, { amount_minor: amount, paid_on: paidOn, method: b.method, reference: b.reference, exchange_rate_id: b.exchange_rate_id });
    await trx('subscription_renewals').where({ id: renewalId }).update({ status: 'paid', expense_id: exp.id, amount_minor: amount });
    const next = addMonths(ren.due_on, sub.cycle_months);
    await trx('subscriptions').where({ id: subscriptionId }).update({ amount_minor: amount, renews_on: next });
    await trx('subscription_renewals').insert({ subscription_id: subscriptionId, due_on: next, amount_minor: amount }).onConflict(['subscription_id', 'due_on']).ignore();
    await write(actor, 'renew', 'subscription', subscriptionId, { renewal_id: renewalId, expense_id: exp.id, amount }, trx);
    return { expense_id: exp.id, next_renewal: next };
  });
}
async function cancelSubscription(actor, subscriptionId, reason) {
  return db.transaction(async (trx) => {
    found(await trx('subscriptions').where({ id: subscriptionId }).forUpdate().first(), 'Subscription');
    await trx('subscriptions').where({ id: subscriptionId }).update({ status: 'cancelled', auto_renew: false });
    await trx('subscription_renewals').where({ subscription_id: subscriptionId, status: 'due' }).update({ status: 'skipped' });
    await write(actor, 'cancel', 'subscription', subscriptionId, { reason: text(reason, 'Reason', 300, false) }, trx);
  });
}

// ---- budgets ----
async function listBudgets() {
  const periods = await db('budget_periods').orderBy('period_start', 'desc');
  const out = [];
  for (const p of periods) {
    const rows = await db('budget_allocations as a').join('expense_categories as c', 'c.id', 'a.category_id').where('a.budget_period_id', p.id)
      .select('a.category_id', 'c.name as category', 'a.amount_minor');
    // actual = payments made inside the period, in the budget currency (TZS payments, or USD when budgeting in USD)
    const spent = await db('expense_payments as y').join('expenses as e', 'e.id', 'y.expense_id')
      .where('e.status', '<>', 'cancelled').where('y.paid_on', '>=', p.period_start).where('y.paid_on', '<=', p.period_end).where('y.currency', p.currency)
      .groupBy('e.category_id').select('e.category_id', db.raw('sum(y.amount_minor)::bigint as s'));
    const by = Object.fromEntries(spent.map((r) => [r.category_id, num(r.s)]));
    const allocations = rows.map((r) => ({ ...r, amount_minor: num(r.amount_minor), spent_minor: by[r.category_id] || 0 }));
    out.push({ ...p, allocations, allocated_minor: allocations.reduce((n, a) => n + a.amount_minor, 0), spent_minor: Object.values(by).reduce((n, v) => n + v, 0) });
  }
  return out;
}
async function addBudget(actor, b) {
  const row = { name: text(b.name, 'Name', 80), period_start: date(b.period_start, 'Start'), period_end: date(b.period_end, 'End'), currency: currency(b.currency || 'TZS'), created_by: actor };
  if (row.period_end < row.period_start) bad('End is before start');
  return db.transaction(async (trx) => {
    const [r] = await trx('budget_periods').insert(row).returning('*');
    await write(actor, 'create', 'budget', r.id, row, trx);
    return r;
  });
}
async function setAllocation(actor, budgetId, b) {
  const row = { budget_period_id: budgetId, category_id: id(b.category_id, 'Category'), amount_minor: minor(b.amount_minor, 'Amount') };
  return db.transaction(async (trx) => {
    found(await trx('budget_periods').where({ id: budgetId }).first(), 'Budget');
    await trx('budget_allocations').insert(row).onConflict(['budget_period_id', 'category_id']).merge({ amount_minor: row.amount_minor });
    await write(actor, 'allocate', 'budget', budgetId, row, trx);
  });
}

// ---- summary: actual, committed, outstanding, annualized, renewals — and the usage ESTIMATE kept apart ----
const sumBy = (rows, key = 'currency', val = 'v') => Object.fromEntries(rows.map((r) => [r[key], num(r[val])]));
async function summary(asOf = new Date().toISOString().slice(0, 10)) {
  const live = db('expenses').whereNot('status', 'cancelled');
  const [paid, paidTzs, outstanding, contracts, subs, upcoming, usage, plans] = await Promise.all([
    db('expense_payments as y').join('expenses as e', 'e.id', 'y.expense_id').whereNot('e.status', 'cancelled').groupBy('y.currency').select('y.currency', db.raw('sum(y.amount_minor)::bigint as v')),
    db('expense_payments as y').join('expenses as e', 'e.id', 'y.expense_id').whereNot('e.status', 'cancelled').first(db.raw('coalesce(sum(y.tzs_minor),0)::bigint as v'), db.raw('count(*) filter (where y.tzs_minor is null)::int as unknown')),
    db('invoices').where({ status: 'unpaid' }).groupBy('currency').select('currency', db.raw('sum(amount_minor)::bigint as v'), db.raw('count(*)::int as n')),
    live.clone().whereNotNull('term_months').where((q) => q.whereNull('period_end').orWhere('period_end', '>=', asOf)).where((q) => q.whereNull('period_start').orWhere('period_start', '<=', asOf))
      .select('currency', 'amount_minor', 'term_months'),
    db('subscriptions').where({ status: 'active' }).select('currency', 'amount_minor', 'cycle_months'),
    db('subscription_renewals as r').join('subscriptions as s', 's.id', 'r.subscription_id').join('providers as p', 'p.id', 's.provider_id').where('r.status', 'due').where('s.status', 'active')
      .select('r.id', 'r.subscription_id', 'r.due_on', 'r.amount_minor', 's.name', 's.currency', 'p.name as provider').orderBy('r.due_on'),
    usageReport.build(null),
    db('service_expenses').whereNull('to_month').orWhere('to_month', '>=', asOf.slice(0, 7)).count({ n: '*' }).first(),
  ]);
  const annualized = {};
  for (const c of contracts) annualized[c.currency] = (annualized[c.currency] || 0) + (num(c.amount_minor) * 12) / c.term_months;
  const committed = {};
  let unknown = 0;
  for (const s of subs) {
    if (s.amount_minor === null) { unknown += 1; continue; }
    committed[s.currency] = (committed[s.currency] || 0) + (num(s.amount_minor) * 12) / s.cycle_months;
  }
  return {
    as_of: asOf,
    unit: 'minor units (USD cents, TZS)',
    actual_paid: sumBy(paid),
    actual_paid_tzs_known: num(paidTzs.v),
    payments_without_tzs_value: paidTzs.unknown,
    outstanding_invoices: { by_currency: sumBy(outstanding), count: outstanding.reduce((n, r) => n + r.n, 0) },
    annualized_costs: annualized, // contracts covering today, amount / term x 12; not cash
    committed_subscriptions_annual: committed, // active subscriptions with a confirmed price
    subscriptions_price_unconfirmed: unknown,
    upcoming_renewals: upcoming.map((r) => ({ ...r, amount_minor: r.amount_minor === null ? null : num(r.amount_minor) })),
    estimated: { source: 'client-reported service usage, not verified provider spend', usage_this_month_tzs: usage.totals.cost_tzs, usage_month: usage.month, plan_costs_in_force: num(plans && plans.n) },
  };
}

// addPayment inside a caller's transaction (used by payRenewal)
addPayment.inTrx = async (trx, actor, expenseId, b) => {
  const exp = found(await trx('expenses').where({ id: expenseId }).first(), 'Expense');
  const amount = minor(b.amount_minor, 'Amount', { min: 1 });
  let rate = null;
  if (b.exchange_rate_id) rate = found(await trx('exchange_rates').where({ id: id(b.exchange_rate_id, 'Rate') }).first(), 'Exchange rate');
  const row = {
    expense_id: expenseId, currency: exp.currency, amount_minor: amount, paid_on: date(b.paid_on, 'Paid on'),
    method: text(b.method, 'Method', 40, false), reference: text(b.reference, 'Reference', 120, false), exchange_rate_id: rate ? rate.id : null,
    tzs_minor: exp.currency === 'TZS' ? amount : rate ? Math.round(amount * Number(rate.rate)) : null, created_by: actor,
  };
  await trx('expense_payments').insert(row).catch((e) => { throw e.code === '23505' ? new HttpError(409, 'DUPLICATE', 'This payment reference is already recorded') : e; });
  if (amount === num(exp.amount_minor)) await trx('expenses').where({ id: expenseId }).update({ status: 'paid' });
  await write(actor, 'payment', 'expense', expenseId, row, trx);
};

module.exports = {
  summary, listProviders, addProvider, listCategories, listRates, addRate, listExpenses, addExpense, getExpense, setExpenseStatus, addPayment,
  listInvoices, addInvoice, voidInvoice, attachInvoiceFile, invoiceFile, listSubscriptions, addSubscription, payRenewal, cancelSubscription,
  listBudgets, addBudget, setAllocation,
};
