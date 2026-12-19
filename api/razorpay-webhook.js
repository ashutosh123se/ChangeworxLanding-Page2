import {
  getConfig,
  readRawBody,
  sendJson,
} from '../lib/config.js';
import {
  PAYMENT_STATUS,
  getEnrollmentByOrderId,
  markEnrollmentPaid,
  markEnrollmentPaymentFailed,
  recordWebhookEventIfNew,
} from '../lib/db.js';
import { verifyWebhookSignature } from '../lib/razorpay.js';
import { upsertEnrollmentRow } from '../lib/sheets.js';

export async function handleRazorpayWebhook(req, res, deps = {}) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const rawBody = await readRawBody(req);
  const signature = req.headers['x-razorpay-signature'];

  if (!verifyWebhookSignature(rawBody, signature, deps.webhookSecret)) {
    return sendJson(res, 401, { error: 'Invalid webhook signature.' });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return sendJson(res, 400, { error: 'Invalid JSON webhook payload.' });
  }

  const eventName = event?.event || '';
  const paymentEntity = event?.payload?.payment?.entity || {};
  const orderEntity = event?.payload?.order?.entity || {};
  const orderId = paymentEntity.order_id || orderEntity.id || '';
  const paymentId = paymentEntity.id || '';
  const eventKey =
    req.headers['x-razorpay-event-id'] ||
    `${eventName}:${orderId}:${paymentId}`;

  if (!recordWebhookEventIfNew(eventKey)) {
    return sendJson(res, 200, { received: true, duplicate: true });
  }

  const cfg = getConfig();

  if (eventName === 'payment.captured' || eventName === 'order.paid') {
    const amountPaise = Number(paymentEntity.amount || orderEntity.amount || 0);
    const currency = String(
      paymentEntity.currency || orderEntity.currency || ''
    ).toUpperCase();

    if (amountPaise !== cfg.razorpayAmountPaise || currency !== cfg.currency) {
      return sendJson(res, 400, { error: 'Webhook amount or currency mismatch.' });
    }

    const enrollment =
      getEnrollmentByOrderId(orderId) ||
      (paymentEntity.notes?.enrollmentId
        ? { enrollmentId: paymentEntity.notes.enrollmentId }
        : null);

    if (!enrollment) {
      return sendJson(res, 200, { received: true, ignored: 'Order not mapped' });
    }

    const resPaid = markEnrollmentPaid({
      enrollmentId: enrollment.enrollmentId,
      orderId,
      paymentId,
      amountPaise,
      currency,
      source: 'webhook',
    });

    if (resPaid.ok) {
      await upsertEnrollmentRow(resPaid.enrollment, {
        sheetsClient: deps.sheetsClient || null,
      });
    }
    return sendJson(res, 200, { received: true, status: 'PARTIALLY_PAID' });
  }

  if (eventName === 'payment.failed') {
    const updated = markEnrollmentPaymentFailed({
      enrollmentId: paymentEntity.notes?.enrollmentId || '',
      orderId,
      paymentId,
      status: PAYMENT_STATUS.FAILED,
      reason: paymentEntity.error_description || paymentEntity.error_reason || 'Payment failed',
    });
    if (updated) {
      await upsertEnrollmentRow(updated, {
        sheetsClient: deps.sheetsClient || null,
      });
    }
    return sendJson(res, 200, { received: true, status: 'FAILED_RECORDED' });
  }

  return sendJson(res, 200, { received: true, ignored: eventName });
}

export default async function handler(req, res) {
  return handleRazorpayWebhook(req, res);
}
