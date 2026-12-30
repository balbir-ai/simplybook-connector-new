const { getStoreSettings } = require('./db');
const {
    getPackagePurchase,
    updatePackagePurchase,
    getServiceCredits,
    listPackageRedemptions,
    listAutomationRules,
    getAutomationRule,
    saveAutomationRule,
    enqueueScheduledEvent,
    claimDueScheduledEvents,
    updateScheduledEventStatus,
    cancelPendingScheduledEvents,
    getScheduledEvent
} = require('./packages.db');
const { addDaysIso, calculateCalendarExpiryDate } = require('./simplybook-packages.service');
const { buildDatacxTrackPayload, sendDatacxEvent } = require('./datacx.service');

const RETRY_BACKOFF_MINUTES = [5, 15, 60, 240, 720];

function getTodayInTimezone(tz) {
    const now = new Date();
    if (tz) {
        try {
            const iso = new Intl.DateTimeFormat('en-CA', {
                timeZone: tz,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            }).format(now);
            if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
        } catch {}
    }
    return now.toISOString().slice(0, 10);
}

/**
 * Converts a local wall-clock date (YYYY-MM-DD) + hour (0-23) in an IANA timezone
 * into an exact UTC Date ISO string (DST-safe).
 */
function localDateHourToUtcIso(isoDate, hour = 9, timeZone = 'UTC') {
    const [y, m, d] = String(isoDate).split('-').map(Number);
    const targetHour = Math.min(23, Math.max(0, Number(hour) || 0));
    const guessUtc = new Date(Date.UTC(y, m - 1, d, targetHour, 0, 0));

    if (!timeZone || timeZone === 'UTC') {
        return guessUtc.toISOString();
    }

    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit'
        }).formatToParts(guessUtc);
        const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
        const tzAsUtcMs = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), 0);
        const offsetMs = tzAsUtcMs - guessUtc.getTime();
        return new Date(guessUtc.getTime() - offsetMs).toISOString();
    } catch {
        return guessUtc.toISOString();
    }
}

/**
 * Expands a rule's configured dayOffsets + optional rangeEndDay + rangeMode into
 * concrete program day offsets to schedule.
 */
function expandRuleDayOffsets(rule) {
    const baseDays = Array.isArray(rule.dayOffsets) ? rule.dayOffsets.map(Number).filter(Number.isFinite) : [];
    const hasRange = Number.isInteger(rule.rangeEndDay) && baseDays.length === 1 && rule.rangeEndDay > baseDays[0];

    if (!hasRange) {
        return baseDays.map((day) => ({ programDay: day, rangeEndDay: null }));
    }

    const startDay = baseDays[0];
    const endDay = rule.rangeEndDay;
    const mode = rule.rangeMode || 'start_day';

    if (mode === 'end_day') {
        return [{ programDay: endDay, rangeEndDay: endDay }];
    }
    if (mode === 'each_day') {
        const out = [];
        for (let d = startDay; d <= endDay; d++) {
            out.push({ programDay: d, rangeEndDay: endDay });
        }
        return out;
    }
    // 'start_day' or 'window_once'
    return [{ programDay: startDay, rangeEndDay: endDay }];
}

function ruleMatchesPackage(rule, packageId) {
    if (!rule || !rule.enabled) return false;
    if (!rule.packageId) return true;
    return String(rule.packageId) === String(packageId);
}

/**
 * Computes scheduled occurrences for a single rule against a package purchase (or appointment).
 * Explicitly validates calendar-month expiry dates against day offsets!
 */
