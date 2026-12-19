import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.js';

export const ENROLLMENT_STATUS = {
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  PARTIALLY_PAID: 'PARTIALLY_PAID',
  FULLY_PAID: 'FULLY_PAID',
};

export const PAYMENT_STATUS = {
  CREATED: 'CREATED',
  PENDING: 'PENDING',
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
};

export const SYNC_STATUS = {
  PENDING_SYNC: 'PENDING_SYNC',
  SYNCED: 'SYNCED',
  SYNC_FAILED: 'SYNC_FAILED',
};

function defaultDbPath() {
  if (process.env.CWX_DB_PATH) return process.env.CWX_DB_PATH;
  const cfg = getConfig();
  if (cfg.isVercel) return '/tmp/cwx-enrollments.json';
  return path.join(process.cwd(), 'data', 'enrollments.json');
}

function emptyState() {
  return {
    enrollments: {},
    payments: {},
    orderToEnrollment: {},
    processedWebhooks: {},
  };
}

function loadState(dbPath) {
  try {
    if (!fs.existsSync(dbPath)) return emptyState();
    const raw = fs.readFileSync(dbPath, 'utf8');
    if (!raw.trim()) return emptyState();
    const parsed = JSON.parse(raw);
    return {
      enrollments: parsed.enrollments || {},
      payments: parsed.payments || {},
      orderToEnrollment: parsed.orderToEnrollment || {},
      processedWebhooks: parsed.processedWebhooks || {},
    };
  } catch {
    return emptyState();
  }
}

function saveState(dbPath, state) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const tmpPath = `${dbPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpPath, dbPath);
}

export function generateEnrollmentId() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `CWX-${datePart}-${randPart}`;
}

export function createOrReuseEnrollment(formData, existingEnrollmentId = '', dbPath = defaultDbPath()) {
  const cfg = getConfig();
  const state = loadState(dbPath);
  const now = new Date().toISOString();

  // 1. Explicit retry by enrollmentId
  if (existingEnrollmentId && state.enrollments[existingEnrollmentId]) {
    const existing = state.enrollments[existingEnrollmentId];
    if (existing.enrollmentStatus === ENROLLMENT_STATUS.PARTIALLY_PAID || existing.enrollmentStatus === ENROLLMENT_STATUS.FULLY_PAID) {
      return { enrollment: existing, reused: true, alreadyPaid: true };
    }
    existing.formData = { ...existing.formData, ...formData };
    existing.lastUpdated = now;
    existing.syncStatus = SYNC_STATUS.PENDING_SYNC;
    saveState(dbPath, state);
    return { enrollment: existing, reused: true, alreadyPaid: false };
  }

  // 2. Reuse existing PENDING_PAYMENT enrollment for same email + mobile to avoid duplicates on retry
  const match = Object.values(state.enrollments).find(
    (enr) =>
      enr.enrollmentStatus === ENROLLMENT_STATUS.PENDING_PAYMENT &&
      enr.formData?.email === formData.email &&
      enr.formData?.whatsapp === formData.whatsapp
  );
  if (match) {
    match.formData = { ...match.formData, ...formData };
    match.lastUpdated = now;
    match.syncStatus = SYNC_STATUS.PENDING_SYNC;
    saveState(dbPath, state);
    return { enrollment: match, reused: true, alreadyPaid: false };
  }

  const enrollmentId = generateEnrollmentId();
  const enrollment = {
    enrollmentId,
    submissionDate: now,
    lastUpdated: now,
    formData,
    totalCourseFee: cfg.totalFee,
    initialPayment: cfg.initialPayment,
    remainingBalance: cfg.totalFee,
    amountReceived: 0,
    razorpayOrderId: '',
    razorpayPaymentId: '',
    paymentStatus: PAYMENT_STATUS.PENDING,
    enrollmentStatus: ENROLLMENT_STATUS.PENDING_PAYMENT,
    paymentDate: '',
    syncStatus: SYNC_STATUS.PENDING_SYNC,
    lastSyncError: '',
  };

  state.enrollments[enrollmentId] = enrollment;
  saveState(dbPath, state);
  return { enrollment, reused: false, alreadyPaid: false };
}

export function getEnrollment(enrollmentId, dbPath = defaultDbPath()) {
  const state = loadState(dbPath);
  return state.enrollments[enrollmentId] || null;
}

export function getEnrollmentByOrderId(orderId, dbPath = defaultDbPath()) {
  const state = loadState(dbPath);
  const enrId = state.orderToEnrollment[orderId];
  if (enrId && state.enrollments[enrId]) return state.enrollments[enrId];
  return (
    Object.values(state.enrollments).find((e) => e.razorpayOrderId === orderId) || null
  );
}

export function attachOrderToEnrollment(enrollmentId, order, dbPath = defaultDbPath()) {
  const state = loadState(dbPath);
  const enrollment = state.enrollments[enrollmentId];
  if (!enrollment) return null;

  const now = new Date().toISOString();
  const attemptId = `PAY-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  enrollment.razorpayOrderId = order.id;
  enrollment.paymentStatus = PAYMENT_STATUS.PENDING;
  enrollment.lastUpdated = now;
  enrollment.syncStatus = SYNC_STATUS.PENDING_SYNC;

  state.orderToEnrollment[order.id] = enrollmentId;
  state.payments[order.id] = {
    paymentAttemptId: attemptId,
    enrollmentId,
    razorpayOrderId: order.id,
    razorpayPaymentId: '',
    amount: order.amount,
    currency: order.currency,
    paymentStatus: PAYMENT_STATUS.CREATED,
    verified: false,
    createdAt: now,
    updatedAt: now,
  };

  saveState(dbPath, state);
  return enrollment;
}

