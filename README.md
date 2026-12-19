# Changeworx NLP Workshop Landing Page

Responsive Changeworx landing page with Razorpay partial registration payment (₹1,000 of ₹6,599), WhatsApp Group integration, and Google Sheets automation, ready for Vercel deployment.

## Features

- **Preserved Design + Full Mobile Responsiveness**: Responsive navigation drawer, fluid grids, horizontal-scroll-safe comparison table, accessible focus states, and mobile layout across 320px–1440px+.
- **Updated Pricing**: Total Course Fee **₹6,599**, Initial Registration Payment **₹1,000** (`100000` paise INR), Remaining Balance **₹5,599**.
- **WhatsApp Group Integration**: Centralized `WHATSAPP_GROUP_LINK` served from `/api/public-config` to all **Join Our WhatsApp Group** CTAs (offer section, pre-footer CTA, nav link, floating button).
- **Razorpay Partial Payment + Webhooks**: Server-side order creation (`₹1,000`), HMAC-SHA256 checkout signature verification, Razorpay payment fetch validation, duplicate-prevention, failure/cancellation retry without duplicate rows, and idempotent webhook processing (`/api/razorpay-webhook`).
- **Google Sheets Automation**: Service Account authentication (`Enrollments` worksheet), row-level upsert by `Enrollment ID` (updates in-place on order creation, success, failure, retry, or webhook), and resilient `PENDING_SYNC` retry queue (`/api/sync-pending`).

## Local Setup

```bash
npm install
cp .env.example .env
# Fill in RAZORPAY_*, GOOGLE_*, WHATSAPP_GROUP_LINK in .env
npm start
```

Open `http://127.0.0.1:3000`.

Run automated tests (mocked Razorpay & Google Sheets, no live charges):
```bash
npm test
```

## Google Sheets Setup

1. In Google Cloud Console, enable the **Google Sheets API**.
2. Create a **Service Account** and generate a JSON key.
3. Copy `client_email` to `GOOGLE_SERVICE_ACCOUNT_EMAIL` and `private_key` to `GOOGLE_PRIVATE_KEY` in `.env` / Vercel Environment Variables.
4. Open your Google Sheet and click **Share** -> invite the service account email with **Editor** access.
5. Set `GOOGLE_SHEET_URL`, `GOOGLE_SHEET_ID`, and `GOOGLE_SHEET_NAME=Enrollments`.

## Razorpay & Webhook Setup

1. Set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` (use Test Mode keys during testing, Live keys only when ready).
2. In Razorpay Dashboard -> **Webhooks** -> **Add New Webhook**:
   - **Webhook URL:** `https://<your-vercel-domain>/api/razorpay-webhook`
   - **Events:** `payment.captured`, `order.paid`, `payment.failed`
   - Copy the Webhook Secret to `RAZORPAY_WEBHOOK_SECRET`.

## Vercel Deployment

1. Push changes to GitHub (`.env` is excluded by `.gitignore`).
2. Import/redeploy on Vercel.
3. Add all variables from `.env.example` under **Project Settings -> Environment Variables**.
4. Note on persistence: On Vercel serverless functions, local filesystem (`/tmp`) is ephemeral across cold starts; for durable cross-cold-start storage alongside Google Sheets, back `lib/db.js` with Vercel Postgres / Neon / Supabase in production.
