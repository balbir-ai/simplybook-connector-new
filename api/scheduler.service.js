const { getStoreSettings } = require('./db');
const {
    getPackagePurchase,
    updatePackagePurchase,
    listPackageRedemptions,
    updatePackageRedemption,
    listActiveExpiredPurchases,
    listPastConfirmedRedemptions,
    listAutomationRules,
    getAutomationRule,
    saveAutomationRule,
    enqueueScheduledEvent,
    claimDueScheduledEvents,
    updateScheduledEventStatus,
    cancelPendingScheduledEvents,
    getScheduledEvent
} = require('./packages.db');
const {
    addDaysIso,
    calculateCalendarExpiryDate,
    fetchLiveSimplyBookPackageState,
    buildDynamicBookingUrls
} = require('./simplybook-packages.service');
const {
    buildDatacxTrackPayload,
    buildConsultationDatacxPayload,
    buildAutomationConfigPayload,
    sendDatacxEvent
} = require('./datacx.service');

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
    return [{ programDay: startDay, rangeEndDay: endDay }];
}

function ruleMatchesPackage(rule, packageId) {
    if (!rule || !rule.enabled) return false;
    if ((rule.ruleScope || 'package') !== 'package') return false;
    if (!rule.packageId) return true;
    return String(rule.packageId) === String(packageId);
}

function ruleMatchesConsultation(rule, serviceId) {
    if (!rule || !rule.enabled) return false;
    if (rule.ruleScope !== 'consultation') return false;
    if (!rule.serviceId) return true;
    return String(rule.serviceId) === String(serviceId);
}

const IMMEDIATE_PACKAGE_TRIGGERS = new Set([
    'package_activated',
    'appointment_booked',
    'booking_rescheduled',
    'booking_cancelled',
    'booking_completed',
    'package_credits_updated',
    'package_expired',
    'package_cancelled',
    'package_refunded'
]);

/**
 * Computes scheduled occurrences for a single rule against a package purchase (or appointment).
 * Preserves exact configured notification days without silently mutating or clamping them
 * based on package expiry unless a rule explicitly opts into clamping/skipping.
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
        baseDate = redemption?.appointmentDate || getTodayInTimezone(tz);
    } else if (IMMEDIATE_PACKAGE_TRIGGERS.has(ref)) {
        baseDate = getTodayInTimezone(tz);
    } else {
        return [];
    }

    if (!baseDate) return [];

    if (IMMEDIATE_PACKAGE_TRIGGERS.has(ref)) {
        const nowIso = new Date().toISOString();
        return [{
            programDay: 0,
            scheduledDate: baseDate,
            scheduledFor: nowIso,
            clampedToExpiry: false,
            afterExpiry: Boolean(purchase.expiryDate && baseDate > purchase.expiryDate),
            immediate: true
        }];
    }

    const expanded = expandRuleDayOffsets(rule);
    const entries = [];

    for (const item of expanded) {
        let scheduledDate = addDaysIso(baseDate, item.programDay);
        let clampedToExpiry = false;
        const afterExpiry = Boolean(purchase.expiryDate && scheduledDate > purchase.expiryDate);

        // Only alter configured notification days when a rule EXPLICITLY requests expiry clamping/skipping.
        // By default (respectExpiry = false), send on the exact configured day with accurate package_validity_status.
        if (rule.respectExpiry === true && afterExpiry) {
            if (rule.expiryBehavior === 'skip') {
                continue;
            }
            if (rule.expiryBehavior === 'clamp_to_expiry') {
                scheduledDate = purchase.expiryDate;
                clampedToExpiry = true;
            }
        }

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
            afterExpiry,
            immediate: isImmediateDay0
        });
    }

    return entries;
}

function buildPackageScheduleSnapshot(storeConfig, purchase, rules = [], credits = []) {
    const urls = buildDynamicBookingUrls(storeConfig, purchase, credits);
    const configuredRules = [];
    const programSchedule = [];

    for (const rule of rules) {
        if (!ruleMatchesPackage(rule, purchase.packageId)) continue;
        const ruleTargetUrl = rule.includeBookingUrls === false
            ? ''
            : ((rule.serviceId && urls.byServiceId[String(rule.serviceId)]) || urls.primaryUrl || '');
        const normalizedCustomProps = Array.isArray(rule.propertyMappings) ? rule.propertyMappings : [];

        configuredRules.push({
            rule_id: rule.id,
            name: rule.name,
            event_name: rule.eventName,
            rule_scope: rule.ruleScope || 'package',
            enabled: rule.enabled !== false,
            package_id: rule.packageId ? String(rule.packageId) : null,
            service_id: rule.serviceId ? String(rule.serviceId) : null,
            trigger_reference: rule.triggerReference || 'package_start_date',
            configured_days: Array.isArray(rule.dayOffsets) ? rule.dayOffsets : [],
            range_end_day: rule.rangeEndDay ?? null,
            range_mode: rule.rangeMode || 'start_day',
            send_hour: rule.sendHour ?? 9,
            responsible_team: rule.responsibleTeam || '',
            description: rule.description || '',
            include_booking_urls: rule.includeBookingUrls !== false,
            target_booking_url: ruleTargetUrl || null,
            custom_properties: normalizedCustomProps
        });

        if (['purchase_date', 'package_start_date', 'package_activated'].includes(rule.triggerReference)) {
            const entries = computeRuleScheduleEntries(rule, purchase);
            for (const entry of entries) {
                programSchedule.push({
                    day: entry.programDay,
                    range_end_day: rule.rangeEndDay ?? null,
                    range_mode: rule.rangeMode || 'start_day',
                    scheduled_date: entry.scheduledDate,
                    send_hour: rule.sendHour ?? 9,
                    event_name: rule.eventName,
                    rule_name: rule.name,
                    trigger_reference: rule.triggerReference,
                    service_id: rule.serviceId ? String(rule.serviceId) : null,
                    booking_url: ruleTargetUrl,
                    responsible_team: rule.responsibleTeam || '',
                    after_expiry: Boolean(entry.afterExpiry),
                    custom_properties: normalizedCustomProps
                });
            }
        }
    }

    programSchedule.sort((a, b) => a.day - b.day || String(a.event_name).localeCompare(String(b.event_name)));
    return { configuredRules, programSchedule };
}

/**
 * Immediately dispatches the package purchase & activation event(s) to DataCX with full
 * live SimplyBook credits, dynamic booking URLs, and the store's editable rule configuration
 * (`configured_automation_rules` + `program_schedule`).
 *
 * NOTE: Does NOT enqueue future day-wise backend timers — Brevo handles all day-wise
 * communication automations using the structured DataCX properties!
 */
