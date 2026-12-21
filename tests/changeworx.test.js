import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwx-test-'));
process.env.CWX_DB_PATH = path.join(tmpDir, 'test-enrollments.json');
process.env.RAZORPAY_KEY_ID = 'rzp_test_mock123';
process.env.RAZORPAY_KEY_SECRET = 'test_secret_abc123';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret_xyz';
process.env.WHATSAPP_GROUP_LINK = 'https://chat.whatsapp.com/testgroup';
process.env.GOOGLE_SHEET_URL = 'https://docs.google.com/spreadsheets/d/test_sheet_id/edit';
process.env.GOOGLE_SHEET_ID = 'test_sheet_id';
process.env.GOOGLE_SHEET_NAME = 'Enrollments';
process.env.COURSE_TOTAL_FEE = '6499';
process.env.COURSE_INITIAL_PAYMENT = '1000';
process.env.COURSE_CURRENCY = 'INR';

const { validateEnrollmentInput } = await import('../lib/validation.js');
const { getPublicConfig, extractSheetIdFromUrl } = await import('../lib/config.js');
const { getEnrollment, getPendingSyncEnrollments } = await import('../lib/db.js');
const { verifyCheckoutSignature, verifyWebhookSignature } = await import('../lib/razorpay.js');
const { retryPendingSyncs } = await import('../lib/sheets.js');
const { handleCreateEnrollment } = await import('../api/enrollments.js');
const { handleVerifyPayment } = await import('../api/verify-payment.js');
const { handlePaymentFailed } = await import('../api/payment-failed.js');
const { handleRazorpayWebhook } = await import('../api/razorpay-webhook.js');

function createMockSheetsClient({ failOnAppend = false, failOnUpdate = false } = {}) {
  const rows = [['Enrollment ID', 'Submission Date']];
  return {
    rows,
    spreadsheets: {
      async get() {
        return { data: { sheets: [{ properties: { title: 'Enrollments' } }] } };
      },
      async batchUpdate() {
        return {};
      },
      values: {
        async get({ range }) {
          if (range.endsWith('!A1:S1')) return { data: { values: [rows[0]] } };
          if (range.endsWith('!A:A')) return { data: { values: rows.map((r) => [r[0]]) } };
          return { data: { values: rows } };
        },
        async append({ requestBody }) {
          if (failOnAppend) throw new Error('Simulated Google Sheets outage');
          rows.push(requestBody.values[0]);
          return {};
        },
        async update({ range, requestBody }) {
          if (failOnUpdate) throw new Error('Simulated Google Sheets update outage');
          const m = range.match(/!A(\d+):/);
          if (m) {
            const idx = Number(m[1]) - 1;
            rows[idx] = requestBody.values[0];
          }
          return {};
        },
      },
    },
  };
}

function createMockRazorpayClient({ amount = 100000, currency = 'INR', status = 'captured' } = {}) {
  let seq = 1;
  return {
    orders: {
      async create(opts) {
        return { id: `order_mock_${seq++}`, amount: opts.amount, currency: opts.currency };
      },
    },
    payments: {
      async fetch(paymentId) {
        return { id: paymentId, amount, currency, status };
      },
    },
  };
}

function makeReq(method, body, headers = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body || {});
  return {
    method,
    headers: { 'x-forwarded-for': '127.0.0.1', ...headers },
    rawBody: raw,
    body: typeof body === 'object' ? body : undefined,
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(chunk) {
      this.body = chunk;
    },
    json() {
      return JSON.parse(this.body || '{}');
    },
  };
}

function signCheckout(orderId, paymentId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

function signWebhook(rawBody) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex');
}

const VALID_FORM = {
  name: 'Aarav Mehta',
  email: 'aarav@example.com',
  whatsapp: '9876543210',
  profession: 'Coach',
  experience: '3 years',
  growth_framework: 'Yes',
  invest_6499: 'Yes',
};

