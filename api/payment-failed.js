import { checkRateLimit, readJsonBody, sendJson } from '../lib/config.js';
import {
  PAYMENT_STATUS,
  markEnrollmentPaymentFailed,
} from '../lib/db.js';
import { upsertEnrollmentRow } from '../lib/sheets.js';
import { sanitizeText } from '../lib/validation.js';

export async function handlePaymentFailed(req, res, deps = {}) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }
  if (!checkRateLimit(req, 'payment-failed', 30, 60_000)) {
    return sendJson(res, 429, { error: 'Too many requests.' });
  }

  const body = await readJsonBody(req);
  if (body === null) {
    return sendJson(res, 400, { error: 'Invalid JSON request body.' });
  }

  const enrollmentId = sanitizeText(body.enrollmentId, 60);
  const orderId = sanitizeText(body.orderId, 80);
  const paymentId = sanitizeText(body.paymentId, 80);
  const reason = sanitizeText(body.reason, 250);
  const status =
    body.cancelled === true ? PAYMENT_STATUS.CANCELLED : PAYMENT_STATUS.FAILED;

  const updated = markEnrollmentPaymentFailed({
    enrollmentId,
    orderId,
    paymentId,
    status,
    reason,
  });

  if (!updated) {
    return sendJson(res, 404, { error: 'Enrollment not found.' });
  }

  await upsertEnrollmentRow(updated, { sheetsClient: deps.sheetsClient || null });

  return sendJson(res, 200, {
    ok: true,
    enrollmentId: updated.enrollmentId,
    paymentStatus: updated.paymentStatus,
    enrollmentStatus: updated.enrollmentStatus,
    canRetry: updated.enrollmentStatus === 'PENDING_PAYMENT',
  });
}

export default async function handler(req, res) {
  return handlePaymentFailed(req, res);
}