async function scheduleEventsForPackagePurchase(storeConfig, purchase, {
    dispatchImmediate = true,
    liveCredits = null,
    creditsSource = 'simplybook_native'
} = {}) {
    const shop = storeConfig.shop || purchase.shop;
    const allPkgRules = await listAutomationRules(shop, { enabledOnly: true, ruleScope: 'package' });
    const matchingRules = allPkgRules.filter((r) => ruleMatchesPackage(r, purchase.packageId));

    let credits = liveCredits;
    let resolvedSource = creditsSource;
    let redemptions = [];
    if (!credits) {
        const sbState = await fetchLiveSimplyBookPackageState(storeConfig, purchase).catch(() => null);
        credits = sbState?.liveCredits || [];
        resolvedSource = sbState?.creditsSource || 'simplybook_snapshot';
        redemptions = Array.isArray(sbState?.liveAppointments) ? sbState.liveAppointments : [];
    }

    const { configuredRules, programSchedule } = buildPackageScheduleSnapshot(storeConfig, purchase, matchingRules, credits);

    // Pick immediate purchase / Day-0 rules (or fall back to default `package_purchased` event if no rules exist yet)
    const immediateRules = matchingRules.filter((r) =>
        r.triggerReference === 'package_activated' ||
        (
            (r.triggerReference === 'purchase_date' || r.triggerReference === 'package_start_date') &&
            Array.isArray(r.dayOffsets) &&
            r.dayOffsets.map(Number).includes(0)
        )
    );

    const targets = immediateRules.length > 0
        ? immediateRules
        : [{ id: null, eventName: 'package_purchased', triggerReference: 'package_activated', dayOffsets: [0], responsibleTeam: 'SimplyBook / Brevo', includeBookingUrls: true, propertyMappings: [] }];

    const todayStr = getTodayInTimezone(purchase.storeTimezone);
    let sent = 0;
    let failed = 0;

    if (dispatchImmediate) {
        for (const rule of targets) {
            const payload = buildDatacxTrackPayload({
                eventName: rule.eventName || 'package_purchased',
                storeConfig,
                purchase,
                credits,
                creditsSource: resolvedSource,
                redemptions,
                rule,
                programDay: 0,
                scheduledDate: purchase.purchaseDate || todayStr,
                configuredRules,
                programSchedule
            });
            const res = await sendDatacxEvent({
                storeConfig,
                payload,
                purchaseId: purchase.id,
                ruleId: rule.id || null
            });
            if (res.success) sent += 1;
            else failed += 1;
        }
    }

    return {
        timersDisabled: true,
        managedBy: 'brevo',
        scheduledCount: 0,
        configuredRulesCount: configuredRules.length,
        programScheduleCount: programSchedule.length,
        dispatched: { processed: targets.length, sent, failed, skipped: 0 }
    };
}

