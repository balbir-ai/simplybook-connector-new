# SimplyBook Connector — Multi-Store Shopify App

A multi-store Node.js/Express backend on Vercel connecting multiple Shopify stores to **SimplyBook.me**, **Stripe**, and **PayPal**.

Each installed Shopify store manages its own SimplyBook.me credentials, Stripe/PayPal keys, currency, and booking redirect URLs through the built-in **Shopify App Settings UI**, persisted in PostgreSQL with AES-256-GCM secret encryption.

---

## Configuration Split: Vercel Env vs. Shopify App Settings

### 1. Vercel Environment Variables (Global / App Infrastructure)
Set these **once** in your Vercel project (**Project Settings → Environment Variables**):

| Variable | Required | Purpose |
| :--- | :--- | :--- |
| `HOST` | **Yes** | Your Vercel production URL (e.g. `https://your-app.vercel.app`). Used for Shopify OAuth, App Proxy, and webhook/capture URLs. |
| `SHOPIFY_API_KEY` | **Yes** | Shopify App Client ID from Shopify Partners / Dev Dashboard. |
| `SHOPIFY_API_SECRET` | **Yes** | Shopify App Client Secret (OAuth, App Proxy HMAC verification, admin session signing). |
| `SHOPIFY_APP_SCOPES` | Optional | Comma-separated OAuth scopes (defaults to `write_app_proxy`). |
| `DATABASE_URL` *(or `POSTGRES_URL`)* | **Yes** | PostgreSQL connection string. Vercel's Supabase integration automatically injects `POSTGRES_URL` (also supports `DATABASE_URL`, `POSTGRES_PRISMA_URL`, `POSTGRES_URL_NON_POOLING`). Tables are auto-created on first request (see `sql/schema.sql`). |
| `SETTINGS_ENCRYPTION_KEY` | **Yes** | 32-byte secret (64 hex chars recommended) for AES-256-GCM encryption of per-store API keys in PostgreSQL. Generate with: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `DATABASE_SSL` | Optional | Override SSL auto-detection (`true` or `false`). |
| `PORT` | Local only | Local dev port (defaults to `3000`; not needed on Vercel). |

### 2. Shopify App Settings UI (Per-Store — Saved in PostgreSQL)
After installing the app on any Shopify store (`https://<HOST>/api/auth?shop=<store>.myshopify.com` or opening it from **Shopify Admin → Apps**), each store configures its own isolated settings:

