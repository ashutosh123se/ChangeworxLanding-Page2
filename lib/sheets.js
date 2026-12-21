import { google } from 'googleapis';
import { getConfig, redactError } from './config.js';
import { getPendingSyncEnrollments, markSyncResult } from './db.js';

export const SHEET_HEADERS = [
  'Enrollment ID',
  'Submission Date',
  'Full Name',
  'Email',
  'Mobile Number',
  'Profession',
  'Experience',
  'Growth Support Framework',
  'Willing to Invest ₹6,499',
  'Total Course Fee',
  'Initial Payment',
  'Remaining Balance',
  'Amount Received',
  'Razorpay Order ID',
  'Razorpay Payment ID',
  'Payment Status',
  'Enrollment Status',
  'Payment Date',
  'Last Updated',
];

function formatInr(amount) {
  const num = Number(amount || 0);
  return `₹${num.toLocaleString('en-IN')}`;
}

export function enrollmentToSheetRow(enrollment) {
  const f = enrollment.formData || {};
  return [
    enrollment.enrollmentId,
    enrollment.submissionDate || '',
    f.name || '',
    f.email || '',
    f.whatsapp || '',
    f.profession || '',
    f.experience || '',
    f.growth_framework || '',
    f.invest_6499 || f.invest_6599 || '',
    formatInr(enrollment.totalCourseFee),
    formatInr(enrollment.initialPayment),
    formatInr(enrollment.remainingBalance),
    formatInr(enrollment.amountReceived),
    enrollment.razorpayOrderId || '',
    enrollment.razorpayPaymentId || '',
    enrollment.paymentStatus || 'PENDING',
    enrollment.enrollmentStatus || 'PENDING_PAYMENT',
    enrollment.paymentDate || '',
    enrollment.lastUpdated || new Date().toISOString(),
  ];
}

export function isSheetsWebhookConfigured() {
  const cfg = getConfig();
  return Boolean(cfg.googleSheetWebhookUrl && /^https:\/\//i.test(cfg.googleSheetWebhookUrl));
}

export function isSheetsConfigured() {
  const cfg = getConfig();
  return Boolean(
    isSheetsWebhookConfigured() ||
      (cfg.googleSheetId &&
        cfg.googleServiceAccountEmail &&
        cfg.googlePrivateKey)
  );
}

async function upsertViaWebhook(enrollment, cfg) {
  const resp = await fetch(cfg.googleSheetWebhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'follow',
    body: JSON.stringify({
      sheetName: cfg.googleSheetName,
      headers: SHEET_HEADERS,
      enrollmentId: enrollment.enrollmentId,
      row: enrollmentToSheetRow(enrollment),
    }),
  });
  if (!resp.ok) {
    throw new Error(`Apps Script webhook responded with status ${resp.status}`);
  }
  const text = await resp.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    // Some Apps Script responses return plain text on redirect; treat HTTP 200 as success
  }
  if (parsed && parsed.ok === false) {
    throw new Error(parsed.error || 'Apps Script webhook returned an error');
  }
  return { synced: true, updated: Boolean(parsed.updated), via: 'webhook' };
}

function createDefaultSheetsClient() {
  const cfg = getConfig();
  if (!isSheetsConfigured()) {
    throw new Error('Google Sheets service account or sheet ID is not configured.');
  }
  const auth = new google.auth.JWT({
    email: cfg.googleServiceAccountEmail,
    key: cfg.googlePrivateKey,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

async function ensureWorksheetAndHeaders(sheets, spreadsheetId, sheetName) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  const existingSheets = meta.data?.sheets || [];
  const hasSheet = existingSheets.some(
    (s) => s.properties?.title === sheetName
  );

  if (!hasSheet) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ addSheet: { properties: { title: sheetName } } }],
      },
    });
  }

  const headerRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${sheetName}!A1:S1`,
  });
  const firstRow = headerRes.data?.values?.[0] || [];
  if (firstRow.length === 0 || firstRow[0] !== 'Enrollment ID') {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${sheetName}!A1:S1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [SHEET_HEADERS] },
    });
  }
}

export async function upsertEnrollmentRow(
  enrollment,
  { sheetsClient = null, maxRetries = 2 } = {}
) {
  const cfg = getConfig();
  if (!sheetsClient && !isSheetsConfigured()) {
    const err = 'Google Sheets credentials not configured yet; queued locally.';
    markSyncResult(enrollment.enrollmentId, false, err);
    return { synced: false, skipped: true, error: err };
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (!sheetsClient && isSheetsWebhookConfigured()) {
        const res = await upsertViaWebhook(enrollment, cfg);
        markSyncResult(enrollment.enrollmentId, true);
        return res;
      }

      const sheets = sheetsClient || createDefaultSheetsClient();
      const spreadsheetId = cfg.googleSheetId || 'mock-sheet-id';
      const sheetName = cfg.googleSheetName;

      await ensureWorksheetAndHeaders(sheets, spreadsheetId, sheetName);

      // Search column A for Enrollment ID so we always update in place without duplicates
      const colARes = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `${sheetName}!A:A`,
      });
      const colValues = colARes.data?.values || [];
      const rowIndex = colValues.findIndex(
        (row) => row && row[0] === enrollment.enrollmentId
      );

      const rowValues = enrollmentToSheetRow(enrollment);
      if (rowIndex !== -1) {
        const sheetRowNumber = rowIndex + 1;
        await sheets.spreadsheets.values.update({
          spreadsheetId,
          range: `${sheetName}!A${sheetRowNumber}:S${sheetRowNumber}`,
          valueInputOption: 'USER_ENTERED',
          requestBody: { values: [rowValues] },
        });
      } else {
        await sheets.spreadsheets.values.append({
          spreadsheetId,
          range: `${sheetName}!A:S`,
          valueInputOption: 'USER_ENTERED',
          insertDataOption: 'INSERT_ROWS',
          requestBody: { values: [rowValues] },
        });
      }

      markSyncResult(enrollment.enrollmentId, true);
      return { synced: true, updated: rowIndex !== -1 };
    } catch (err) {
      lastErr = redactError(err);
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
  }

  markSyncResult(enrollment.enrollmentId, false, lastErr || 'Sheets sync failed');
  return { synced: false, error: lastErr || 'Sheets sync failed' };
}

export async function retryPendingSyncs({ sheetsClient = null } = {}) {
  const pending = getPendingSyncEnrollments();
  const results = [];
  for (const enr of pending) {
    const res = await upsertEnrollmentRow(enr, { sheetsClient, maxRetries: 1 });
    results.push({ enrollmentId: enr.enrollmentId, ...res });
  }
  return results;
}