/**
 * Dispatches immediate lifecycle events for a package (appointment_booked,
 * booking_rescheduled, booking_cancelled, booking_completed, package_credits_updated,
 * package_expired, package_cancelled, package_refunded) using live SimplyBook credits & appointments.
 */
async function emitPackageLifecycleEvent(storeConfig, purchase, triggerReference, {
    redemption = null,
    credits = null,
    creditsSource = null,
    redemptions = null,
    dedupeSuffix = null,
    fallbackEventName = null
} = {}) {
    if (!storeConfig || !purchase) return { dispatched: 0, sent: 0 };
    const shop = storeConfig.shop || purchase.shop;
    const allPkgRulesIncludingDisabled = await listAutomationRules(shop, { enabledOnly: false, ruleScope: 'package' });
    const allPkgRules = allPkgRulesIncludingDisabled.filter((r) => r.enabled);
    const matchingAll = allPkgRulesIncludingDisabled.filter((rule) => {
        if (!ruleMatchesPackage(rule, purchase.packageId)) return false;
        if (rule.triggerReference !== triggerReference) return false;
        if (rule.serviceId && redemption?.serviceId && String(rule.serviceId) !== String(redemption.serviceId)) {
            return false;
        }
        return true;
    });
    const matchingRules = matchingAll.filter((rule) => rule.enabled);

    const defaultLifecycleEventNames = {
        appointment_booked: 'package_booking_confirmed',
        booking_rescheduled: 'package_booking_rescheduled',
        booking_cancelled: 'package_booking_cancelled',
        booking_completed: 'package_booking_completed',
        package_credits_updated: 'package_credits_updated'
    };
    const defaultName = fallbackEventName || defaultLifecycleEventNames[triggerReference] || null;
    // Respect explicitly disabled rules; fall back to standard event name only when no rule exists for this trigger
    const targets = matchingRules.length > 0
        ? matchingRules
        : (matchingAll.length === 0 && defaultName
            ? [{ id: null, eventName: defaultName, triggerReference, dayOffsets: [], responsibleTeam: 'SimplyBook / Brevo', includeBookingUrls: true, propertyMappings: [] }]
            : []);

    if (targets.length === 0) {
        return { dispatched: 0, sent: 0 };
    }

    let liveCredits = credits;
    let liveCreditsSource = creditsSource || 'simplybook_native';
    let liveRedemptions = redemptions;
    if (!liveCredits || !liveRedemptions) {
        const [sbState, localReds] = await Promise.all([
            fetchLiveSimplyBookPackageState(storeConfig, purchase).catch(() => null),
            liveRedemptions ? Promise.resolve(liveRedemptions) : listPackageRedemptions(purchase.id)
        ]);
        if (!liveCredits) {
            liveCredits = sbState?.liveCredits || [];
            liveCreditsSource = sbState?.creditsSource || 'simplybook_snapshot';
        }
        if (!liveRedemptions) {
            liveRedemptions = Array.isArray(sbState?.liveAppointments) && sbState.liveAppointments.length
                ? sbState.liveAppointments
                : localReds;
        }
    }

    const { configuredRules, programSchedule } = buildPackageScheduleSnapshot(storeConfig, purchase, allPkgRules, liveCredits);
    const todayStr = getTodayInTimezone(purchase.storeTimezone);
    let sent = 0;

    for (const rule of targets) {
        const payload = buildDatacxTrackPayload({
            eventName: rule.eventName,
            storeConfig,
            purchase,
            credits: liveCredits,
            creditsSource: liveCreditsSource,
            redemption,
            redemptions: liveRedemptions,
            rule,
            programDay: null,
            scheduledDate: todayStr,
            configuredRules,
            programSchedule
        });
        const res = await sendDatacxEvent({
            storeConfig,
            payload,
            purchaseId: purchase.id,
            ruleId: rule.id || null
        });
        if (res.success) sent += 1;
    }

    return { dispatched: targets.length, sent };
}