function computeRuleScheduleEntries(rule, purchase, { redemption = null } = {}) {
    const tz = purchase.storeTimezone || 'UTC';
    const ref = rule.triggerReference || 'package_start_date';
    let baseDate = null;

    if (ref === 'purchase_date' || ref === 'package_activated') {
        baseDate = purchase.purchaseDate || getTodayInTimezone(tz);
    } else if (ref === 'package_start_date') {
        baseDate = purchase.startDate;
    } else if (ref === 'appointment_date' || ref === 'appointment_booked') {
        baseDate = redemption?.appointmentDate || null;
    } else {
        return [];
    }

    if (!baseDate) return [];

    const immediateTriggers = new Set(['package_activated', 'appointment_booked']);
    if (immediateTriggers.has(ref)) {
        const nowIso = new Date().toISOString();
        return [{
            programDay: 0,
            scheduledDate: baseDate,
            scheduledFor: nowIso,
            clampedToExpiry: false,
            immediate: true
        }];
    }

    const expanded = expandRuleDayOffsets(rule);
    const entries = [];

    for (const item of expanded) {
        let scheduledDate = addDaysIso(baseDate, item.programDay);
        let clampedToExpiry = false;

        // Validate scheduled date against actual calendar-month package expiry
        if (rule.respectExpiry !== false && purchase.expiryDate && scheduledDate > purchase.expiryDate) {
            if (rule.expiryBehavior === 'skip') {
                continue;
            }
            if (rule.expiryBehavior !== 'send_after_expiry') {
                scheduledDate = purchase.expiryDate;
                clampedToExpiry = true;
            }
        }

        // Day 0 on purchase_date or when start_date === today fires immediately on activation
        const todayStore = getTodayInTimezone(tz);
        const isImmediateDay0 = item.programDay === 0 && scheduledDate <= todayStore;
        const scheduledFor = isImmediateDay0
            ? new Date().toISOString()
            : localDateHourToUtcIso(scheduledDate, rule.sendHour ?? 9, tz);

        entries.push({
            programDay: item.programDay,
            scheduledDate,
            scheduledFor,
            clampedToExpiry,
            immediate: isImmediateDay0
        });
    }

    return entries;
}

/**
 * Enqueues all applicable automation rules when a package is activated, and
 * immediately dispatches Day 0 / package_activated events if due now.
 */
async function scheduleEventsForPackagePurchase(storeConfig, purchase, { dispatchImmediate = true } = {}) {
    const shop = storeConfig.shop || purchase.shop;
    const rules = await listAutomationRules(shop, { enabledOnly: true });
    const created = [];

    for (const rule of rules) {
        if (!ruleMatchesPackage(rule, purchase.packageId)) continue;
        if (!['purchase_date', 'package_start_date', 'package_activated'].includes(rule.triggerReference)) {
            continue;
        }

        const entries = computeRuleScheduleEntries(rule, purchase);
        for (const entry of entries) {
            const dedupeKey = `${shop}:${purchase.id}:${rule.id}:day:${entry.programDay}`;
            const { inserted, event } = await enqueueScheduledEvent({
                shop,
                purchaseId: purchase.id,
                ruleId: rule.id,
                redemptionId: null,
                dedupeKey,
                eventName: rule.eventName,
                programDay: entry.programDay,
                scheduledDate: entry.scheduledDate,
                scheduledFor: entry.scheduledFor
            });
            if (inserted && event) {
                created.push(event);
            }
        }
    }

    let dispatched = { processed: 0, sent: 0, failed: 0, skipped: 0 };
    if (dispatchImmediate && created.some((e) => new Date(e.scheduledFor).getTime() <= Date.now())) {
        dispatched = await processDueScheduledEvents({ shop, limit: 50 });
    }

    return { scheduledCount: created.length, scheduledEvents: created, dispatched };
}

/**
 * Enqueues & dispatches appointment-triggered automation rules when a customer
 * books an appointment using a package credit.
 */
