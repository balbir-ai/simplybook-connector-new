const express = require('express');
const {
    getStoreSettings,
    getPublicStoreSettings,
    upsertStoreSettings
} = require('./db');
const {
    listPackagePurchases,
    getServiceCredits,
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
    buildDynamicBookingUrls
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
    handlePackageStatusChange
} = require('./scheduler.service');
const { authenticateAdminEntry, requireAdminApiAuth } = require('./shopify');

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

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DataCX &amp; Package Automation — ${safeShop}</title>
  <style>
    :root { --bg: #f6f6f7; --card: #ffffff; --border: #e1e3e5; --text: #202223; --muted: #5c5f62; --primary: #008060; --primary-hover: #006e52; --danger: #b91c1c; --ok-bg: #e3f1df; --ok-text: #108043; --err-bg: #fbeae5; --err-text: #d72c0d; --warn-bg: #fff5ea; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 24px 16px 64px; }
    .container { max-width: 1120px; margin: 0 auto; }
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
    .field { margin-bottom: 12px; }
    label { display: block; font-size: 12.5px; font-weight: 600; margin-bottom: 4px; }
    input[type="text"], input[type="url"], input[type="password"], input[type="number"], input[type="date"], select, textarea { width: 100%; padding: 8px 10px; border: 1px solid #c9cccf; border-radius: 7px; font-size: 13.5px; background: #fff; }
    .chk-row { display: flex; flex-wrap: wrap; gap: 16px; margin: 8px 0 12px; }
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
    th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid #eceef0; vertical-align: top; }
    th { font-weight: 700; color: #3d4043; background: #fafbfb; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; text-transform: uppercase; }
    .badge.ok { background: var(--ok-bg); color: var(--ok-text); }
    .badge.err { background: var(--err-bg); color: var(--err-text); }
    .badge.warn { background: var(--warn-bg); color: #8a5200; }
    .badge.muted { background: #e8eaed; color: #555; }
    .prop-row { display: grid; grid-template-columns: 1.1fr 0.7fr 1.4fr auto; gap: 8px; margin-bottom: 8px; align-items: center; }
    pre { background: #181a1f; color: #e5e7eb; padding: 12px; border-radius: 8px; font-size: 12px; overflow: auto; max-height: 360px; margin: 10px 0 0; }
    .actions-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  </style>
</head>
<body>
  <div class="container">
    <div class="top-nav">
      <div class="nav-tabs">
        <a href="/app/settings" class="nav-tab">Store &amp; Payment Settings</a>
        <a href="/app/automation" class="nav-tab active">DataCX &amp; Package Automation</a>
      </div>
      <span class="shop-pill">${safeShop}</span>
    </div>

    <div id="alertBox" class="banner hidden"></div>

    <div class="sub-tabs">
      <button type="button" class="sub-tab active" data-tab="rules">1. Automation Rules</button>
      <button type="button" class="sub-tab" data-tab="datacx">2. DataCX &amp; Test Event</button>
      <button type="button" class="sub-tab" data-tab="preview">3. Timeline &amp; Payload Preview</button>
      <button type="button" class="sub-tab" data-tab="purchases">4. Customer Packages &amp; Credits</button>
      <button type="button" class="sub-tab" data-tab="logs">5. Scheduled Queue &amp; Delivery Logs</button>
    </div>

    <!-- TAB 1: AUTOMATION RULES -->
    <div class="panel active" id="panel-rules">
      <div class="card">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px;">
          <div>
            <h2>Package Automation Rules</h2>
            <p class="desc" style="margin:0;">Configure dynamic DataCX events, day offsets, ranges, trigger references, and custom property mappings per package.</p>
          </div>
          <div class="actions-row">
            <button type="button" class="btn-sec" id="seedTemplatesBtn">Load 3-Month &amp; 6-Month Templates</button>
            <button type="button" class="btn" id="newRuleBtn">+ Create Event Rule</button>
          </div>
        </div>
        <div style="overflow-x:auto;">
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>Rule &amp; Event Name</th>
                <th>Package / Service</th>
                <th>Trigger &amp; Day(s)</th>
                <th>Team</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="rulesTableBody"><tr><td colspan="6">Loading rules...</td></tr></tbody>
          </table>
        </div>
      </div>

      <div class="card hidden" id="ruleEditorCard">
        <h2 id="ruleEditorTitle">Create Event Rule</h2>
        <form id="ruleForm">
          <input type="hidden" id="ruleId" />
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
          <div class="grid-3">
            <div class="field">
              <label for="rulePackageId">Target Package (Dynamic from SimplyBook)</label>
              <select id="rulePackageId"><option value="">All Packages</option></select>
            </div>
            <div class="field">
              <label for="ruleServiceId">Target Service (Optional — for booking URL)</label>
              <select id="ruleServiceId"><option value="">Auto / All Included Services</option></select>
            </div>
            <div class="field">
              <label for="ruleTriggerRef">Trigger Reference</label>
              <select id="ruleTriggerRef">
                <option value="purchase_date">Purchase Date</option>
                <option value="package_start_date" selected>Package Start Date</option>
                <option value="appointment_date">Appointment Date</option>
                <option value="package_activated">Immediate: On Package Activated</option>
                <option value="appointment_booked">Immediate: On Appointment Booked</option>
                <option value="package_cancelled">Lifecycle: On Package Cancelled</option>
                <option value="package_refunded">Lifecycle: On Package Refunded</option>
                <option value="package_expired">Lifecycle: On Package Expired</option>
              </select>
            </div>
          </div>
          <div class="grid-3">
            <div class="field">
              <label for="ruleDayOffsets">Notification Day(s) (comma-separated)</label>
              <input id="ruleDayOffsets" type="text" placeholder="e.g. 0 or 10, 25, 100, 145, 160" value="0" />
            </div>
            <div class="field">
              <label for="ruleRangeEndDay">Range End Day (Optional, e.g. 3 for Day 2–3)</label>
              <input id="ruleRangeEndDay" type="number" min="0" max="3650" placeholder="Leave blank if not a range" />
            </div>
            <div class="field">
              <label for="ruleRangeMode">Date Range Execution Behavior</label>
              <select id="ruleRangeMode">
                <option value="start_day">Send on Range Start Day</option>
                <option value="end_day">Send on Range End Day</option>
                <option value="each_day">Send Every Day in Range</option>
                <option value="window_once">Send Once for Window</option>
              </select>
            </div>
          </div>
          <div class="grid-3">
            <div class="field">
              <label for="ruleSendHour">Send Hour (Store Timezone, 0–23)</label>
              <input id="ruleSendHour" type="number" min="0" max="23" value="9" />
            </div>
            <div class="field">
              <label for="ruleTeam">Responsible Team</label>
              <input id="ruleTeam" type="text" placeholder="e.g. Customer Care, Vaidya, Health Coach, Brevo" />
            </div>
            <div class="field">
              <label for="ruleExpiryBehavior">Expiry Date Validation Behavior</label>
              <select id="ruleExpiryBehavior">
                <option value="clamp_to_expiry">Clamp to Package Expiry Date</option>
                <option value="skip">Skip if After Expiry Date</option>
                <option value="send_after_expiry">Send Even After Expiry (e.g. Day 91/181 Feedback)</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label for="ruleDesc">Description / Internal Notes</label>
            <input id="ruleDesc" type="text" placeholder="Optional description" />
          </div>
          <div class="chk-row">
            <label><input type="checkbox" id="ruleEnabled" checked /> Enabled</label>
            <label><input type="checkbox" id="ruleIncludeUrls" checked /> Include Dynamic Service Booking URLs</label>
            <label><input type="checkbox" id="ruleSkipExhausted" /> Skip if Credits Exhausted</label>
            <label><input type="checkbox" id="ruleSkipBooked" /> Skip if Appointment Already Booked</label>
            <label><input type="checkbox" id="ruleRespectExpiry" checked /> Respect Package Expiry</label>
          </div>
          <div class="field">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
              <label style="margin:0;">Custom Event Property Mappings (Added/Overridden on DataCX Payload)</label>
              <button type="button" class="btn-sec" id="addPropBtn">+ Add Property</button>
            </div>
            <div id="propMappingsWrap"></div>
          </div>
          <div class="actions-row" style="margin-top:14px;">
            <button type="submit" class="btn" id="saveRuleBtn">Save Rule</button>
            <button type="button" class="btn-sec" id="cancelRuleBtn">Cancel</button>
          </div>
        </form>
      </div>
    </div>

    <!-- TAB 2: DATACX SETTINGS & TEST -->
    <div class="panel" id="panel-datacx">
      <div class="card">
        <h2>DataCX Event Tracking Configuration</h2>
        <p class="desc">Configure per-store DataCX endpoint and encrypted credentials. All package events are sent directly from the backend (never Shopify Custom Pixels).</p>
        <form id="datacxForm">
          <div class="chk-row">
            <label><input type="checkbox" id="datacxEnabled" /> <strong>Enable Live DataCX Event Delivery for this Store</strong></label>
          </div>
          <div class="grid">
            <div class="field">
              <label for="datacxEndpoint">DataCX Track Endpoint</label>
              <input id="datacxEndpoint" type="url" placeholder="https://cdp.d8a.cx/v1/track" />
            </div>
            <div class="field">
              <label for="bookingPagePath">Storefront Booking Page Path (for Dynamic Service URLs)</label>
              <input id="bookingPagePath" type="text" placeholder="/pages/booking-appointment" />
            </div>
          </div>
          <div class="field">
            <label for="datacxAuthHeader">DataCX Authorization Header or Write Key (Encrypted at rest)</label>
            <input id="datacxAuthHeader" type="password" placeholder="Basic ... or raw write key" autocomplete="new-password" />
            <div style="font-size:12px;color:#5c5f62;margin-top:4px;display:flex;justify-content:space-between;">
              <span id="datacxAuthStatus">Not saved</span>
              <label style="font-weight:400;margin:0;"><input type="checkbox" id="clearDatacxAuth" /> Clear saved credential</label>
            </div>
          </div>
          <div class="actions-row">
            <button type="submit" class="btn" id="saveDatacxBtn">Save DataCX Settings</button>
            <button type="button" class="btn-sec" id="sendTestEventBtn">Send Test Event to DataCX</button>
          </div>
        </form>
        <pre id="testEventOut" class="hidden"></pre>
      </div>
    </div>

    <!-- TAB 3: TIMELINE & PAYLOAD PREVIEW -->
    <div class="panel" id="panel-preview">
      <div class="card">
        <h2>Automation Timeline &amp; Payload Preview</h2>
        <p class="desc">Inspect exact calendar-month expiry validation, day-wise schedule dates, and full DataCX JSON payloads without sending any live events.</p>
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
            <thead><tr><th>Day</th><th>Scheduled Date</th><th>Event Name</th><th>Team</th><th>Notes</th><th>Payload</th></tr></thead>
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
            <h2>Purchased Packages &amp; Service Credits</h2>
            <p class="desc" style="margin:0;">Monitor customer packages, payment &amp; coupon details, allocated service credits, generated dynamic booking links, and cancellations/refunds.</p>
          </div>
          <button type="button" class="btn-sec" id="refreshPurchasesBtn">Refresh</button>
        </div>
        <div style="overflow-x:auto;">
          <table>
            <thead><tr><th>Customer</th><th>Package &amp; Period</th><th>Payment &amp; Coupon</th><th>Activation</th><th>Credits &amp; Links</th><th>Status &amp; Actions</th></tr></thead>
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
            <h2>Scheduled Event Queue</h2>
            <p class="desc" style="margin:0;">Persistent day-wise queue processed automatically via cron.</p>
          </div>
          <div class="actions-row">
            <button type="button" class="btn-sec" id="runSchedulerBtn">Run Due Events Now</button>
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

  <script>
    const DYNAMIC_FIELDS = ${fieldsJson};
    let catalog = { packages: [], services: [], timezone: 'America/Chicago', currentDate: '' };
    let rulesCache = [];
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

    function addPropRow(mapping = { key: '', mode: 'dynamic', value: 'customer_email' }) {
      const wrap = document.getElementById('propMappingsWrap');
      const div = document.createElement('div');
      div.className = 'prop-row';
      const dynOptions = DYNAMIC_FIELDS.map((f) => '<option value="' + esc(f.key) + '"' + (mapping.value === f.key ? ' selected' : '') + '>' + esc(f.label + ' (' + f.key + ')') + '</option>').join('');
      div.innerHTML =
        '<input type="text" class="pm-key" placeholder="Property key" value="' + esc(mapping.key) + '" />' +
        '<select class="pm-mode"><option value="dynamic"' + (mapping.mode !== 'static' ? ' selected' : '') + '>Dynamic Field</option><option value="static"' + (mapping.mode === 'static' ? ' selected' : '') + '>Static / Template</option></select>' +
        '<div class="pm-val-wrap"></div>' +
        '<button type="button" class="btn-danger pm-del">Remove</button>';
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

    function openRuleEditor(rule = null, duplicate = false) {
      document.getElementById('ruleEditorCard').classList.remove('hidden');
      document.getElementById('ruleEditorTitle').textContent = rule ? (duplicate ? 'Duplicate Event Rule' : 'Edit Event Rule') : 'Create Event Rule';
      document.getElementById('ruleId').value = rule && !duplicate ? rule.id : '';
      document.getElementById('ruleName').value = rule ? (duplicate ? rule.name + ' (Copy)' : rule.name) : '';
      document.getElementById('ruleEventName').value = rule ? rule.eventName : '';
      document.getElementById('rulePackageId').value = rule?.packageId || '';
      document.getElementById('ruleServiceId').value = rule?.serviceId || '';
      document.getElementById('ruleTriggerRef').value = rule?.triggerReference || 'package_start_date';
      document.getElementById('ruleDayOffsets').value = rule?.dayOffsets?.length ? rule.dayOffsets.join(', ') : '0';
      document.getElementById('ruleRangeEndDay').value = rule?.rangeEndDay ?? '';
      document.getElementById('ruleRangeMode').value = rule?.rangeMode || 'start_day';
      document.getElementById('ruleSendHour').value = rule?.sendHour ?? 9;
      document.getElementById('ruleTeam').value = rule?.responsibleTeam || '';
      document.getElementById('ruleExpiryBehavior').value = rule?.expiryBehavior || 'clamp_to_expiry';
      document.getElementById('ruleDesc').value = rule?.description || '';
      document.getElementById('ruleEnabled').checked = rule ? rule.enabled : true;
      document.getElementById('ruleIncludeUrls').checked = rule ? rule.includeBookingUrls : true;
      document.getElementById('ruleSkipExhausted').checked = Boolean(rule?.skipIfExhausted);
      document.getElementById('ruleSkipBooked').checked = Boolean(rule?.skipIfBooked);
      document.getElementById('ruleRespectExpiry').checked = rule ? rule.respectExpiry : true;

      const wrap = document.getElementById('propMappingsWrap');
      wrap.innerHTML = '';
      (rule?.propertyMappings || []).forEach((m) => addPropRow(m));
      document.getElementById('ruleEditorCard').scrollIntoView({ behavior: 'smooth' });
    }

    function renderRules() {
      const tb = document.getElementById('rulesTableBody');
      if (!rulesCache.length) {
        tb.innerHTML = '<tr><td colspan="6">No automation rules configured yet. Click <strong>Load 3-Month &amp; 6-Month Templates</strong> or <strong>+ Create Event Rule</strong>.</td></tr>';
        return;
      }
      const pkgMap = Object.fromEntries((catalog.packages || []).map((p) => [String(p.id), p.name]));
      const svcMap = Object.fromEntries((catalog.services || []).map((s) => [String(s.id), s.name]));
      tb.innerHTML = rulesCache.map((r) => {
        const daysTxt = r.rangeEndDay != null && r.dayOffsets.length === 1
          ? ('Day ' + r.dayOffsets[0] + '–' + r.rangeEndDay + ' (' + r.rangeMode + ')')
          : ('Day ' + (r.dayOffsets.length ? r.dayOffsets.join(', ') : '0'));
        return '<tr>' +
          '<td><span class="badge ' + (r.enabled ? 'ok' : 'muted') + '">' + (r.enabled ? 'Active' : 'Disabled') + '</span></td>' +
          '<td><strong>' + esc(r.name) + '</strong><br/><code>' + esc(r.eventName) + '</code></td>' +
          '<td>' + esc(r.packageId ? (pkgMap[r.packageId] || 'Pkg #' + r.packageId) : 'All Packages') + '<br/><span style="color:#666;">' + esc(r.serviceId ? (svcMap[r.serviceId] || 'Svc #' + r.serviceId) : 'All Services') + '</span></td>' +
          '<td>' + esc(r.triggerReference) + '<br/><strong>' + esc(daysTxt) + '</strong></td>' +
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
      if (r) openRuleEditor(r, dup);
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
      if (!confirm('Delete this automation rule?')) return;
      try {
        await api('/api/admin/automation/rules/' + encodeURIComponent(id), { method: 'DELETE' });
        await loadRules();
        showAlert('ok', 'Rule deleted.');
      } catch (e) { showAlert('err', e.message); }
    };

    async function loadCatalogAndSettings() {
      try {
        const [catRes, setRes] = await Promise.all([
          api('/api/admin/automation/catalog'),
          api('/api/admin/settings')
        ]);
        catalog = catRes;
        const pkgOpts = '<option value="">All Packages</option>' + (catRes.packages || []).map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name + ' (' + p._validity + ')') + '</option>').join('');
        document.getElementById('rulePackageId').innerHTML = pkgOpts;
        document.getElementById('prevPackageId').innerHTML = (catRes.packages || []).map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('') || '<option value="">No active packages found</option>';
        document.getElementById('prevStartDate').value = catRes.currentDate || new Date().toISOString().slice(0, 10);

        const svcOpts = '<option value="">Auto / All Included Services</option>' + (catRes.services || []).map((s) => '<option value="' + esc(s.id) + '">' + esc(s.name + ' (#' + s.id + ')') + '</option>').join('');
        document.getElementById('ruleServiceId').innerHTML = svcOpts;

        const s = setRes.settings || {};
        document.getElementById('datacxEnabled').checked = Boolean(s.datacxEnabled);
        document.getElementById('datacxEndpoint').value = s.datacxEndpoint || 'https://cdp.d8a.cx/v1/track';
        document.getElementById('bookingPagePath').value = s.bookingPagePath || '/pages/booking-appointment';
        document.getElementById('datacxAuthStatus').textContent = s.hasDatacxAuthHeader ? ('Saved: ' + s.datacxAuthHeaderMasked) : 'Not saved';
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
            return '<div style="margin-bottom:4px;"><strong>' + esc(c.serviceName) + ':</strong> ' + c.remainingQty + '/' + c.totalQty + ' left' +
              (url ? ' <button type="button" class="btn-sec" style="padding:2px 6px;font-size:11px;" onclick="copyVal(\\'' + esc(url) + '\\')">Copy Link</button>' : '') + '</div>';
          }).join('');
          return '<tr>' +
            '<td><strong>' + esc(p.customerName) + '</strong><br/>' + esc(p.customerEmail) + '<br/><span style="color:#666;">' + esc(p.customerPhone) + '</span></td>' +
            '<td><strong>' + esc(p.packageName) + '</strong><br/>' + esc(p.startDate) + ' &rarr; ' + esc(p.expiryDate) + '</td>' +
            '<td>' + esc(p.currency) + ' ' + Number(p.paidAmount || p.finalAmount || 0).toFixed(2) + '<br/>' + esc(p.paymentMethod) + ' (' + esc(p.paymentStatus) + ')' + (p.couponApplied ? '<br/><span class="badge ok">' + esc(p.couponCode) + ' -' + esc(p.currency) + ' ' + Number(p.discountAmount || 0).toFixed(2) + '</span>' : '') + '</td>' +
            '<td><span class="badge ' + (p.simplybookSyncStatus === 'synced' || p.simplybookSyncStatus === 'phase1_connector_activated' ? 'ok' : 'warn') + '">' + esc(p.simplybookSyncStatus === 'phase1_connector_activated' ? 'Phase 1 Activated' : p.simplybookSyncStatus) + '</span>' + (p.simplybookClientId ? '<br/>Client #' + esc(p.simplybookClientId) : '') + '</td>' +
            '<td>' + (credsHtml || '—') + '</td>' +
            '<td><span class="badge ' + (p.status === 'active' ? 'ok' : (p.status === 'pending_payment' ? 'warn' : 'err')) + '">' + esc(p.status) + '</span><br/>' +
              (p.status === 'active' ? '<div style="margin-top:6px;display:flex;gap:4px;"><button type="button" class="btn-danger" onclick="setPurchaseStatus(\\'' + esc(p.id) + '\\',\\'cancelled\\')">Cancel</button><button type="button" class="btn-danger" onclick="setPurchaseStatus(\\'' + esc(p.id) + '\\',\\'refunded\\')">Refund</button></div>' : '') +
            '</td></tr>';
        }).join('');
      } catch (e) { tb.innerHTML = '<tr><td colspan="6">' + esc(e.message) + '</td></tr>'; }
    }

    window.copyVal = (v) => { navigator.clipboard.writeText(v).then(() => showAlert('ok', 'Booking URL copied to clipboard.')); };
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

    document.getElementById('newRuleBtn').addEventListener('click', () => openRuleEditor(null, false));
    document.getElementById('cancelRuleBtn').addEventListener('click', () => document.getElementById('ruleEditorCard').classList.add('hidden'));
    document.getElementById('addPropBtn').addEventListener('click', () => addPropRow());

    document.getElementById('ruleForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const offsets = document.getElementById('ruleDayOffsets').value.split(',').map((x) => parseInt(x.trim(), 10)).filter(Number.isInteger);
      const propMappings = Array.from(document.querySelectorAll('#propMappingsWrap .prop-row')).map((row) => ({
        key: row.querySelector('.pm-key').value.trim(),
        mode: row.querySelector('.pm-mode').value,
        value: row.querySelector('.pm-val').value
      })).filter((m) => m.key);

      const payload = {
        id: document.getElementById('ruleId').value || undefined,
        name: document.getElementById('ruleName').value.trim(),
        eventName: document.getElementById('ruleEventName').value.trim(),
        packageId: document.getElementById('rulePackageId').value || null,
        serviceId: document.getElementById('ruleServiceId').value || null,
        triggerReference: document.getElementById('ruleTriggerRef').value,
        dayOffsets: offsets.length ? offsets : [0],
        rangeEndDay: document.getElementById('ruleRangeEndDay').value === '' ? null : parseInt(document.getElementById('ruleRangeEndDay').value, 10),
        rangeMode: document.getElementById('ruleRangeMode').value,
        sendHour: parseInt(document.getElementById('ruleSendHour').value, 10) || 9,
        responsibleTeam: document.getElementById('ruleTeam').value.trim(),
        expiryBehavior: document.getElementById('ruleExpiryBehavior').value,
        description: document.getElementById('ruleDesc').value.trim(),
        enabled: document.getElementById('ruleEnabled').checked,
        includeBookingUrls: document.getElementById('ruleIncludeUrls').checked,
        skipIfExhausted: document.getElementById('ruleSkipExhausted').checked,
        skipIfBooked: document.getElementById('ruleSkipBooked').checked,
        respectExpiry: document.getElementById('ruleRespectExpiry').checked,
        propertyMappings: propMappings
      };

      try {
        await api('/api/admin/automation/rules', { method: 'POST', body: JSON.stringify(payload) });
        document.getElementById('ruleEditorCard').classList.add('hidden');
        await loadRules();
        showAlert('ok', 'Automation rule saved.');
      } catch (err) { showAlert('err', err.message); }
    });

    document.getElementById('seedTemplatesBtn').addEventListener('click', async () => {
      if (!confirm('Seed editable automation rules for your active 3-Month and 6-Month SimplyBook packages?')) return;
      try {
        const res = await api('/api/admin/automation/rules/seed-templates', { method: 'POST' });
        await loadRules();
        showAlert('ok', 'Loaded ' + res.createdCount + ' editable program automation rules.');
      } catch (e) { showAlert('err', e.message); }
    });

    document.getElementById('datacxForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/admin/settings', {
          method: 'POST',
          body: JSON.stringify({
            datacxEnabled: document.getElementById('datacxEnabled').checked,
            datacxEndpoint: document.getElementById('datacxEndpoint').value.trim(),
            bookingPagePath: document.getElementById('bookingPagePath').value.trim(),
            datacxAuthHeader: document.getElementById('datacxAuthHeader').value.trim(),
            clearDatacxAuthHeader: document.getElementById('clearDatacxAuth').checked
          })
        });
        document.getElementById('datacxAuthHeader').value = '';
        document.getElementById('clearDatacxAuth').checked = false;
        document.getElementById('datacxAuthStatus').textContent = res.settings.hasDatacxAuthHeader ? ('Saved: ' + res.settings.datacxAuthHeaderMasked) : 'Not saved';
        showAlert('ok', 'DataCX settings saved.');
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
              '<td>' + (t.clampedToExpiry ? '<span class="badge warn">Clamped to Expiry</span>' : 'On Schedule') + '</td>' +
              '<td><button type="button" class="btn-sec" onclick="showPreviewPayload(' + idx + ')">View JSON</button></td>' +
            '</tr>').join('')
          : '<tr><td colspan="6">No active rules match this package yet.</td></tr>';
      } catch (e) { showAlert('err', e.message); }
    });
    window.showPreviewPayload = (idx) => {
      const box = document.getElementById('previewPayloadBox');
      box.textContent = JSON.stringify(previewTimelineCache[idx]?.samplePayload || {}, null, 2);
      box.classList.remove('hidden');
    };

    document.getElementById('refreshPurchasesBtn').addEventListener('click', loadPurchases);
    document.getElementById('refreshLogsBtn').addEventListener('click', loadQueueAndLogs);
    document.getElementById('runSchedulerBtn').addEventListener('click', async () => {
      try {
        const res = await api('/api/admin/automation/run-scheduler', { method: 'POST' });
        await loadQueueAndLogs();
        showAlert('ok', 'Scheduler ran: processed=' + res.processed + ', sent=' + res.sent + ', skipped=' + res.skipped + ', failed=' + res.failed);
      } catch (e) { showAlert('err', e.message); }
    });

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

    // Render DataCX & Package Automation Admin Page
    router.get('/app/automation', authenticateAdminEntry, (req, res) => {
        if (!req.adminShop) {
            return res.redirect('/app/settings');
        }
        return res.type('html').send(renderAutomationPage(req.adminShop));
    });

    // Dynamic catalog (packages + services + timezone) from this store's SimplyBook account
    router.get('/api/admin/automation/catalog', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const [pkgsRes, svcsRes, compRes] = await Promise.allSettled([
                fetchActiveSimplyBookPackages(storeConfig),
                callSimplyBook(storeConfig, 'getEventList', [], true),
                fetchCompanyDetails(storeConfig)
            ]);

            const packages = pkgsRes.status === 'fulfilled' ? pkgsRes.value : [];
            const rawSvcs = svcsRes.status === 'fulfilled' && svcsRes.value ? svcsRes.value : {};
            const services = (Array.isArray(rawSvcs) ? rawSvcs : Object.values(rawSvcs))
                .filter((s) => s && s.id)
                .map((s) => ({ id: String(s.id), name: String(s.name || '').trim() }));
            const company = compRes.status === 'fulfilled' ? compRes.value : { timezone: 'UTC', currentDate: new Date().toISOString().slice(0, 10) };

            return res.json({
                success: true,
                packages,
                services,
                timezone: company.timezone || 'UTC',
                currentDate: company.currentDate,
                dynamicFields: AVAILABLE_DYNAMIC_FIELDS
            });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // Automation rules CRUD
    router.get('/api/admin/automation/rules', requireAdminApiAuth, async (req, res) => {
        try {
            const rules = await listAutomationRules(req.adminShop);
            return res.json({ success: true, rules });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    router.post('/api/admin/automation/rules', requireAdminApiAuth, async (req, res) => {
        try {
            const rule = await saveAutomationRule(req.adminShop, req.body || {});
            return res.json({ success: true, rule });
        } catch (error) {
            return res.status(400).json({ success: false, error: error.message });
        }
    });

    router.delete('/api/admin/automation/rules/:ruleId', requireAdminApiAuth, async (req, res) => {
        try {
            const deleted = await deleteAutomationRule(req.adminShop, req.params.ruleId);
            if (!deleted) return res.status(404).json({ success: false, error: 'Rule not found.' });
            return res.json({ success: true });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    router.post('/api/admin/automation/rules/seed-templates', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const packages = await fetchActiveSimplyBookPackages(storeConfig);
            if (!packages.length) {
                return res.status(400).json({ success: false, error: 'No active SimplyBook packages found to generate rules for.' });
            }
            const created = await seedRecommendedProgramRules(req.adminShop, packages);
            return res.json({ success: true, createdCount: created.length, rules: created });
        } catch (error) {
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // Dry-run Timeline & Payload Preview
    router.post('/api/admin/automation/preview', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const [packages, company] = await Promise.all([
                fetchActiveSimplyBookPackages(storeConfig),
                fetchCompanyDetails(storeConfig)
            ]);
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
            const [packages, company] = await Promise.all([
                fetchActiveSimplyBookPackages(storeConfig).catch(() => []),
                fetchCompanyDetails(storeConfig).catch(() => ({ timezone: 'UTC', currentDate: new Date().toISOString().slice(0, 10) }))
            ]);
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
                    transactionId: 'cs_test_manual'
                },
                credits: (pkg._includedServices || []).map((s) => ({
                    serviceId: s.serviceId,
                    serviceName: s.name,
                    totalQty: s.qty,
                    usedQty: 0,
                    remainingQty: s.qty
                })),
                rule,
                programDay: 0,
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

    // Customer purchases, credits & booking URLs
    router.get('/api/admin/automation/purchases', requireAdminApiAuth, async (req, res) => {
        try {
            const storeConfig = await getStoreSettings(req.adminShop, { allowEnvFallback: false });
            const purchases = await listPackagePurchases(req.adminShop, { limit: 100 });
            const enriched = await Promise.all(purchases.map(async (p) => {
                const [credits, redemptions] = await Promise.all([
                    getServiceCredits(p.id),
                    listPackageRedemptions(p.id)
                ]);
                return {
                    ...p,
                    credits,
                    redemptions,
                    bookingUrls: buildDynamicBookingUrls(storeConfig, p, credits)
                };
            }));
            return res.json({ success: true, purchases: enriched });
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
