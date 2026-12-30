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
| `CRON_SECRET` | Recommended | Bearer secret protecting `/api/cron/process-scheduled-events` for persistent day-wise DataCX package automation. |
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
- `api/admin-packages.router.js` — Dedicated DataCX Integration, Package Automation Rules, Timeline/Payload Preview, Customer Packages & Delivery Logs Admin UI
- `api/coupons.service.js` — Direct SimplyBook coupon/promotion validation (`getPluginPromoInfoByCode`, `getPromocodeInfo`, `getPromotionList`, `getPromotionInstanceList`, `validatePromoCode`) with SimplyBook as single source of truth
- `api/client-auth.service.js` — SimplyBook Client Login (`getClientInfoByLoginPassword`, `signUpClient`, `remindClientPassword`, `client_id` + `client_sign` authorization) and signed client session tokens (zero stored passwords)
- `api/shopify-customer.service.js` — Shopify Admin GraphQL customer lookup/creation (deduplicated by email, zero password sync) + optional Shopify Plus Multipass SSO token generator
- `api/simplybook-rpc.router.js` — Store-scoped SimplyBook RPC, client authentication, consultation booking, and payment webhook endpoints
- `api/packages.db.js` — PostgreSQL + in-memory persistence for package purchases, service credits, automation rules, scheduled events, and DataCX delivery logs
- `api/simplybook-packages.service.js` — Dynamic SimplyBook package catalog, calendar-month expiry calculation, coupon validation, and signed dynamic booking URLs
- `api/datacx.service.js` — Backend DataCX `/v1/track` client, dynamic property mapper, delivery logger, and retry handler
- `api/scheduler.service.js` — Persistent day-wise automation scheduler, timeline preview, calendar expiry validation, and editable 3-Month/6-Month template seeder
- `api/packages.router.js` — Storefront App Proxy routes for package listing, coupon validation, Stripe/PayPal checkout, cron endpoint, and Phase 2 credit redemption (held behind `ENABLE_PACKAGE_REDEMPTION`)
- `api/payments.js` — Per-store Stripe Checkout & PayPal Orders/Capture/Webhook clients
- `sql/schema.sql` — Reference PostgreSQL schema (auto-migrated on startup via `api/db.js`)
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
- `GET /apps/booking/packages` — Active, visible, purchasable SimplyBook packages with images, prices, durations, included services & quantities
- `GET /apps/booking/packages/validate-coupon?code=...&packageId=...` — Package coupon validation & discount breakdown
- `POST /apps/booking/packages/checkout` — Direct Stripe/PayPal package checkout (or instant free/100%-coupon activation) without auto-booking consultation slots
- `GET /apps/booking/package-booking/verify?pkg_token=...` — *(Phase 2 — held behind `ENABLE_PACKAGE_REDEMPTION=true`)* Verifies signed dynamic service booking URL, package validity, and remaining credits
- `POST /apps/booking/package-booking/redeem` — *(Phase 2 — held behind `ENABLE_PACKAGE_REDEMPTION=true`)* Owner-verified, atomic credit redemption booking in SimplyBook ($0 payment)
- `GET /apps/booking/performers?serviceId=...` — Performers for a service (with `_imageUrl`)
- `GET /apps/booking/first-working-day?unitId=...` — First available working day
- `GET /apps/booking/calendar?year=...&month=...&unitId=...&eventId=...` — Work calendar merged with monthly slot availability (`is_fully_booked`, `available_slots_count`, `slotsByDate`)
- `GET /apps/booking/slots?date=...&eventId=...&unitId=...` — Available time slots (also supports `fromDate` & `toDate`)
- `GET /apps/booking/intake-forms?serviceId=...` — Sorted dynamic intake form fields
- `GET /apps/booking/client/session` — Current SimplyBook client authentication status, company name, and Shopify customer login state
- `POST /apps/booking/client/login` — Authenticates an existing client in SimplyBook (`getClientInfoByLoginPassword`), links Shopify customer, and issues signed session (+ Multipass URL on Shopify Plus)
- `POST /apps/booking/client/register` — Registers a new client in SimplyBook (`signUpClient`), creates/links Shopify customer without duplicates or password sync, and issues signed session
- `POST /apps/booking/client/remind-password` — Sends SimplyBook native password recovery email (`remindClientPassword`)
- `POST /apps/booking/client/logout` — Clears client session cookie
- `GET /apps/booking/validate-promo?code=...&serviceId=...` — Direct SimplyBook promo code validation with server-side discount breakdown
- `POST /apps/booking/preview-booking` — Dry-run server validation (service, slot availability, intake forms, promo discount, totals) without creating an unpaid booking
- `POST /apps/booking/book` — Authoritative server-side booking creation (auto-confirms free `$0` / 100%-discounted bookings; gates paid bookings on configured Stripe/PayPal before creating SimplyBook bookings)

### Reusable Shopify Theme Sections (Standalone)
Copy these three standalone sections into any Shopify theme's `sections/` folder:
- `shopify-theme/sections/simplybook-consultations.liquid` — Consultation listing slider with configurable filter tabs & info modal
- `shopify-theme/sections/simplybook-booking.liquid` — Separate appointment booking page for consultations (calendar, time slots, dynamic intake forms, voucher validation, Stripe/PayPal checkout)
- `shopify-theme/sections/simplybook-packages.liquid` — Dynamic wellness packages listing slider with built-in Stripe/PayPal package purchase checkout modal

### Admin & Scheduler Endpoints
- `GET /app/settings` — Store, SimplyBook, Stripe & PayPal Settings UI
- `GET /app/automation` — DataCX Integration, Package Automation Rules, Timeline/Payload Preview, Customer Packages & Delivery Logs UI
- `GET|POST /api/cron/process-scheduled-events` — Persistent scheduler cron endpoint (`Authorization: Bearer <CRON_SECRET>`)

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