export function markEnrollmentPaid(
  { enrollmentId, orderId, paymentId, amountPaise, currency, source = 'checkout' },
  dbPath = defaultDbPath()
) {
  const cfg = getConfig();
  const state = loadState(dbPath);
  const resolvedId = enrollmentId || state.orderToEnrollment[orderId];
  const enrollment = state.enrollments[resolvedId];
  if (!enrollment) return { ok: false, reason: 'Enrollment not found' };

  // Prevent duplicate processing or overwriting already-paid state
  if (
    enrollment.enrollmentStatus === ENROLLMENT_STATUS.PARTIALLY_PAID ||
    enrollment.enrollmentStatus === ENROLLMENT_STATUS.FULLY_PAID
  ) {
    if (!enrollment.razorpayPaymentId || enrollment.razorpayPaymentId === paymentId) {
      return { ok: true, duplicate: true, enrollment };
    }
    return { ok: true, duplicate: true, enrollment };
  }

  const now = new Date().toISOString();
  const paidInr = Math.round((Number(amountPaise) || cfg.razorpayAmountPaise) / 100);
  const newRemaining = Math.max(0, enrollment.totalCourseFee - paidInr);

  enrollment.razorpayOrderId = orderId || enrollment.razorpayOrderId;
  enrollment.razorpayPaymentId = paymentId;
  enrollment.amountReceived = paidInr;
  enrollment.remainingBalance = newRemaining;
  enrollment.paymentStatus = PAYMENT_STATUS.SUCCESS;
  enrollment.enrollmentStatus =
    newRemaining === 0 ? ENROLLMENT_STATUS.FULLY_PAID : ENROLLMENT_STATUS.PARTIALLY_PAID;
  enrollment.paymentDate = now;
  enrollment.lastUpdated = now;
  enrollment.syncStatus = SYNC_STATUS.PENDING_SYNC;

  const payRec = state.payments[orderId] || {
    paymentAttemptId: `PAY-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    enrollmentId: enrollment.enrollmentId,
    razorpayOrderId: orderId,
    createdAt: now,
  };
  payRec.razorpayPaymentId = paymentId;
  payRec.amount = amountPaise || cfg.razorpayAmountPaise;
  payRec.currency = currency || cfg.currency;
  payRec.paymentStatus = PAYMENT_STATUS.SUCCESS;
  payRec.verified = true;
  payRec.verificationSource = source;
  payRec.updatedAt = now;
  state.payments[orderId] = payRec;

  saveState(dbPath, state);
  return { ok: true, duplicate: false, enrollment };
}

export function markEnrollmentPaymentFailed(
  { enrollmentId, orderId, paymentId = '', status = PAYMENT_STATUS.FAILED, reason = '' },
  dbPath = defaultDbPath()
) {
  const state = loadState(dbPath);
  const resolvedId = enrollmentId || state.orderToEnrollment[orderId];
  const enrollment = state.enrollments[resolvedId];
  if (!enrollment) return null;

  // Never downgrade a verified paid enrollment
  if (
    enrollment.enrollmentStatus === ENROLLMENT_STATUS.PARTIALLY_PAID ||
    enrollment.enrollmentStatus === ENROLLMENT_STATUS.FULLY_PAID
  ) {
    return enrollment;
  }

  const now = new Date().toISOString();
  enrollment.paymentStatus =
    status === PAYMENT_STATUS.CANCELLED ? PAYMENT_STATUS.PENDING : PAYMENT_STATUS.FAILED;
  enrollment.enrollmentStatus = ENROLLMENT_STATUS.PENDING_PAYMENT;
  if (paymentId) enrollment.razorpayPaymentId = paymentId;
  enrollment.lastUpdated = now;
  enrollment.syncStatus = SYNC_STATUS.PENDING_SYNC;

  if (orderId && state.payments[orderId]) {
    state.payments[orderId].paymentStatus = status;
    state.payments[orderId].razorpayPaymentId = paymentId || state.payments[orderId].razorpayPaymentId;
    state.payments[orderId].failureReason = reason;
    state.payments[orderId].updatedAt = now;
  }

  saveState(dbPath, state);
  return enrollment;
}

export function markSyncResult(enrollmentId, ok, errorMessage = '', dbPath = defaultDbPath()) {
  const state = loadState(dbPath);
  const enrollment = state.enrollments[enrollmentId];
  if (!enrollment) return null;
  enrollment.syncStatus = ok ? SYNC_STATUS.SYNCED : SYNC_STATUS.SYNC_FAILED;
  enrollment.lastSyncError = ok ? '' : errorMessage;
  enrollment.lastUpdated = new Date().toISOString();
  saveState(dbPath, state);
  return enrollment;
}

export function recordWebhookEventIfNew(eventKey, dbPath = defaultDbPath()) {
  const state = loadState(dbPath);
  if (state.processedWebhooks[eventKey]) return false;
  state.processedWebhooks[eventKey] = new Date().toISOString();
  saveState(dbPath, state);
  return true;
}

export function getPendingSyncEnrollments(dbPath = defaultDbPath()) {
  const state = loadState(dbPath);
  return Object.values(state.enrollments).filter(
    (e) => e.syncStatus === SYNC_STATUS.PENDING_SYNC || e.syncStatus === SYNC_STATUS.SYNC_FAILED
  );
}
