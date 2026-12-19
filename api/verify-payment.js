import {
  checkRateLimit,
  getConfig,
  readJsonBody,
  redactError,
  sendJson,
} from '../lib/config.js';
import {
  getEnrollment,
  getEnrollmentByOrderId,
  markEnrollmentPaid,
} from '../lib/db.js';
import {
  fetchRazorpayPayment,
  verifyCheckoutSignature,
} from '../lib/razorpay.js';
import { upsertEnrollmentRow } from '../lib/sheets.js';
import { sanitizeText } from '../lib/validation.js';

export async function handleVerifyPayment(req, res, deps = {}) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }
  if (!checkRateLimit(req, 'verify-payment', 30, 60_000)) {
    return sendJson(res, 429, { error: 'Too many verification attempts. Please wait a minute.' });
  }

  const body = await readJsonBody(req);
  if (body === null) {
    return sendJson(res, 400, { error: 'Invalid JSON request body.' });
  }

  const enrollmentId = sanitizeText(body.enrollmentId, 60);
  const orderId = sanitizeText(body.razorpay_order_id || body.orderId, 80);
  const paymentId = sanitizeText(body.razorpay_payment_id || body.paymentId, 80);
  const signature = sanitizeText(body.razorpay_signature || body.signature, 160);

  if (!orderId || !paymentId || !signature) {
    return sendJson(res, 400, {
      error: 'Missing Razorpay verification fields (order ID, payment ID, or signature).',
    });
  }

  const enrollment =
    (enrollmentId && getEnrollment(enrollmentId)) || getEnrollmentByOrderId(orderId);
  if (!enrollment) {
    return sendJson(res, 404, { error: 'Enrollment record not found for this order.' });
  }

  if (enrollment.razorpayOrderId && enrollment.razorpayOrderId !== orderId) {
    return sendJson(res, 400, { error: 'Order ID does not match this enrollment.' });
  }

  const sigOk = verifyCheckoutSignature({ orderId, paymentId, signature });
  if (!sigOk) {
    return sendJson(res, 400, { error: 'Invalid payment signature. Verification failed.' });
  }

  const cfg = getConfig();
  let amountPaise = cfg.razorpayAmountPaise;
  let currency = cfg.currency;

  // Verify payment details directly with Razorpay API when client is configured (or mocked)
  try {
    const payment = await fetchRazorpayPayment(paymentId, deps.razorpayClient || null);
    if (payment) {
      if (payment.order_id && payment.order_id !== orderId) {
        return sendJson(res, 400, { error: 'Payment order mismatch.' });
      }
      if (Number(payment.amount) !== cfg.razorpayAmountPaise) {
        return sendJson(res, 400, { error: 'Payment amount mismatch.' });
      }
      if (String(payment.currency || '').toUpperCase() !== cfg.currency) {
        return sendJson(res, 400, { error: 'Payment currency mismatch.' });
      }
      if (payment.status && !['captured', 'authorized'].includes(payment.status)) {
        return sendJson(res, 400, { error: `Payment status is '${payment.status}', not completed.` });
      }
      amountPaise = Number(payment.amount);
      currency = String(payment.currency).toUpperCase();
    }
  } catch (err) {
    // If Razorpay fetch fails with network/API error after valid HMAC signature, log safely;
    // reject only on explicit validation mismatch above.
    console.warn('Razorpay payment fetch warning:', redactError(err));
  }

  const result = markEnrollmentPaid({
    enrollmentId: enrollment.enrollmentId,
    orderId,
    paymentId,
    amountPaise,
    currency,
    source: 'checkout',
  });

  if (!result.ok) {
    return sendJson(res, 400, { error: result.reason || 'Unable to update enrollment.' });
  }

  // Sync to Google Sheets WITHOUT making verified payment depend on Sheets availability
  const sheetRes = await upsertEnrollmentRow(result.enrollment, {
    sheetsClient: deps.sheetsClient || null,
  });

  return sendJson(res, 200, {
    verified: true,
    duplicate: Boolean(result.duplicate),
    message:
      'Congratulations! Your initial registration payment of ₹1,000 has been received successfully. Your enrollment is partially confirmed. The remaining course fee of ₹5,599 can be paid later.',
    summary: {
      enrollmentId: result.enrollment.enrollmentId,
      fullName: result.enrollment.formData.name,
      email: result.enrollment.formData.email,
      mobile: result.enrollment.formData.whatsapp,
      totalCourseFee: result.enrollment.totalCourseFee,
      amountReceived: result.enrollment.amountReceived,
      remainingBalance: result.enrollment.remainingBalance,
      razorpayOrderId: result.enrollment.razorpayOrderId,
      razorpayPaymentId: result.enrollment.razorpayPaymentId,
      paymentStatus: result.enrollment.paymentStatus,
      enrollmentStatus: result.enrollment.enrollmentStatus,
      paymentDate: result.enrollment.paymentDate,
      sheetSynced: Boolean(sheetRes.synced),
    },
  });
}

export default async function handler(req, res) {
  return handleVerifyPayment(req, res);
}