/**
 * Immediately dispatches booking confirmation & updated credit events to DataCX
 * using LIVE SimplyBook native credits & appointments (no day-wise backend timers!).
 */
async function scheduleEventsForAppointment(storeConfig, purchase, redemption, {
    dispatchImmediate = true,
    liveCredits = null,
    creditsSource = 'simplybook_native'
} = {}) {
    const [sbState, localReds] = await Promise.all([
        liveCredits ? Promise.resolve(null) : fetchLiveSimplyBookPackageState(storeConfig, purchase).catch(() => null),
        listPackageRedemptions(purchase.id)
    ]);
    const credits = liveCredits || sbState?.liveCredits || [];
    const resolvedSource = liveCredits ? creditsSource : (sbState?.creditsSource || 'simplybook_snapshot');
    const redemptions = Array.isArray(sbState?.liveAppointments) && sbState.liveAppointments.length
        ? sbState.liveAppointments
        : localReds;

    const bookedLifecycle = dispatchImmediate
        ? await emitPackageLifecycleEvent(storeConfig, purchase, 'appointment_booked', {
            redemption,
            credits,
            creditsSource: resolvedSource,
            redemptions,
            dedupeSuffix: `booked:${redemption.id}`,
            fallbackEventName: 'package_booking_confirmed'
        })
        : { dispatched: 0, sent: 0 };

    const creditsLifecycle = dispatchImmediate
        ? await emitPackageLifecycleEvent(storeConfig, purchase, 'package_credits_updated', {
            redemption,
            credits,
            creditsSource: resolvedSource,
            redemptions,
            dedupeSuffix: `credits:${redemption.id}:booked`
        })
        : { dispatched: 0, sent: 0 };

    return {
        timersDisabled: true,
        managedBy: 'brevo',
        scheduledCount: 0,
        dispatched: { processed: bookedLifecycle.dispatched + creditsLifecycle.dispatched, sent: bookedLifecycle.sent + creditsLifecycle.sent, failed: 0, skipped: 0 },
        bookedLifecycle,
        creditsLifecycle
    };
}

/**
 * Synchronizes the store's editable automation rules, configured days, package mappings,
 * and custom property definitions to DataCX so Brevo always reflects dashboard changes.
 */
async function syncAutomationConfigToDatacx(storeConfig, {
    packages = [],
    services = [],
    reason = 'manual_sync',
    isTest = false,
    allowWhenDisabled = false
} = {}) {
    if (!storeConfig?.shop) return { success: false, skipped: true, reason: 'missing_shop' };
    const rules = await listAutomationRules(storeConfig.shop);
    const payload = buildAutomationConfigPayload({
        storeConfig,
        rules,
        packages,
        services,
        reason,
        isTest
    });
    const delivery = await sendDatacxEvent({
        storeConfig,
        payload,
        isTest,
        allowWhenDisabled
    });
    return {
        success: delivery.success,
        skippedDisabled: Boolean(delivery.skippedDisabled),
        rulesCount: rules.length,
        payload,
        delivery
    };
}

/**
 * Emits standalone consultation booking lifecycle events (booking_confirmed,
 * booking_rescheduled, booking_cancelled, booking_completed) for configured
 * consultation-scoped rules.
 */