async function scheduleEventsForAppointment(storeConfig, purchase, redemption, { dispatchImmediate = true } = {}) {
    const shop = storeConfig.shop || purchase.shop;
    const rules = await listAutomationRules(shop, { enabledOnly: true });
    const created = [];

    for (const rule of rules) {
        if (!ruleMatchesPackage(rule, purchase.packageId)) continue;
        if (rule.serviceId && String(rule.serviceId) !== String(redemption.serviceId)) continue;
        if (!['appointment_date', 'appointment_booked'].includes(rule.triggerReference)) continue;

        const entries = computeRuleScheduleEntries(rule, purchase, { redemption });
        for (const entry of entries) {
            const dedupeKey = `${shop}:${purchase.id}:${rule.id}:red:${redemption.id}:day:${entry.programDay}`;
            const { inserted, event } = await enqueueScheduledEvent({
                shop,
                purchaseId: purchase.id,
                ruleId: rule.id,
                redemptionId: redemption.id,
                dedupeKey,
                eventName: rule.eventName,
                programDay: entry.programDay,
                scheduledDate: entry.scheduledDate,
                scheduledFor: entry.scheduledFor
            });
            if (inserted && event) created.push(event);
        }
    }

    let dispatched = { processed: 0, sent: 0, failed: 0, skipped: 0 };
    if (dispatchImmediate && created.length > 0) {
        dispatched = await processDueScheduledEvents({ shop, limit: 25 });
    }

    return { scheduledCount: created.length, dispatched };
}

/**
 * Cancels pending future events and fires lifecycle events when a package is
 * cancelled, refunded, or expired.
 */
async function handlePackageStatusChange(storeConfig, purchaseId, newStatus, reason = null) {
    const shop = storeConfig.shop;
    const purchase = await updatePackagePurchase(purchaseId, { status: newStatus });
    if (!purchase) return null;

    let cancelledCount = 0;
    if (newStatus === 'cancelled' || newStatus === 'refunded') {
        cancelledCount = await cancelPendingScheduledEvents(purchaseId, reason || `package_${newStatus}`);
    }

    const triggerName = `package_${newStatus}`;
    const rules = await listAutomationRules(shop, { enabledOnly: true });
    const credits = await getServiceCredits(purchaseId);

    for (const rule of rules) {
        if (!ruleMatchesPackage(rule, purchase.packageId)) continue;
        if (rule.triggerReference !== triggerName) continue;

        const dedupeKey = `${shop}:${purchaseId}:${rule.id}:status:${newStatus}`;
        const { inserted, event } = await enqueueScheduledEvent({
            shop,
            purchaseId,
            ruleId: rule.id,
            dedupeKey,
            eventName: rule.eventName,
            programDay: null,
            scheduledDate: getTodayInTimezone(purchase.storeTimezone),
            scheduledFor: new Date().toISOString()
        });
        if (inserted && event) {
            const payload = buildDatacxTrackPayload({
                eventName: rule.eventName,
                storeConfig,
                purchase,
                credits,
                rule,
                programDay: null
            });
            const res = await sendDatacxEvent({
                storeConfig,
                payload,
                scheduledEventId: event.id,
                purchaseId,
                ruleId: rule.id
            });
            await updateScheduledEventStatus(event.id, {
                status: res.success ? 'sent' : 'failed',
                attempts: 1,
                sentAt: res.success ? new Date().toISOString() : null,
                lastError: res.error || null
            });
        }
    }

    return { purchase, cancelledCount };
}

/**
 * Evaluates a single claimed scheduled event against live package state, credits,
 * expiry, and appointments, then delivers it to DataCX or marks skipped/failed.
 */
