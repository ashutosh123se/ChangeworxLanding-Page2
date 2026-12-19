import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { getConfig } from './config.js';

function getRazorpayClient() {
  const cfg = getConfig();
  if (!cfg.razorpayKeyId || !cfg.razorpayKeySecret) {
    throw new Error('Razorpay API credentials are not configured on the server.');
  }
  return new Razorpay({
    key_id: cfg.razorpayKeyId,
    key_secret: cfg.razorpayKeySecret,
  });
}

export async function createRegistrationOrder(enrollment, clientOverride = null) {
  const cfg = getConfig();
  const client = clientOverride || getRazorpayClient();

  const order = await client.orders.create({
    amount: cfg.razorpayAmountPaise, // strictly server-computed 100000 paise (INR 1,000)
    currency: cfg.currency,
    receipt: enrollment.enrollmentId,
    notes: {
      enrollmentId: enrollment.enrollmentId,
      courseName: cfg.courseName,
      studentEmail: enrollment.formData?.email || '',
    },
  });

  if (!order || !order.id) {
    throw new Error('Failed to create Razorpay order.');
  }
  if (Number(order.amount) !== cfg.razorpayAmountPaise || order.currency !== cfg.currency) {
    throw new Error('Razorpay order amount or currency mismatch.');
  }
  return order;
}

export function verifyCheckoutSignature({ orderId, paymentId, signature, keySecret }) {
  const secret = keySecret ?? getConfig().razorpayKeySecret;
  if (!secret || !orderId || !paymentId || !signature) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(String(signature).trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export function verifyWebhookSignature(rawBody, signature, webhookSecret) {
  const secret = webhookSecret ?? getConfig().razorpayWebhookSecret;
  if (!secret || !rawBody || !signature) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(String(signature).trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export async function fetchRazorpayPayment(paymentId, clientOverride = null) {
  const client = clientOverride || getRazorpayClient();
  return client.payments.fetch(paymentId);
}