describe('Changeworx Landing Page & Integrations', () => {
  beforeEach(() => {
    if (fs.existsSync(process.env.CWX_DB_PATH)) {
      fs.unlinkSync(process.env.CWX_DB_PATH);
    }
  });

  it('extracts Sheet ID and hides secrets in public config', () => {
    assert.equal(
      extractSheetIdFromUrl('https://docs.google.com/spreadsheets/d/1FvtTAvs_SB-n8EN15Q0mUKSdMFJp78gSYPUmPn4xajQ/edit'),
      '1FvtTAvs_SB-n8EN15Q0mUKSdMFJp78gSYPUmPn4xajQ'
    );
    const pub = getPublicConfig();
    assert.equal(pub.courseTotalFee, 6499);
    assert.equal(pub.initialPayment, 1000);
    assert.equal(pub.remainingBalance, 5499);
    assert.equal(pub.razorpayKeyId, 'rzp_test_mock123');
    assert.equal(pub.razorpayKeySecret, undefined);
  });

  it('validates form fields and rejects invalid email/mobile/missing fields', () => {
    const empty = validateEnrollmentInput({});
    assert.equal(empty.valid, false);
    assert.ok(empty.errors.name && empty.errors.email && empty.errors.whatsapp);

    const bad = validateEnrollmentInput({
      ...VALID_FORM,
      email: 'not-an-email',
      whatsapp: '123',
    });
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.email && bad.errors.whatsapp);

    const ok = validateEnrollmentInput(VALID_FORM);
    assert.equal(ok.valid, true);
    assert.equal(ok.data.whatsapp, '+919876543210');
  });

  it('creates enrollment, Razorpay ₹1,000 order, verifies signature, and updates single Google Sheet row', async () => {
    const sheets = createMockSheetsClient();
    const rzp = createMockRazorpayClient();

    // Even if frontend tries passing tampered amount, backend ignores it and uses 100000 paise
    const req1 = makeReq('POST', { ...VALID_FORM, amount: 100 });
    const res1 = makeRes();
    await handleCreateEnrollment(req1, res1, { sheetsClient: sheets, razorpayClient: rzp });
    assert.equal(res1.statusCode, 200);
    const orderResp = res1.json();
    assert.equal(orderResp.amount, 100000);
    assert.equal(orderResp.currency, 'INR');
    assert.equal(sheets.rows.length, 2); // header + 1 enrollment row
    assert.equal(sheets.rows[1][13], orderResp.orderId);
    assert.equal(sheets.rows[1][16], 'PENDING_PAYMENT');

    // Verify payment
    const paymentId = 'pay_mock_999';
    const sig = signCheckout(orderResp.orderId, paymentId);
    const res2 = makeRes();
    await handleVerifyPayment(
      makeReq('POST', {
        enrollmentId: orderResp.enrollmentId,
        razorpay_order_id: orderResp.orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: sig,
      }),
      res2,
      { sheetsClient: sheets, razorpayClient: rzp }
    );
    assert.equal(res2.statusCode, 200);
    const verifyData = res2.json();
    assert.equal(verifyData.verified, true);
    assert.equal(verifyData.summary.amountReceived, 1000);
    assert.equal(verifyData.summary.remainingBalance, 5499);
    assert.equal(verifyData.summary.enrollmentStatus, 'PARTIALLY_PAID');

    // Same single row updated in Google Sheets (no duplicate row)
    assert.equal(sheets.rows.length, 2);
    assert.equal(sheets.rows[1][14], paymentId);
    assert.equal(sheets.rows[1][15], 'SUCCESS');
    assert.equal(sheets.rows[1][16], 'PARTIALLY_PAID');
  });

  it('rejects invalid signature and amount mismatches', async () => {
    const sheets = createMockSheetsClient();
    const rzp = createMockRazorpayClient({ amount: 50000 });

    const res1 = makeRes();
    await handleCreateEnrollment(makeReq('POST', VALID_FORM), res1, {
      sheetsClient: sheets,
      razorpayClient: createMockRazorpayClient(),
    });
    const { enrollmentId, orderId } = res1.json();

    // Invalid signature
    const badSigRes = makeRes();
    await handleVerifyPayment(
      makeReq('POST', {
        enrollmentId,
        razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_bad',
        razorpay_signature: 'invalid_sig',
      }),
      badSigRes,
      { sheetsClient: sheets, razorpayClient: rzp }
    );
    assert.equal(badSigRes.statusCode, 400);

    // Valid signature but tampered/mismatched payment amount from Razorpay API
    const goodSig = signCheckout(orderId, 'pay_tampered');
    const badAmtRes = makeRes();
    await handleVerifyPayment(
      makeReq('POST', {
        enrollmentId,
        razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_tampered',
        razorpay_signature: goodSig,
      }),
      badAmtRes,
      { sheetsClient: sheets, razorpayClient: rzp }
    );
    assert.equal(badAmtRes.statusCode, 400);
    assert.equal(getEnrollment(enrollmentId).enrollmentStatus, 'PENDING_PAYMENT');
  });

  it('handles failed/cancelled payment and retry without duplicating Google Sheet rows', async () => {
    const sheets = createMockSheetsClient();
    const rzp = createMockRazorpayClient();

    const res1 = makeRes();
    await handleCreateEnrollment(makeReq('POST', VALID_FORM), res1, {
      sheetsClient: sheets,
      razorpayClient: rzp,
    });
    const { enrollmentId, orderId: firstOrderId } = res1.json();

    // Failed attempt
    const failRes = makeRes();
    await handlePaymentFailed(
      makeReq('POST', { enrollmentId, orderId: firstOrderId, cancelled: false, reason: 'Card declined' }),
      failRes,
      { sheetsClient: sheets }
    );
    assert.equal(failRes.statusCode, 200);
    assert.equal(sheets.rows.length, 2);
    assert.equal(sheets.rows[1][15], 'FAILED');
    assert.equal(sheets.rows[1][16], 'PENDING_PAYMENT');

    // Retry with same user creates new Razorpay order on SAME enrollmentId and SAME sheet row
    const retryRes = makeRes();
    await handleCreateEnrollment(makeReq('POST', { ...VALID_FORM, enrollmentId }), retryRes, {
      sheetsClient: sheets,
      razorpayClient: rzp,
    });
    assert.equal(retryRes.statusCode, 200);
    assert.equal(retryRes.json().enrollmentId, enrollmentId);
    assert.notEqual(retryRes.json().orderId, firstOrderId);
    assert.equal(sheets.rows.length, 2);
  });

  it('verifies Razorpay webhook idempotently and never overwrites verified paid status', async () => {
    const sheets = createMockSheetsClient();
    const rzp = createMockRazorpayClient();

    const res1 = makeRes();
    await handleCreateEnrollment(makeReq('POST', VALID_FORM), res1, {
      sheetsClient: sheets,
      razorpayClient: rzp,
    });
    const { enrollmentId, orderId } = res1.json();

    const payload = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_wh_1',
            order_id: orderId,
            amount: 100000,
            currency: 'INR',
            notes: { enrollmentId },
          },
        },
      },
    });
    const sig = signWebhook(payload);

    const whRes1 = makeRes();
    await handleRazorpayWebhook(
      makeReq('POST', payload, { 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_1' }),
      whRes1,
      { sheetsClient: sheets }
    );
    assert.equal(whRes1.statusCode, 200);
    assert.equal(getEnrollment(enrollmentId).enrollmentStatus, 'PARTIALLY_PAID');

    // Duplicate webhook is ignored safely
    const whRes2 = makeRes();
    await handleRazorpayWebhook(
      makeReq('POST', payload, { 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_1' }),
      whRes2,
      { sheetsClient: sheets }
    );
    assert.equal(whRes2.json().duplicate, true);
    assert.equal(sheets.rows.length, 2);

    // Late payment.failed webhook must NOT downgrade PARTIALLY_PAID
    const lateFailPayload = JSON.stringify({
      event: 'payment.failed',
      payload: { payment: { entity: { id: 'pay_old_fail', order_id: orderId } } },
    });
    const lateRes = makeRes();
    await handleRazorpayWebhook(
      makeReq('POST', lateFailPayload, {
        'x-razorpay-signature': signWebhook(lateFailPayload),
        'x-razorpay-event-id': 'evt_late_fail',
      }),
      lateRes,
      { sheetsClient: sheets }
    );
    assert.equal(getEnrollment(enrollmentId).enrollmentStatus, 'PARTIALLY_PAID');
  });

  it('keeps verified payment safe when Google Sheets is down and recovers on sync retry', async () => {
    const brokenSheets = createMockSheetsClient({ failOnAppend: true, failOnUpdate: true });
    const rzp = createMockRazorpayClient();

    const res1 = makeRes();
    await handleCreateEnrollment(makeReq('POST', VALID_FORM), res1, {
      sheetsClient: brokenSheets,
      razorpayClient: rzp,
    });
    assert.equal(res1.statusCode, 200);
    const { enrollmentId, orderId } = res1.json();

    const res2 = makeRes();
    await handleVerifyPayment(
      makeReq('POST', {
        enrollmentId,
        razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_outage_1',
        razorpay_signature: signCheckout(orderId, 'pay_outage_1'),
      }),
      res2,
      { sheetsClient: brokenSheets, razorpayClient: rzp }
    );
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.json().verified, true);
    assert.equal(getPendingSyncEnrollments().length, 1);

    // Sheets recovers -> retry sync succeeds
    const healthySheets = createMockSheetsClient();
    const syncRes = await retryPendingSyncs({ sheetsClient: healthySheets });
    assert.equal(syncRes.length, 1);
    assert.equal(syncRes[0].synced, true);
    assert.equal(healthySheets.rows.length, 2);
    assert.equal(healthySheets.rows[1][16], 'PARTIALLY_PAID');
  });

  it('landing & payment HTML contain ₹6,499 pricing, ₹1,000 checkout button, WhatsApp CTA, viewport meta, and zero 7,000 references', () => {
    const html = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
    const payHtml = fs.readFileSync(path.join(process.cwd(), 'payment.html'), 'utf8');
    assert.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1.0">'));
    assert.ok(html.includes('₹6,499'));
    assert.ok(html.includes('₹1,000'));
    assert.ok(html.includes('₹5,499'));
    assert.ok(html.includes('Submit &amp; Continue'));
    assert.ok(html.includes('/payment.html?id='));
    assert.ok(html.includes('Join Our WhatsApp Group'));
    assert.equal(/7,?000/.test(html), false, 'Old ₹7,000 reference found in index.html');
    assert.ok(payHtml.includes('<meta name="viewport" content="width=device-width, initial-scale=1.0">'));
    assert.ok(payHtml.includes('Pay ₹1,000 Now'));
    assert.ok(payHtml.includes('Join Our WhatsApp Group'));
    assert.ok(payHtml.includes('₹6,499'));
    assert.ok(payHtml.includes('₹5,499'));
    assert.equal(/7,?000/.test(payHtml), false, 'Old ₹7,000 reference found in payment.html');
    assert.equal(verifyCheckoutSignature({ orderId: 'o', paymentId: 'p', signature: 'bad', keySecret: 's' }), false);
    assert.equal(verifyWebhookSignature('body', 'bad', 's'), false);
  });
});
