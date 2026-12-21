import 'dotenv/config';

const rateBuckets = new Map();

export function extractSheetIdFromUrl(url) {
  if (!url) return '';
  const match = String(url).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : '';
}

export function getConfig() {
  const totalFee = Number(process.env.COURSE_TOTAL_FEE || 6499) || 6499;
  const initialPayment = Number(process.env.COURSE_INITIAL_PAYMENT || 1000) || 1000;
  const remainingBalance = Math.max(0, totalFee - initialPayment);
  const currency = (process.env.COURSE_CURRENCY || 'INR').trim().toUpperCase();
  const sheetUrl = (process.env.GOOGLE_SHEET_URL || '').trim();
  const sheetId = (process.env.GOOGLE_SHEET_ID || extractSheetIdFromUrl(sheetUrl)).trim();
  const rawKey = process.env.GOOGLE_PRIVATE_KEY || '';

  return {
    courseName: 'NLP Toolkit for Coaches & Counsellors',
    totalFee,
    initialPayment,
    remainingBalance,
    currency,
    razorpayAmountPaise: initialPayment * 100,
    razorpayKeyId: (process.env.RAZORPAY_KEY_ID || '').trim(),
    razorpayKeySecret: (process.env.RAZORPAY_KEY_SECRET || '').trim(),
    razorpayWebhookSecret: (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim(),
    whatsappGroupLink: (process.env.WHATSAPP_GROUP_LINK || '').trim() || 'WHATSAPP_GROUP_LINK',
    googleSheetUrl: sheetUrl || 'GOOGLE_SHEET_URL',
    googleSheetId: sheetId,
    googleSheetName: (process.env.GOOGLE_SHEET_NAME || 'Enrollments').trim() || 'Enrollments',
    googleServiceAccountEmail: (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim(),
    googlePrivateKey: rawKey.replace(/\\n/g, '\n').trim(),
    googleSheetWebhookUrl: (process.env.GOOGLE_SHEET_WEBHOOK_URL || '').trim(),
    syncAdminToken: (process.env.SYNC_ADMIN_TOKEN || '').trim(),
    port: Number(process.env.PORT || 3000),
    isVercel: Boolean(process.env.VERCEL),
  };
}

export function getPublicConfig() {
  const cfg = getConfig();
  return {
    courseName: cfg.courseName,
    courseTotalFee: cfg.totalFee,
    initialPayment: cfg.initialPayment,
    remainingBalance: cfg.remainingBalance,
    currency: cfg.currency,
    whatsappGroupLink: cfg.whatsappGroupLink,
    razorpayKeyId: cfg.razorpayKeyId,
  };
}

export function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function checkRateLimit(req, keyPrefix, maxRequests = 30, windowMs = 60_000) {
  const ip = getClientIp(req);
  const key = `${keyPrefix}:${ip}`;
  const now = Date.now();
  const recent = (rateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= maxRequests) {
    rateBuckets.set(key, recent);
    return false;
  }
  recent.push(now);
  rateBuckets.set(key, recent);
  return true;
}

export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

export async function readRawBody(req) {
  if (typeof req.rawBody === 'string') return req.rawBody;
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody.toString('utf8');
  if (typeof req.body === 'string') return req.body;
  if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
    return JSON.stringify(req.body);
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const raw = await readRawBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function redactError(err) {
  const cfg = getConfig();
  let msg = err instanceof Error ? err.message : String(err || 'Unknown error');
  for (const secret of [
    cfg.razorpayKeySecret,
    cfg.razorpayWebhookSecret,
    cfg.googlePrivateKey,
  ]) {
    if (secret && secret.length >= 6) {
      msg = msg.split(secret).join('[REDACTED]');
    }
  }
  return msg;
}
