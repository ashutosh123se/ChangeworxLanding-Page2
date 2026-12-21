import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getConfig } from './lib/config.js';
import publicConfigHandler from './api/public-config.js';
import enrollmentsHandler from './api/enrollments.js';
import verifyPaymentHandler from './api/verify-payment.js';
import paymentFailedHandler from './api/payment-failed.js';
import webhookHandler from './api/razorpay-webhook.js';
import syncPendingHandler from './api/sync-pending.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const API_ROUTES = new Map([
  ['/api/public-config', publicConfigHandler],
  ['/api/enrollments', enrollmentsHandler],
  ['/api/verify-payment', verifyPaymentHandler],
  ['/api/payment-failed', paymentFailedHandler],
  ['/api/razorpay-webhook', webhookHandler],
  ['/api/sync-pending', syncPendingHandler],
]);

export function createAppServer() {
  return http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const apiHandler = API_ROUTES.get(urlPath);
    if (apiHandler) {
      return apiHandler(req, res);
    }

    if (urlPath === '/' || urlPath === '/index.html') {
      const htmlPath = path.join(__dirname, 'index.html');
      const html = fs.readFileSync(htmlPath, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(html);
    }

    if (urlPath === '/payment' || urlPath === '/payment.html') {
      const payPath = path.join(__dirname, 'payment.html');
      const payHtml = fs.readFileSync(payPath, 'utf8');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(payHtml);
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not found');
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = getConfig();
  const server = createAppServer();
  server.listen(cfg.port, '127.0.0.1', () => {
    console.log(`Changeworx landing server listening on http://127.0.0.1:${cfg.port}`);
  });
}
