// Admin: financial management. Mounted at /api/admin/finance. Every route needs the finance permission (lib/roles.js).
const router = require('express').Router();
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const finance = require('../services/finance');
const { canManageFinance } = require('../lib/roles');
const { HttpError } = require('../lib/httpError');

router.use((req, res, next) => (canManageFinance(req.user.role) ? next() : res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' })));

const h = (fn) => async (req, res, next) => {
  try {
    const out = await fn(req, res);
    if (out !== undefined) res.status(req.method === 'POST' && out.item ? 201 : 200).json(out); // 201 only when something was created
  } catch (err) {
    next(err);
  }
};
const pid = (req, name = 'id') => {
  const n = Number(req.params[name]);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'VALIDATION', 'Invalid id');
  return n;
};
const actor = (req) => req.user.id;
const body = (req) => req.body || {};

router.get('/summary', h(() => finance.summary()));

router.get('/providers', h(async () => ({ items: await finance.listProviders() })));
router.post('/providers', h(async (req) => ({ item: await finance.addProvider(actor(req), body(req)) })));
router.get('/categories', h(async () => ({ items: await finance.listCategories() })));
router.get('/exchange-rates', h(async () => ({ items: await finance.listRates() })));
router.post('/exchange-rates', h(async (req) => ({ item: await finance.addRate(actor(req), body(req)) })));

router.get('/expenses', h(async () => ({ items: await finance.listExpenses() })));
router.post('/expenses', h(async (req) => ({ item: await finance.addExpense(actor(req), body(req)) })));
router.get('/expenses/:id', h((req) => finance.getExpense(pid(req))));
router.post('/expenses/:id/status', h(async (req) => { await finance.setExpenseStatus(actor(req), pid(req), body(req).status, body(req).note); return { ok: true }; }));
router.post('/expenses/:id/payments', h(async (req) => ({ item: await finance.addPayment(actor(req), pid(req), body(req)) })));

router.get('/invoices', h(async () => ({ items: await finance.listInvoices() })));
router.post('/invoices', h(async (req) => ({ item: await finance.addInvoice(actor(req), body(req)) })));
router.post('/invoices/:id/void', h(async (req) => { await finance.voidInvoice(actor(req), pid(req), body(req).reason); return { ok: true }; }));

// Invoice file: PDF, PNG or JPEG up to 8 MB, checked by its first bytes, stored outside the public uploads folder.
const DIR = path.join(__dirname, '../../private/finance');
const TYPES = [
  { ext: 'pdf', mime: 'application/pdf', magic: [0x25, 0x50, 0x44, 0x46] },
  { ext: 'png', mime: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47] },
  { ext: 'jpg', mime: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
];
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });
router.post('/invoices/:id/file', upload.single('file'), h(async (req) => {
  const invoiceId = pid(req);
  if (!req.file) throw new HttpError(400, 'VALIDATION', 'Choose a file (field name "file")');
  const type = TYPES.find((t) => t.magic.every((b, i) => req.file.buffer[i] === b));
  if (!type) throw new HttpError(400, 'FILE_INVALID', 'Only PDF, PNG or JPEG files are accepted');
  await fs.mkdir(DIR, { recursive: true });
  const name = `${invoiceId}-${crypto.randomBytes(12).toString('hex')}.${type.ext}`;
  await fs.writeFile(path.join(DIR, name), req.file.buffer, { flag: 'wx' });
  try {
    const old = await finance.attachInvoiceFile(actor(req), invoiceId, name, type.mime);
    if (old) await fs.unlink(path.join(DIR, path.basename(old))).catch(() => {});
  } catch (e) {
    await fs.unlink(path.join(DIR, name)).catch(() => {});
    throw e;
  }
  return { ok: true, file_type: type.mime };
}));
router.get('/invoices/:id/file', async (req, res, next) => {
  try {
    const f = await finance.invoiceFile(pid(req));
    if (!f.file_name) throw new HttpError(404, 'NOT_FOUND', 'No file attached');
    res.setHeader('Content-Type', f.file_type);
    res.setHeader('Content-Disposition', `attachment; filename="invoice-${f.invoice_number.replace(/[^\w.-]/g, '_')}.${f.file_type === 'application/pdf' ? 'pdf' : f.file_type === 'image/png' ? 'png' : 'jpg'}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.sendFile(path.join(DIR, path.basename(f.file_name)));
  } catch (err) {
    next(err);
  }
});

router.get('/subscriptions', h(async () => ({ items: await finance.listSubscriptions() })));
router.post('/subscriptions', h(async (req) => ({ item: await finance.addSubscription(actor(req), body(req)) })));
router.post('/subscriptions/:id/renewals/:rid/pay', h((req) => finance.payRenewal(actor(req), pid(req), pid(req, 'rid'), body(req))));
router.post('/subscriptions/:id/cancel', h(async (req) => { await finance.cancelSubscription(actor(req), pid(req), body(req).reason); return { ok: true }; }));

router.get('/budgets', h(async () => ({ items: await finance.listBudgets() })));
router.post('/budgets', h(async (req) => ({ item: await finance.addBudget(actor(req), body(req)) })));
router.post('/budgets/:id/allocations', h(async (req) => { await finance.setAllocation(actor(req), pid(req), body(req)); return { ok: true }; }));

module.exports = router;
