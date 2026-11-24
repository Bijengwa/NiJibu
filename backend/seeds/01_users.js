const bcrypt = require('bcryptjs');

// Dev login -> phone: 700000000 (+255), password: test1234 (already verified)
// Development/test only, and it never deletes (audit F-21: the old `del()` cascaded through every table).
exports.seed = async (knex) => {
  if (!['development', 'test'].includes(process.env.NODE_ENV || 'development')) {
    throw new Error('Refusing to seed: this creates a known-password account and is for development only.');
  }
  await knex('users')
    .insert({
      name: 'Test User',
      email: 'test@example.com',
      phone: '255700000000',
      password_hash: await bcrypt.hash('test1234', 10),
      phone_verified_at: knex.fn.now(),
    })
    .onConflict()
    .ignore();
};