async function emitConsultationLifecycleEvent(storeConfig, booking, triggerReference) {
    if (!storeConfig || !booking) return { matched: 0, sent: 0 };
    const shop = storeConfig.shop || booking.shop;
    if (!shop) return { matched: 0, sent: 0 };

    const allConsultRules = await listAutomationRules(shop, { enabledOnly: false, ruleScope: 'consultation' });
    const matchingAll = allConsultRules.filter((rule) =>
        ruleMatchesConsultation(rule, booking.serviceId) &&
        rule.triggerReference === triggerReference
    );
    const matchingEnabled = matchingAll.filter((rule) => rule.enabled);

    const defaultConsultationEventNames = {
        booking_confirmed: 'consultation_booked',
        booking_rescheduled: 'consultation_rescheduled',
        booking_cancelled: 'consultation_cancelled',
        booking_completed: 'consultation_completed'
    };

    // Dispatch configured enabled rules; if no rule exists for this trigger yet, use standard default event name
    // so standalone consultation events are never silently dropped (while still honoring explicitly disabled rules).
    const targets = matchingEnabled.length > 0
        ? matchingEnabled
        : (matchingAll.length === 0 && defaultConsultationEventNames[triggerReference]
            ? [{ id: null, eventName: defaultConsultationEventNames[triggerReference], triggerReference, responsibleTeam: 'Vaidya Team', propertyMappings: [] }]
            : []);

    if (targets.length === 0) {
        return { matched: 0, sent: 0 };
    }

    let sent = 0;
    for (const rule of targets) {
        const payload = buildConsultationDatacxPayload({
            eventName: rule.eventName,
            storeConfig,
            booking,
            rule
        });
        const res = await sendDatacxEvent({
            storeConfig,
            payload,
            ruleId: rule.id || null
        });
        if (res.success) sent += 1;
    }

    return { matched: targets.length, sent };
}

/**
 * Cancels pending future events and fires lifecycle events when a package is
 * cancelled, refunded, or expired.
 */
async function handlePackageStatusChange(storeConfig, purchaseId, newStatus, reason = null) {
    const purchase = await updatePackagePurchase(purchaseId, { status: newStatus });
    if (!purchase) return null;

    let cancelledCount = 0;
    if (newStatus === 'cancelled' || newStatus === 'refunded') {
        cancelledCount = await cancelPendingScheduledEvents(purchaseId, reason || `package_${newStatus}`);
    }

    const triggerName = `package_${newStatus}`;
    await emitPackageLifecycleEvent(storeConfig, purchase, triggerName, {
        dedupeSuffix: `status:${newStatus}`
    });

    return { purchase, cancelledCount };
}

/**
 * Evaluates a single claimed scheduled event against live package state, credits,
 * expiry, and appointments, then delivers it to DataCX or marks skipped/failed.
 * Always re-fetches live credits and appointments so Brevo receives current data.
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

    // Only skip expired packages when a rule explicitly enables respectExpiry
    if ((purchase.status === 'expired' || isExpiredNow) && rule.respectExpiry === true) {
        await updateScheduledEventStatus(ev.id, { status: 'skipped', skipReason: 'package_expired' });
        return { outcome: 'skipped', reason: 'package_expired' };
    }

    // ALWAYS pull fresh LIVE native credits & appointments directly from SimplyBook at execution time
    const [sbState, localRedemptions] = await Promise.all([
        fetchLiveSimplyBookPackageState(storeConfig, purchase).catch(() => null),
        listPackageRedemptions(purchase.id)
    ]);
    const credits = sbState?.liveCredits || [];
    const creditsSource = sbState?.creditsSource || 'simplybook_snapshot';
    const redemptions = Array.isArray(sbState?.liveAppointments) && sbState.liveAppointments.length
        ? sbState.liveAppointments
        : localRedemptions;

    if (sbState?.liveInstance) {
        if (sbState.liveInstance.periodStart) purchase.startDate = sbState.liveInstance.periodStart;
        if (sbState.liveInstance.periodEnd) purchase.expiryDate = sbState.liveInstance.periodEnd;
    }

    if (rule.skipIfExhausted === true) {
        const remainingForRule = rule.serviceId
            ? (credits.find((c) => String(c.serviceId) === String(rule.serviceId))?.remainingQty ?? 0)
            : credits.reduce((s, c) => s + Number(c.remainingQty || 0), 0);
        if (remainingForRule <= 0) {
            await updateScheduledEventStatus(ev.id, { status: 'skipped', skipReason: 'credits_exhausted' });
            return { outcome: 'skipped', reason: 'credits_exhausted' };
        }
    }

    if (rule.skipIfBooked === true) {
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
        creditsSource,
        redemption,
        redemptions,
        rule,
        programDay: ev.programDay,
        scheduledDate: ev.scheduledDate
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
 * Detects newly expired packages & past confirmed appointments and emits their
 * corresponding lifecycle events (`package_expired`, `booking_completed`).
 */
