const express = require('express');
const axios = require('axios');
const {
    isDatabaseConfigured,
    getStoreSettings,
    getPublicStoreSettings,
    upsertStoreSettings,
    DEFAULT_COUNTRY_FIELD_HASH
} = require('./db');
const {
    PUBLIC_BASE_URL,
    authenticateAdminEntry,
    requireAdminApiAuth
} = require('./shopify');
const { getPaymentProvidersStatus, detectPayPalMode } = require('./payments');
const { probeSimplyBookAdminCapabilities } = require('./simplybook-packages.service');
const { probeSimplyBookPublicV2Auth } = require('./client-auth.service');

const settingsRouter = express.Router();
const SIMPLYBOOK_URL = 'https://user-api.simplybook.me';

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderInstallPage() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>SimplyBook Connector — Install on Shopify</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f6f6f7; color: #202223; margin: 0; padding: 40px 16px; }
    .card { max-width: 520px; margin: 0 auto; background: #fff; border: 1px solid #e1e3e5; border-radius: 12px; padding: 28px; box-shadow: 0 1px 3px rgba(0,0,0,0.06); }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p { color: #5c5f62; font-size: 14px; line-height: 1.5; margin: 0 0 20px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #c9cccf; border-radius: 8px; font-size: 14px; margin-bottom: 14px; }
    button { width: 100%; background: #008060; color: #fff; border: 0; border-radius: 8px; padding: 11px 16px; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #006e52; }
    .hint { font-size: 12px; color: #6d7175; margin-top: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>SimplyBook Connector</h1>
    <p>Install or open this app for your Shopify store to manage per-store SimplyBook.me, Stripe, PayPal, and booking redirect settings.</p>
    <form action="/api/auth" method="GET">
      <label for="shop">Shopify Store Domain</label>
      <input id="shop" name="shop" type="text" placeholder="your-store.myshopify.com" required pattern="[a-zA-Z0-9][a-zA-Z0-9-]*\\.myshopify\\.com" />
      <button type="submit">Continue with Shopify</button>
    </form>
    <div class="hint">Tip: You can also launch this page directly from your Shopify Admin &rarr; Apps menu.</div>
  </div>
</body>
</html>`;
}

function renderSettingsPage(shop) {
    const safeShop = escapeHtml(shop);
    const baseUrl = PUBLIC_BASE_URL.replace(/\/$/, '');
    const stripeWebhookUrl = escapeHtml(`${baseUrl}/api/webhook/stripe/${shop}`);
    const paypalWebhookUrl = escapeHtml(`${baseUrl}/api/webhook/paypal/${shop}`);
    const simplybookWebhookUrl = escapeHtml(`${baseUrl}/api/webhook/simplybook/${shop}`);
    const appProxyUrl = escapeHtml(`https://${shop}/apps/booking`);
    const dbReady = isDatabaseConfigured();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>SimplyBook Connector Settings — ${safeShop}</title>
  <style>
    :root { --bg: #f6f6f7; --card: #ffffff; --border: #e1e3e5; --text: #202223; --muted: #5c5f62; --primary: #008060; --primary-hover: #006e52; --warn-bg: #fff5ea; --warn-border: #e1b878; --ok-bg: #e3f1df; --ok-text: #108043; --err-bg: #fbeae5; --err-text: #d72c0d; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 28px 16px 64px; }
    .container { max-width: 820px; margin: 0 auto; }
    .header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; }
    .header h1 { margin: 0; font-size: 22px; }
    .shop-pill { background: #e4e5e7; color: #202223; font-size: 13px; font-weight: 600; padding: 6px 12px; border-radius: 999px; }
    .banner { padding: 12px 16px; border-radius: 10px; font-size: 13px; margin-bottom: 16px; line-height: 1.45; }
    .banner.warn { background: var(--warn-bg); border: 1px solid var(--warn-border); }
    .banner.ok { background: var(--ok-bg); color: var(--ok-text); border: 1px solid #95c9b4; }
    .banner.err { background: var(--err-bg); color: var(--err-text); border: 1px solid #e0b3b2; }
    .status-row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
    .badge { font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px; background: #e4e5e7; color: #444; }
    .badge.ok { background: var(--ok-bg); color: var(--ok-text); }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px 22px; margin-bottom: 16px; box-shadow: 0 1px 2px rgba(0,0,0,0.04); }
    .card h2 { margin: 0 0 4px; font-size: 16px; }
    .card .desc { margin: 0 0 16px; font-size: 13px; color: var(--muted); }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    @media (max-width: 640px) { .grid { grid-template-columns: 1fr; } }
    .field { margin-bottom: 14px; }
    .field:last-child { margin-bottom: 0; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 5px; }
    input[type="text"], input[type="url"], input[type="password"], select { width: 100%; padding: 9px 11px; border: 1px solid #c9cccf; border-radius: 8px; font-size: 14px; background: #fff; }
    .meta { font-size: 12px; color: var(--muted); margin-top: 4px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .clear-opt { display: inline-flex; align-items: center; gap: 4px; font-weight: 400; font-size: 12px; color: #8c2d19; cursor: pointer; margin: 0; }
    .copy-box { display: flex; align-items: center; gap: 8px; background: #f6f6f7; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; }
    .copy-box code { flex: 1; }
    .btn { background: var(--primary); color: #fff; border: 0; border-radius: 8px; padding: 10px 18px; font-size: 14px; font-weight: 600; cursor: pointer; }
    .btn:hover { background: var(--primary-hover); }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-secondary { background: #fff; color: var(--text); border: 1px solid #c9cccf; padding: 7px 12px; font-size: 12px; border-radius: 7px; cursor: pointer; font-weight: 600; }
    .btn-secondary:hover { background: #f1f2f3; }
    .actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-top: 20px; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div>
        <h1>SimplyBook Connector — App Settings</h1>
        <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">
          <a href="/app/settings" style="text-decoration:none;padding:7px 13px;border-radius:8px;font-size:13px;font-weight:600;background:#008060;color:#fff;">Store &amp; Payment Settings</a>
          <a href="/app/automation" style="text-decoration:none;padding:7px 13px;border-radius:8px;font-size:13px;font-weight:600;background:#e9ebed;color:#202223;">DataCX &amp; Package Automation</a>
        </div>
      </div>
      <div class="shop-pill">${safeShop}</div>
    </div>

    ${dbReady ? '' : '<div class="banner warn"><strong>Warning:</strong> <code>DATABASE_URL</code> is not configured on the server. Settings saved here will only persist in memory until PostgreSQL is connected in Vercel environment variables.</div>'}

    <div id="alertBox" class="banner hidden"></div>

    <div class="status-row" id="statusBadges">
      <span class="badge" id="badgeSimplybook">SimplyBook: Loading...</span>
      <span class="badge" id="badgeSimplybookV2">Smart Widget (Public v2): Loading...</span>
      <span class="badge" id="badgeStripe">Stripe: Loading...</span>
      <span class="badge" id="badgePayPal">PayPal: Loading...</span>
      <span class="badge" id="badgeSimplybookAdmin">Admin Invoice Sync: Loading...</span>
    </div>

    <form id="settingsForm">
      <div class="card">
        <h2>Store &amp; Redirect Settings</h2>
        <p class="desc">Store-specific booking pages and checkout currency for <strong>${safeShop}</strong>.</p>
        <div class="field">
          <label for="storefrontDomain">Customer-Facing Storefront Domain (used for dynamic booking links)</label>
          <input id="storefrontDomain" name="storefrontDomain" type="url" placeholder="https://mapi.com" />
          <div class="meta"><span>Set your public custom domain so customer booking links never show <code>.myshopify.com</code>.</span></div>
        </div>
        <div class="field">
          <label for="bookingSuccessUrl">Booking Success URL</label>
          <input id="bookingSuccessUrl" name="bookingSuccessUrl" type="url" placeholder="https://${safeShop}/pages/booking-success" />
        </div>
        <div class="field">
          <label for="bookingCancelUrl">Booking Cancel URL</label>
          <input id="bookingCancelUrl" name="bookingCancelUrl" type="url" placeholder="https://${safeShop}/pages/booking-cancel" />
        </div>
        <div class="grid">
          <div class="field">
            <label for="currency">Checkout Currency (ISO 4217)</label>
            <input id="currency" name="currency" type="text" maxlength="3" placeholder="EUR" style="text-transform:uppercase;" />
          </div>
          <div class="field">
            <label for="simplybookCountryFieldHash">SimplyBook Country Field Hash (Optional — auto-detected if blank)</label>
            <input id="simplybookCountryFieldHash" name="simplybookCountryFieldHash" type="text" placeholder="Leave blank for automatic intake field detection" />
          </div>
        </div>
        <div class="field" style="margin-top:14px;">
          <label for="shopifyMultipassSecret">Shopify Multipass Secret (Optional — Shopify Plus SSO only, encrypted at rest)</label>
          <input id="shopifyMultipassSecret" name="shopifyMultipassSecret" type="password" placeholder="Leave blank unless store is on Shopify Plus with Multipass enabled" autocomplete="new-password" />
          <div class="meta">
            <span id="shopifyMultipassSecretStatus">Not saved</span>
            <label class="clear-opt hidden" id="clearShopifyMultipassSecretWrap"><input type="checkbox" id="clearShopifyMultipassSecret" /> Clear</label>
          </div>
        </div>
      </div>

      <div class="card">
        <h2>SimplyBook.me Credentials</h2>
        <p class="desc">Secrets are encrypted at rest (AES-256-GCM). Leave secret inputs blank to keep existing saved values.</p>
        <div class="field">
          <label for="simplybookCompanyLogin">Company Login</label>
          <input id="simplybookCompanyLogin" name="simplybookCompanyLogin" type="text" placeholder="your_company_login" autocomplete="off" />
        </div>
        <div class="grid">
          <div class="field">
            <label for="simplybookApiKey">API Key (JSON-RPC — Consultations)</label>
            <input id="simplybookApiKey" name="simplybookApiKey" type="password" placeholder="Enter new JSON-RPC API key" autocomplete="new-password" />
            <div class="meta">
              <span id="simplybookApiKeyStatus">Not saved</span>
              <label class="clear-opt hidden" id="clearSimplybookApiKeyWrap"><input type="checkbox" id="clearSimplybookApiKey" /> Clear</label>
            </div>
          </div>
          <div class="field">
            <label for="simplybookApiSecret">API Secret (JSON-RPC — Consultations)</label>
            <input id="simplybookApiSecret" name="simplybookApiSecret" type="password" placeholder="Enter new API secret" autocomplete="new-password" />
            <div class="meta">
              <span id="simplybookApiSecretStatus">Not saved</span>
              <label class="clear-opt hidden" id="clearSimplybookApiSecretWrap"><input type="checkbox" id="clearSimplybookApiSecret" /> Clear</label>
            </div>
          </div>
        </div>
        <div class="field" style="margin-top: 14px;">
          <label for="simplybookWidgetApiKey">Smart Widget API Key (Public REST API v2 — Native Packages, Payments &amp; Credits)</label>
          <input id="simplybookWidgetApiKey" name="simplybookWidgetApiKey" type="password" placeholder="Paste Widget API Key from SimplyBook Smart Widget code" autocomplete="new-password" />
          <div class="meta">
            <span id="simplybookWidgetApiKeyStatus">Not saved</span>
            <label class="clear-opt hidden" id="clearSimplybookWidgetApiKeyWrap"><input type="checkbox" id="clearSimplybookWidgetApiKey" /> Clear</label>
          </div>
          <div class="meta"><span>Used exclusively for SimplyBook Public REST API v2 (<code>/public/auth/token</code>) so package purchases, native Stripe/PayPal payments, activation, and $0 package consultation bookings work without Admin API credentials. Your JSON-RPC API Key above remains unchanged for normal consultations.</span></div>
        </div>
        <div style="margin-top: 12px;">
          <button type="button" class="btn-secondary" id="testSimplybookBtn">Test Saved SimplyBook Connection (JSON-RPC + Public REST v2)</button>
        </div>

        <hr style="border:0;border-top:1px solid #e1e3e5;margin:18px 0 14px;" />
        <h3 style="margin:0 0 4px;font-size:14.5px;">SimplyBook Admin REST API v2 (Recommended for Marking Paid Invoices in SimplyBook)</h3>
        <p class="desc" style="margin-bottom:12px;">Because checkout collects payment using your store's Stripe/PayPal credentials below, saving your SimplyBook <strong>Admin User Login</strong> and <strong>API User Key (<code>api_user_key_...</code>)</strong> allows the app to automatically mark the SimplyBook invoice as <strong>Paid</strong> right after Stripe/PayPal verifies payment (confirming bookings and activating native package credits in SimplyBook).</p>
        <div class="grid">
          <div class="field">
            <label for="simplybookAdminLogin">SimplyBook Admin User Login</label>
            <input id="simplybookAdminLogin" name="simplybookAdminLogin" type="text" placeholder="admin_login" autocomplete="off" />
          </div>
          <div class="field">
            <label for="simplybookAdminPassword">API User Key (<code>api_user_key_...</code>) or Admin Password</label>
            <input id="simplybookAdminPassword" name="simplybookAdminPassword" type="password" placeholder="api_user_key_... (recommended)" autocomplete="new-password" />
            <div class="meta">
              <span id="simplybookAdminPasswordStatus">Not saved</span>
              <label class="clear-opt hidden" id="clearSimplybookAdminPasswordWrap"><input type="checkbox" id="clearSimplybookAdminPassword" /> Clear</label>
            </div>
          </div>
        </div>
        <div style="margin-top: 10px;">
          <button type="button" class="btn-secondary" id="testSimplybookAdminBtn">Test Admin REST v2 Connection (Read-Only)</button>
        </div>

        <div class="field" style="margin-top: 16px;">
          <label>SimplyBook Booking Lifecycle Webhook URL (create / change / cancel)</label>
          <div class="copy-box">
            <code id="simplybookWebhookUrl">${simplybookWebhookUrl}</code>
            <button type="button" class="btn-secondary" onclick="copyText('simplybookWebhookUrl')">Copy</button>
          </div>
          <div class="meta"><span>Register this URL in SimplyBook API/Webhook settings so reschedules and cancellations sync automatically to DataCX.</span></div>
        </div>
      </div>

      <div class="card">
        <h2>Stripe Payments (Per-Store — Used Directly at Checkout)</h2>
        <p class="desc">Configure your store's Stripe Test keys (<code>sk_test_...</code>) for testing and replace them with Live keys (<code>sk_live_...</code>) when ready to go live &mdash; Test vs Live mode is detected automatically with zero code changes. Register the webhook URL below in Stripe Dashboard (events: <code>checkout.session.completed</code>, <code>checkout.session.expired</code>, <code>checkout.session.async_payment_succeeded</code>, <code>checkout.session.async_payment_failed</code>).</p>
        <div class="grid">
          <div class="field">
            <label for="stripeSecretKey">Stripe Secret Key</label>
            <input id="stripeSecretKey" name="stripeSecretKey" type="password" placeholder="sk_test_... or sk_live_..." autocomplete="new-password" />
            <div class="meta">
              <span id="stripeSecretKeyStatus">Not saved</span>
              <label class="clear-opt hidden" id="clearStripeSecretKeyWrap"><input type="checkbox" id="clearStripeSecretKey" /> Clear</label>
            </div>
          </div>
          <div class="field">
            <label for="stripeWebhookSecret">Stripe Webhook Secret</label>
            <input id="stripeWebhookSecret" name="stripeWebhookSecret" type="password" placeholder="whsec_..." autocomplete="new-password" />
            <div class="meta">
              <span id="stripeWebhookSecretStatus">Not saved</span>
              <label class="clear-opt hidden" id="clearStripeWebhookSecretWrap"><input type="checkbox" id="clearStripeWebhookSecret" /> Clear</label>
            </div>
          </div>
        </div>
        <div class="field" style="margin-top: 14px;">
          <label>Store Stripe Webhook Endpoint</label>
          <div class="copy-box">
            <code id="stripeWebhookUrl">${stripeWebhookUrl}</code>
            <button type="button" class="btn-secondary" onclick="copyText('stripeWebhookUrl')">Copy</button>
          </div>
        </div>
      </div>

      <div class="card">
        <h2>PayPal Payments (Per-Store — Used Directly at Checkout)</h2>
        <p class="desc">Configure your store's PayPal Sandbox credentials for testing and replace them with Live credentials when ready to go live &mdash; PayPal Sandbox vs Live environment is <strong>auto-detected automatically on save</strong> with zero code changes. Register the webhook URL below in PayPal Developer Dashboard (events: <code>PAYMENT.CAPTURE.COMPLETED</code>, <code>PAYMENT.CAPTURE.DENIED</code>).</p>
        <div class="grid">
          <div class="field">
            <label>Detected PayPal Environment (Auto)</label>
            <div class="copy-box" style="background:#f8f9fa;"><code id="paypalDetectedMode">Not configured</code></div>
            <div class="meta"><span>Automatically verified against PayPal Sandbox &amp; Live OAuth when credentials are saved.</span></div>
          </div>
          <div class="field">
            <label for="paypalWebhookId">PayPal Webhook ID</label>
            <input id="paypalWebhookId" name="paypalWebhookId" type="text" placeholder="PayPal Webhook ID" autocomplete="off" />
          </div>
        </div>
        <div class="grid">
          <div class="field">
            <label for="paypalClientId">PayPal Client ID</label>
            <input id="paypalClientId" name="paypalClientId" type="text" placeholder="PayPal Client ID" autocomplete="off" />
          </div>
          <div class="field">
            <label for="paypalClientSecret">PayPal Client Secret</label>
            <input id="paypalClientSecret" name="paypalClientSecret" type="password" placeholder="Enter new PayPal Client Secret" autocomplete="new-password" />
            <div class="meta">
              <span id="paypalClientSecretStatus">Not saved</span>
              <label class="clear-opt hidden" id="clearPaypalClientSecretWrap"><input type="checkbox" id="clearPaypalClientSecret" /> Clear</label>
            </div>
          </div>
        </div>
        <div class="field" style="margin-top: 14px;">
          <label>Store PayPal Webhook Endpoint</label>
          <div class="copy-box">
            <code id="paypalWebhookUrl">${paypalWebhookUrl}</code>
            <button type="button" class="btn-secondary" onclick="copyText('paypalWebhookUrl')">Copy</button>
          </div>
        </div>
      </div>

      <div class="card">
        <h2>Storefront App Proxy</h2>
        <p class="desc">Your Shopify theme calls these store-scoped proxy routes automatically with Shopify HMAC verification.</p>
        <div class="copy-box">
          <code id="appProxyUrl">${appProxyUrl}</code>
          <button type="button" class="btn-secondary" onclick="copyText('appProxyUrl')">Copy</button>
        </div>
      </div>

      <div class="actions">
        <span id="lastUpdated" style="font-size: 12px; color: #5c5f62;"></span>
        <button type="submit" class="btn" id="saveBtn">Save Store Settings</button>
      </div>
    </form>
  </div>

  <script>
    function showAlert(type, message) {
      const box = document.getElementById('alertBox');
      box.className = 'banner ' + type;
      box.textContent = message;
    }

    function copyText(id) {
      const text = document.getElementById(id).textContent;
      navigator.clipboard.writeText(text).then(() => showAlert('ok', 'Copied to clipboard: ' + text));
    }

    function setSecretUI(fieldKey, hasValue, masked) {
      const statusEl = document.getElementById(fieldKey + 'Status');
      const clearWrap = document.getElementById('clear' + fieldKey.charAt(0).toUpperCase() + fieldKey.slice(1) + 'Wrap');
      const clearChk = document.getElementById('clear' + fieldKey.charAt(0).toUpperCase() + fieldKey.slice(1));
      const inputEl = document.getElementById(fieldKey);
      inputEl.value = '';
      clearChk.checked = false;
      if (hasValue) {
        statusEl.textContent = 'Saved: ' + masked;
        clearWrap.classList.remove('hidden');
      } else {
        statusEl.textContent = 'Not saved';
        clearWrap.classList.add('hidden');
      }
    }

    function applySettings(s) {
      document.getElementById('storefrontDomain').value = s.storefrontDomain || '';
      document.getElementById('bookingSuccessUrl').value = s.bookingSuccessUrl || '';
      document.getElementById('bookingCancelUrl').value = s.bookingCancelUrl || '';
      document.getElementById('currency').value = s.currency || 'USD';
      document.getElementById('simplybookCompanyLogin').value = s.simplybookCompanyLogin || '';
      document.getElementById('simplybookAdminLogin').value = s.simplybookAdminLogin || '';
      document.getElementById('simplybookCountryFieldHash').value = s.simplybookCountryFieldHash || '';
      document.getElementById('paypalClientId').value = s.paypalClientId || '';
      document.getElementById('paypalWebhookId').value = s.paypalWebhookId || '';

      setSecretUI('simplybookApiKey', s.hasSimplybookApiKey, s.simplybookApiKeyMasked);
      setSecretUI('simplybookApiSecret', s.hasSimplybookApiSecret, s.simplybookApiSecretMasked);
      setSecretUI('simplybookWidgetApiKey', s.hasSimplybookWidgetApiKey, s.simplybookWidgetApiKeyMasked);
      setSecretUI('simplybookAdminPassword', s.hasSimplybookAdminPassword, s.simplybookAdminPasswordMasked);
      setSecretUI('shopifyMultipassSecret', s.hasShopifyMultipassSecret, s.shopifyMultipassSecretMasked);
      setSecretUI('stripeSecretKey', s.hasStripeSecretKey, s.stripeSecretKeyMasked);
      setSecretUI('stripeWebhookSecret', s.hasStripeWebhookSecret, s.stripeWebhookSecretMasked);
      setSecretUI('paypalClientSecret', s.hasPaypalClientSecret, s.paypalClientSecretMasked);

      const sbOk = Boolean(s.simplybookCompanyLogin && s.hasSimplybookApiKey && s.hasSimplybookApiSecret);
      const bSb = document.getElementById('badgeSimplybook');
      bSb.textContent = sbOk ? 'SimplyBook: Configured' : 'SimplyBook: Incomplete';
      bSb.className = 'badge' + (sbOk ? ' ok' : '');

      const sbV2Ok = Boolean(s.simplybookCompanyLogin && s.hasSimplybookWidgetApiKey);
      const bV2 = document.getElementById('badgeSimplybookV2');
      bV2.textContent = sbV2Ok ? 'Smart Widget (Public v2): Configured' : 'Smart Widget (Public v2): Not Configured';
      bV2.className = 'badge' + (sbV2Ok ? ' ok' : '');

      const bSt = document.getElementById('badgeStripe');
      bSt.textContent = s.hasStripeSecretKey
        ? ('Stripe: ' + s.stripeMode.toUpperCase() + (s.hasStripeWebhookSecret ? '' : ' (No Webhook Secret)'))
        : 'Stripe: Not Configured';
      bSt.className = 'badge' + (s.hasStripeSecretKey ? ' ok' : '');

      const ppOk = Boolean(s.paypalClientId && s.hasPaypalClientSecret);
      const ppModeText = ppOk ? (s.paypalMode === 'live' ? 'LIVE' : 'SANDBOX') : 'Not configured';
      const ppDetEl = document.getElementById('paypalDetectedMode');
      if (ppDetEl) {
        ppDetEl.textContent = ppOk ? (ppModeText + ' (auto-detected from credentials)') : 'Not configured';
      }
      const bPp = document.getElementById('badgePayPal');
      bPp.textContent = ppOk
        ? ('PayPal: ' + ppModeText + (s.paypalWebhookId ? '' : ' (No Webhook ID)'))
        : 'PayPal: Not Configured';
      bPp.className = 'badge' + (ppOk ? ' ok' : '');

      const adminOk = Boolean(s.simplybookCompanyLogin && s.simplybookAdminLogin && s.hasSimplybookAdminPassword);
      const bAdm = document.getElementById('badgeSimplybookAdmin');
      bAdm.textContent = adminOk ? 'Admin Invoice Sync: Configured' : 'Admin Invoice Sync: Optional (Not Set)';
      bAdm.className = 'badge' + (adminOk ? ' ok' : '');

      document.getElementById('lastUpdated').textContent = s.updatedAt
        ? ('Last saved: ' + new Date(s.updatedAt).toLocaleString())
        : 'Not saved to database yet';
    }

    async function loadSettings() {
      const res = await fetch('/api/admin/settings', {
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
        credentials: 'same-origin'
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showAlert('err', data.error || 'Failed to load store settings.');
        return;
      }
      applySettings(data.settings);
    }

    document.getElementById('settingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('saveBtn');
      btn.disabled = true;
      btn.textContent = 'Saving...';

      const payload = {
        storefrontDomain: document.getElementById('storefrontDomain').value.trim(),
        bookingSuccessUrl: document.getElementById('bookingSuccessUrl').value.trim(),
        bookingCancelUrl: document.getElementById('bookingCancelUrl').value.trim(),
        currency: document.getElementById('currency').value.trim().toUpperCase(),
        simplybookCompanyLogin: document.getElementById('simplybookCompanyLogin').value.trim(),
        simplybookAdminLogin: document.getElementById('simplybookAdminLogin').value.trim(),
        simplybookAdminPassword: document.getElementById('simplybookAdminPassword').value.trim(),
        clearSimplybookAdminPassword: document.getElementById('clearSimplybookAdminPassword').checked,
        simplybookCountryFieldHash: document.getElementById('simplybookCountryFieldHash').value.trim(),
        shopifyMultipassSecret: document.getElementById('shopifyMultipassSecret').value.trim(),
        clearShopifyMultipassSecret: document.getElementById('clearShopifyMultipassSecret').checked,
        simplybookApiKey: document.getElementById('simplybookApiKey').value.trim(),
        simplybookApiSecret: document.getElementById('simplybookApiSecret').value.trim(),
        simplybookWidgetApiKey: document.getElementById('simplybookWidgetApiKey').value.trim(),
        clearSimplybookApiKey: document.getElementById('clearSimplybookApiKey').checked,
        clearSimplybookApiSecret: document.getElementById('clearSimplybookApiSecret').checked,
        clearSimplybookWidgetApiKey: document.getElementById('clearSimplybookWidgetApiKey').checked,
        stripeSecretKey: document.getElementById('stripeSecretKey').value.trim(),
        stripeWebhookSecret: document.getElementById('stripeWebhookSecret').value.trim(),
        clearStripeSecretKey: document.getElementById('clearStripeSecretKey').checked,
        clearStripeWebhookSecret: document.getElementById('clearStripeWebhookSecret').checked,
        paypalClientId: document.getElementById('paypalClientId').value.trim(),
        paypalClientSecret: document.getElementById('paypalClientSecret').value.trim(),
        paypalWebhookId: document.getElementById('paypalWebhookId').value.trim(),
        clearPaypalClientSecret: document.getElementById('clearPaypalClientSecret').checked
      };

      try {
        const res = await fetch('/api/admin/settings', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest'
          },
          credentials: 'same-origin',
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          showAlert('err', data.error || 'Failed to save settings.');
        } else {
          applySettings(data.settings);
          const ppNote = data.paypalDetection?.verified
            ? (' PayPal environment auto-detected: ' + data.paypalDetection.mode.toUpperCase() + '.')
            : '';
          showAlert('ok', 'Store settings saved successfully.' + ppNote);
        }
      } catch (err) {
        showAlert('err', 'Network error while saving settings: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Save Store Settings';
      }
    });

    document.getElementById('testSimplybookBtn').addEventListener('click', async () => {
      const btn = document.getElementById('testSimplybookBtn');
      btn.disabled = true;
      btn.textContent = 'Testing...';
      try {
        const res = await fetch('/api/admin/settings/test-simplybook', {
          method: 'POST',
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
          credentials: 'same-origin'
        });
        const data = await res.json();
        if (res.ok && data.success) {
          const v2Note = data.publicV2?.ok
            ? (' Public REST API v2 verified via ' + (data.publicV2.keySource === 'widget_api_key' ? 'Smart Widget API Key' : 'API Key') + '.')
            : (' Warning: Public REST API v2 returned: ' + (data.publicV2?.error || 'unavailable') + ' — ' + (data.publicV2?.hint || 'save your Smart Widget API Key in App Settings.'));
          showAlert(data.publicV2?.ok ? 'ok' : 'err', 'SimplyBook JSON-RPC verified for ' + data.companyLogin + '.' + v2Note);
        } else {
          showAlert('err', data.error || 'SimplyBook.me connection test failed.');
        }
      } catch (err) {
        showAlert('err', 'Connection test error: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Test Saved SimplyBook Connection (JSON-RPC + Public REST v2)';
      }
    });

    document.getElementById('testSimplybookAdminBtn').addEventListener('click', async () => {
      const btn = document.getElementById('testSimplybookAdminBtn');
      btn.disabled = true;
      btn.textContent = 'Testing Admin REST v2...';
      try {
        const res = await fetch('/api/admin/settings/test-simplybook-admin', {
          method: 'POST',
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
          credentials: 'same-origin'
        });
        const data = await res.json();
        if (res.ok && data.success && data.probe?.authenticated) {
          const caps = Object.entries(data.probe.capabilities || {}).map(([k, v]) => k + ':' + (v.supported ? 'OK' : 'HTTP ' + v.status)).join(', ');
          showAlert('ok', 'SimplyBook Admin REST v2 verified for ' + data.probe.companyLogin + ' (' + caps + ').');
        } else {
          showAlert('err', data.error || data.probe?.error || 'SimplyBook Admin REST v2 connection failed.');
        }
      } catch (err) {
        showAlert('err', 'Admin REST v2 test error: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Test Admin REST v2 Connection (Read-Only)';
      }
    });

    loadSettings();
  </script>
</body>
</html>`;
}

// Settings UI entry point (handles Shopify Admin launch + direct visit)
settingsRouter.get('/app/settings', authenticateAdminEntry, (req, res) => {
    if (!req.adminShop) {
        return res.type('html').send(renderInstallPage());
    }
    return res.type('html').send(renderSettingsPage(req.adminShop));
});

async function resolvePaymentArchitecture(fullConfig) {
    if (!fullConfig?.simplybookCompanyLogin) {
        return { mode: 'connector_fallback', publicV2Ok: false, nativeProcessors: [] };
    }
    try {
        const probe = await probeSimplyBookPublicV2Auth(fullConfig);
        const procs = Array.isArray(probe?.nativeProcessors) ? probe.nativeProcessors : [];
        return {
            mode: probe?.ok && procs.length > 0 ? 'simplybook_native' : 'connector_fallback',
            publicV2Ok: Boolean(probe?.ok),
            nativeProcessors: procs
        };
    } catch {
        return {
            mode: fullConfig.simplybookWidgetApiKey ? 'simplybook_native' : 'connector_fallback',
            publicV2Ok: false,
            nativeProcessors: []
        };
    }
}

// Admin API: load current store's settings (secrets masked)
settingsRouter.get('/api/admin/settings', requireAdminApiAuth, async (req, res) => {
    try {
        const settings = await getPublicStoreSettings(req.adminShop);
        const full = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
        const paymentArchitecture = await resolvePaymentArchitecture(full);
        return res.json({
            success: true,
            settings,
            paymentArchitecture,
            providers: getPaymentProvidersStatus(full),
            endpoints: {
                appProxy: `https://${req.adminShop}/apps/booking`,
                stripeWebhook: `${PUBLIC_BASE_URL}/api/webhook/stripe/${req.adminShop}`,
                paypalWebhook: `${PUBLIC_BASE_URL}/api/webhook/paypal/${req.adminShop}`,
                simplybookWebhook: `${PUBLIC_BASE_URL}/api/webhook/simplybook/${req.adminShop}`
            }
        });
    } catch (error) {
        console.error('[Settings] Load error:', error.message);
        return res.status(500).json({ success: false, error: error.message });
    }
});

// Admin API: save current store's settings
settingsRouter.post('/api/admin/settings', requireAdminApiAuth, async (req, res) => {
    try {
        const existing = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
        const body = { ...(req.body || {}) };

        // Auto-detect PayPal environment (sandbox vs live) from credentials whenever present
        const effectivePayPalId = body.paypalClientId !== undefined
            ? String(body.paypalClientId || '').trim()
            : (existing.paypalClientId || '');
        const effectivePayPalSecret = body.clearPaypalClientSecret
            ? ''
            : (body.paypalClientSecret ? String(body.paypalClientSecret).trim() : (existing.paypalClientSecret || ''));

        let paypalDetection = null;
        if (effectivePayPalId && effectivePayPalSecret && !body.paypalMode) {
            paypalDetection = await detectPayPalMode(effectivePayPalId, effectivePayPalSecret).catch(() => ({ mode: null, verified: false }));
            if (paypalDetection?.verified && paypalDetection.mode) {
                body.paypalMode = paypalDetection.mode;
            }
        }

        const settings = await upsertStoreSettings(req.adminShop, body);
        const full = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
        const paymentArchitecture = await resolvePaymentArchitecture(full);
        return res.json({
            success: true,
            settings,
            paymentArchitecture,
            paypalDetection
        });
    } catch (error) {
        console.error('[Settings] Save error:', error.message);
        return res.status(400).json({ success: false, error: error.message });
    }
});

// Admin API: test saved SimplyBook credentials for current store
settingsRouter.post('/api/admin/settings/test-simplybook', requireAdminApiAuth, async (req, res) => {
    try {
        const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
        if (!storeConfig.simplybookCompanyLogin || !storeConfig.simplybookApiKey) {
            return res.status(400).json({
                success: false,
                error: 'Save SimplyBook Company Login and API Key first before testing.'
            });
        }

        const loginResponse = await axios.post(`${SIMPLYBOOK_URL}/login`, {
            jsonrpc: '2.0',
            method: 'getToken',
            params: [storeConfig.simplybookCompanyLogin, storeConfig.simplybookApiKey],
            id: 1
        }, { timeout: 10000 });

        if (loginResponse.data?.error) {
            return res.status(400).json({
                success: false,
                error: `SimplyBook login failed: ${loginResponse.data.error.message}`
            });
        }

        const publicV2 = await probeSimplyBookPublicV2Auth(storeConfig);

        return res.json({
            success: true,
            companyLogin: storeConfig.simplybookCompanyLogin,
            jsonRpcOk: true,
            publicV2
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: `SimplyBook test failed: ${error.message}`
        });
    }
});

// Admin API: read-only test of saved SimplyBook Admin REST v2 credentials (creates zero records)
settingsRouter.post('/api/admin/settings/test-simplybook-admin', requireAdminApiAuth, async (req, res) => {
    try {
        const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
        const probe = await probeSimplyBookAdminCapabilities(storeConfig);
        if (!probe.authenticated) {
            return res.status(400).json({ success: false, error: probe.error, probe });
        }
        return res.json({ success: true, probe });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: `SimplyBook Admin REST v2 test failed: ${error.response?.data?.message || error.message}`
        });
    }
});

module.exports = {
    settingsRouter,
    renderInstallPage,
    renderSettingsPage
};