async function executeClaimedScheduledEvent(ev) {
    const storeConfig = await getStoreSettings(ev.shop, { allowEnvFallback: false });
    const purchase = await getPackagePurchase(ev.purchaseId, ev.shop);
    if (!purchase) {
        await updateScheduledEventStatus(ev.id, { status: 'cancelled', skipReason: 'purchase_not_found' });
        return { outcome: 'skipped', reason: 'purchase_not_found' };
    }

    if (purchase.status === 'cancelled' || purchase.status === 'refunded') {
        await updateScheduledEventStatus(ev.id, { status: 'cancelled', skipReason: `package_${purchase.status}` });
        return { outcome: 'skipped', reason: `package_${purchase.status}` };
    }

    const rule = await getAutomationRule(ev.ruleId, ev.shop);
    if (!rule || !rule.enabled) {
        await updateScheduledEventStatus(ev.id, { status: 'skipped', skipReason: 'rule_disabled_or_deleted' });
        return { outcome: 'skipped', reason: 'rule_disabled_or_deleted' };
    }

    const todayInStore = getTodayInTimezone(purchase.storeTimezone);
    const isExpiredNow = Boolean(purchase.expiryDate && todayInStore > purchase.expiryDate);
    if (isExpiredNow && purchase.status === 'active') {
        await updatePackagePurchase(purchase.id, { status: 'expired' });
        purchase.status = 'expired';
    }

    if ((purchase.status === 'expired' || isExpiredNow) && rule.respectExpiry !== false) {
        await updateScheduledEventStatus(ev.id, { status: 'skipped', skipReason: 'package_expired' });
        return { outcome: 'skipped', reason: 'package_expired' };
    }

    const [credits, redemptions] = await Promise.all([
        getServiceCredits(purchase.id),
        listPackageRedemptions(purchase.id)
    ]);

    if (rule.skipIfExhausted) {
        const remainingForRule = rule.serviceId
            ? (credits.find((c) => String(c.serviceId) === String(rule.serviceId))?.remainingQty ?? 0)
            : credits.reduce((s, c) => s + Number(c.remainingQty || 0), 0);
        if (remainingForRule <= 0) {
            await updateScheduledEventStatus(ev.id, { status: 'skipped', skipReason: 'credits_exhausted' });
            return { outcome: 'skipped', reason: 'credits_exhausted' };
        }
    }

    if (rule.skipIfBooked) {
        const activeRedemptions = redemptions.filter((r) => r.status === 'confirmed');
        const hasBooking = rule.serviceId
            ? activeRedemptions.some((r) => String(r.serviceId) === String(rule.serviceId) && (!r.appointmentDate || r.appointmentDate >= todayInStore))
            : activeRedemptions.some((r) => !r.appointmentDate || r.appointmentDate >= todayInStore);
        if (hasBooking) {
            await updateScheduledEventStatus(ev.id, { status: 'skipped', skipReason: 'appointment_already_booked' });
            return { outcome: 'skipped', reason: 'appointment_already_booked' };
        }
    }

    const redemption = ev.redemptionId
        ? redemptions.find((r) => r.id === ev.redemptionId) || null
        : (redemptions[0] || null);

    const payload = buildDatacxTrackPayload({
        eventName: ev.eventName || rule.eventName,
        storeConfig,
        purchase,
        credits,
        redemption,
        rule,
        programDay: ev.programDay
    });

    const result = await sendDatacxEvent({
        storeConfig,
        payload,
        scheduledEventId: ev.id,
        purchaseId: purchase.id,
        ruleId: rule.id
    });

    const nextAttempts = (ev.attempts || 0) + 1;
    if (result.success) {
        await updateScheduledEventStatus(ev.id, {
            status: 'sent',
            attempts: nextAttempts,
            sentAt: new Date().toISOString(),
            lastError: null,
            nextRetryAt: null
        });
        return { outcome: 'sent', eventId: ev.id };
    }

    const backoffMins = RETRY_BACKOFF_MINUTES[Math.min(nextAttempts - 1, RETRY_BACKOFF_MINUTES.length - 1)];
    const nextRetryAt = nextAttempts < (ev.maxAttempts || 5)
        ? new Date(Date.now() + backoffMins * 60 * 1000).toISOString()
        : null;

    await updateScheduledEventStatus(ev.id, {
        status: 'failed',
        attempts: nextAttempts,
        lastError: result.error || 'DataCX delivery failed',
        nextRetryAt
    });
    return { outcome: 'failed', eventId: ev.id, error: result.error };
}

/**
 * Main persistent scheduler entrypoint (invoked by Vercel Cron, external cron,
 * Day-0 activation, or Admin "Run Scheduler Now").
 */
