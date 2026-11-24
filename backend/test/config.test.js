// config.js picks safe defaults per environment; production never prints login codes. No database needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');

function withEnv(patch, fn) {
  const keys = ['NODE_ENV', 'PAYMENTS_MODE', 'MESSAGING_MODE', 'OTP_DELIVERY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, patch);
  try { return fn(); } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('production defaults are the real providers', () => {
  withEnv({ NODE_ENV: 'production' }, () => {
    assert.equal(config.paymentsMode(), 'selcom');
    assert.equal(config.messagingMode(), 'live');
    assert.equal(config.otpDelivery(), 'sms');
  });
});

test('development defaults are mock payments and console codes; test sends nothing', () => {
  withEnv({}, () => {
    assert.equal(config.paymentsMode(), 'mock');
    assert.equal(config.messagingMode(), 'console');
    assert.equal(config.otpDelivery(), 'console');
  });
  withEnv({ NODE_ENV: 'test' }, () => assert.equal(config.messagingMode(), 'off'));
});

test('production never uses console OTP delivery, even when asked', () => {
  withEnv({ NODE_ENV: 'production', OTP_DELIVERY: 'console' }, () => assert.equal(config.otpDelivery(), 'sms'));
  withEnv({ NODE_ENV: 'production', OTP_DELIVERY: 'whatsapp' }, () => assert.equal(config.otpDelivery(), 'whatsapp'));
});
