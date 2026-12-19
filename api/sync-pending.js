import { getConfig, sendJson } from '../lib/config.js';
import { retryPendingSyncs } from '../lib/sheets.js';

export async function handleSyncPending(req, res, deps = {}) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  const cfg = getConfig();
  if (cfg.syncAdminToken) {
    const auth = req.headers['authorization'] || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (token !== cfg.syncAdminToken) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
  }

  const results = await retryPendingSyncs({
    sheetsClient: deps.sheetsClient || null,
  });
  return sendJson(res, 200, { processed: results.length, results });
}

export default async function handler(req, res) {
  return handleSyncPending(req, res);
}