async function processDueScheduledEvents({ shop = null, nowDate = new Date(), limit = 50 } = {}) {
    const claimed = await claimDueScheduledEvents({ shop, nowDate, limit });
    const stats = { processed: claimed.length, sent: 0, failed: 0, skipped: 0, details: [] };

    for (const ev of claimed) {
        try {
            const res = await executeClaimedScheduledEvent(ev);
            if (res.outcome === 'sent') stats.sent += 1;
            else if (res.outcome === 'skipped') stats.skipped += 1;
            else stats.failed += 1;
            stats.details.push({ id: ev.id, eventName: ev.eventName, ...res });
        } catch (err) {
            stats.failed += 1;
            await updateScheduledEventStatus(ev.id, {
                status: 'failed',
                attempts: (ev.attempts || 0) + 1,
                lastError: err.message,
                nextRetryAt: new Date(Date.now() + 15 * 60 * 1000).toISOString()
            }).catch(() => {});
            stats.details.push({ id: ev.id, eventName: ev.eventName, outcome: 'failed', error: err.message });
        }
    }

    return stats;
}

async function retryScheduledEventNow(shop, scheduledEventId) {
    const ev = await getScheduledEvent(scheduledEventId, shop);
    if (!ev) {
        const err = new Error('Scheduled event not found for this store.');
        err.statusCode = 404;
        throw err;
    }
    if (ev.status === 'sent') {
        return { outcome: 'already_sent', eventId: ev.id };
    }
    await updateScheduledEventStatus(ev.id, { status: 'processing' });
    return executeClaimedScheduledEvent(ev);
}

/**
 * Generates a dry-run timeline & sample DataCX payload preview for Admin UI.
 */
async function previewAutomationTimeline(storeConfig, { packageObj, startDate, timezone = 'America/Chicago', ruleId = null }) {
    const shop = storeConfig.shop;
    const safeStart = /^\d{4}-\d{2}-\d{2}$/.test(String(startDate || ''))
        ? startDate
        : getTodayInTimezone(timezone);
    const expiryDate = calculateCalendarExpiryDate(
        safeStart,
        packageObj?.duration || 3,
        packageObj?.durationType || 'month'
    );

    const samplePurchase = {
        id: 'preview_purchase_id',
        shop,
        packageId: String(packageObj?.id || '1'),
        packageName: packageObj?.name || 'Sample Wellness Program',
        packageDuration: packageObj?.duration || 3,
        packageDurationType: packageObj?.durationType || 'month',
        status: 'active',
        customerName: 'Sample Customer',
        customerEmail: 'customer@example.com',
        customerPhone: '+15550101234',
        simplybookClientId: '1001',
        simplybookInstanceId: 'inst_preview_1',
        purchaseDate: getTodayInTimezone(timezone),
        startDate: safeStart,
        expiryDate,
        storeTimezone: timezone,
        originalPrice: Number(packageObj?._price ?? 497),
        taxAmount: Number(packageObj?._taxAmount ?? 0),
        discountAmount: 0,
        finalAmount: Number(packageObj?._price ?? 497),
        paidAmount: Number(packageObj?._price ?? 497),
        currency: packageObj?._currency || storeConfig.currency || 'USD',
        couponApplied: false,
        couponCode: '',
        couponTitle: '',
        discountType: '',
        discountValue: 0,
        paymentMethod: 'stripe',
        paymentStatus: 'paid',
        transactionId: 'cs_test_preview'
    };

    const sampleCredits = (packageObj?._includedServices || []).map((s) => ({
        serviceId: String(s.serviceId),
        serviceName: s.name,
        totalQty: Number(s.qty || 1),
        usedQty: 0,
        remainingQty: Number(s.qty || 1)
    }));

    const allRules = await listAutomationRules(shop, { enabledOnly: false });
    const targetRules = ruleId
        ? allRules.filter((r) => r.id === ruleId)
        : allRules.filter((r) => r.enabled && (!r.packageId || String(r.packageId) === String(samplePurchase.packageId)));

    const timeline = [];
    for (const rule of targetRules) {
        const entries = computeRuleScheduleEntries(rule, samplePurchase);
        for (const entry of entries) {
            const samplePayload = buildDatacxTrackPayload({
                eventName: rule.eventName,
                storeConfig,
                purchase: samplePurchase,
                credits: sampleCredits,
                rule,
                programDay: entry.programDay,
                isTest: true
            });
            timeline.push({
                ruleId: rule.id,
                ruleName: rule.name,
                eventName: rule.eventName,
                triggerReference: rule.triggerReference,
                programDay: entry.programDay,
                scheduledDate: entry.scheduledDate,
                scheduledFor: entry.scheduledFor,
                clampedToExpiry: entry.clampedToExpiry,
                responsibleTeam: rule.responsibleTeam,
                samplePayload
            });
        }
    }

    timeline.sort((a, b) => (a.scheduledDate || '').localeCompare(b.scheduledDate || '') || (a.programDay ?? 0) - (b.programDay ?? 0));

    return {
        packageId: samplePurchase.packageId,
        packageName: samplePurchase.packageName,
        startDate: safeStart,
        expiryDate,
        timezone,
        timeline
    };
}

