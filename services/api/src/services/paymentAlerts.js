// Things on the money path that need a human: a payment that arrived late, a customer charged twice, an amount that
// does not match, a payout stuck half-way. Recorded once per (kind, reference); the admin resolves them.
const db = require('../db');
const { HttpError } = require('../lib/httpError');

const KINDS = ['LATE_SUCCESS', 'DUPLICATE_PAID', 'AMOUNT_MISMATCH', 'PAYOUT_STUCK', 'PAID_WITHOUT_PAYOUT'];

async function record(kind, reference, { paymentId = null, payoutId = null, detail = null } = {}) {
  const [row] = await db('payment_alerts')
    .insert({ kind, reference: String(reference).slice(0, 80), payment_id: paymentId, payout_id: payoutId, detail: detail ? JSON.stringify(detail) : null })
    .onConflict(['kind', 'reference']).ignore().returning('*');
  if (row) console.error(`[payments] ALERT ${kind} ${reference} needs a person to look at it`); // no personal data in this line
  return row || null;
}

const list = ({ open = true } = {}) => {
  const q = db('payment_alerts').orderBy('id', 'desc').limit(200);
  return open ? q.whereNull('resolved_at') : q;
};

async function resolve(adminId, id, note) {
  const text = typeof note === 'string' ? note.trim().slice(0, 300) : '';
  if (text.length < 3) throw new HttpError(400, 'VALIDATION', 'Write what was done about it');
  const n = await db('payment_alerts').where({ id }).whereNull('resolved_at').update({ resolved_at: db.fn.now(), resolved_by: adminId, resolution: text });
  if (!n) throw new HttpError(404, 'NOT_FOUND', 'Alert not found or already resolved');
}

module.exports = { record, list, resolve, KINDS };
