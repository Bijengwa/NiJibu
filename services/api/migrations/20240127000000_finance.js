// Financial management: what NiJibu actually spends, owes and has committed to.
//   Actual layer (this migration): providers, expenses, expense_payments, invoices, receipts, subscriptions,
//     subscription_renewals, budgets, exchange_rates, finance_audit. Amounts are whole minor units (USD cents, TZS)
//     plus a currency; only a payment row means cash left the account.
//   Estimated layer (unchanged): service_usage / service_prices / service_settings / service_expenses.
//     Client-reported usage is never copied into expenses: it stays an estimate.
exports.up = async (knex) => {
  const money = (t, col, nullable = false) => {
    const c = t.bigInteger(col);
    if (!nullable) c.notNullable();
    return c;
  };
  const author = (t) => t.integer('created_by').nullable().references('id').inTable('users').onDelete('SET NULL');

  await knex.schema.createTable('providers', (t) => {
    t.increments('id').primary();
    t.string('name', 80).notNullable().unique();
    t.string('kind', 20).notNullable().defaultTo('other'); // registrar | hosting | sms | payments | maps | software | other
    t.string('website', 200).nullable();
    t.string('note', 300).nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('expense_categories', (t) => {
    t.increments('id').primary();
    t.string('code', 30).notNullable().unique();
    t.string('name', 80).notNullable();
    t.boolean('active').notNullable().defaultTo(true);
  });

  await knex.schema.createTable('exchange_rates', (t) => {
    t.increments('id').primary();
    t.string('base', 3).notNullable().defaultTo('USD');
    t.string('quote', 3).notNullable().defaultTo('TZS');
    t.decimal('rate', 14, 4).notNullable(); // 1 base = rate quote
    t.date('effective_on').notNullable();
    t.string('source', 120).notNullable(); // where the rate came from (bank slip, card statement, ...)
    author(t);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.unique(['base', 'quote', 'effective_on']);
  });
  await knex.raw('alter table exchange_rates add constraint exchange_rates_chk check (rate > 0)');

  await knex.schema.createTable('expenses', (t) => {
    t.increments('id').primary();
    t.integer('provider_id').nullable().references('id').inTable('providers');
    t.integer('category_id').notNullable().references('id').inTable('expense_categories');
    t.string('description', 160).notNullable();
    t.string('currency', 3).notNullable();
    money(t, 'amount_minor'); // total cost of the whole term
    t.date('expense_date').notNullable(); // purchase / invoice date
    t.integer('term_months').nullable(); // how long the amount covers; annualized = amount / term * 12
    t.date('period_start').nullable();
    t.date('period_end').nullable(); // renewal / expiry date
    t.string('status', 12).notNullable().defaultTo('planned'); // planned | invoiced | paid | cancelled
    t.string('note', 300).nullable();
    author(t);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.index(['expense_date']);
  });
  await knex.raw(`alter table expenses add constraint expenses_chk check (
    amount_minor >= 0 and currency in ('USD','TZS') and (term_months is null or term_months > 0)
    and (period_end is null or period_start is null or period_end >= period_start)
    and status in ('planned','invoiced','paid','cancelled'))`);

  await knex.schema.createTable('expense_payments', (t) => {
    t.increments('id').primary();
    t.integer('expense_id').notNullable().references('id').inTable('expenses');
    t.string('currency', 3).notNullable();
    money(t, 'amount_minor');
    t.date('paid_on').notNullable();
    t.string('method', 40).nullable(); // card, mobile money, bank transfer, ...
    t.string('reference', 120).nullable(); // payment reference from the provider or the bank
    t.integer('exchange_rate_id').nullable().references('id').inTable('exchange_rates');
    money(t, 'tzs_minor', true); // what it cost in TZS, only when the real rate is known
    author(t);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw(`alter table expense_payments add constraint expense_payments_chk check (amount_minor > 0 and currency in ('USD','TZS'))`);
  // The same bank/provider reference cannot be booked twice against one expense
  await knex.raw('create unique index expense_payments_ref_uq on expense_payments (expense_id, reference) where reference is not null');

  await knex.schema.createTable('invoices', (t) => {
    t.increments('id').primary();
    t.integer('provider_id').notNullable().references('id').inTable('providers');
    t.integer('expense_id').nullable().references('id').inTable('expenses');
    t.string('invoice_number', 80).notNullable();
    t.string('currency', 3).notNullable();
    money(t, 'amount_minor');
    t.date('issued_on').notNullable();
    t.date('due_on').nullable();
    t.string('status', 8).notNullable().defaultTo('unpaid'); // unpaid | paid | void
    t.string('file_name', 120).nullable(); // private file under private/finance, never served statically
    t.string('file_type', 40).nullable();
    author(t);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.unique(['provider_id', 'invoice_number']);
  });
  await knex.raw(`alter table invoices add constraint invoices_chk check (amount_minor >= 0 and currency in ('USD','TZS') and status in ('unpaid','paid','void'))`);

  await knex.schema.createTable('receipts', (t) => {
    t.increments('id').primary();
    t.integer('invoice_id').nullable().references('id').inTable('invoices');
    t.integer('expense_payment_id').notNullable().references('id').inTable('expense_payments');
    t.string('receipt_number', 80).nullable();
    t.string('file_name', 120).nullable();
    t.string('file_type', 40).nullable();
    author(t);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('subscriptions', (t) => {
    t.increments('id').primary();
    t.integer('provider_id').notNullable().references('id').inTable('providers');
    t.integer('category_id').notNullable().references('id').inTable('expense_categories');
    t.string('name', 120).notNullable();
    t.string('currency', 3).notNullable();
    money(t, 'amount_minor', true); // price of one cycle; empty while the renewal price is not confirmed
    t.integer('cycle_months').notNullable();
    t.date('started_on').notNullable();
    t.date('renews_on').notNullable();
    t.boolean('auto_renew').notNullable().defaultTo(false);
    t.string('status', 10).notNullable().defaultTo('active'); // active | cancelled | expired
    t.string('note', 300).nullable();
    author(t);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.index(['renews_on']);
  });
  await knex.raw(`alter table subscriptions add constraint subscriptions_chk check (cycle_months > 0 and currency in ('USD','TZS') and (amount_minor is null or amount_minor >= 0) and status in ('active','cancelled','expired'))`);

  await knex.schema.createTable('subscription_renewals', (t) => {
    t.increments('id').primary();
    t.integer('subscription_id').notNullable().references('id').inTable('subscriptions');
    t.date('due_on').notNullable();
    money(t, 'amount_minor', true);
    t.integer('expense_id').nullable().references('id').inTable('expenses'); // set when the renewal is paid
    t.string('status', 8).notNullable().defaultTo('due'); // due | paid | skipped
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.unique(['subscription_id', 'due_on']);
  });
  await knex.raw(`alter table subscription_renewals add constraint subscription_renewals_chk check (status in ('due','paid','skipped'))`);

  await knex.schema.createTable('budget_periods', (t) => {
    t.increments('id').primary();
    t.string('name', 80).notNullable();
    t.date('period_start').notNullable();
    t.date('period_end').notNullable();
    t.string('currency', 3).notNullable().defaultTo('TZS');
    author(t);
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
  });
  await knex.raw(`alter table budget_periods add constraint budget_periods_chk check (period_end >= period_start and currency in ('USD','TZS'))`);

  await knex.schema.createTable('budget_allocations', (t) => {
    t.increments('id').primary();
    t.integer('budget_period_id').notNullable().references('id').inTable('budget_periods');
    t.integer('category_id').notNullable().references('id').inTable('expense_categories');
    money(t, 'amount_minor');
    t.unique(['budget_period_id', 'category_id']);
  });
  await knex.raw('alter table budget_allocations add constraint budget_allocations_chk check (amount_minor >= 0)');

  // Every finance write is recorded: who, what, and the new values.
  await knex.schema.createTable('finance_audit', (t) => {
    t.bigIncrements('id').primary();
    t.integer('actor_id').nullable().references('id').inTable('users').onDelete('SET NULL');
    t.string('action', 40).notNullable();
    t.string('entity', 30).notNullable();
    t.integer('entity_id').nullable();
    t.jsonb('detail').nullable();
    t.timestamp('at').notNullable().defaultTo(knex.fn.now());
    t.index(['entity', 'entity_id']);
  });

  await knex('expense_categories').insert([
    { code: 'domain', name: 'Domain names' },
    { code: 'hosting', name: 'Hosting and servers' },
    { code: 'backup', name: 'Backups and storage' },
    { code: 'sms', name: 'SMS and messaging' },
    { code: 'maps', name: 'Maps and routing' },
    { code: 'payments', name: 'Payment gateway fees' },
    { code: 'software', name: 'Software and subscriptions' },
    { code: 'legal', name: 'Legal and registration' },
    { code: 'other', name: 'Other' },
  ]);

  // The domain purchase, as supplied by the owner. The payment method, payment reference and TZS equivalent are not
  // known, so they stay empty; the invoice number is the only reference recorded. Annualized: USD 11.585 a year.
  const [prov] = await knex('providers').insert({ name: 'Spaceship', kind: 'registrar', website: 'https://www.spaceship.com' }).returning('id');
  const cat = await knex('expense_categories').where({ code: 'domain' }).first('id');
  const [exp] = await knex('expenses').insert({
    provider_id: prov.id, category_id: cat.id, description: 'nijibu.app domain registration (2 years)', currency: 'USD', amount_minor: 2317,
    expense_date: '2026-10-30', term_months: 24, period_start: '2026-10-30', period_end: '2028-10-30', status: 'paid',
  }).returning('id');
  await knex('invoices').insert({ provider_id: prov.id, expense_id: exp.id, invoice_number: '9A-202610300658924', currency: 'USD', amount_minor: 2317, issued_on: '2026-10-30', status: 'paid' });
  await knex('expense_payments').insert({ expense_id: exp.id, currency: 'USD', amount_minor: 2317, paid_on: '2026-10-30' });
  const [sub] = await knex('subscriptions').insert({
    provider_id: prov.id, category_id: cat.id, name: 'nijibu.app domain', currency: 'USD', amount_minor: null, cycle_months: 24,
    started_on: '2026-10-30', renews_on: '2028-10-30', auto_renew: false, note: 'Renewal price not confirmed yet',
  }).returning('id');
  await knex('subscription_renewals').insert({ subscription_id: sub.id, due_on: '2028-10-30', amount_minor: null });
};

// An explicit rollback removes these tables, and the financial records in them, so take a backup first.
exports.down = async (knex) => {
  for (const t of ['finance_audit', 'budget_allocations', 'budget_periods', 'subscription_renewals', 'subscriptions', 'receipts', 'invoices', 'expense_payments', 'expenses', 'exchange_rates', 'expense_categories', 'providers']) {
    await knex.schema.dropTableIfExists(t);
  }
};
