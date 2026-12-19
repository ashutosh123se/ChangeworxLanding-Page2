import {
  checkRateLimit,
  getConfig,
  readJsonBody,
  redactError,
  sendJson,
} from '../lib/config.js';
import {
  attachOrderToEnrollment,
  createOrReuseEnrollment,
} from '../lib/db.js';
import { createRegistrationOrder } from '../lib/razorpay.js';
import { upsertEnrollmentRow } from '../lib/sheets.js';
import { sanitizeText, validateEnrollmentInput } from '../lib/validation.js';

export async function handleCreateEnrollment(req, res, deps = {}) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }
  if (!checkRateLimit(req, 'enrollments', 20, 60_000)) {
    return sendJson(res, 429, { error: 'Too many requests. Please wait a minute and try again.' });
  }

  const body = await readJsonBody(req);
  if (body === null) {
    return sendJson(res, 400, { error: 'Invalid JSON request body.' });
  }

  const validation = validateEnrollmentInput(body);
  if (!validation.valid) {
    return sendJson(res, 400, {
      error: 'Please check the highlighted form fields.',
      fieldErrors: validation.errors,
    });
  }

  const existingEnrollmentId = sanitizeText(body.enrollmentId, 40);
  const { enrollment, alreadyPaid } = createOrReuseEnrollment(
    validation.data,
    existingEnrollmentId
  );

  if (alreadyPaid) {
    return sendJson(res, 409, {
      error: 'This enrollment has already completed the ₹1,000 registration payment.',
      enrollmentId: enrollment.enrollmentId,
      enrollmentStatus: enrollment.enrollmentStatus,
    });
  }

  // Step 4: Save initial PENDING_PAYMENT enrollment to Google Sheets (non-blocking if Sheets is down)
  await upsertEnrollmentRow(enrollment, { sheetsClient: deps.sheetsClient || null });

  // Step 5: Create Razorpay order strictly for ₹1,000 (100000 paise)
  let order;
  try {
    order = await createRegistrationOrder(enrollment, deps.razorpayClient || null);
  } catch (err) {
    console.error('Razorpay order creation error:', redactError(err));
    return sendJson(res, 502, {
      error: 'Unable to initiate payment right now. Please try again in a moment.',
      enrollmentId: enrollment.enrollmentId,
    });
  }

  const updated = attachOrderToEnrollment(enrollment.enrollmentId, order);
  // Update Google Sheet row in place with generated Razorpay Order ID
  const sheetRes = await upsertEnrollmentRow(updated, {
    sheetsClient: deps.sheetsClient || null,
  });

  const cfg = getConfig();
  return sendJson(res, 200, {
    enrollmentId: updated.enrollmentId,
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    keyId: cfg.razorpayKeyId,
    courseName: cfg.courseName,
    totalCourseFee: cfg.totalFee,
    initialPayment: cfg.initialPayment,
    remainingBalance: cfg.remainingBalance,
    sheetSynced: Boolean(sheetRes.synced),
    prefill: {
      name: updated.formData.name,
      email: updated.formData.email,
      contact: updated.formData.whatsapp,
    },
  });
}

export default async function handler(req, res) {
  return handleCreateEnrollment(req, res);
}
