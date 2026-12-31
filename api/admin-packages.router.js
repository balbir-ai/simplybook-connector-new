const express = require('express');
const {
    getStoreSettings,
    getPublicStoreSettings,
    upsertStoreSettings
} = require('./db');
const {
    listPackagePurchases,
    getPackagePurchase,
    listPackageRedemptions,
    listAutomationRules,
    getAutomationRule,
    saveAutomationRule,
    deleteAutomationRule,
    listScheduledEvents,
    listDatacxLogs
} = require('./packages.db');
const {
    fetchActiveSimplyBookPackages,
    fetchLiveSimplyBookPackageState,
    buildDynamicBookingUrls,
    resolveStorefrontOrigin
} = require('./simplybook-packages.service');
const {
    AVAILABLE_DYNAMIC_FIELDS,
    buildDatacxTrackPayload,
    sendDatacxEvent,
    retryDatacxDeliveryLog
} = require('./datacx.service');
const {
    processDueScheduledEvents,
    retryScheduledEventNow,
    previewAutomationTimeline,
    seedRecommendedProgramRules,
    seedRecommendedConsultationRules,
    syncAutomationConfigToDatacx,
    handlePackageStatusChange
} = require('./scheduler.service');
const { PUBLIC_BASE_URL, authenticateAdminEntry, requireAdminApiAuth } = require('./shopify');

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderAutomationPage(shop) {
    const safeShop = escapeHtml(shop);
    const fieldsJson = JSON.stringify(AVAILABLE_DYNAMIC_FIELDS);
    const simplybookWebhookUrl = escapeHtml(`${PUBLIC_BASE_URL.replace(/\/$/, '')}/api/webhook/simplybook/${shop}`);

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DataCX &amp; Event Automation — ${safeShop}</title>
  <style>
    :root { --bg: #f6f6f7; --card: #ffffff; --border: #e1e3e5; --text: #202223; --muted: #5c5f62; --primary: #008060; --primary-hover: #006e52; --danger: #b91c1c; --ok-bg: #e3f1df; --ok-text: #108043; --err-bg: #fbeae5; --err-text: #d72c0d; --warn-bg: #fff5ea; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 24px 16px 64px; }
    .container { max-width: 1140px; margin: 0 auto; }
    .top-nav { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
    .nav-tabs { display: flex; gap: 8px; flex-wrap: wrap; }
    .nav-tab { text-decoration: none; padding: 8px 14px; border-radius: 8px; font-size: 13px; font-weight: 600; color: var(--text); background: #e9ebed; }
    .nav-tab.active { background: var(--primary); color: #fff; }
    .shop-pill { background: #e4e5e7; font-size: 12px; font-weight: 600; padding: 6px 12px; border-radius: 999px; }
    .sub-tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
    .sub-tab { border: 1px solid var(--border); background: #fff; border-radius: 8px; padding: 8px 14px; font-size: 13px; font-weight: 600; cursor: pointer; }
    .sub-tab.active { background: #202223; color: #fff; border-color: #202223; }
    .panel { display: none; }
    .panel.active { display: block; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px; margin-bottom: 16px; box-shadow: 0 1px 2px rgba(0,0,0,0.04); }
    .card h2 { margin: 0 0 6px; font-size: 16px; }
    .desc { margin: 0 0 14px; font-size: 13px; color: var(--muted); }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
    .grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
    @media (max-width: 760px) { .grid, .grid-3 { grid-template-columns: 1fr; } }
    .field { margin-bottom: 14px; }
    label { display: block; font-size: 12.5px; font-weight: 600; margin-bottom: 5px; }
    input[type="text"], input[type="url"], input[type="password"], input[type="number"], input[type="date"], select, textarea { width: 100%; padding: 8px 10px; border: 1px solid #c9cccf; border-radius: 7px; font-size: 13.5px; background: #fff; }
    .chk-row { display: flex; flex-wrap: wrap; gap: 16px; margin: 10px 0 14px; }
    .chk-row label { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; cursor: pointer; margin: 0; }
    .btn { background: var(--primary); color: #fff; border: 0; border-radius: 7px; padding: 9px 15px; font-size: 13px; font-weight: 600; cursor: pointer; }
    .btn:hover { background: var(--primary-hover); }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-sec { background: #fff; color: var(--text); border: 1px solid #c9cccf; border-radius: 7px; padding: 7px 12px; font-size: 12.5px; font-weight: 600; cursor: pointer; }
    .btn-sec:hover { background: #f1f2f3; }
    .btn-danger { background: #fff; color: var(--danger); border: 1px solid #f2b8b5; border-radius: 7px; padding: 6px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .banner { padding: 11px 14px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    .banner.ok { background: var(--ok-bg); color: var(--ok-text); border: 1px solid #95c9b4; }
    .banner.err { background: var(--err-bg); color: var(--err-text); border: 1px solid #e0b3b2; }
    .banner.warn { background: var(--warn-bg); color: #7c4a03; border: 1px solid #e5c38b; }
    .hidden { display: none !important; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #eceef0; vertical-align: top; }
    th { font-weight: 700; color: #3d4043; background: #fafbfb; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; text-transform: uppercase; }
    .badge.ok { background: var(--ok-bg); color: var(--ok-text); }
    .badge.err { background: var(--err-bg); color: var(--err-text); }
    .badge.warn { background: var(--warn-bg); color: #8a5200; }
    .badge.muted { background: #e8eaed; color: #555; }
    .prop-row { display: grid; grid-template-columns: 1fr 0.75fr 1.25fr auto; gap: 6px; margin-bottom: 8px; align-items: center; }
    pre { background: #181a1f; color: #e5e7eb; padding: 12px; border-radius: 8px; font-size: 12px; overflow: auto; max-height: 360px; margin: 10px 0 0; }
    .actions-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }

    /* Segmented Scope Switch & Filter Bar */
    .scope-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 14px; }
    .segmented { display: inline-flex; background: #eceef0; padding: 3px; border-radius: 9px; gap: 3px; }
    .seg-btn { border: 0; background: transparent; padding: 7px 14px; border-radius: 7px; font-size: 13px; font-weight: 600; color: var(--muted); cursor: pointer; }
    .seg-btn.active { background: #fff; color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.08); }
    .filter-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; padding: 10px 12px; background: #fafbfb; border: 1px solid var(--border); border-radius: 8px; }
    .filter-row select { width: auto; min-width: 190px; padding: 6px 10px; font-size: 12.5px; }

    /* Interactive Day Chip Selector */
    .day-chips { display: flex; flex-wrap: wrap; gap: 6px; min-height: 36px; padding: 8px; border: 1px solid #c9cccf; border-radius: 8px; background: #fafbfb; margin-bottom: 8px; align-items: center; }
    .day-chip { display: inline-flex; align-items: center; gap: 6px; background: #202223; color: #fff; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .day-chip button { background: none; border: 0; color: #fff; font-size: 14px; line-height: 1; cursor: pointer; padding: 0; opacity: 0.85; }
    .day-chip button:hover { opacity: 1; }
    .day-add-row { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
    .day-add-row input { width: 120px; }
    .quick-days { display: flex; flex-wrap: wrap; gap: 5px; }
    .quick-day-btn { border: 1px solid #d1d5db; background: #fff; color: #374151; border-radius: 6px; padding: 3px 8px; font-size: 11.5px; font-weight: 600; cursor: pointer; }
    .quick-day-btn.selected { background: var(--ok-bg); color: var(--ok-text); border-color: #95c9b4; }
    .day-pill-sm { display: inline-block; background: #eef1f3; color: #202223; padding: 2px 7px; border-radius: 6px; font-size: 11.5px; font-weight: 600; margin: 1px 3px 1px 0; }

    /* Slide-Over Side Drawer */
    .drawer-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.45); z-index: 999; display: none; justify-content: flex-end; }
    .drawer-backdrop.open { display: flex; }
    .drawer { width: 580px; max-width: 96vw; height: 100vh; background: #fff; box-shadow: -8px 0 32px rgba(0,0,0,0.18); display: flex; flex-direction: column; overflow: hidden; }
    .drawer-header { padding: 16px 20px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .drawer-header h2 { margin: 0; font-size: 17px; }
    .drawer-close { border: 0; background: #f1f2f3; width: 32px; height: 32px; border-radius: 8px; font-size: 18px; cursor: pointer; color: #333; }
    .drawer-close:hover { background: #e4e5e7; }
    .drawer-body { padding: 18px 20px; overflow-y: auto; flex: 1; }
    .drawer-footer { padding: 14px 20px; border-top: 1px solid var(--border); display: flex; justify-content: flex-end; gap: 10px; background: #fafbfb; }
    .copy-box { display: flex; align-items: center; gap: 8px; background: #f6f6f7; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; }
    .copy-box code { flex: 1; }
    .hint { font-size: 11.5px; color: var(--muted); margin-top: 4px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="top-nav">
      <div class="nav-tabs">
        <a href="/app/settings" class="nav-tab">Store &amp; Payment Settings</a>
        <a href="/app/automation" class="nav-tab active">DataCX &amp; Event Automation</a>
      </div>
      <span class="shop-pill">${safeShop}</span>
    </div>

    <div id="alertBox" class="banner hidden"></div>

    <div class="sub-tabs">
      <button type="button" class="sub-tab active" data-tab="rules">1. Event Rules</button>
      <button type="button" class="sub-tab" data-tab="datacx">2. DataCX &amp; Storefront Settings</button>
      <button type="button" class="sub-tab" data-tab="preview">3. Timeline &amp; Payload Preview</button>
      <button type="button" class="sub-tab" data-tab="purchases">4. Customer Packages &amp; Credits</button>
      <button type="button" class="sub-tab" data-tab="logs">5. Queue &amp; Delivery Logs</button>
    </div>

    <!-- TAB 1: EVENT RULES (SEPARATED PACKAGE vs CONSULTATION + SIDE DRAWER) -->
    <div class="panel active" id="panel-rules">
      <div class="card">
        <div class="scope-bar">
          <div>
            <h2 style="margin-bottom:4px;">DataCX Event Rules</h2>
            <p class="desc" style="margin:0;">Configure package day-wise schedules and consultation lifecycle events. Brevo handles email templates and communication conditions using these live properties.</p>
          </div>
          <div class="segmented" role="tablist">
            <button type="button" class="seg-btn active" id="scopePackageBtn" data-scope="package">Package Events (<span id="pkgRuleCount">0</span>)</button>
            <button type="button" class="seg-btn" id="scopeConsultationBtn" data-scope="consultation">Consultation Events (<span id="consRuleCount">0</span>)</button>
          </div>
        </div>

        <div class="filter-row">
          <div id="pkgFilterWrap" style="display:flex;align-items:center;gap:6px;">
            <label for="filterPackage" style="margin:0;font-size:12px;">Package:</label>
            <select id="filterPackage"><option value="">All Packages</option></select>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <label for="filterService" style="margin:0;font-size:12px;">Service:</label>
            <select id="filterService"><option value="">All Services</option></select>
          </div>
          <div style="margin-left:auto;" class="actions-row">
            <button type="button" class="btn-sec" id="syncConfigDatacxBtn">Sync Config to DataCX</button>
            <button type="button" class="btn-sec" id="seedPkgTemplatesBtn">Load 3-Month &amp; 6-Month Templates</button>
            <button type="button" class="btn-sec hidden" id="seedConsTemplatesBtn">Load Consultation Templates</button>
            <button type="button" class="btn" id="newRuleBtn">+ Create Event Rule</button>
          </div>
        </div>

        <div style="overflow-x:auto;">
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>Rule &amp; Event Name</th>
                <th id="colTargetHeader">Package &amp; Target Service</th>
                <th>Trigger &amp; Days</th>
                <th>Team</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="rulesTableBody"><tr><td colspan="6">Loading rules...</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- TAB 2: DATACX & STOREFRONT SETTINGS -->
    <div class="panel" id="panel-datacx">
      <div class="card">
        <h2>DataCX Event Tracking &amp; Storefront URLs</h2>
        <p class="desc">Configure per-store DataCX endpoint, encrypted credentials, and the customer-facing domain used for dynamic consultation booking links.</p>
        <form id="datacxForm">
          <div class="field">
            <label for="datacxDeliveryMode">DataCX Automatic Event Delivery Mode</label>
            <select id="datacxDeliveryMode">
              <option value="off">Disabled (Production OFF — manual Test button only)</option>
              <option value="test">Safe Test Delivery Mode (Production OFF — sends real purchase/booking events tagged is_test_event: true)</option>
              <option value="live">Live Production Delivery (Production ON)</option>
            </select>
            <div class="hint">Keep on <strong>Disabled</strong> or <strong>Safe Test Delivery Mode</strong> during Stripe Test / PayPal Sandbox testing so production Brevo automations are never triggered prematurely.</div>
          </div>
          <div class="grid">
            <div class="field">
              <label for="storefrontDomain">Customer-Facing Storefront Domain *</label>
              <input id="storefrontDomain" type="url" placeholder="https://mapi.com" />
              <div class="hint">Used for all dynamic booking links in DataCX &amp; Brevo emails instead of <code>.myshopify.com</code>.</div>
            </div>
            <div class="field">
              <label for="bookingPagePath">Storefront Booking Page Path</label>
              <input id="bookingPagePath" type="text" placeholder="/pages/booking-appointment" />
              <div class="hint" id="bookingUrlPreviewHint">Example: https://mapi.com/pages/booking-appointment?service_id=2&amp;pkg_token=...</div>
            </div>
          </div>
          <div class="grid">
            <div class="field">
              <label for="datacxEndpoint">DataCX Track Endpoint</label>
              <input id="datacxEndpoint" type="url" placeholder="https://cdp.d8a.cx/v1/track" />
            </div>
            <div class="field">
              <label for="datacxAuthHeader">DataCX Authorization Header or Write Key (Encrypted at rest)</label>
              <input id="datacxAuthHeader" type="password" placeholder="Basic ... or raw write key" autocomplete="new-password" />
              <div style="font-size:12px;color:#5c5f62;margin-top:4px;display:flex;justify-content:space-between;">
                <span id="datacxAuthStatus">Not saved</span>
                <label style="font-weight:400;margin:0;"><input type="checkbox" id="clearDatacxAuth" /> Clear saved credential</label>
              </div>
            </div>
          </div>
          <div class="actions-row">
            <button type="submit" class="btn" id="saveDatacxBtn">Save Settings</button>
            <button type="button" class="btn-sec" id="sendTestEventBtn">Send Test Event to DataCX</button>
          </div>
        </form>
        <pre id="testEventOut" class="hidden"></pre>
      </div>

      <div class="card">
        <h2>SimplyBook Lifecycle Webhook</h2>
        <p class="desc">Register this URL in SimplyBook Admin (API / Webhooks) to receive real-time booking confirmation, reschedule, and cancellation events (including automatic package credit refunds on cancellation).</p>
        <div class="copy-box">
          <code id="simplybookWebhookUrl">${simplybookWebhookUrl}</code>
          <button type="button" class="btn-sec" onclick="copyVal(document.getElementById('simplybookWebhookUrl').textContent)">Copy</button>
        </div>
      </div>
    </div>

    <!-- TAB 3: TIMELINE & PAYLOAD PREVIEW -->
    <div class="panel" id="panel-preview">
      <div class="card">
        <h2>Automation Timeline &amp; Payload Preview</h2>
        <p class="desc">Preview exact configured notification days, calendar-month expiry, storefront booking URLs, and full DataCX JSON payloads without sending live events.</p>
        <div class="grid-3">
          <div class="field">
            <label for="prevPackageId">Package</label>
            <select id="prevPackageId"></select>
          </div>
          <div class="field">
            <label for="prevStartDate">Sample Start Date</label>
            <input id="prevStartDate" type="date" />
          </div>
          <div class="field" style="display:flex;align-items:flex-end;">
            <button type="button" class="btn" id="runPreviewBtn">Generate Preview</button>
          </div>
        </div>
        <div id="previewMeta" style="font-size:13px;margin:10px 0;font-weight:600;"></div>
        <div style="overflow-x:auto;">
          <table>
            <thead><tr><th>Day</th><th>Scheduled Date</th><th>Event Name</th><th>Team</th><th>Validity Note</th><th>Payload</th></tr></thead>
            <tbody id="previewTableBody"><tr><td colspan="6">Click Generate Preview to inspect timeline.</td></tr></tbody>
          </table>
        </div>
        <pre id="previewPayloadBox" class="hidden"></pre>
      </div>
    </div>

    <!-- TAB 4: CUSTOMER PACKAGES & CREDITS -->
    <div class="panel" id="panel-purchases">
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <div>
            <h2>Purchased Packages, Credits &amp; Appointments</h2>
            <p class="desc" style="margin:0;">Inspect active customer packages, remaining service credits, storefront booking links, and booked appointments.</p>
          </div>
          <button type="button" class="btn-sec" id="refreshPurchasesBtn">Refresh</button>
        </div>
        <div style="overflow-x:auto;">
          <table>
            <thead><tr><th>Customer</th><th>Package &amp; Validity</th><th>Payment &amp; Coupon</th><th>Credits &amp; Booking Links</th><th>Appointments</th><th>Status &amp; Actions</th></tr></thead>
            <tbody id="purchasesTableBody"><tr><td colspan="6">Loading purchases...</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- TAB 5: SCHEDULED EVENTS & DATACX LOGS -->
    <div class="panel" id="panel-logs">
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <div>
            <h2>DataCX Event Delivery &amp; Config Sync (Brevo-Managed Automation)</h2>
            <p class="desc" style="margin:0;">Day-wise backend timers are disabled — Brevo manages scheduled automations using the rules, live credits, and lifecycle events delivered to DataCX on purchase, confirmation, reschedule, cancellation, and config sync.</p>
          </div>
          <div class="actions-row">
            <button type="button" class="btn-sec" id="runSchedulerBtn">Sync Config Now</button>
            <button type="button" class="btn-sec" id="refreshLogsBtn">Refresh</button>
          </div>
        </div>
        <div style="overflow-x:auto;">
          <table>
            <thead><tr><th>Status</th><th>Event Name</th><th>Day</th><th>Scheduled For</th><th>Attempts / Error</th><th>Action</th></tr></thead>
            <tbody id="scheduledTableBody"><tr><td colspan="6">Loading queue...</td></tr></tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h2>DataCX Delivery Logs</h2>
        <div style="overflow-x:auto;">
          <table>
            <thead><tr><th>Result</th><th>Event</th><th>HTTP</th><th>Sent At</th><th>Error / Response</th><th>Retry</th></tr></thead>
            <tbody id="logsTableBody"><tr><td colspan="6">Loading logs...</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>
  </div>

  <!-- SLIDE-OVER SIDE DRAWER FOR CREATE / EDIT / DUPLICATE RULE -->
  <div class="drawer-backdrop" id="ruleDrawerBackdrop">
    <div class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawerTitle">
      <div class="drawer-header">
        <h2 id="drawerTitle">Create Event Rule</h2>
        <button type="button" class="drawer-close" id="closeDrawerBtn" aria-label="Close">&times;</button>
      </div>
      <div class="drawer-body">
        <form id="ruleForm">
          <input type="hidden" id="ruleId" />
          <div class="grid">
            <div class="field">
              <label for="ruleScope">Event Category</label>
              <select id="ruleScope">
                <option value="package">Package Event</option>
                <option value="consultation">Consultation Event</option>
              </select>
            </div>
            <div class="field">
              <label for="ruleTriggerRef">Trigger Reference</label>
              <select id="ruleTriggerRef"></select>
            </div>
          </div>

          <div class="grid">
            <div class="field">
              <label for="ruleName">Rule Name *</label>
              <input id="ruleName" type="text" required placeholder="e.g. 3 Month Program — Follow-Up Reminders" />
            </div>
            <div class="field">
              <label for="ruleEventName">DataCX Event Name *</label>
              <input id="ruleEventName" type="text" required placeholder="e.g. package_followup_booking_reminder" />
            </div>
          </div>

          <div class="grid">
            <div class="field" id="drawerPkgWrap">
              <label for="rulePackageId">Target Package (Dynamic from SimplyBook)</label>
              <select id="rulePackageId"><option value="">All Packages</option></select>
            </div>
            <div class="field">
              <label for="ruleServiceId">Target Service (Optional)</label>
              <select id="ruleServiceId"><option value="">All Services / Auto</option></select>
            </div>
          </div>

          <!-- Simple Day Chip Selector (shown for day-offset triggers) -->
          <div class="field" id="drawerDaysWrap">
            <label>Notification Days (Add one or multiple days)</label>
            <div class="day-chips" id="dayChipsContainer"></div>
            <div class="day-add-row">
              <input type="number" id="newDayInput" min="0" max="3650" placeholder="Day # (e.g. 10)" />
              <button type="button" class="btn-sec" id="addDayBtn">+ Add Day</button>
            </div>
            <div class="hint" style="margin-bottom:6px;">Quick toggle common program days:</div>
            <div class="quick-days" id="quickDaysRow"></div>
            <div class="grid" style="margin-top:10px;">
              <div class="field" style="margin:0;">
                <label for="ruleRangeEndDay">Day Range End (Optional, e.g. 1 for Day 0&ndash;1)</label>
                <input id="ruleRangeEndDay" type="number" min="0" max="3650" placeholder="Leave blank for exact day(s)" />
              </div>
              <div class="field" style="margin:0;">
                <label for="ruleRangeMode">Day Range Behavior (for Brevo)</label>
                <select id="ruleRangeMode">
                  <option value="start_day">Start Day of Range</option>
                  <option value="every_day">Every Day in Range</option>
                  <option value="end_day">End Day of Range</option>
                </select>
              </div>
            </div>
          </div>

          <div class="grid">
            <div class="field" id="drawerSendHourWrap">
              <label for="ruleSendHour">Send Time (Store Timezone Hour, 0–23)</label>
              <input id="ruleSendHour" type="number" min="0" max="23" value="9" />
            </div>
            <div class="field">
              <label for="ruleTeam">Responsible Team</label>
              <input id="ruleTeam" type="text" placeholder="e.g. Customer Care, Vaidya, Health Coach, Brevo" />
            </div>
          </div>

          <div class="field">
            <label for="ruleDesc">Notes (Optional)</label>
            <input id="ruleDesc" type="text" placeholder="Internal note about this event" />
          </div>

          <div class="chk-row">
            <label><input type="checkbox" id="ruleEnabled" checked /> Rule Enabled</label>
            <label id="drawerIncludeUrlsWrap"><input type="checkbox" id="ruleIncludeUrls" checked /> Include Dynamic Service Booking URLs</label>
          </div>

          <div class="field">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
              <label style="margin:0;">Custom Event Properties (Dynamic or Static)</label>
              <button type="button" class="btn-sec" id="addPropBtn">+ Add Property</button>
            </div>
            <div id="propMappingsWrap"></div>
          </div>
        </form>
      </div>
      <div class="drawer-footer">
        <button type="button" class="btn-sec" id="cancelDrawerBtn">Cancel</button>
        <button type="submit" form="ruleForm" class="btn" id="saveRuleBtn">Save Event Rule</button>
      </div>
    </div>
  </div>

  <script>
    const DYNAMIC_FIELDS = ${fieldsJson};
    const QUICK_DAYS = [0, 1, 2, 3, 5, 10, 15, 25, 30, 45, 60, 75, 90, 91, 100, 105, 135, 145, 150, 160, 165, 180, 181];
    const PACKAGE_TRIGGERS = [
      { value: 'purchase_date', label: 'Purchase Date (Day Offset)', supportsDays: true },
      { value: 'package_start_date', label: 'Package Start Date (Day Offset)', supportsDays: true },
      { value: 'appointment_date', label: 'Appointment Date (Day Offset)', supportsDays: true },
      { value: 'appointment_booked', label: 'Immediate: Appointment Booked', supportsDays: false },
      { value: 'booking_rescheduled', label: 'Immediate: Appointment Rescheduled', supportsDays: false },
      { value: 'booking_cancelled', label: 'Immediate: Appointment Cancelled', supportsDays: false },
      { value: 'booking_completed', label: 'Immediate: Appointment Completed', supportsDays: false },
      { value: 'package_credits_updated', label: 'Immediate: Package Credits Updated', supportsDays: false },
      { value: 'package_expired', label: 'Immediate: Package Expired', supportsDays: false },
      { value: 'package_cancelled', label: 'Immediate: Package Cancelled', supportsDays: false },
      { value: 'package_refunded', label: 'Immediate: Package Refunded', supportsDays: false }
    ];
    const CONSULTATION_TRIGGERS = [
      { value: 'booking_confirmed', label: 'Immediate: Consultation Booking Confirmed', supportsDays: false },
      { value: 'booking_rescheduled', label: 'Immediate: Consultation Rescheduled', supportsDays: false },
      { value: 'booking_cancelled', label: 'Immediate: Consultation Cancelled', supportsDays: false },
      { value: 'booking_completed', label: 'Immediate: Consultation Completed', supportsDays: false }
    ];

    let catalog = { packages: [], services: [], timezone: 'America/Chicago', currentDate: '' };
    let rulesCache = [];
    let activeScope = 'package';
    let selectedDays = [0];
    let previewTimelineCache = [];

    function esc(s) {
      return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }
    function showAlert(type, msg) {
      const el = document.getElementById('alertBox');
      el.className = 'banner ' + type;
      el.textContent = msg;
      el.classList.remove('hidden');
    }
    async function api(path, opts = {}) {
      const res = await fetch(path, {
        ...opts,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', ...(opts.headers || {}) }
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || ('Request failed: HTTP ' + res.status));
      return json;
    }

    document.querySelectorAll('.sub-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.sub-tab').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('panel-' + btn.dataset.tab).classList.add('active');
        if (btn.dataset.tab === 'purchases') loadPurchases();
        if (btn.dataset.tab === 'logs') loadQueueAndLogs();
      });
    });

    function setActiveScope(scope) {
      activeScope = scope === 'consultation' ? 'consultation' : 'package';
      document.getElementById('scopePackageBtn').classList.toggle('active', activeScope === 'package');
      document.getElementById('scopeConsultationBtn').classList.toggle('active', activeScope === 'consultation');
      document.getElementById('pkgFilterWrap').classList.toggle('hidden', activeScope !== 'package');
      document.getElementById('seedPkgTemplatesBtn').classList.toggle('hidden', activeScope !== 'package');
      document.getElementById('seedConsTemplatesBtn').classList.toggle('hidden', activeScope !== 'consultation');
      document.getElementById('colTargetHeader').textContent = activeScope === 'package' ? 'Package & Target Service' : 'Target Service';
      renderRules();
    }

    document.getElementById('scopePackageBtn').addEventListener('click', () => setActiveScope('package'));
    document.getElementById('scopeConsultationBtn').addEventListener('click', () => setActiveScope('consultation'));
    document.getElementById('filterPackage').addEventListener('change', renderRules);
    document.getElementById('filterService').addEventListener('change', renderRules);

    function renderDayChips() {
      const uniqueSorted = Array.from(new Set(selectedDays.map(Number).filter((n) => Number.isInteger(n) && n >= 0))).sort((a, b) => a - b);
      selectedDays = uniqueSorted;
      const box = document.getElementById('dayChipsContainer');
      if (!selectedDays.length) {
        box.innerHTML = '<span style="font-size:12px;color:#6d7175;">No days selected yet. Add a day below.</span>';
      } else {
        box.innerHTML = selectedDays.map((d) =>
          '<span class="day-chip">Day ' + d + ' <button type="button" onclick="removeDayChip(' + d + ')" aria-label="Remove Day ' + d + '">&times;</button></span>'
        ).join('');
      }
      document.getElementById('quickDaysRow').innerHTML = QUICK_DAYS.map((d) =>
        '<button type="button" class="quick-day-btn ' + (selectedDays.includes(d) ? 'selected' : '') + '" onclick="toggleQuickDay(' + d + ')">Day ' + d + '</button>'
      ).join('');
    }
    window.removeDayChip = (d) => {
      selectedDays = selectedDays.filter((x) => x !== d);
      renderDayChips();
    };
    window.toggleQuickDay = (d) => {
      if (selectedDays.includes(d)) selectedDays = selectedDays.filter((x) => x !== d);
      else selectedDays.push(d);
      renderDayChips();
    };
    function addDayFromInput() {
      const inp = document.getElementById('newDayInput');
      const val = parseInt(inp.value, 10);
      if (!Number.isInteger(val) || val < 0 || val > 3650) return;
      if (!selectedDays.includes(val)) selectedDays.push(val);
      inp.value = '';
      renderDayChips();
    }
    document.getElementById('addDayBtn').addEventListener('click', addDayFromInput);
    document.getElementById('newDayInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addDayFromInput(); }
    });

    function syncDrawerTriggerOptions(scope, currentTrigger) {
      const list = scope === 'consultation' ? CONSULTATION_TRIGGERS : PACKAGE_TRIGGERS;
      const sel = document.getElementById('ruleTriggerRef');
      sel.innerHTML = list.map((t) => '<option value="' + t.value + '">' + esc(t.label) + '</option>').join('');
      if (currentTrigger && list.some((t) => t.value === currentTrigger)) {
        sel.value = currentTrigger;
      } else {
        sel.value = list[0].value;
      }
      updateDrawerFieldVisibility();
    }

    function updateDrawerFieldVisibility() {
      const scope = document.getElementById('ruleScope').value;
      const trig = document.getElementById('ruleTriggerRef').value;
      const list = scope === 'consultation' ? CONSULTATION_TRIGGERS : PACKAGE_TRIGGERS;
      const meta = list.find((t) => t.value === trig) || { supportsDays: false };

      document.getElementById('drawerPkgWrap').classList.toggle('hidden', scope !== 'package');
      document.getElementById('drawerIncludeUrlsWrap').classList.toggle('hidden', scope !== 'package');
      document.getElementById('drawerDaysWrap').classList.toggle('hidden', !meta.supportsDays);
      document.getElementById('drawerSendHourWrap').classList.toggle('hidden', !meta.supportsDays);
    }

    document.getElementById('ruleScope').addEventListener('change', (e) => syncDrawerTriggerOptions(e.target.value, null));
    document.getElementById('ruleTriggerRef').addEventListener('change', updateDrawerFieldVisibility);

    function addPropRow(mapping = { key: '', mode: 'dynamic', value: 'customer_email' }) {
      const wrap = document.getElementById('propMappingsWrap');
      const div = document.createElement('div');
      div.className = 'prop-row';
      const dynOptions = DYNAMIC_FIELDS.map((f) => '<option value="' + esc(f.key) + '"' + (mapping.value === f.key ? ' selected' : '') + '>' + esc(f.label + ' (' + f.key + ')') + '</option>').join('');
      div.innerHTML =
        '<input type="text" class="pm-key" placeholder="Property key" value="' + esc(mapping.key) + '" />' +
        '<select class="pm-mode"><option value="dynamic"' + (mapping.mode !== 'static' ? ' selected' : '') + '>Dynamic</option><option value="static"' + (mapping.mode === 'static' ? ' selected' : '') + '>Static</option></select>' +
        '<div class="pm-val-wrap"></div>' +
        '<button type="button" class="btn-danger pm-del">&times;</button>';
      const modeSel = div.querySelector('.pm-mode');
      const valWrap = div.querySelector('.pm-val-wrap');
      function renderValInput() {
        if (modeSel.value === 'static') {
          valWrap.innerHTML = '<input type="text" class="pm-val" placeholder="Static text or {{field_name}}" value="' + esc(mapping.value) + '" />';
        } else {
          valWrap.innerHTML = '<select class="pm-val">' + dynOptions + '</select>';
        }
      }
      renderValInput();
      modeSel.addEventListener('change', () => { mapping.value = ''; renderValInput(); });
      div.querySelector('.pm-del').addEventListener('click', () => div.remove());
      wrap.appendChild(div);
    }

    function openRuleDrawer(rule = null, duplicate = false) {
      const scope = rule ? (rule.ruleScope || 'package') : activeScope;
      document.getElementById('drawerTitle').textContent = rule ? (duplicate ? 'Duplicate Event Rule' : 'Edit Event Rule') : ('Create ' + (scope === 'consultation' ? 'Consultation' : 'Package') + ' Event Rule');
      document.getElementById('ruleId').value = rule && !duplicate ? rule.id : '';
      document.getElementById('ruleScope').value = scope;
      syncDrawerTriggerOptions(scope, rule?.triggerReference || (scope === 'consultation' ? 'booking_confirmed' : 'package_start_date'));

      document.getElementById('ruleName').value = rule ? (duplicate ? rule.name + ' (Copy)' : rule.name) : '';
      document.getElementById('ruleEventName').value = rule ? rule.eventName : '';
      document.getElementById('rulePackageId').value = rule?.packageId || '';
      document.getElementById('ruleServiceId').value = rule?.serviceId || '';
      document.getElementById('ruleSendHour').value = rule?.sendHour ?? 9;
      document.getElementById('ruleRangeEndDay').value = (rule?.rangeEndDay !== null && rule?.rangeEndDay !== undefined) ? rule.rangeEndDay : '';
      document.getElementById('ruleRangeMode').value = rule?.rangeMode || 'start_day';
      document.getElementById('ruleTeam').value = rule?.responsibleTeam || '';
      document.getElementById('ruleDesc').value = rule?.description || '';
      document.getElementById('ruleEnabled').checked = rule ? rule.enabled : true;
      document.getElementById('ruleIncludeUrls').checked = rule ? rule.includeBookingUrls : true;

      selectedDays = rule?.dayOffsets?.length ? [...rule.dayOffsets] : [0];
      renderDayChips();

      const wrap = document.getElementById('propMappingsWrap');
      wrap.innerHTML = '';
      (rule?.propertyMappings || []).forEach((m) => addPropRow(m));

      document.getElementById('ruleDrawerBackdrop').classList.add('open');
    }

    function closeRuleDrawer() {
      document.getElementById('ruleDrawerBackdrop').classList.remove('open');
    }

    document.getElementById('closeDrawerBtn').addEventListener('click', closeRuleDrawer);
    document.getElementById('cancelDrawerBtn').addEventListener('click', closeRuleDrawer);
    document.getElementById('ruleDrawerBackdrop').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeRuleDrawer();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeRuleDrawer(); });

    function renderRules() {
      const pkgRules = rulesCache.filter((r) => (r.ruleScope || 'package') === 'package');
      const consRules = rulesCache.filter((r) => r.ruleScope === 'consultation');
      document.getElementById('pkgRuleCount').textContent = pkgRules.length;
      document.getElementById('consRuleCount').textContent = consRules.length;

      const filterPkg = document.getElementById('filterPackage').value;
      const filterSvc = document.getElementById('filterService').value;
      const list = (activeScope === 'consultation' ? consRules : pkgRules).filter((r) => {
        if (activeScope === 'package' && filterPkg && String(r.packageId || '') !== filterPkg) return false;
        if (filterSvc && String(r.serviceId || '') !== filterSvc) return false;
        return true;
      });

      const tb = document.getElementById('rulesTableBody');
      if (!list.length) {
        tb.innerHTML = '<tr><td colspan="6">No ' + esc(activeScope) + ' rules match this filter yet. Click <strong>Load Templates</strong> or <strong>+ Create Event Rule</strong>.</td></tr>';
        return;
      }

      const pkgMap = Object.fromEntries((catalog.packages || []).map((p) => [String(p.id), p.name]));
      const svcMap = Object.fromEntries((catalog.services || []).map((s) => [String(s.id), s.name + (s.duration ? ' (' + s.duration + 'm)' : '')]));
      const trigLabelMap = Object.fromEntries([...PACKAGE_TRIGGERS, ...CONSULTATION_TRIGGERS].map((t) => [t.value, t]));

      tb.innerHTML = list.map((r) => {
        const tMeta = trigLabelMap[r.triggerReference] || { label: r.triggerReference, supportsDays: false };
        const hasRange = r.rangeEndDay !== null && r.rangeEndDay !== undefined && r.dayOffsets && r.dayOffsets.length === 1 && Number(r.rangeEndDay) > Number(r.dayOffsets[0]);
        const daysHtml = tMeta.supportsDays
          ? (hasRange
              ? '<span class="day-pill-sm">Day ' + r.dayOffsets[0] + '&ndash;' + r.rangeEndDay + '</span>'
              : (r.dayOffsets && r.dayOffsets.length
                  ? r.dayOffsets.map((d) => '<span class="day-pill-sm">Day ' + d + '</span>').join('')
                  : '<span class="day-pill-sm">Day 0</span>'))
          : '<span style="color:#5c5f62;font-size:11.5px;">Immediate event</span>';

        const targetCell = activeScope === 'package'
          ? '<strong>' + esc(r.packageId ? (pkgMap[r.packageId] || 'Pkg #' + r.packageId) : 'All Packages') + '</strong><br/><span style="color:#666;">' + esc(r.serviceId ? (svcMap[r.serviceId] || 'Svc #' + r.serviceId) : 'All Services') + '</span>'
          : esc(r.serviceId ? (svcMap[r.serviceId] || 'Svc #' + r.serviceId) : 'All Consultation Services');

        return '<tr>' +
          '<td><span class="badge ' + (r.enabled ? 'ok' : 'muted') + '">' + (r.enabled ? 'Active' : 'Disabled') + '</span></td>' +
          '<td><strong>' + esc(r.name) + '</strong><br/><code>' + esc(r.eventName) + '</code></td>' +
          '<td>' + targetCell + '</td>' +
          '<td><div style="margin-bottom:4px;font-size:12px;">' + esc(tMeta.label.replace(' (Day Offset)', '').replace('Immediate: ', '')) + '</div>' + daysHtml + '</td>' +
          '<td>' + esc(r.responsibleTeam || '—') + '</td>' +
          '<td class="actions-row">' +
            '<button type="button" class="btn-sec" onclick="editRule(\\'' + esc(r.id) + '\\', false)">Edit</button>' +
            '<button type="button" class="btn-sec" onclick="editRule(\\'' + esc(r.id) + '\\', true)">Duplicate</button>' +
            '<button type="button" class="btn-sec" onclick="toggleRule(\\'' + esc(r.id) + '\\')">' + (r.enabled ? 'Disable' : 'Enable') + '</button>' +
            '<button type="button" class="btn-danger" onclick="removeRule(\\'' + esc(r.id) + '\\')">Delete</button>' +
          '</td>' +
        '</tr>';
      }).join('');
    }

    window.editRule = (id, dup) => {
      const r = rulesCache.find((x) => x.id === id);
      if (r) openRuleDrawer(r, dup);
    };
    window.toggleRule = async (id) => {
      const r = rulesCache.find((x) => x.id === id);
      if (!r) return;
      try {
        await api('/api/admin/automation/rules', { method: 'POST', body: JSON.stringify({ ...r, enabled: !r.enabled }) });
        await loadRules();
        showAlert('ok', 'Rule updated.');
      } catch (e) { showAlert('err', e.message); }
    };
    window.removeRule = async (id) => {
      if (!confirm('Delete this event rule?')) return;
      try {
        await api('/api/admin/automation/rules/' + encodeURIComponent(id), { method: 'DELETE' });
        await loadRules();
        showAlert('ok', 'Rule deleted.');
      } catch (e) { showAlert('err', e.message); }
    };

    function updateUrlPreviewHint() {
      const dom = (document.getElementById('storefrontDomain').value.trim() || 'https://mapi.com').replace(/\\/+$/, '');
      const p = document.getElementById('bookingPagePath').value.trim() || '/pages/booking-appointment';
      document.getElementById('bookingUrlPreviewHint').textContent = 'Example: ' + dom + (p.startsWith('/') ? p : '/' + p) + '?service_id=2&pkg_token=...';
    }
    document.getElementById('storefrontDomain').addEventListener('input', updateUrlPreviewHint);
    document.getElementById('bookingPagePath').addEventListener('input', updateUrlPreviewHint);

    async function loadCatalogAndSettings() {
      try {
        const [catRes, setRes] = await Promise.all([
          api('/api/admin/automation/catalog'),
          api('/api/admin/settings')
        ]);
        catalog = catRes;
        const pkgOpts = '<option value="">All Packages</option>' + (catRes.packages || []).map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name + ' (' + p._validity + ')') + '</option>').join('');
        document.getElementById('rulePackageId').innerHTML = pkgOpts;
        document.getElementById('filterPackage').innerHTML = pkgOpts;
        document.getElementById('prevPackageId').innerHTML = (catRes.packages || []).map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('') || '<option value="">No active packages found</option>';
        document.getElementById('prevStartDate').value = catRes.currentDate || new Date().toISOString().slice(0, 10);

        const svcOpts = '<option value="">All Services / Auto</option>' + (catRes.services || []).map((s) => '<option value="' + esc(s.id) + '">' + esc(s.name + (s.duration ? ' (' + s.duration + ' min)' : '') + ' [#' + s.id + ']') + '</option>').join('');
        document.getElementById('ruleServiceId').innerHTML = svcOpts;
        document.getElementById('filterService').innerHTML = svcOpts;

        const s = setRes.settings || {};
        document.getElementById('datacxDeliveryMode').value = s.datacxEnabled ? 'live' : (s.datacxTestMode ? 'test' : 'off');
        document.getElementById('storefrontDomain').value = s.storefrontDomain || '';
        document.getElementById('datacxEndpoint').value = s.datacxEndpoint || 'https://cdp.d8a.cx/v1/track';
        document.getElementById('bookingPagePath').value = s.bookingPagePath || '/pages/booking-appointment';
        document.getElementById('datacxAuthStatus').textContent = s.hasDatacxAuthHeader ? ('Saved: ' + s.datacxAuthHeaderMasked) : 'Not saved';
        updateUrlPreviewHint();
      } catch (e) { showAlert('err', e.message); }
    }

    async function loadRules() {
      const res = await api('/api/admin/automation/rules');
      rulesCache = res.rules || [];
      renderRules();
    }

    async function loadPurchases() {
      const tb = document.getElementById('purchasesTableBody');
      try {
        const res = await api('/api/admin/automation/purchases');
        const list = res.purchases || [];
        if (!list.length) { tb.innerHTML = '<tr><td colspan="6">No package purchases recorded yet.</td></tr>'; return; }
        tb.innerHTML = list.map((p) => {
          const credsHtml = (p.credits || []).map((c) => {
            const url = p.bookingUrls?.byServiceId?.[c.serviceId] || '';
            return '<div style="margin-bottom:5px;"><strong>' + esc(c.serviceName) + ':</strong> ' + c.remainingQty + '/' + c.totalQty + ' left' +
              (url ? ' <button type="button" class="btn-sec" style="padding:2px 6px;font-size:11px;" onclick="copyVal(\\'' + esc(url) + '\\')">Copy Link</button>' : '') + '</div>';
          }).join('');
          const redsHtml = (p.redemptions || []).length
            ? (p.redemptions || []).map((r) => '<div style="margin-bottom:4px;"><code>' + esc(r.bookingCode || r.bookingId) + '</code> ' + esc(r.appointmentDate || '') + ' ' + esc(r.appointmentTime || '') + ' <span class="badge ' + (r.status === 'confirmed' || r.status === 'completed' ? 'ok' : 'muted') + '">' + esc(r.status) + '</span></div>').join('')
            : '<span style="color:#666;">None booked yet</span>';
          return '<tr>' +
            '<td><strong>' + esc(p.customerName) + '</strong><br/>' + esc(p.customerEmail) + '<br/><span style="color:#666;">' + esc(p.customerPhone) + '</span></td>' +
            '<td><strong>' + esc(p.packageName) + '</strong><br/>' + esc(p.startDate) + ' &rarr; ' + esc(p.expiryDate) +
              (p.simplybookInvoiceId ? '<br/><span style="color:#666;">SB Inv #' + esc(p.simplybookInvoiceId) + (p.simplybookInstanceId ? ' &bull; Inst #' + esc(p.simplybookInstanceId) : '') + '</span>' : '') + '</td>' +
            '<td>' + esc(p.currency) + ' ' + Number(p.paidAmount || p.finalAmount || 0).toFixed(2) + '<br/>' + esc(p.paymentMethod) + ' (' + esc(p.paymentStatus) + ')' + (p.couponApplied ? '<br/><span class="badge ok">' + esc(p.couponCode) + ' -' + esc(p.currency) + ' ' + Number(p.discountAmount || 0).toFixed(2) + '</span>' : '') + '</td>' +
            '<td>' + (credsHtml || '—') + (p.creditsSource ? '<div style="font-size:11px;color:#5c5f62;margin-top:3px;">Source: ' + esc(p.creditsSource) + '</div>' : '') + '</td>' +
            '<td>' + redsHtml + '</td>' +
            '<td><span class="badge ' + (p.status === 'active' ? 'ok' : (p.status === 'pending_payment' ? 'warn' : 'err')) + '">' + esc(p.status) + '</span>' +
              (p.simplybookSyncStatus ? '<br/><span class="badge ' + (p.simplybookSyncStatus === 'synced' ? 'ok' : 'warn') + '" style="margin-top:4px;">SB: ' + esc(p.simplybookSyncStatus) + '</span>' : '') +
              '<div style="margin-top:6px;display:flex;gap:4px;flex-wrap:wrap;">' +
                '<button type="button" class="btn-sec" style="padding:3px 7px;font-size:11px;" onclick="sendPurchaseTestEvent(\\'' + esc(p.id) + '\\')">Send Test DataCX</button>' +
                (p.status === 'active' ? '<button type="button" class="btn-danger" onclick="setPurchaseStatus(\\'' + esc(p.id) + '\\',\\'cancelled\\')">Cancel</button><button type="button" class="btn-danger" onclick="setPurchaseStatus(\\'' + esc(p.id) + '\\',\\'refunded\\')">Refund</button>' : '') +
              '</div></td></tr>';
        }).join('');
      } catch (e) { tb.innerHTML = '<tr><td colspan="6">' + esc(e.message) + '</td></tr>'; }
    }

    window.copyVal = (v) => { navigator.clipboard.writeText(v).then(() => showAlert('ok', 'Copied to clipboard.')); };
    window.sendPurchaseTestEvent = async (id) => {
      try {
        const res = await api('/api/admin/automation/purchases/' + encodeURIComponent(id) + '/test-datacx', { method: 'POST' });
        showAlert(res.delivery?.success ? 'ok' : 'err', res.delivery?.success ? 'Live purchase test event sent to DataCX (is_test_event: true)!' : ('Test delivery failed: ' + (res.delivery?.error || 'Unknown')));
      } catch (e) { showAlert('err', e.message); }
    };
    window.setPurchaseStatus = async (id, status) => {
      if (!confirm('Mark this package as ' + status + ' and cancel all pending future scheduled events?')) return;
      try {
        await api('/api/admin/automation/purchases/' + encodeURIComponent(id) + '/status', { method: 'POST', body: JSON.stringify({ status }) });
        await loadPurchases();
        showAlert('ok', 'Package updated to ' + status + '.');
      } catch (e) { showAlert('err', e.message); }
    };

    async function loadQueueAndLogs() {
      try {
        const [qRes, lRes] = await Promise.all([
          api('/api/admin/automation/scheduled-events'),
          api('/api/admin/automation/logs')
        ]);
        const q = qRes.events || [];
        document.getElementById('scheduledTableBody').innerHTML = q.length
          ? q.map((ev) => '<tr>' +
              '<td><span class="badge ' + (ev.status === 'sent' ? 'ok' : (ev.status === 'failed' ? 'err' : (ev.status === 'pending' ? 'warn' : 'muted'))) + '">' + esc(ev.status) + '</span></td>' +
              '<td><code>' + esc(ev.eventName) + '</code></td>' +
              '<td>' + (ev.programDay != null ? 'Day ' + ev.programDay : '—') + '</td>' +
              '<td>' + esc(ev.scheduledDate) + '<br/><span style="color:#666;">' + esc(ev.scheduledFor) + '</span></td>' +
              '<td>' + ev.attempts + '/' + ev.maxAttempts + (ev.lastError || ev.skipReason ? '<br/><span style="color:#9e2412;">' + esc(ev.lastError || ev.skipReason) + '</span>' : '') + '</td>' +
              '<td>' + (ev.status === 'failed' || ev.status === 'pending' ? '<button type="button" class="btn-sec" onclick="retryScheduled(\\'' + esc(ev.id) + '\\')">Send / Retry</button>' : '—') + '</td>' +
            '</tr>').join('')
          : '<tr><td colspan="6">No scheduled events yet.</td></tr>';

        const logs = lRes.logs || [];
        document.getElementById('logsTableBody').innerHTML = logs.length
          ? logs.map((l) => '<tr>' +
              '<td><span class="badge ' + (l.success ? 'ok' : 'err') + '">' + (l.success ? 'OK' : 'Failed') + '</span>' + (l.isTest ? ' <span class="badge muted">TEST</span>' : '') + '</td>' +
              '<td><code>' + esc(l.eventName) + '</code></td>' +
              '<td>' + (l.httpStatus || 0) + '</td>' +
              '<td>' + esc(l.createdAt) + '</td>' +
              '<td style="max-width:340px;word-break:break-word;">' + esc(l.errorMessage || l.responseBody || '—') + '</td>' +
              '<td>' + (!l.success ? '<button type="button" class="btn-sec" onclick="retryLog(\\'' + esc(l.id) + '\\')">Retry</button>' : '—') + '</td>' +
            '</tr>').join('')
          : '<tr><td colspan="6">No DataCX delivery logs yet.</td></tr>';
      } catch (e) { showAlert('err', e.message); }
    }

    window.retryScheduled = async (id) => {
      try {
        await api('/api/admin/automation/scheduled-events/' + encodeURIComponent(id) + '/retry', { method: 'POST' });
        await loadQueueAndLogs();
        showAlert('ok', 'Scheduled event retry executed.');
      } catch (e) { showAlert('err', e.message); }
    };
    window.retryLog = async (id) => {
      try {
        await api('/api/admin/automation/logs/' + encodeURIComponent(id) + '/retry', { method: 'POST' });
        await loadQueueAndLogs();
        showAlert('ok', 'Delivery retry executed.');
      } catch (e) { showAlert('err', e.message); }
    };

    document.getElementById('newRuleBtn').addEventListener('click', () => openRuleDrawer(null, false));
    document.getElementById('addPropBtn').addEventListener('click', () => addPropRow());

    document.getElementById('ruleForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const scope = document.getElementById('ruleScope').value;
      const propMappings = Array.from(document.querySelectorAll('#propMappingsWrap .prop-row')).map((row) => ({
        key: row.querySelector('.pm-key').value.trim(),
        mode: row.querySelector('.pm-mode').value,
        value: row.querySelector('.pm-val').value
      })).filter((m) => m.key);

      const payload = {
        id: document.getElementById('ruleId').value || undefined,
        ruleScope: scope,
        name: document.getElementById('ruleName').value.trim(),
        eventName: document.getElementById('ruleEventName').value.trim(),
        packageId: scope === 'package' ? (document.getElementById('rulePackageId').value || null) : null,
        serviceId: document.getElementById('ruleServiceId').value || null,
        triggerReference: document.getElementById('ruleTriggerRef').value,
        dayOffsets: selectedDays.length ? selectedDays : [0],
        rangeEndDay: document.getElementById('ruleRangeEndDay').value !== '' ? parseInt(document.getElementById('ruleRangeEndDay').value, 10) : null,
        rangeMode: document.getElementById('ruleRangeMode').value || 'start_day',
        sendHour: parseInt(document.getElementById('ruleSendHour').value, 10) || 9,
        responsibleTeam: document.getElementById('ruleTeam').value.trim(),
        description: document.getElementById('ruleDesc').value.trim(),
        enabled: document.getElementById('ruleEnabled').checked,
        includeBookingUrls: scope === 'package' ? document.getElementById('ruleIncludeUrls').checked : false,
        respectExpiry: false,
        expiryBehavior: 'send_after_expiry',
        skipIfExhausted: false,
        skipIfBooked: false,
        propertyMappings: propMappings
      };

      try {
        await api('/api/admin/automation/rules', { method: 'POST', body: JSON.stringify(payload) });
        closeRuleDrawer();
        await loadRules();
        setActiveScope(scope);
        showAlert('ok', 'Event rule saved.');
      } catch (err) { showAlert('err', err.message); }
    });

    document.getElementById('seedPkgTemplatesBtn').addEventListener('click', async () => {
      if (!confirm('Load editable 3-Month & 6-Month program timeline rules and package lifecycle rules?')) return;
      try {
        const res = await api('/api/admin/automation/rules/seed-templates', { method: 'POST' });
        await loadRules();
        showAlert('ok', 'Loaded ' + res.createdCount + ' editable package event rules.');
      } catch (e) { showAlert('err', e.message); }
    });

    document.getElementById('seedConsTemplatesBtn').addEventListener('click', async () => {
      if (!confirm('Load editable consultation lifecycle rules (confirmed, rescheduled, cancelled, completed)?')) return;
      try {
        const res = await api('/api/admin/automation/rules/seed-consultation-templates', { method: 'POST' });
        await loadRules();
        showAlert('ok', 'Loaded ' + res.createdCount + ' editable consultation event rules.');
      } catch (e) { showAlert('err', e.message); }
    });

    document.getElementById('datacxForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const mode = document.getElementById('datacxDeliveryMode').value;
      try {
        const res = await api('/api/admin/settings', {
          method: 'POST',
          body: JSON.stringify({
            datacxEnabled: mode === 'live',
            datacxTestMode: mode === 'test',
            storefrontDomain: document.getElementById('storefrontDomain').value.trim(),
            datacxEndpoint: document.getElementById('datacxEndpoint').value.trim(),
            bookingPagePath: document.getElementById('bookingPagePath').value.trim(),
            datacxAuthHeader: document.getElementById('datacxAuthHeader').value.trim(),
            clearDatacxAuthHeader: document.getElementById('clearDatacxAuth').checked
          })
        });
        document.getElementById('datacxAuthHeader').value = '';
        document.getElementById('clearDatacxAuth').checked = false;
        document.getElementById('datacxAuthStatus').textContent = res.settings.hasDatacxAuthHeader ? ('Saved: ' + res.settings.datacxAuthHeaderMasked) : 'Not saved';
        updateUrlPreviewHint();
        showAlert('ok', 'DataCX and storefront URL settings saved.');
      } catch (err) { showAlert('err', err.message); }
    });

    document.getElementById('sendTestEventBtn').addEventListener('click', async () => {
      const out = document.getElementById('testEventOut');
      out.classList.remove('hidden');
      out.textContent = 'Sending test event to DataCX...';
      try {
        const res = await api('/api/admin/automation/test-datacx', { method: 'POST', body: JSON.stringify({ packageId: catalog.packages?.[0]?.id || null }) });
        out.textContent = JSON.stringify(res, null, 2);
        showAlert(res.delivery?.success ? 'ok' : 'err', res.delivery?.success ? 'Test event delivered to DataCX!' : ('Test delivery failed: ' + (res.delivery?.error || 'Unknown')));
      } catch (err) {
        out.textContent = err.message;
        showAlert('err', err.message);
      }
    });

    document.getElementById('runPreviewBtn').addEventListener('click', async () => {
      try {
        const res = await api('/api/admin/automation/preview', {
          method: 'POST',
          body: JSON.stringify({
            packageId: document.getElementById('prevPackageId').value,
            startDate: document.getElementById('prevStartDate').value
          })
        });
        previewTimelineCache = res.preview.timeline || [];
        document.getElementById('previewMeta').textContent =
          res.preview.packageName + ' | Start: ' + res.preview.startDate + ' | Calendar Expiry: ' + res.preview.expiryDate + ' (' + res.preview.timezone + ') | Total Scheduled Events: ' + previewTimelineCache.length;
        document.getElementById('previewTableBody').innerHTML = previewTimelineCache.length
          ? previewTimelineCache.map((t, idx) => '<tr>' +
              '<td><strong>Day ' + t.programDay + '</strong></td>' +
              '<td>' + esc(t.scheduledDate) + '</td>' +
              '<td><code>' + esc(t.eventName) + '</code></td>' +
              '<td>' + esc(t.responsibleTeam || '—') + '</td>' +
              '<td>' + (t.afterExpiry ? '<span class="badge muted">After Calendar Expiry</span>' : '<span class="badge ok">Within Validity</span>') + '</td>' +
              '<td><button type="button" class="btn-sec" onclick="showPreviewPayload(' + idx + ')">View JSON</button></td>' +
            '</tr>').join('')
          : '<tr><td colspan="6">No active package rules match this package yet.</td></tr>';
      } catch (e) { showAlert('err', e.message); }
    });
    window.showPreviewPayload = (idx) => {
      const box = document.getElementById('previewPayloadBox');
      box.textContent = JSON.stringify(previewTimelineCache[idx]?.samplePayload || {}, null, 2);
      box.classList.remove('hidden');
    };

    async function triggerConfigSync() {
      try {
        const res = await api('/api/admin/automation/sync-config', { method: 'POST' });
        await loadQueueAndLogs();
        showAlert(res.success ? 'ok' : 'err', res.success
          ? ('Synced ' + (res.rulesCount || 0) + ' editable rule(s) to DataCX for Brevo!')
          : ('Config sync failed: ' + (res.delivery?.error || 'Unknown error')));
      } catch (e) { showAlert('err', e.message); }
    }
    document.getElementById('syncConfigDatacxBtn').addEventListener('click', triggerConfigSync);
    document.getElementById('refreshPurchasesBtn').addEventListener('click', loadPurchases);
    document.getElementById('refreshLogsBtn').addEventListener('click', loadQueueAndLogs);
    document.getElementById('runSchedulerBtn').addEventListener('click', triggerConfigSync);

    (async () => {
      await loadCatalogAndSettings();
      await loadRules();
    })();
  </script>
</body>
</html>`;
}

function createAdminPackagesRouter(rpcDeps) {
    const { callSimplyBook, fetchCompanyDetails } = rpcDeps;
    const router = express.Router();

    async function loadStoreCatalog(storeConfig) {
        const [svcsRes, compRes] = await Promise.allSettled([
            callSimplyBook(storeConfig, 'getEventList', [], true),
            fetchCompanyDetails(storeConfig)
        ]);
        const rawSvcs = svcsRes.status === 'fulfilled' && svcsRes.value ? svcsRes.value : {};
        const packages = await fetchActiveSimplyBookPackages(storeConfig, rawSvcs).catch(() => []);
        const services = (Array.isArray(rawSvcs) ? rawSvcs : Object.values(rawSvcs))
            .filter((s) => s && s.id)
            .map((s) => ({
                id: String(s.id),
                name: String(s.name || '').trim(),
                duration: s.duration !== undefined && s.duration !== null && Number.isFinite(Number(s.duration))
                    ? Number(s.duration)
                    : null
            }));
        const company = compRes.status === 'fulfilled'
            ? compRes.value
            : { timezone: 'UTC', currentDate: new Date().toISOString().slice(0, 10) };

        return { packages, services, company };
    }

    router.get('/app/automation', authenticateAdminEntry, (req, res) => {
        if (!req.adminShop) {
            return res.redirect('/app/settings');
        }
        return res.type('html').send(renderAutomationPage(req.adminShop));
    });

    router.get('/api/admin/automation/catalog', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const { packages, services, company } = await loadStoreCatalog(storeConfig);

            return res.json({
                success: true,
                packages,
                services,
                timezone: company.timezone || 'UTC',
                currentDate: company.currentDate,
                storefrontOrigin: resolveStorefrontOrigin(storeConfig, req.adminShop),
                dynamicFields: AVAILABLE_DYNAMIC_FIELDS
            });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // Automation rules CRUD (supports optional ?scope=package|consultation)
    router.get('/api/admin/automation/rules', requireAdminApiAuth, async (req, res) => {
        try {
            const ruleScope = req.query.scope === 'package' || req.query.scope === 'consultation'
                ? req.query.scope
                : null;
            const rules = await listAutomationRules(req.adminShop, { ruleScope });
            return res.json({ success: true, rules });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    router.post('/api/admin/automation/rules', requireAdminApiAuth, async (req, res) => {
        try {
            const rule = await saveAutomationRule(req.adminShop, req.body || {});
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const catalog = await loadStoreCatalog(storeConfig).catch(() => ({ packages: [], services: [] }));
            const configSync = await syncAutomationConfigToDatacx(storeConfig, {
                packages: catalog.packages,
                services: catalog.services,
                reason: 'rule_saved',
                allowWhenDisabled: false
            }).catch(() => null);
            return res.json({ success: true, rule, configSync: configSync ? { synced: configSync.success, skippedDisabled: configSync.skippedDisabled } : null });
        } catch (error) {
            return res.status(400).json({ success: false, error: error.message });
        }
    });

    router.delete('/api/admin/automation/rules/:ruleId', requireAdminApiAuth, async (req, res) => {
        try {
            const deleted = await deleteAutomationRule(req.adminShop, req.params.ruleId);
            if (!deleted) return res.status(404).json({ success: false, error: 'Rule not found.' });
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const catalog = await loadStoreCatalog(storeConfig).catch(() => ({ packages: [], services: [] }));
            await syncAutomationConfigToDatacx(storeConfig, {
                packages: catalog.packages,
                services: catalog.services,
                reason: 'rule_deleted',
                allowWhenDisabled: false
            }).catch(() => null);
            return res.json({ success: true });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    router.post('/api/admin/automation/rules/seed-templates', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const { packages, services } = await loadStoreCatalog(storeConfig);
            if (!packages.length) {
                return res.status(400).json({ success: false, error: 'No active SimplyBook packages found to generate rules for.' });
            }
            const created = await seedRecommendedProgramRules(req.adminShop, packages);
            await syncAutomationConfigToDatacx(storeConfig, {
                packages,
                services,
                reason: 'templates_seeded',
                allowWhenDisabled: false
            }).catch(() => null);
            return res.json({ success: true, createdCount: created.length, rules: created });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    router.post('/api/admin/automation/rules/seed-consultation-templates', requireAdminApiAuth, async (req, res) => {
        try {
            const created = await seedRecommendedConsultationRules(req.adminShop);
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const catalog = await loadStoreCatalog(storeConfig).catch(() => ({ packages: [], services: [] }));
            await syncAutomationConfigToDatacx(storeConfig, {
                packages: catalog.packages,
                services: catalog.services,
                reason: 'consultation_templates_seeded',
                allowWhenDisabled: false
            }).catch(() => null);
            return res.json({ success: true, createdCount: created.length, rules: created });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // Explicit manual sync of editable rules/days/properties to DataCX (tagged is_test_event when Safe Test or explicit test)
    router.post('/api/admin/automation/sync-config', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const catalog = await loadStoreCatalog(storeConfig).catch(() => ({ packages: [], services: [] }));
            const isTest = !storeConfig.datacxEnabled;
            const result = await syncAutomationConfigToDatacx(storeConfig, {
                packages: catalog.packages,
                services: catalog.services,
                reason: 'manual_admin_sync',
                isTest,
                allowWhenDisabled: true
            });
            return res.json({ success: result.success, ...result });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // Dry-run Timeline & Payload Preview
    router.post('/api/admin/automation/preview', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const { packages, company } = await loadStoreCatalog(storeConfig);
            const pkg = packages.find((p) => String(p.id) === String(req.body?.packageId)) || packages[0] || null;
            const preview = await previewAutomationTimeline(storeConfig, {
                packageObj: pkg,
                startDate: req.body?.startDate || company.currentDate,
                timezone: company.timezone || 'UTC',
                ruleId: req.body?.ruleId || null
            });
            return res.json({ success: true, preview });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // Explicit Admin Test Event Send to DataCX
    router.post('/api/admin/automation/test-datacx', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const { packages, company } = await loadStoreCatalog(storeConfig);
            const pkg = packages.find((p) => String(p.id) === String(req.body?.packageId)) || packages[0] || {
                id: '1', name: 'Test Wellness Program', duration: 3, durationType: 'month', _price: 497, _currency: storeConfig.currency || 'USD', _includedServices: []
            };
            const rule = req.body?.ruleId ? await getAutomationRule(req.body.ruleId, req.adminShop) : null;
            const preview = await previewAutomationTimeline(storeConfig, {
                packageObj: pkg,
                startDate: company.currentDate,
                timezone: company.timezone || 'UTC',
                ruleId: rule?.id || null
            });
            const samplePayload = preview.timeline[0]?.samplePayload || buildDatacxTrackPayload({
                eventName: req.body?.eventName || 'package_test_event',
                storeConfig,
                purchase: {
                    id: 'test_purchase_001',
                    shop: req.adminShop,
                    packageId: String(pkg.id),
                    packageName: pkg.name,
                    packageDuration: pkg.duration,
                    packageDurationType: pkg.durationType,
                    status: 'active',
                    customerName: 'Test Customer',
                    customerEmail: req.body?.testEmail || 'test@example.com',
                    customerPhone: '+15550000000',
                    purchaseDate: company.currentDate,
                    startDate: company.currentDate,
                    expiryDate: preview.expiryDate,
                    storeTimezone: company.timezone || 'UTC',
                    originalPrice: Number(pkg._price || 0),
                    taxAmount: 0,
                    discountAmount: 0,
                    finalAmount: Number(pkg._price || 0),
                    paidAmount: Number(pkg._price || 0),
                    currency: pkg._currency || storeConfig.currency || 'USD',
                    paymentMethod: 'stripe',
                    paymentStatus: 'paid',
                    transactionId: 'cs_test_manual',
                    packageSnapshot: pkg
                },
                credits: (pkg._includedServices || []).map((s) => ({
                    serviceId: s.serviceId,
                    serviceName: s.name,
                    serviceDuration: s.duration ?? null,
                    totalQty: s.qty,
                    usedQty: 0,
                    remainingQty: s.qty
                })),
                redemptions: [],
                rule,
                programDay: 0,
                scheduledDate: company.currentDate,
                isTest: true
            });

            const delivery = await sendDatacxEvent({
                storeConfig,
                payload: samplePayload,
                ruleId: rule?.id || null,
                isTest: true,
                allowWhenDisabled: true
            });

            return res.json({ success: true, payload: samplePayload, delivery });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // Customer purchases, live SimplyBook native credits & booking URLs
    router.get('/api/admin/automation/purchases', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const purchases = await listPackagePurchases(req.adminShop, { limit: 100 });
            const enriched = await Promise.all(purchases.map(async (p) => {
                const [sbState, localReds] = await Promise.all([
                    fetchLiveSimplyBookPackageState(storeConfig, p).catch(() => null),
                    listPackageRedemptions(p.id)
                ]);
                const credits = sbState?.liveCredits || [];
                const redemptions = Array.isArray(sbState?.liveAppointments) && sbState.liveAppointments.length
                    ? sbState.liveAppointments
                    : localReds;
                return {
                    ...p,
                    simplybookClientToken: undefined,
                    credits,
                    creditsSource: sbState?.creditsSource || 'simplybook_snapshot',
                    redemptions,
                    bookingUrls: buildDynamicBookingUrls(storeConfig, p, credits)
                };
            }));
            return res.json({ success: true, purchases: enriched });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // Safe on-demand Test Event from an actual customer purchase (tagged is_test_event: true)
    router.post('/api/admin/automation/purchases/:purchaseId/test-datacx', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const purchase = await getPackagePurchase(req.params.purchaseId, req.adminShop);
            if (!purchase) return res.status(404).json({ success: false, error: 'Package purchase not found.' });

            const [sbState, localReds] = await Promise.all([
                fetchLiveSimplyBookPackageState(storeConfig, purchase).catch(() => null),
                listPackageRedemptions(purchase.id)
            ]);
            const credits = sbState?.liveCredits || [];
            const redemptions = Array.isArray(sbState?.liveAppointments) && sbState.liveAppointments.length
                ? sbState.liveAppointments
                : localReds;

            const payload = buildDatacxTrackPayload({
                eventName: req.body?.eventName || 'package_purchased',
                storeConfig,
                purchase,
                credits,
                creditsSource: sbState?.creditsSource || 'simplybook_snapshot',
                redemptions,
                programDay: 0,
                isTest: true
            });

            const delivery = await sendDatacxEvent({
                storeConfig,
                payload,
                purchaseId: purchase.id,
                isTest: true,
                allowWhenDisabled: true
            });

            return res.json({ success: true, payload, delivery });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    router.post('/api/admin/automation/purchases/:purchaseId/status', requireAdminApiAuth, async (req, res) => {
        try {
            const status = String(req.body?.status || '').trim().toLowerCase();
            if (!['cancelled', 'refunded', 'expired', 'active'].includes(status)) {
                return res.status(400).json({ success: false, error: 'Invalid status.' });
            }
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const result = await handlePackageStatusChange(storeConfig, req.params.purchaseId, status, req.body?.reason || null);
            if (!result) return res.status(404).json({ success: false, error: 'Package purchase not found.' });
            return res.json({ success: true, ...result });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // Scheduled events queue & retry
    router.get('/api/admin/automation/scheduled-events', requireAdminApiAuth, async (req, res) => {
        try {
            const events = await listScheduledEvents(req.adminShop, {
                purchaseId: req.query.purchaseId || null,
                status: req.query.status || null,
                limit: 150
            });
            return res.json({ success: true, events });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    router.post('/api/admin/automation/scheduled-events/:eventId/retry', requireAdminApiAuth, async (req, res) => {
        try {
            const result = await retryScheduledEventNow(req.adminShop, req.params.eventId);
            return res.json({ success: true, result });
        } catch (error) {
            return res.status(error.statusCode || 500).json({ success: false, error: error.message });
        }
    });

    router.post('/api/admin/automation/run-scheduler', requireAdminApiAuth, async (req, res) => {
        try {
            const stats = await processDueScheduledEvents({ shop: req.adminShop, limit: 100 });
            return res.json({ success: true, ...stats });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // DataCX delivery logs & retry
    router.get('/api/admin/automation/logs', requireAdminApiAuth, async (req, res) => {
        try {
            const logs = await listDatacxLogs(req.adminShop, { limit: 100 });
            return res.json({ success: true, logs });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    router.post('/api/admin/automation/logs/:logId/retry', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const delivery = await retryDatacxDeliveryLog(storeConfig, req.params.logId);
            return res.json({ success: true, delivery });
        } catch (error) {
            return res.status(error.statusCode || 500).json({ success: false, error: error.message });
        }
    });

    return router;
}

module.exports = { createAdminPackagesRouter };
