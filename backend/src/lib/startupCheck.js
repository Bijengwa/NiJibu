// Refuses to start the server with a configuration that is unsafe for real money (audit F-01, F-19).
// Pure function of the environment, so it can be tested without a database.
//   production : no mock payments, no console/off messaging, strong secrets, Selcom + SMS configured.
//   anything else is development: but if live credentials are present while NODE_ENV is not "production",
//   that is almost certainly a deployment that forgot NODE_ENV, so it is refused too.
const KNOWN_ENVS = ['production', 'development', 'test'];

function problems(env = process.env) {
  const out = [];
  const nodeEnv = env.NODE_ENV;
  const prod = nodeEnv === 'production';

  if (nodeEnv !== undefined && nodeEnv !== '' && !KNOWN_ENVS.includes(nodeEnv)) {
    out.push(`NODE_ENV="${nodeEnv}" is not one of ${KNOWN_ENVS.join(', ')} (a typo here would silently select development behaviour)`);
  }

  // Always: the commission must be a whole percent, otherwise payouts can be negative or NaN
  if (env.COMMISSION_PERCENT !== undefined && env.COMMISSION_PERCENT !== '') {
    const p = Number(env.COMMISSION_PERCENT);
    if (!Number.isInteger(p) || p < 0 || p > 100) out.push('COMMISSION_PERCENT must be a whole number from 0 to 100');
  }

  if (prod) {
    if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) out.push('JWT_SECRET must be at least 32 characters');
    const pay = env.PAYMENTS_MODE || 'selcom';
    if (pay !== 'selcom') out.push(`PAYMENTS_MODE="${pay}" is not allowed in production (only "selcom")`);
    for (const k of ['SELCOM_BASE_URL', 'SELCOM_VENDOR_ID', 'SELCOM_API_KEY', 'SELCOM_API_SECRET']) {
      if (!env[k]) out.push(`${k} is required in production`);
    }
    if (!env.SELCOM_WEBHOOK_TOKEN || env.SELCOM_WEBHOOK_TOKEN.length < 16) out.push('SELCOM_WEBHOOK_TOKEN must be at least 16 characters (a shorter one silently disables the webhook)');
    if ((env.OTP_DELIVERY || 'sms') === 'console') out.push('OTP_DELIVERY=console would print login codes in the log; use sms or whatsapp');
    const msg = env.MESSAGING_MODE || 'live';
    if (msg !== 'live') out.push(`MESSAGING_MODE="${msg}" is not allowed in production (codes would never be sent)`);
    if (!env.AT_USERNAME || !env.AT_API_KEY) out.push('AT_USERNAME and AT_API_KEY are required in production (SMS codes)');
    if (env.AT_USERNAME === 'sandbox') out.push('AT_USERNAME="sandbox" is the test gateway and is not allowed in production');
    if ((env.CORS_ORIGINS || '').split(',').some((o) => o.trim() === '*')) out.push('CORS_ORIGINS must not contain "*"');
  } else if (nodeEnv !== 'test' && (env.SELCOM_API_KEY || env.SELCOM_API_SECRET)) {
    out.push('Live Selcom credentials are set but NODE_ENV is not "production" (mock payments could be active). Set NODE_ENV=production, or remove the Selcom keys for development');
  }
  return out;
}

// Call once at start-up (before the app is loaded). Exits the process on a problem.
function assertSafe(env = process.env, exit = (code) => process.exit(code)) {
  const list = problems(env);
  if (!list.length) return;
  console.error('Server not started. Unsafe configuration:');
  for (const p of list) console.error(` - ${p}`);
  exit(1);
}

module.exports = { problems, assertSafe, KNOWN_ENVS };
