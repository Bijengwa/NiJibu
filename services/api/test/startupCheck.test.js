// Audit F-01 / F-19: unsafe configuration must stop the server. No database needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { problems, assertSafe } = require('../src/lib/startupCheck');

const GOOD_PROD = {
  NODE_ENV: 'production',
  JWT_SECRET: 'x'.repeat(40),
  PAYMENTS_MODE: 'selcom',
  SELCOM_BASE_URL: 'https://gw.example', SELCOM_VENDOR_ID: 'v', SELCOM_API_KEY: 'k', SELCOM_API_SECRET: 's',
  SELCOM_WEBHOOK_TOKEN: 'w'.repeat(24),
  OTP_DELIVERY: 'sms', MESSAGING_MODE: 'live',
  AT_USERNAME: 'nijibu', AT_API_KEY: 'key',
  CORS_ORIGINS: 'https://admin.example',
};

test('a complete production configuration passes', () => {
  assert.deepEqual(problems(GOOD_PROD), []);
});

test('production refuses mock payments, console OTP, silent messaging, weak secrets, missing keys', () => {
  const bad = (patch) => problems({ ...GOOD_PROD, ...patch }).length > 0;
  assert.ok(bad({ PAYMENTS_MODE: 'mock' }));
  assert.ok(bad({ OTP_DELIVERY: 'console' }));
  assert.ok(bad({ MESSAGING_MODE: 'off' }));
  assert.ok(bad({ MESSAGING_MODE: 'console' }));
  assert.ok(bad({ JWT_SECRET: 'short' }));
  assert.ok(bad({ SELCOM_API_KEY: '' }));
  assert.ok(bad({ SELCOM_WEBHOOK_TOKEN: 'tiny' }));
  assert.ok(bad({ AT_USERNAME: 'sandbox' }));
  assert.ok(bad({ CORS_ORIGINS: '*' }));
});

test('production with defaults left unset still fails on missing credentials (defaults are the safe values)', () => {
  assert.ok(problems({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40) }).length >= 4);
});

test('a mistyped NODE_ENV is refused', () => {
  assert.ok(problems({ NODE_ENV: 'prod' }).length > 0);
});

test('live Selcom keys without NODE_ENV=production are refused (forgotten NODE_ENV)', () => {
  assert.ok(problems({ SELCOM_API_KEY: 'k' }).length > 0);
  assert.ok(problems({ NODE_ENV: 'development', SELCOM_API_SECRET: 's' }).length > 0);
});

test('plain development and test configurations pass', () => {
  assert.deepEqual(problems({}), []);
  assert.deepEqual(problems({ NODE_ENV: 'development', PAYMENTS_MODE: 'mock', OTP_DELIVERY: 'console' }), []);
  assert.deepEqual(problems({ NODE_ENV: 'test' }), []);
});

test('commission must be a whole percent 0-100 in every environment', () => {
  for (const v of ['130', '-1', '12.5', 'abc']) assert.ok(problems({ COMMISSION_PERCENT: v }).length > 0, v);
  assert.deepEqual(problems({ COMMISSION_PERCENT: '13' }), []);
});

test('assertSafe exits with code 1 on a problem and not otherwise', () => {
  let code = null;
  const quiet = console.error; console.error = () => {};
  try {
    assertSafe({ NODE_ENV: 'production' }, (c) => { code = c; });
    assert.equal(code, 1);
    code = null;
    assertSafe({}, (c) => { code = c; });
    assert.equal(code, null);
  } finally { console.error = quiet; }
});