- **Store & Redirects**:
  - Booking Success URL (defaults to `https://<shop>/pages/booking-success`)
  - Booking Cancel URL (defaults to `https://<shop>/pages/booking-cancel`)
  - Checkout Currency (3-letter ISO 4217 code, e.g. `EUR`, `USD`, `GBP`)
  - SimplyBook Country Field Hash (optional; auto-detected from each service's intake form when left blank)
- **SimplyBook.me** *(secrets encrypted at rest)*:
  - Company Login
  - API Key
  - API Secret
  - Includes a **Test Saved SimplyBook Connection** button
- **Stripe** *(per-store, secrets encrypted at rest)*:
  - Stripe Secret Key (`sk_test_...` / `sk_live_...`)
  - Stripe Webhook Secret (`whsec_...`)
  - Store Webhook Endpoint: `https://<HOST>/api/webhook/stripe/<store>.myshopify.com` (`checkout.session.completed`)
- **PayPal** *(per-store, secret encrypted at rest)*:
  - PayPal Mode (`sandbox` or `live`)
  - PayPal Client ID
  - PayPal Client Secret
  - PayPal Webhook ID
  - Store Webhook Endpoint: `https://<HOST>/api/webhook/paypal/<store>.myshopify.com` (`PAYMENT.CAPTURE.COMPLETED`)

---

## Project Structure

- `api/index.js` — Express app entry point (Vercel serverless handler)
- `api/shopify.js` — Multi-store Shopify OAuth, PostgreSQL session storage, App Proxy HMAC verification, and signed Admin UI session middleware
- `api/db.js` — PostgreSQL pool, automatic schema migration, encrypted per-store settings CRUD, and persistent payment idempotency
- `api/crypto.js` — AES-256-GCM secret encryption/masking and HMAC token signing
- `api/settings.router.js` — Built-in Shopify App Settings UI and authenticated Admin API
- `api/simplybook-rpc.router.js` — Store-scoped SimplyBook RPC, booking, and webhook endpoints
- `api/payments.js` — Per-store Stripe Checkout & PayPal Orders/Capture/Webhook clients
- `sql/schema.sql` — Reference PostgreSQL schema (`shopify_sessions`, `store_settings`, `processed_payments`)
- `shopify.app.toml` — Shopify app configuration (App Proxy `/apps/booking`, OAuth redirect, `app/uninstalled` webhook)
- `vercel.json` — Vercel deployment configuration

---

## Deployment & Multi-Store Setup

1. **Provision PostgreSQL** (Neon, Supabase, or Vercel Postgres) and copy your `DATABASE_URL`.
2. **Deploy to Vercel** and set the Global Vercel Environment Variables listed above.
3. **Update `shopify.app.toml`** with your `client_id` and Vercel `application_url` / `redirect_urls` / `app_proxy.url`, then push app config (`shopify app deploy`) or configure the URLs in Shopify Partners Dashboard.
4. **Install on each store**:
   - Visit `https://<HOST>/api/auth?shop=<store-1>.myshopify.com` (or open from Shopify Admin → Apps).
   - Enter that store's SimplyBook, Stripe, PayPal, currency, and redirect URLs and click **Save Store Settings**.
   - Copy the store-specific Stripe/PayPal webhook URLs shown in the Settings UI into that store's Stripe/PayPal dashboards.
   - Repeat for `<store-2>.myshopify.com`, etc.

---

## API Endpoints

### Storefront (via Shopify App Proxy — Recommended)
All requests to `https://<shop>/apps/booking/*` are automatically signed by Shopify and routed to `/proxy/*` with verified store isolation:

- `GET /apps/booking/payment-methods-check` — Configured Stripe/PayPal status & currency for this store
- `GET /apps/booking/company-info` — SimplyBook company metadata, configured IANA `timezone`, and `currentDate` for live storefront timezone display
- `GET /apps/booking/services` — Services enriched with `_imageUrl`, `_sessionType` (`online`/`in_person`), `_categories`, `_location`, `_isPackage`, `_price`, `_currency`, `_isFree` + top-level `categories`
- `GET /apps/booking/categories` — Dynamic SimplyBook service categories (`getCategoriesList`)
- `GET /apps/booking/performers?serviceId=...` — Performers for a service (with `_imageUrl`)
- `GET /apps/booking/first-working-day?unitId=...` — First available working day
- `GET /apps/booking/calendar?year=...&month=...&unitId=...&eventId=...` — Work calendar merged with monthly slot availability (`is_fully_booked`, `available_slots_count`, `slotsByDate`)
- `GET /apps/booking/slots?date=...&eventId=...&unitId=...` — Available time slots (also supports `fromDate` & `toDate`)
- `GET /apps/booking/intake-forms?serviceId=...` — Sorted dynamic intake form fields
- `GET /apps/booking/validate-promo?code=...&serviceId=...` — Promo code validation with server-side discount breakdown
- `POST /apps/booking/preview-booking` — Dry-run server validation (service, slot availability, intake forms, promo discount, totals) without creating an unpaid booking
- `POST /apps/booking/book` — Authoritative server-side booking creation (auto-confirms free `$0` / 100%-discounted bookings; gates paid bookings on configured Stripe/PayPal before creating SimplyBook bookings)

### Reusable Shopify Theme Sections (Standalone)
Copy these two standalone sections into any Shopify theme's `sections/` folder:
- `shopify-theme/sections/simplybook-consultations.liquid` — Consultation listing slider with configurable filter tabs & info modal
- `shopify-theme/sections/simplybook-booking.liquid` — Separate appointment booking page (provider, calendar, AM/PM slots, live SimplyBook timezone clock, dynamic intake form, promo code, Stripe & PayPal card selection, payment & confirmation)

### Payment Webhooks & Callbacks (Store-Scoped)
- `POST /api/webhook/stripe/:shop` — Stripe Checkout webhook (`checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`)
- `GET /api/stripe/return?shop=<shop>&session_id=<sessionId>` — Stripe Checkout return verification, atomic booking confirmation, and redirect to `bookingSuccessUrl`
- `POST /api/webhook/paypal/:shop` — PayPal webhook (`PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.DENIED`)
- `GET|POST /api/paypal/capture?shop=<shop>&token=<orderId>` — PayPal return capture, atomic booking confirmation, and redirect to `bookingSuccessUrl`
- `GET /api/payment/cancel?token=<signedToken>` — HMAC-signed cancel callback that cancels pending unpaid SimplyBook bookings, releases the slot/lock, and redirects to `bookingCancelUrl`

### Admin Settings & Health
- `GET /` or `GET /app/settings` — Shopify App Settings UI (or Install page / JSON health check for non-HTML probes)
- `GET /health` — JSON health & readiness status
- `GET|POST /api/admin/settings` — Authenticated per-store settings API
- `POST /api/admin/settings/test-simplybook` — Verifies the store's saved SimplyBook credentials

---

## Local Development

```bash
cp .env.example .env
npm install
npm start
```
