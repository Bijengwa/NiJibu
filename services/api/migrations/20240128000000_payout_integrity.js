// Money-path integrity (audit F-03, F-04, F-05, F-08, F-11).
//   payouts.status gains "processing" (a call to the provider is in flight; only the claimer may finish it) and the
//   provider idempotency key. payout_events and payment_alerts are append-only records of who did what and what needs a human.
//   Registration fees: at most one paid and one pending fee per worker phone, enforced by the database.
// The migration refuses to run if existing data would break a unique rule: fix those rows by hand first (nothing is deleted here).
exports.up = async (knex) => {
  const dupFees = await knex('registration_fees').whereIn('status', ['paid', 'pending']).groupBy('phone', 'status').havingRaw('count(*) > 1').select('phone', 'status');
  if (dupFees.length) {
    throw new Error(`registration_fees has ${dupFees.length} phone/status group(s) with more than one paid or pending row (for example ${dupFees[0].phone}). Review them (a duplicate paid fee may need a refund) and close the extras, then run this migration again.`);
  }
  const dupRefs = await knex('payouts').where({ status: 'sent' }).whereNotNull('reference').groupBy('reference').havingRaw('count(*) > 1').select('reference');
  if (dupRefs.length) {
    throw new Error(`payouts has ${dupRefs.length} transaction reference(s) used for more than one sent payout (for example ${dupRefs[0].reference}). Review them, then run this migration again.`);
  }

  await knex.schema.alterTable('payouts', (t) => {
    t.string('idempotency_key', 40).nullable().unique(); // sent to the provider so a repeated call cannot pay twice
    t.timestamp('claimed_at').nullable(); // when a sender took the payout (status processing)
  });
  await knex.raw("update payouts set idempotency_key = 'NJO' || payment_id where idempotency_key is null");
  await knex.raw('create unique index payouts_sent_reference_uq on payouts (reference) where status = \'sent\' and reference is not null');

  await knex.schema.createTable('payout_events', (t) => {
    t.bigIncrements('id').primary();
    t.integer('payout_id').notNullable(); // no foreign key on purpose: the history must survive whatever happens to the payout row
    t.integer('actor_id').nullable().references('id').inTable('users').onDelete('SET NULL'); // null = the system
    t.string('action', 30).notNullable(); // claim | sent | failed | hold | manual_sent | reset | number_changed
    t.jsonb('detail').nullable();
    t.timestamp('at').notNullable().defaultTo(knex.fn.now());
    t.index(['payout_id', 'at']);
  });

  await knex.schema.createTable('payment_alerts', (t) => {
    t.increments('id').primary();
    t.string('kind', 30).notNullable(); // LATE_SUCCESS | DUPLICATE_PAID | AMOUNT_MISMATCH | PAYOUT_STUCK | PAID_WITHOUT_PAYOUT
    t.string('reference', 80).notNullable(); // the provider order id, or "payout:<id>"
    t.integer('payment_id').nullable(); // plain ids, no foreign keys: alerts outlive the rows they describe
    t.integer('payout_id').nullable();
    t.jsonb('detail').nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.timestamp('resolved_at').nullable();
    t.integer('resolved_by').nullable().references('id').inTable('users').onDelete('SET NULL');
    t.string('resolution', 300).nullable();
    t.unique(['kind', 'reference']); // the same problem is recorded once, however often the provider repeats itself
  });

  await knex.schema.createTable('webhook_events', (t) => {
    t.bigIncrements('id').primary();
    t.string('provider', 20).notNullable();
    t.string('order_id', 80).notNullable();
    t.string('outcome', 30).nullable(); // paid | failed | pending | ignored | error
    t.timestamp('received_at').notNullable().defaultTo(knex.fn.now());
    t.index(['order_id']);
  });

  await knex.raw("create unique index registration_fees_paid_uq on registration_fees (phone) where status = 'paid'");
  await knex.raw("create unique index registration_fees_pending_uq on registration_fees (phone) where status = 'pending'");
};

exports.down = async (knex) => {
  await knex.raw('drop index if exists registration_fees_pending_uq');
  await knex.raw('drop index if exists registration_fees_paid_uq');
  await knex.schema.dropTableIfExists('webhook_events');
  await knex.schema.dropTableIfExists('payment_alerts');
  await knex.schema.dropTableIfExists('payout_events');
  await knex.raw('drop index if exists payouts_sent_reference_uq');
  await knex.schema.alterTable('payouts', (t) => { t.dropColumn('claimed_at'); t.dropColumn('idempotency_key'); });
};