/**
 * Dynamically seeds editable automation rules matching the attached 3-Month & 6-Month
 * wellness program timelines, mapped dynamically onto the store's live SimplyBook packages
 * & services (never hardcoded at runtime—every rule is saved in PostgreSQL and fully editable!).
 */
async function seedRecommendedProgramRules(shop, livePackages = []) {
    const created = [];

    for (const pkg of livePackages) {
        const durMonths = String(pkg.durationType || '').startsWith('month') ? Number(pkg.duration || 0) : 0;
        const svcs = Array.isArray(pkg._includedServices) ? pkg._includedServices : [];
        const initialSvc = svcs.find((s) => !/follow/i.test(s.name)) || svcs[0] || null;
        const followupSvc = svcs.find((s) => /follow/i.test(s.name)) || svcs[1] || initialSvc;
        const slug = String(pkg.name || `pkg_${pkg.id}`).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

        const isSixMonth = durMonths >= 6;
        const isThreeMonth = durMonths > 0 && durMonths < 6;
        if (!isThreeMonth && !isSixMonth) continue;

        const rulesSpec = [
            {
                name: `${pkg.name} — Day 0 Purchase Confirmation & Welcome`,
                eventName: 'package_purchased',
                triggerReference: 'purchase_date',
                dayOffsets: [0],
                serviceId: initialSvc?.serviceId || null,
                responsibleTeam: 'SimplyBook / Brevo',
                description: 'Purchase confirmation, welcome notification, internal Customer Care alert, and initial consultation booking URL.',
                includeBookingUrls: true,
                respectExpiry: true,
                expiryBehavior: 'clamp_to_expiry'
            },
            {
                name: `${pkg.name} — Day 0–1 Welcome Call`,
                eventName: 'package_welcome_call',
                triggerReference: 'package_start_date',
                dayOffsets: [0],
                rangeEndDay: 1,
                rangeMode: 'start_day',
                serviceId: initialSvc?.serviceId || null,
                responsibleTeam: 'Customer Care',
                description: 'Welcome call to introduce the program, explain the process, and assist scheduling the initial consultation.',
                includeBookingUrls: true,
                respectExpiry: true
            },
            {
                name: `${pkg.name} — Day 2–3 Initial Consultation`,
                eventName: 'package_initial_consultation',
                triggerReference: 'package_start_date',
                dayOffsets: [2],
                rangeEndDay: 3,
                rangeMode: 'start_day',
                serviceId: initialSvc?.serviceId || null,
                responsibleTeam: 'Vaidya',
                description: '60-minute initial personalized consultation reminder & booking link.',
                includeBookingUrls: true,
                skipIfExhausted: false,
                respectExpiry: true
            },
            ...(isSixMonth ? [{
                name: `${pkg.name} — Day 3 Complimentary Wellness Kit Dispatch`,
                eventName: 'package_wellness_kit_dispatch',
                triggerReference: 'package_start_date',
                dayOffsets: [3],
                serviceId: null,
                responsibleTeam: 'Customer Care / Shopify',
                description: 'Dispatch complimentary Bio Purification / wellness kit recommended by the Vaidya.',
                includeBookingUrls: false,
                respectExpiry: true
            }] : []),
            {
                name: `${pkg.name} — Day 3–5 Personalized Meal Plan Delivery`,
                eventName: 'package_meal_plan_delivery',
                triggerReference: 'package_start_date',
                dayOffsets: [3],
                rangeEndDay: 5,
                rangeMode: 'start_day',
                serviceId: null,
                responsibleTeam: 'Vaidya',
                description: 'Delivery of personalized meal plan based on the initial consultation.',
                includeBookingUrls: false,
                respectExpiry: true
            },
            {
                name: `${pkg.name} — Follow-Up Consultation Booking Reminders`,
                eventName: 'package_followup_booking_reminder',
                triggerReference: 'package_start_date',
                dayOffsets: isSixMonth ? [10, 25, 100, 145, 160] : [10, 25],
                serviceId: followupSvc?.serviceId || null,
                responsibleTeam: 'Brevo',
                description: 'Email automation reminder with dynamic booking link to schedule the next follow-up consultation.',
                includeBookingUrls: true,
                skipIfExhausted: true,
                respectExpiry: true,
                expiryBehavior: 'clamp_to_expiry'
            },
            {
                name: `${pkg.name} — Health Coach Check-Ins`,
                eventName: 'package_health_coach_checkin',
                triggerReference: 'package_start_date',
                dayOffsets: isSixMonth ? [15, 30, 105, 150, 165] : [15, 30],
                serviceId: followupSvc?.serviceId || null,
                responsibleTeam: 'Health Coach',
                description: 'Health Coach check-in to review wellness routines, answer questions, and confirm upcoming follow-up appointments.',
                includeBookingUrls: true,
                respectExpiry: true,
                expiryBehavior: 'clamp_to_expiry'
            },
            {
                name: `${pkg.name} — Follow-Up Vaidya Consultation Reminders`,
                eventName: 'package_followup_consultation_reminder',
                triggerReference: 'package_start_date',
                dayOffsets: isSixMonth ? [45, 90, 135, 180] : [45, 90],
                serviceId: followupSvc?.serviceId || null,
                responsibleTeam: 'Vaidya',
                description: '30-minute follow-up consultation milestone with automated reminder & booking link.',
                includeBookingUrls: true,
                skipIfExhausted: true,
                respectExpiry: true,
                expiryBehavior: 'clamp_to_expiry'
            },
            {
                name: `${pkg.name} — Customer Care Check-Ins`,
                eventName: 'package_customer_care_checkin',
                triggerReference: 'package_start_date',
                dayOffsets: [60, 75],
                serviceId: followupSvc?.serviceId || null,
                responsibleTeam: 'Customer Care',
                description: 'Customer experience check-in to understand progress, support needs, and confirm upcoming follow-ups.',
                includeBookingUrls: true,
                respectExpiry: true,
                expiryBehavior: 'clamp_to_expiry'
            },
            {
                name: `${pkg.name} — Day ${isSixMonth ? 181 : 91} Program Completion Feedback`,
                eventName: 'package_completion_feedback',
                triggerReference: 'package_start_date',
                dayOffsets: [isSixMonth ? 181 : 91],
                serviceId: null,
                responsibleTeam: 'Customer Care',
                description: 'Program completion feedback and discussion around continued wellness support.',
                includeBookingUrls: false,
                respectExpiry: false,
                expiryBehavior: 'send_after_expiry'
            }
        ];

        for (const spec of rulesSpec) {
            const rule = await saveAutomationRule(shop, {
                ...spec,
                packageId: String(pkg.id),
                enabled: true,
                propertyMappings: [
                    { key: 'program_slug', mode: 'static', value: slug }
                ]
            });
            created.push(rule);
        }
    }

    return created;
}

module.exports = {
    getTodayInTimezone,
    localDateHourToUtcIso,
    expandRuleDayOffsets,
    computeRuleScheduleEntries,
    scheduleEventsForPackagePurchase,
    scheduleEventsForAppointment,
    handlePackageStatusChange,
    processDueScheduledEvents,
    retryScheduledEventNow,
    previewAutomationTimeline,
    seedRecommendedProgramRules
};