async function processLifecycleTransitions({ shop = null } = {}) {
    const summary = { expiredPackages: 0, completedAppointments: 0 };

    try {
        const activePurchases = await listActiveExpiredPurchases(shop);
        const storeCache = new Map();
        const loadStore = async (s) => {
            if (!storeCache.has(s)) {
                storeCache.set(s, await getStoreSettings(s, { allowEnvFallback: false }));
            }
            return storeCache.get(s);
        };

        for (const p of activePurchases) {
            const todayInStore = getTodayInTimezone(p.storeTimezone);
            if (p.expiryDate && todayInStore > p.expiryDate) {
                const updated = await updatePackagePurchase(p.id, { status: 'expired' });
                const storeConfig = await loadStore(p.shop);
                await emitPackageLifecycleEvent(storeConfig, updated || { ...p, status: 'expired' }, 'package_expired', {
                    dedupeSuffix: 'status:expired'
                }).catch(() => {});
                summary.expiredPackages += 1;
            }
        }

        const confirmedReds = await listPastConfirmedRedemptions(shop);
        for (const r of confirmedReds) {
            const purchase = await getPackagePurchase(r.purchaseId, r.shop);
            if (!purchase) continue;
            const todayInStore = getTodayInTimezone(purchase.storeTimezone);
            if (r.appointmentDate && r.appointmentDate < todayInStore) {
                const updatedRed = await updatePackageRedemption(r.id, { status: 'completed' });
                const storeConfig = await loadStore(r.shop);
                await emitPackageLifecycleEvent(storeConfig, purchase, 'booking_completed', {
                    redemption: updatedRed || { ...r, status: 'completed' },
                    dedupeSuffix: `completed:${r.id}`
                }).catch(() => {});
                summary.completedAppointments += 1;
            }
        }
    } catch (err) {
        console.warn('[Scheduler] Lifecycle transitions warning:', err.message);
    }

    return summary;
}

/**
 * Day-wise timers are intentionally disabled because Brevo handles all time-based
 * automation using the structured rules, program schedule, live credits, and lifecycle
 * events pushed to DataCX on purchase, confirmation, cancellation, reschedule, and config sync.
 */
