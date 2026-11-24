// One place that decides how the server behaves in each environment. Defaults are the safe ones for production;
// lib/startupCheck.js refuses to start when the environment contradicts them.
const env = () => process.env.NODE_ENV;
const isProduction = () => env() === 'production';

const paymentsMode = () => process.env.PAYMENTS_MODE || (isProduction() ? 'selcom' : 'mock');
const messagingMode = () => process.env.MESSAGING_MODE || (env() === 'test' ? 'off' : isProduction() ? 'live' : 'console');
// Production never prints a login code, whatever OTP_DELIVERY says.
const otpDelivery = () => {
  const how = process.env.OTP_DELIVERY || (isProduction() ? 'sms' : 'console');
  return isProduction() && how === 'console' ? 'sms' : how;
};

module.exports = { isProduction, paymentsMode, messagingMode, otpDelivery };