async function processDueScheduledEvents() {
    return {
        timersDisabled: true,
        managedBy: 'brevo',
        message: 'Day-wise backend timers are disabled. Brevo handles automation using DataCX events and synced rule configurations.',
        processed: 0,
        sent: 0,
        failed: 0,
        skipped: 0,
        details: []
    };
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
        shopifyCustomerId: 'gid://shopify/Customer/1001',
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
        transactionId: 'cs_test_preview',
        packageSnapshot: packageObj || {}
    };

    const sampleCredits = (packageObj?._includedServices || []).map((s) => ({
        serviceId: String(s.serviceId),
        serviceName: s.name,
        serviceDuration: s.duration ?? null,
        totalQty: Number(s.qty || 1),
        usedQty: 0,
        remainingQty: Number(s.qty || 1)
    }));

    const allRules = await listAutomationRules(shop, { enabledOnly: false, ruleScope: 'package' });
    const enabledMatchingRules = allRules.filter((r) => r.enabled && (!r.packageId || String(r.packageId) === String(samplePurchase.packageId)));
    const targetRules = ruleId
        ? allRules.filter((r) => r.id === ruleId)
        : enabledMatchingRules;
    const { configuredRules, programSchedule } = buildPackageScheduleSnapshot(storeConfig, samplePurchase, enabledMatchingRules, sampleCredits);

    const timeline = [];
    for (const rule of targetRules) {
        if (!['purchase_date', 'package_start_date', 'package_activated'].includes(rule.triggerReference)) {
            continue;
        }
        const entries = computeRuleScheduleEntries(rule, samplePurchase);
        for (const entry of entries) {
            const samplePayload = buildDatacxTrackPayload({
                eventName: rule.eventName,
                storeConfig,
                purchase: samplePurchase,
                credits: sampleCredits,
                redemptions: [],
                rule,
                programDay: entry.programDay,
                scheduledDate: entry.scheduledDate,
                configuredRules,
                programSchedule,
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
                afterExpiry: entry.afterExpiry,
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
 * Dynamically seeds editable package automation rules matching the 3-Month & 6-Month
 * wellness program timelines plus package lifecycle rules.
 * Every rule is persisted in PostgreSQL and fully editable—no hardcoded runtime conditions.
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
                description: 'Purchase confirmation, welcome notification, internal Customer Care alert, and dynamic consultation booking URLs.',
                includeBookingUrls: true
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
                description: 'Welcome call event to introduce the program and assist with scheduling the initial consultation.',
                includeBookingUrls: true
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
                description: 'Scheduled initial consultation milestone event with dynamic booking link.',
                includeBookingUrls: true
            },
            ...(isSixMonth ? [{
                name: `${pkg.name} — Day 3 Complimentary Wellness Kit Dispatch`,
                eventName: 'package_wellness_kit_dispatch',
                triggerReference: 'package_start_date',
                dayOffsets: [3],
                serviceId: null,
                responsibleTeam: 'Customer Care / Shopify',
                description: 'Complimentary Bio Purification / wellness kit dispatch notification.',
                includeBookingUrls: false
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
                description: 'Personalized meal plan delivery milestone event.',
                includeBookingUrls: false
            },
            {
                name: `${pkg.name} — Follow-Up Consultation Booking Reminders`,
                eventName: 'package_followup_booking_reminder',
                triggerReference: 'package_start_date',
                dayOffsets: isSixMonth ? [10, 25, 100, 145, 160] : [10, 25],
                serviceId: followupSvc?.serviceId || null,
                responsibleTeam: 'Brevo',
                description: 'Follow-up consultation booking reminder event with live remaining credits and booking link.',
                includeBookingUrls: true
            },
            {
                name: `${pkg.name} — Health Coach Check-Ins`,
                eventName: 'package_health_coach_checkin',
                triggerReference: 'package_start_date',
                dayOffsets: isSixMonth ? [15, 30, 105, 150, 165] : [15, 30],
                serviceId: followupSvc?.serviceId || null,
                responsibleTeam: 'Health Coach',
                description: 'Health Coach check-in milestone event with live appointment and credit properties.',
                includeBookingUrls: true
            },
            {
                name: `${pkg.name} — Follow-Up Vaidya Consultation Reminders`,
                eventName: 'package_followup_consultation_reminder',
                triggerReference: 'package_start_date',
                dayOffsets: isSixMonth ? [45, 90, 135, 180] : [45, 90],
                serviceId: followupSvc?.serviceId || null,
                responsibleTeam: 'Vaidya',
                description: 'Follow-up Vaidya consultation milestone event with dynamic booking link.',
                includeBookingUrls: true
            },
            {
                name: `${pkg.name} — Customer Care Check-Ins`,
                eventName: 'package_customer_care_checkin',
                triggerReference: 'package_start_date',
                dayOffsets: [60, 75],
                serviceId: followupSvc?.serviceId || null,
                responsibleTeam: 'Customer Care',
                description: 'Customer Care check-in milestone event.',
                includeBookingUrls: true
            },
            {
                name: `${pkg.name} — Day ${isSixMonth ? 181 : 91} Program Completion Feedback`,
                eventName: 'package_completion_feedback',
                triggerReference: 'package_start_date',
                dayOffsets: [isSixMonth ? 181 : 91],
                serviceId: null,
                responsibleTeam: 'Customer Care',
                description: 'Program completion feedback event.',
                includeBookingUrls: false
            }
        ];

        for (const spec of rulesSpec) {
            const rule = await saveAutomationRule(shop, {
                ...spec,
                ruleScope: 'package',
                packageId: String(pkg.id),
                enabled: true,
                respectExpiry: false,
                expiryBehavior: 'send_after_expiry',
                skipIfExhausted: false,
                skipIfBooked: false,
                propertyMappings: [
                    { key: 'program_slug', mode: 'static', value: slug }
                ]
            });
            created.push(rule);
        }
    }

    // Editable store-wide package lifecycle rules (applies to all packages)
    const lifecycleSpecs = [
        {
            name: 'Package Appointment Booked',
            eventName: 'package_appointment_booked',
            triggerReference: 'appointment_booked',
            responsibleTeam: 'SimplyBook / Brevo',
            description: 'Sent when a customer books a consultation using a package credit.',
            includeBookingUrls: true
        },
        {
            name: 'Package Appointment Rescheduled',
            eventName: 'package_booking_rescheduled',
            triggerReference: 'booking_rescheduled',
            responsibleTeam: 'SimplyBook / Brevo',
            description: 'Sent when a package consultation appointment is rescheduled in SimplyBook.',
            includeBookingUrls: true
        },
        {
            name: 'Package Appointment Cancelled',
            eventName: 'package_booking_cancelled',
            triggerReference: 'booking_cancelled',
            responsibleTeam: 'SimplyBook / Brevo',
            description: 'Sent when a package consultation appointment is cancelled and credit is refunded.',
            includeBookingUrls: true
        },
        {
            name: 'Package Appointment Completed',
            eventName: 'package_booking_completed',
            triggerReference: 'booking_completed',
            responsibleTeam: 'SimplyBook / Brevo',
            description: 'Sent after a confirmed package appointment date has passed.',
            includeBookingUrls: true
        },
        {
            name: 'Package Credits Updated',
            eventName: 'package_credits_updated',
            triggerReference: 'package_credits_updated',
            responsibleTeam: 'SimplyBook / Brevo',
            description: 'Sent whenever remaining package credits change (booking redemption or cancellation refund).',
            includeBookingUrls: true
        },
        {
            name: 'Package Expired',
            eventName: 'package_expired',
            triggerReference: 'package_expired',
            responsibleTeam: 'Customer Care',
            description: 'Sent when an active package passes its calendar expiry date.',
            includeBookingUrls: false
        }
    ];

    for (const spec of lifecycleSpecs) {
        const rule = await saveAutomationRule(shop, {
            ...spec,
            ruleScope: 'package',
            packageId: null,
            serviceId: null,
            dayOffsets: [0],
            enabled: true,
            respectExpiry: false,
            expiryBehavior: 'send_after_expiry',
            skipIfExhausted: false,
            skipIfBooked: false
        });
        created.push(rule);
    }

    return created;
}

/**
 * Dynamically seeds editable consultation lifecycle rules (separate from package rules).
 */
async function seedRecommendedConsultationRules(shop) {
    const specs = [
        {
            name: 'Consultation Booking Confirmed',
            eventName: 'consultation_booking_confirmed',
            triggerReference: 'booking_confirmed',
            responsibleTeam: 'SimplyBook / Brevo',
            description: 'Sent immediately when a standalone consultation booking is confirmed.'
        },
        {
            name: 'Consultation Booking Rescheduled',
            eventName: 'consultation_booking_rescheduled',
            triggerReference: 'booking_rescheduled',
            responsibleTeam: 'SimplyBook / Brevo',
            description: 'Sent when a standalone consultation appointment is rescheduled in SimplyBook.'
        },
        {
            name: 'Consultation Booking Cancelled',
            eventName: 'consultation_booking_cancelled',
            triggerReference: 'booking_cancelled',
            responsibleTeam: 'SimplyBook / Brevo',
            description: 'Sent when a standalone consultation appointment is cancelled in SimplyBook.'
        },
        {
            name: 'Consultation Booking Completed',
            eventName: 'consultation_booking_completed',
            triggerReference: 'booking_completed',
            responsibleTeam: 'SimplyBook / Brevo',
            description: 'Sent when a standalone consultation appointment is marked completed.'
        }
    ];

    const created = [];
    for (const spec of specs) {
        const rule = await saveAutomationRule(shop, {
            ...spec,
            ruleScope: 'consultation',
            packageId: null,
            serviceId: null,
            dayOffsets: [0],
            enabled: true,
            includeBookingUrls: false,
            respectExpiry: false,
            expiryBehavior: 'send_after_expiry',
            skipIfExhausted: false,
            skipIfBooked: false
        });
        created.push(rule);
    }
    return created;
}

module.exports = {
    getTodayInTimezone,
    localDateHourToUtcIso,
    expandRuleDayOffsets,
    computeRuleScheduleEntries,
    buildPackageScheduleSnapshot,
    scheduleEventsForPackagePurchase,
    scheduleEventsForAppointment,
    emitPackageLifecycleEvent,
    emitConsultationLifecycleEvent,
    syncAutomationConfigToDatacx,
    handlePackageStatusChange,
    processLifecycleTransitions,
    processDueScheduledEvents,
    retryScheduledEventNow,
    previewAutomationTimeline,
    seedRecommendedProgramRules,
    seedRecommendedConsultationRules
};
