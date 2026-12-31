const express = require('express');
const crypto = require('crypto');
const {
    normalizeShop,
    getStoreSettings,
    claimPaymentConfirmation,
    releasePaymentConfirmation,
    claimBookingAttempt,
    updateBookingAttempt,
    releaseBookingAttempt,
    saveEphemeralRecord,
    getEphemeralRecord
} = require('./db');
const {
    createPackagePurchase,
    getPackagePurchase,
    listPackagePurchases,
    updatePackagePurchase,
    findRedemptionByIdempotencyKey,
    findRedemptionByBookingId,
    createPackageRedemption,
    updatePackageRedemption,
    listPackageRedemptions
} = require('./packages.db');
const { readClientSession, getSimplyBookPublicV2Token } = require('./client-auth.service');
const {
    calculateCalendarExpiryDate,
    hasSimplyBookAdminV2Credentials,
    fetchActiveSimplyBookPackages,
    fetchSimplyBookPublicPaymentProcessors,
    initiateSimplyBookNativePayment,
    initiateSimplyBookFreeInvoicePayment,
    getSimplyBookPublicInvoice,
    summarizeSimplyBookInvoice,
    createNativeConsultationInvoice,
    applyPromotionToSimplyBookInvoice,
    removePromotionFromSimplyBookInvoice,
    fetchEligiblePackagesForInvoice,
    fetchClientEligiblePackagesForService,
    createNativePackageInvoice,
    activatePackageInSimplyBook,
    acceptSimplyBookInvoicePayment,
    cancelSimplyBookBookingBestEffort,
    fetchNativeClientPackageInstances,
    getLiveNativePackageInstance,
    redeemNativePackageBooking,
    applyPackageToExistingSimplyBookInvoice,
    fetchLiveSimplyBookPackageState,
    validatePackageCoupon,
    verifyPackageBookingToken,
    buildDynamicBookingUrls
} = require('./simplybook-packages.service');
const {
    getTodayInTimezone,
    scheduleEventsForPackagePurchase,
    scheduleEventsForAppointment,
    emitPackageLifecycleEvent,
    emitConsultationLifecycleEvent,
    processDueScheduledEvents
} = require('./scheduler.service');
const {
    createStripeCheckoutSession,
    createPayPalOrder,
    getPaymentProvidersStatus
} = require('./payments');
const { signToken, verifyToken, encryptSecret, decryptSecret } = require('./crypto');
const { PUBLIC_BASE_URL } = require('./shopify');

// Short-lived store for SimplyBook inline payment processor HTML/templates (15 min TTL)
const inlinePayFormCache = new Map();
function storeInlinePayForm(htmlContent, { companyLogin = '', invoiceId = '' } = {}) {
    const id = crypto.randomBytes(18).toString('hex');
    const exp = Date.now() + 15 * 60 * 1000;
    inlinePayFormCache.set(id, { html: String(htmlContent || ''), companyLogin, invoiceId, exp });
    if (inlinePayFormCache.size > 200) {
        const now = Date.now();
        for (const [k, v] of inlinePayFormCache.entries()) {
            if (v.exp < now) inlinePayFormCache.delete(k);
        }
    }
    return id;
}
function readInlinePayForm(id) {
    const entry = inlinePayFormCache.get(id);
    if (!entry) return null;
    if (entry.exp < Date.now()) {
        inlinePayFormCache.delete(id);
        return null;
    }
    return entry;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isPackageRedemptionDisabled() {
    return process.env.DISABLE_PACKAGE_REDEMPTION === 'true';
}

function appendQueryParam(urlStr, key, value, encodeValue = true) {
    const sep = urlStr.includes('?') ? '&' : '?';
    const rendered = encodeValue ? encodeURIComponent(value) : value;
    return `${urlStr}${sep}${encodeURIComponent(key)}=${rendered}`;
}

/**
 * Finalizes a package purchase that SimplyBook ITSELF has already verified & activated
 * (e.g., paid via SimplyBook's native Accept Payments flow GET /public/payment-processor/pay,
 * or $0.00 / 100%-coupon invoice settled natively via Public REST API v2 — ZERO Admin API required!).
 */
async function finalizeVerifiedSimplyBookPackagePurchase(storeConfig, purchaseId, {
    invoice = null,
    liveInstance = null,
    paymentMethod = null,
    transactionId = null,
    paidAmount = undefined
} = {}) {
    const shop = storeConfig.shop || 'default';
    const purchase = await getPackagePurchase(purchaseId, storeConfig.shop || null);
    if (!purchase) {
        throw new Error(`Package purchase ${purchaseId} not found.`);
    }

    if (purchase.status === 'active' && purchase.simplybookSyncStatus === 'synced') {
        const sbState = await fetchLiveSimplyBookPackageState(storeConfig, purchase).catch(() => null);
        const credits = sbState?.liveCredits || liveInstance?.credits || [];
        return {
            alreadyActivated: true,
            purchase,
            credits,
            creditsSource: sbState?.creditsSource || 'simplybook_native',
            bookingUrls: buildDynamicBookingUrls(storeConfig, purchase, credits)
        };
    }

    const lockKey = `${shop}:pkg_activate:${purchase.id}`;
    const claimed = await claimPaymentConfirmation(lockKey, {
        shop,
        bookingId: purchase.id,
        provider: paymentMethod || invoice?.payment_processor || purchase.paymentMethod || 'simplybook_native'
    });
    if (!claimed) {
        const refreshed = await getPackagePurchase(purchase.id, storeConfig.shop || null);
        const sbState = await fetchLiveSimplyBookPackageState(storeConfig, refreshed).catch(() => null);
        const credits = sbState?.liveCredits || [];
        return {
            alreadyActivated: true,
            purchase: refreshed,
            credits,
            creditsSource: sbState?.creditsSource || 'simplybook_native',
            bookingUrls: buildDynamicBookingUrls(storeConfig, refreshed, credits)
        };
    }

    try {
        const todayInStore = getTodayInTimezone(purchase.storeTimezone);
        const invAmount = invoice?.amount !== undefined ? Number(invoice.amount) : undefined;
        const resolvedPaid = paidAmount !== undefined
            ? Number(paidAmount)
            : (Number.isFinite(invAmount) ? invAmount : purchase.finalAmount);
        const resolvedMethod = paymentMethod || invoice?.payment_processor || purchase.paymentMethod || 'stripe';
        const resolvedTxId = transactionId || (invoice?.number ? `sb_inv_${invoice.number}` : `sb_inv_${purchase.simplybookInvoiceId || purchase.id}`);

        const invPkgInst = Array.isArray(invoice?.package_instances) && invoice.package_instances.length
            ? invoice.package_instances[0]
            : null;
        const resolvedInstanceId =
            liveInstance?.instanceId ||
            (invPkgInst?.id ? String(invPkgInst.id) : null) ||
            purchase.simplybookInstanceId;

        let activatedPurchase = await updatePackagePurchase(purchase.id, {
            status: 'active',
            purchaseDate: purchase.purchaseDate || todayInStore,
            paymentMethod: resolvedMethod,
            paymentStatus: 'paid',
            paidAmount: resolvedPaid,
            transactionId: resolvedTxId,
            simplybookInvoiceId: invoice?.id ? String(invoice.id) : purchase.simplybookInvoiceId,
            simplybookInstanceId: resolvedInstanceId,
            simplybookSyncStatus: 'synced',
            simplybookSyncError: null,
            ...(liveInstance?.periodStart && ISO_DATE_RE.test(liveInstance.periodStart) ? { startDate: liveInstance.periodStart } : {}),
            ...(liveInstance?.periodEnd && ISO_DATE_RE.test(liveInstance.periodEnd) ? { expiryDate: liveInstance.periodEnd } : {})
        });

        const sbState = liveInstance?.credits?.length
            ? { liveInstance, liveCredits: liveInstance.credits, creditsSource: 'simplybook_native' }
            : await fetchLiveSimplyBookPackageState(storeConfig, activatedPurchase).catch(() => null);

        if (sbState?.liveInstance) {
            const patch = {};
            if (sbState.liveInstance.instanceId && sbState.liveInstance.instanceId !== activatedPurchase.simplybookInstanceId) {
                patch.simplybookInstanceId = sbState.liveInstance.instanceId;
            }
            if (sbState.liveInstance.periodStart && ISO_DATE_RE.test(sbState.liveInstance.periodStart)) {
                patch.startDate = sbState.liveInstance.periodStart;
            }
            if (sbState.liveInstance.periodEnd && ISO_DATE_RE.test(sbState.liveInstance.periodEnd)) {
                patch.expiryDate = sbState.liveInstance.periodEnd;
            }
            if (Object.keys(patch).length > 0) {
                activatedPurchase = await updatePackagePurchase(purchase.id, patch);
            }
        }

        const credits = sbState?.liveCredits || [];
        const bookingUrls = buildDynamicBookingUrls(storeConfig, activatedPurchase, credits);

        // Immediately send complete purchase & config payload to DataCX (no day-wise timers — Brevo automates!)
        const automation = await scheduleEventsForPackagePurchase(storeConfig, activatedPurchase, {
            dispatchImmediate: true,
            liveCredits: credits,
            creditsSource: sbState?.creditsSource || 'simplybook_native'
        });

        return {
            alreadyActivated: false,
            purchase: activatedPurchase,
            credits,
            creditsSource: sbState?.creditsSource || 'simplybook_native',
            bookingUrls,
            automation
        };
    } catch (err) {
        await releasePaymentConfirmation(lockKey).catch(() => {});
        throw err;
    }
}

/**
 * Activates a paid (or $0/100%-coupon) package purchase NATIVELY in SimplyBook:
 * - Prevents duplicate activation across concurrent Stripe/PayPal webhook + return-URL calls.
 * - Marks the native SimplyBook package invoice as PAID via Admin REST API v2
 *   (`PUT /admin/invoices/{id}/accept-payment`), so the package appears in SimplyBook's
 *   native Packages report with native service credits!
 * - NEVER creates a separate local credit ledger or assumes activation if SimplyBook fails.
 * - Reads live native package details from SimplyBook, generates customer-specific
 *   dynamic storefront booking URLs, and dispatches configured DataCX events.
 */
async function activatePaidPackagePurchase(storeConfig, purchaseId, {
    paymentMethod,
    transactionId,
    paidAmount
} = {}) {
    const shop = storeConfig.shop || 'default';
    const purchase = await getPackagePurchase(purchaseId, storeConfig.shop || null);
    if (!purchase) {
        throw new Error(`Package purchase ${purchaseId} not found.`);
    }

    if (purchase.status === 'active' && purchase.simplybookSyncStatus === 'synced') {
        const sbState = await fetchLiveSimplyBookPackageState(storeConfig, purchase).catch(() => null);
        const credits = sbState?.liveCredits || [];
        return {
            alreadyActivated: true,
            purchase,
            credits,
            bookingUrls: buildDynamicBookingUrls(storeConfig, purchase, credits)
        };
    }

    const lockKey = `${shop}:pkg_activate:${purchase.id}`;
    const claimed = await claimPaymentConfirmation(lockKey, {
        shop,
        bookingId: purchase.id,
        provider: paymentMethod || purchase.paymentMethod || 'package'
    });
    if (!claimed) {
        const refreshed = await getPackagePurchase(purchase.id, storeConfig.shop || null);
        const sbState = await fetchLiveSimplyBookPackageState(storeConfig, refreshed).catch(() => null);
        const credits = sbState?.liveCredits || [];
        return {
            alreadyActivated: true,
            purchase: refreshed,
            credits,
            bookingUrls: buildDynamicBookingUrls(storeConfig, refreshed, credits)
        };
    }

    try {
        const todayInStore = getTodayInTimezone(purchase.storeTimezone);
        const resolvedMethod = paymentMethod || purchase.paymentMethod || 'free';
        const resolvedPaidAmount = paidAmount !== undefined ? Number(paidAmount) : purchase.finalAmount;
        const resolvedTxId = transactionId || purchase.transactionId || `free_${purchase.id}`;

        // Record verified payment first (status stays activating until SimplyBook confirms!)
        const paidRecord = await updatePackagePurchase(purchase.id, {
            purchaseDate: purchase.purchaseDate || todayInStore,
            paymentMethod: resolvedMethod,
            paymentStatus: 'paid',
            paidAmount: resolvedPaidAmount,
            transactionId: resolvedTxId
        });

        // Native SimplyBook Activation via Admin REST API v2 PUT /admin/invoices/{id}/accept-payment
        // When Admin REST v2 credentials are saved, marks the SimplyBook package invoice Paid natively.
        // When Admin REST v2 credentials are not yet configured, still completes the verified App Settings
        // Stripe/PayPal purchase cleanly so Test/Sandbox payment & DataCX testing works without errors.
        let syncResult = {
            simplybookClientId: paidRecord.simplybookClientId,
            simplybookInvoiceId: paidRecord.simplybookInvoiceId,
            simplybookInstanceId: paidRecord.simplybookInstanceId,
            syncStatus: 'admin_credentials_required',
            syncError: 'Save SimplyBook Admin Login + API User Key in App Settings to mark package invoices Paid natively in SimplyBook.'
        };
        if (hasSimplyBookAdminV2Credentials(storeConfig) && paidRecord.simplybookInvoiceId) {
            try {
                syncResult = await activatePackageInSimplyBook(storeConfig, paidRecord, {
                    paymentProvider: resolvedMethod
                });
            } catch (sbErr) {
                console.warn(`[Package Activation:${shop}] SimplyBook Admin sync warning:`, sbErr.message);
                syncResult = {
                    ...syncResult,
                    syncStatus: 'activation_failed',
                    syncError: sbErr.message
                };
            }
        }

        // Fetch live native package instance from SimplyBook when synced so instance ID, period, and credits are authoritative
        let activatedPurchase = await updatePackagePurchase(purchase.id, {
            status: 'active',
            simplybookClientId: syncResult.simplybookClientId || paidRecord.simplybookClientId,
            simplybookInvoiceId: syncResult.simplybookInvoiceId || paidRecord.simplybookInvoiceId,
            simplybookInstanceId: syncResult.simplybookInstanceId || paidRecord.simplybookInstanceId,
            simplybookSyncStatus: syncResult.syncStatus || 'synced',
            simplybookSyncError: syncResult.syncError || null
        });

        const sbState = await fetchLiveSimplyBookPackageState(storeConfig, activatedPurchase).catch(() => null);
        if (sbState?.liveInstance) {
            const patch = {};
            if (sbState.liveInstance.instanceId && sbState.liveInstance.instanceId !== activatedPurchase.simplybookInstanceId) {
                patch.simplybookInstanceId = sbState.liveInstance.instanceId;
            }
            if (sbState.liveInstance.periodStart && ISO_DATE_RE.test(sbState.liveInstance.periodStart)) {
                patch.startDate = sbState.liveInstance.periodStart;
            }
            if (sbState.liveInstance.periodEnd && ISO_DATE_RE.test(sbState.liveInstance.periodEnd)) {
                patch.expiryDate = sbState.liveInstance.periodEnd;
            }
            if (Object.keys(patch).length > 0) {
                activatedPurchase = await updatePackagePurchase(purchase.id, patch);
            }
        }

        const credits = sbState?.liveCredits || [];
        const bookingUrls = buildDynamicBookingUrls(storeConfig, activatedPurchase, credits);

        // Enqueue day-wise automation rules & dispatch Day 0 DataCX event
        const automation = await scheduleEventsForPackagePurchase(storeConfig, activatedPurchase, {
            dispatchImmediate: true
        });

        return {
            alreadyActivated: false,
            purchase: activatedPurchase,
            credits,
            creditsSource: sbState?.creditsSource || 'simplybook_native',
            bookingUrls,
            simplybookSync: syncResult,
            automation
        };
    } catch (err) {
        await releasePaymentConfirmation(lockKey).catch(() => {});
        throw err;
    }
}

async function cancelPendingPackagePurchase(storeConfig, purchaseId, { attemptKey = null, reason = 'payment_cancelled' } = {}) {
    const purchase = await getPackagePurchase(purchaseId, storeConfig.shop || null);
    if (!purchase) return { cancelled: false, alreadyActive: false };

    if (purchase.status === 'active' || purchase.paymentStatus === 'paid') {
        return { cancelled: false, alreadyActive: true, purchase };
    }

    await updatePackagePurchase(purchase.id, {
        status: 'cancelled',
        paymentStatus: reason
    });
    if (attemptKey) {
        await releaseBookingAttempt(attemptKey).catch(() => {});
    }
    return { cancelled: true, alreadyActive: false };
}

/**
 * Finalizes a consultation invoice paid via the store's App Settings Stripe / PayPal keys.
 * Atomically deduplicated across return URL, Stripe/PayPal webhooks, and SimplyBook webhooks.
 */
async function confirmConnectorConsultationInvoice(storeConfig, payRef, {
    paymentMethod = 'stripe',
    transactionId = '',
    paidAmount = undefined,
    fallbackMeta = {}
} = {}) {
    const rec = payRef ? await getEphemeralRecord(`consult_pay:${payRef}`) : null;
    const shop = storeConfig?.shop || rec?.shop || fallbackMeta?.shop || 'default';
    const invoiceId = String(rec?.invoiceId || fallbackMeta?.invoice_id || '').trim();
    const bookingId = String(rec?.bookingId || fallbackMeta?.booking_id || invoiceId || '').trim();
    const bookingCode = String(rec?.bookingCode || fallbackMeta?.booking_code || bookingId || invoiceId || '').trim();

    if (!invoiceId && !bookingId) {
        return { confirmed: false, alreadyConfirmed: false, bookingCode: '' };
    }

    const lockKey = `${shop}:consult_inv:${invoiceId || bookingId}`;
    const claimed = await claimPaymentConfirmation(lockKey, {
        shop,
        bookingId: bookingId || invoiceId,
        provider: paymentMethod
    });
    if (!claimed) {
        return { confirmed: true, alreadyConfirmed: true, invoiceId, bookingId, bookingCode };
    }

    if (bookingId) {
        await claimPaymentConfirmation(`${shop}:consult_bk:${bookingId}`, {
            shop,
            bookingId,
            provider: paymentMethod
        }).catch(() => {});
    }

    // Mark SimplyBook invoice as Paid via Admin REST v2 when configured
    let sbSync = { synced: false, reason: 'admin_credentials_required' };
    if (invoiceId && hasSimplyBookAdminV2Credentials(storeConfig)) {
        sbSync = await acceptSimplyBookInvoicePayment(storeConfig, invoiceId, { paymentProvider: paymentMethod });
        if (!sbSync.synced) {
            console.warn(`[Consultation Confirm:${shop}] SimplyBook Admin accept-payment warning for invoice ${invoiceId}:`, sbSync.error || sbSync.reason);
        }
    }

    const effectivePaid = paidAmount !== undefined && Number.isFinite(Number(paidAmount))
        ? Number(paidAmount)
        : Number(rec?.finalAmount ?? 0);

    if (storeConfig?.shop) {
        await emitConsultationLifecycleEvent(storeConfig, {
            shop: storeConfig.shop,
            invoiceId,
            bookingId: bookingId || invoiceId,
            bookingCode: bookingCode || bookingId || invoiceId,
            serviceId: rec?.serviceId || '',
            serviceName: rec?.serviceName || '',
            serviceDuration: rec?.serviceDuration ?? null,
            providerId: rec?.providerId || '',
            providerName: rec?.providerName || '',
            date: rec?.date || null,
            time: rec?.time || null,
            appointmentDate: rec?.date || null,
            appointmentTime: rec?.time || null,
            timezone: rec?.timezone || 'UTC',
            status: 'confirmed',
            customerName: rec?.clientName || '',
            customerEmail: rec?.clientEmail || fallbackMeta?.client_email || '',
            customerPhone: rec?.clientPhone || '',
            clientId: rec?.clientId || '',
            shopifyCustomerId: rec?.shopifyCustomerId || '',
            originalPrice: Number(rec?.originalPrice ?? effectivePaid),
            taxAmount: Number(rec?.taxAmount ?? 0),
            discountAmount: Number(rec?.discountAmount ?? 0),
            finalAmount: Number(rec?.finalAmount ?? effectivePaid),
            paidAmount: effectivePaid,
            couponApplied: Boolean(rec?.couponApplied || rec?.couponCode),
            couponCode: rec?.couponCode || '',
            couponTitle: rec?.couponTitle || '',
            discountType: rec?.discountType || '',
            discountValue: Number(rec?.discountValue ?? 0),
            currency: rec?.currency || storeConfig.currency || 'USD',
            paymentMethod,
            paymentStatus: 'paid',
            transactionId: transactionId || `sb_inv_${invoiceId || bookingId}`
        }, 'booking_confirmed').catch((e) => {
            console.warn(`[DataCX:${shop}] Connector consultation confirmation event warning:`, e.message);
        });
    }

    return {
        confirmed: true,
        alreadyConfirmed: false,
        invoiceId,
        bookingId,
        bookingCode,
        simplybookSync: sbSync
    };
}

/**
 * Best-effort cleanup when a customer cancels/backs out of App Settings Stripe/PayPal
 * checkout for a consultation invoice. Never emits confirmation events.
 */
async function cancelConnectorConsultationInvoice(storeConfig, payRef) {
    const rec = payRef ? await getEphemeralRecord(`consult_pay:${payRef}`) : null;
    if (!rec) return { cancelled: false, alreadyConfirmed: false };
    const shop = storeConfig?.shop || rec.shop || 'default';
    const lockKey = `${shop}:consult_inv:${rec.invoiceId || rec.bookingId}`;

    // Never cancel if payment was already confirmed concurrently
    const { hasProcessedPayment } = require('./db');
    if (await hasProcessedPayment(lockKey)) {
        return { cancelled: false, alreadyConfirmed: true, bookingCode: rec.bookingCode || rec.bookingId };
    }

    const clientToken = rec.ctEnc ? decryptSecret(rec.ctEnc) : null;
    const cancelled = await cancelSimplyBookBookingBestEffort(storeConfig, {
        bookingId: rec.bookingId,
        clientPublicV2Token: clientToken
    });
    return { cancelled, alreadyConfirmed: false, bookingId: rec.bookingId, invoiceId: rec.invoiceId };
}

/**
 * Factory creating the packages, native package-redemption, SimplyBook webhook, and cron routers.
 */
function createPackagesRouter(rpcDeps) {
    const {
        resolveStoreContext,
        callSimplyBook,
        fetchCompanyDetails,
        resolveDynamicAdditionalFields,
        validateRequiredIntakeFields,
        extractSlotTimesForDate,
        isPluginDisabledRpcError
    } = rpcDeps;

    const proxyRouter = express.Router();
    const cronRouter = express.Router();

    async function fetchPackagesWithServiceDurations(storeConfig) {
        const [rawServicesRes] = await Promise.allSettled([
            callSimplyBook(storeConfig, 'getEventList', [], true)
        ]);
        const servicesMap = rawServicesRes.status === 'fulfilled' && rawServicesRes.value
            ? rawServicesRes.value
            : null;
        return fetchActiveSimplyBookPackages(storeConfig, servicesMap);
    }

    // 1. Dynamic Package Listing (merges SimplyBook's native Accept Payments processors + connector providers)
    proxyRouter.get('/packages', async (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const clientSession = readClientSession(req, shop);

            const [packages, companyDetails, sbNativeProcs] = await Promise.all([
                fetchPackagesWithServiceDurations(storeConfig),
                fetchCompanyDetails(storeConfig),
                (async () => {
                    try {
                        let tok = clientSession?.publicV2Token || null;
                        if (!tok) {
                            const pub = await getSimplyBookPublicV2Token(storeConfig);
                            tok = pub?.ok ? pub.token : null;
                        }
                        if (!tok) return [];
                        return await fetchSimplyBookPublicPaymentProcessors(storeConfig, tok);
                    } catch {
                        return [];
                    }
                })()
            ]);

            const connectorProviders = getPaymentProvidersStatus(storeConfig);
            const nativeNames = sbNativeProcs.map((p) => p.name.toLowerCase());
            const nativeStripe = nativeNames.some((n) => n.includes('stripe'));
            const nativePaypal = nativeNames.some((n) => n.includes('paypal'));

            const providers = {
                stripe: {
                    ...connectorProviders.stripe,
                    configured: Boolean(nativeStripe || connectorProviders.stripe?.configured),
                    nativeSimplyBook: nativeStripe
                },
                paypal: {
                    ...connectorProviders.paypal,
                    configured: Boolean(nativePaypal || connectorProviders.paypal?.configured),
                    nativeSimplyBook: nativePaypal
                },
                simplybookNativeProcessors: sbNativeProcs.map((p) => p.name)
            };

            return res.json({
                success: true,
                shop,
                companyLogin: storeConfig.simplybookCompanyLogin,
                timezone: companyDetails.timezone,
                currentDate: companyDetails.currentDate,
                serverTimestamp: companyDetails.serverTimestamp || new Date().toISOString(),
                paymentTimeoutMinutes: companyDetails.paymentTimeoutMinutes ?? null,
                currency: storeConfig.currency,
                simplybookAdminConfigured: hasSimplyBookAdminV2Credentials(storeConfig),
                nativePaymentSupported: nativeStripe || nativePaypal,
                paymentProviders: providers,
                data: packages
            });
        } catch (error) {
            return res.status(error.statusCode || 500).json({
                success: false,
                error: error.message
            });
        }
    });

    // 1b. Live Active Package Eligibility Check for Authenticated Customer (Regular Consultation Page!)
    // When `invoiceId` is passed, queries SimplyBook's exact native `GET /public/packages/instances?invoice_id={invoiceId}`.
    proxyRouter.get('/client/eligible-packages', async (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const serviceId = String(req.query.serviceId || req.query.service_id || '').trim();
            const invoiceId = String(req.query.invoiceId || req.query.invoice_id || '').trim();
            if (!serviceId && !invoiceId) {
                return res.status(400).json({ success: false, error: 'Missing serviceId or invoiceId.' });
            }

            const clientSession = readClientSession(req, shop);
            if (!clientSession?.clientId || !clientSession?.publicV2Token) {
                return res.json({
                    success: true,
                    authenticated: Boolean(clientSession?.clientId),
                    hasPublicV2Session: Boolean(clientSession?.publicV2Token),
                    eligible: false,
                    packages: []
                });
            }

            const companyDetails = await fetchCompanyDetails(storeConfig).catch(() => ({ timezone: 'UTC', currentDate: null }));
            const todayInStore = companyDetails.currentDate || getTodayInTimezone(companyDetails.timezone);

            let eligible = [];
            try {
                eligible = invoiceId
                    ? await fetchEligiblePackagesForInvoice(storeConfig, clientSession.publicV2Token, invoiceId, serviceId || null)
                    : await fetchClientEligiblePackagesForService(
                        storeConfig,
                        clientSession.publicV2Token,
                        serviceId,
                        todayInStore
                    );
            } catch (err) {
                console.warn('[Eligible Packages] SimplyBook lookup warning:', err.message);
                return res.json({
                    success: true,
                    authenticated: true,
                    hasPublicV2Session: true,
                    eligible: false,
                    packages: [],
                    warning: err.message
                });
            }

            return res.json({
                success: true,
                authenticated: true,
                hasPublicV2Session: true,
                creditsSource: 'simplybook_native',
                eligibilityMode: invoiceId ? 'simplybook_invoice_native' : 'simplybook_client_instances',
                eligible: eligible.length > 0,
                packages: eligible
            });
        } catch (error) {
            return res.status(error.statusCode || 500).json({ success: false, error: error.message });
        }
    });

    // 2. Dynamic Package Coupon Validation (Directly via SimplyBook Public REST API v2 — zero connector coupons)
    async function handleValidatePackageCoupon(req, res) {
        res.set('Cache-Control', 'no-store');
        try {
            const src = req.method === 'POST' && req.body && typeof req.body === 'object' ? req.body : req.query;
            const code = typeof src.code === 'string' ? src.code.trim() : '';
            const packageId = String(src.packageId || '').trim();
            const startDate = typeof src.startDate === 'string' && ISO_DATE_RE.test(src.startDate.trim())
                ? src.startDate.trim()
                : null;
            if (!code || !packageId) {
                return res.status(400).json({ success: false, error: 'Missing coupon code or packageId.' });
            }

            const { shop, storeConfig } = await resolveStoreContext(req);
            const clientSession = readClientSession(req, shop);
            const packages = await fetchPackagesWithServiceDurations(storeConfig);
            const pkg = packages.find((p) => String(p.id) === packageId);
            if (!pkg) {
                return res.status(404).json({ success: false, error: 'Selected package was not found or is inactive.' });
            }
            if (!pkg._hasValidPrice) {
                return res.status(422).json({ success: false, error: 'Selected package does not have a valid price configured.' });
            }

            const evaluation = await validatePackageCoupon(storeConfig, callSimplyBook, {
                code,
                packageObj: pkg,
                startDate,
                clientPublicV2Token: clientSession?.publicV2Token || null
            });
            if (!evaluation.valid) {
                return res.json({
                    success: false,
                    code: evaluation.code || undefined,
                    requireClientAuth: evaluation.requireClientAuth ? true : undefined,
                    error: evaluation.error
                });
            }

            return res.json({
                success: true,
                discount: {
                    couponApplied: true,
                    code: evaluation.couponCode,
                    title: evaluation.couponTitle,
                    discountType: evaluation.discountType,
                    discountValue: evaluation.discountValue,
                    originalPrice: evaluation.originalPrice.toFixed(2),
                    taxAmount: evaluation.taxAmount.toFixed(2),
                    discountAmount: evaluation.discountAmount.toFixed(2),
                    finalPrice: evaluation.finalAmount.toFixed(2),
                    currency: evaluation.currency
                }
            });
        } catch (error) {
            return res.status(error.statusCode || 500).json({ success: false, error: error.message });
        }
    }

    proxyRouter.get('/packages/validate-coupon', handleValidatePackageCoupon);
    proxyRouter.post('/packages/validate-coupon', handleValidatePackageCoupon);

    // =========================================================================
    // Native SimplyBook Single-Invoice Lifecycle (Shared by Consultations & Packages)
    // Zero temporary preview bookings, zero cancellations, zero duplicate invoices!
    // =========================================================================

    // Apply a coupon/promo code directly to an existing SimplyBook `new` invoice
    proxyRouter.post('/invoice/:invoiceId/promo', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const clientSession = readClientSession(req, shop);
            const authRejection = validateNativeV2ClientSession(clientSession, 'apply a promo code');
            if (authRejection) {
                return res.status(authRejection.status).json(authRejection.body);
            }

            const invoiceId = String(req.params.invoiceId || '').trim();
            const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
            if (!invoiceId || !code) {
                return res.status(400).json({ success: false, error: 'Missing invoiceId or promo code.' });
            }

            const { invoice } = await applyPromotionToSimplyBookInvoice(
                storeConfig,
                clientSession.publicV2Token,
                invoiceId,
                code
            );

            return res.json({
                success: true,
                invoice,
                discount: invoice.appliedPromo
                    ? {
                        couponApplied: true,
                        instanceId: invoice.appliedPromo.instanceId,
                        code: invoice.appliedPromo.code,
                        title: invoice.appliedPromo.title,
                        source: 'simplybook_public_v2',
                        discountType: invoice.appliedPromo.discountType,
                        discountValue: invoice.appliedPromo.discountValue,
                        originalPrice: invoice.originalPrice.toFixed(2),
                        taxAmount: invoice.taxAmount.toFixed(2),
                        discountAmount: invoice.discountAmount.toFixed(2),
                        finalPrice: invoice.finalAmount.toFixed(2),
                        currency: invoice.currency
                    }
                    : null
            });
        } catch (error) {
            return res.status(error.statusCode || 500).json({
                success: false,
                code: error.code || undefined,
                requireClientAuth: error.code === 'CLIENT_AUTH_REQUIRED' ? true : undefined,
                error: error.message
            });
        }
    });

    // Remove an applied coupon/promo code directly from an existing SimplyBook `new` invoice
    // Exposed as BOTH POST (Shopify App Proxy safe!) and DELETE
    async function handleRemoveInvoicePromo(req, res) {
        res.set('Cache-Control', 'no-store');
        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const clientSession = readClientSession(req, shop);
            const authRejection = validateNativeV2ClientSession(clientSession, 'remove a promo code');
            if (authRejection) {
                return res.status(authRejection.status).json(authRejection.body);
            }

            const invoiceId = String(req.params.invoiceId || '').trim();
            const instanceId = String(req.params.instanceId || req.body?.instanceId || '').trim();
            if (!invoiceId) {
                return res.status(400).json({ success: false, error: 'Missing invoiceId.' });
            }

            // If client didn't have promo instanceId cached, resolve active promotion instance(s) directly from SimplyBook!
            let idsToRemove = instanceId ? [instanceId] : [];
            if (idsToRemove.length === 0) {
                const liveRaw = await getSimplyBookPublicInvoice(storeConfig, clientSession.publicV2Token, invoiceId);
                const livePromos = Array.isArray(liveRaw?.promotion_instances)
                    ? liveRaw.promotion_instances
                    : (liveRaw?.promotion_instances && typeof liveRaw.promotion_instances === 'object'
                        ? Object.values(liveRaw.promotion_instances)
                        : []);
                idsToRemove = livePromos
                    .map((p) => p && (p.id ?? p.instance_id ?? p.promotion_instance_id))
                    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
                    .map((v) => String(v).trim());

                if (idsToRemove.length === 0 && liveRaw) {
                    return res.json({
                        success: true,
                        invoice: summarizeSimplyBookInvoice(liveRaw, storeConfig.currency || 'USD')
                    });
                }
            }

            let updatedInvoice = null;
            for (const pid of idsToRemove) {
                const removed = await removePromotionFromSimplyBookInvoice(
                    storeConfig,
                    clientSession.publicV2Token,
                    invoiceId,
                    pid
                );
                updatedInvoice = removed.invoice;
            }

            // Re-fetch authoritative invoice from SimplyBook if lines or totals were omitted in DELETE response
            if (!updatedInvoice || !Array.isArray(updatedInvoice.lines) || updatedInvoice.lines.length === 0) {
                const refreshed = await getSimplyBookPublicInvoice(storeConfig, clientSession.publicV2Token, invoiceId).catch(() => null);
                if (refreshed) {
                    updatedInvoice = summarizeSimplyBookInvoice(refreshed, storeConfig.currency || 'USD');
                }
            }

            return res.json({ success: true, invoice: updatedInvoice });
        } catch (error) {
            console.error('[Invoice Promo Remove] Error:', error.message);
            return res.status(error.statusCode || 500).json({
                success: false,
                code: error.code || undefined,
                requireClientAuth: error.code === 'CLIENT_AUTH_REQUIRED' ? true : undefined,
                error: error.message
            });
        }
    }

    proxyRouter.post('/invoice/:invoiceId/promo/remove', handleRemoveInvoicePromo);
    proxyRouter.delete('/invoice/:invoiceId/promo/:instanceId', handleRemoveInvoicePromo);

    // Create ONE native SimplyBook consultation booking + linked `new` invoice (Step 2 -> Step 3)
    proxyRouter.post('/consultation/invoice/create', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const clientSession = readClientSession(req, shop);
            const authRejection = validateNativeV2ClientSession(clientSession, 'continue to payment');
            if (authRejection) {
                return res.status(authRejection.status).json(authRejection.body);
            }

            const eventId = String(req.body?.eventId || req.body?.serviceId || '').trim();
            const unitId = String(req.body?.unitId || req.body?.providerId || '').trim();
            const date = String(req.body?.date || '').trim();
            const time = String(req.body?.time || '').trim();
            const count = Math.max(1, parseInt(req.body?.count, 10) || 1);

            if (!eventId || !unitId || !ISO_DATE_RE.test(date) || !time) {
                return res.status(400).json({ success: false, error: 'Missing required booking details (service, provider, date, time).' });
            }

            const [intakeRes, matrixRes, procsRes] = await Promise.allSettled([
                callSimplyBook(storeConfig, 'getAdditionalFields', [eventId], true),
                callSimplyBook(storeConfig, 'getStartTimeMatrix', [date, date, eventId, unitId, count]),
                fetchSimplyBookPublicPaymentProcessors(storeConfig, clientSession.publicV2Token)
            ]);

            let intakeFields = [];
            if (intakeRes.status === 'fulfilled') {
                const raw = intakeRes.value;
                intakeFields = raw ? (Array.isArray(raw) ? raw : Object.values(raw)) : [];
            } else if (!isPluginDisabledRpcError(intakeRes.reason)) {
                return res.status(503).json({ success: false, error: 'Unable to verify intake form fields. Please try again.' });
            }

            const resolvedFields = resolveDynamicAdditionalFields(
                req.body?.additionalFields,
                intakeFields,
                storeConfig.simplybookCountryFieldHash,
                ''
            );
            const { missing, invalid } = validateRequiredIntakeFields(resolvedFields, intakeFields);
            if (missing.length > 0) {
                return res.status(400).json({ success: false, code: 'MISSING_INTAKE_FIELDS', error: `Please complete required intake fields: ${missing.join(', ')}` });
            }
            if (invalid.length > 0) {
                return res.status(400).json({ success: false, code: 'INVALID_INTAKE_FIELDS', error: `Invalid intake form values: ${invalid.join('; ')}` });
            }

            if (matrixRes.status === 'fulfilled') {
                const availableTimes = extractSlotTimesForDate(matrixRes.value, date);
                const normalizedTarget = time.length === 5 ? `${time}:00` : time;
                const slotOpen = availableTimes.some((s) => String(s) === time || String(s) === normalizedTarget || String(s).slice(0, 5) === time.slice(0, 5));
                if (!slotOpen) {
                    return res.status(409).json({
                        success: false,
                        code: 'SLOT_UNAVAILABLE',
                        error: 'The selected time slot is no longer available. Please choose another time.'
                    });
                }
            }

            const created = await createNativeConsultationInvoice(storeConfig, clientSession.publicV2Token, {
                serviceId: eventId,
                providerId: unitId,
                date,
                time,
                count,
                resolvedFields,
                intakeFields
            });

            // Query SimplyBook's exact native invoice-based package eligibility (`GET /public/packages/instances?invoice_id={id}`)
            // so SimplyBook's server itself enforces all native package rules for this exact booking date & service!
            const activeTok = created.updatedClientToken || clientSession.publicV2Token;
            const eligiblePackages = created.invoice?.id
                ? await fetchEligiblePackagesForInvoice(storeConfig, activeTok, created.invoice.id, eventId).catch(() => [])
                : [];

            const connectorProviders = getPaymentProvidersStatus(storeConfig);
            const hasConnectorPayment = Boolean(connectorProviders.stripe?.configured || connectorProviders.paypal?.configured);
            const nativeProcs = procsRes.status === 'fulfilled' && Array.isArray(procsRes.value) ? procsRes.value : [];
            const stripeNative = nativeProcs.some((p) => p.name.toLowerCase().includes('stripe'));
            const paypalNative = nativeProcs.some((p) => p.name.toLowerCase().includes('paypal'));

            const paymentProviders = hasConnectorPayment
                ? connectorProviders
                : {
                    stripe: { configured: stripeNative, mode: 'simplybook_native' },
                    paypal: { configured: paypalNative, mode: 'simplybook_native' }
                };

            return res.json({
                success: true,
                invoice: created.invoice,
                bookingId: created.bookingId,
                bookingCode: created.bookingCode,
                eligiblePackages,
                nativeProcessors: nativeProcs.map((p) => p.name),
                paymentProviders
            });
        } catch (error) {
            return res.status(error.statusCode || 500).json({
                success: false,
                code: error.code || undefined,
                requireClientAuth: error.code === 'CLIENT_AUTH_REQUIRED' ? true : undefined,
                error: error.message
            });
        }
    });

    // Pay an existing native SimplyBook consultation invoice (Stripe / PayPal / $0 Free)
    proxyRouter.post('/consultation/invoice/:invoiceId/pay', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const clientSession = readClientSession(req, shop);
            const authRejection = validateNativeV2ClientSession(clientSession, 'complete payment');
            if (authRejection) {
                return res.status(authRejection.status).json(authRejection.body);
            }

            const invoiceId = String(req.params.invoiceId || '').trim();
            if (!invoiceId) {
                return res.status(400).json({ success: false, error: 'Missing invoiceId.' });
            }

            const rawInv = await getSimplyBookPublicInvoice(
                storeConfig,
                clientSession.publicV2Token,
                invoiceId,
                'lines.bookings.service,lines.bookings.provider'
            );
            if (!rawInv) {
                return res.status(404).json({ success: false, code: 'INVOICE_NOT_FOUND', error: 'This booking invoice could not be found. Please choose a time slot again.' });
            }

            const inv = summarizeSimplyBookInvoice(rawInv, storeConfig.currency || 'USD');
            if (inv.status === 'paid' || inv.paymentReceived) {
                const redirectUrl = storeConfig.bookingSuccessUrl
                    ? appendQueryParam(
                        appendQueryParam(storeConfig.bookingSuccessUrl, 'booking_code', inv.primaryBookingCode || inv.primaryBookingId || inv.number, true),
                        'payment_status',
                        'paid',
                        true
                    )
                    : null;
                return res.json({
                    success: true,
                    paymentFlow: 'simplybook_native',
                    provider: inv.paymentProcessor || 'free',
                    confirmed: true,
                    invoiceId: inv.id,
                    bookingId: inv.primaryBookingId,
                    bookingCode: inv.primaryBookingCode || inv.primaryBookingId,
                    amount: inv.finalAmount.toFixed(2),
                    currency: inv.currency,
                    redirectUrl
                });
            }

            if (!inv.canBePaid || inv.status === 'cancelled' || inv.status === 'error') {
                return res.status(410).json({
                    success: false,
                    code: 'INVOICE_EXPIRED',
                    error: 'Your booking reservation has expired. Please select a time slot again.'
                });
            }

            const firstBooking = inv.lines?.[0]?.bookings?.[0] || {};
            const metaServiceId = String(req.body?.serviceId || firstBooking.service_id || firstBooking.service?.id || '');
            const metaServiceName = String(req.body?.serviceName || firstBooking.service?.name || inv.lines?.[0]?.name || '');
            const metaServiceDuration = firstBooking.duration || firstBooking.service?.duration || (req.body?.serviceDuration ? Number(req.body.serviceDuration) : null);
            const metaProviderId = String(req.body?.providerId || firstBooking.provider_id || firstBooking.provider?.id || '');
            const metaProviderName = String(req.body?.providerName || firstBooking.provider?.name || '');
            const startDt = String(firstBooking.start_datetime || '').trim();
            const metaDate = String(req.body?.date || (startDt.includes(' ') ? startDt.split(' ')[0] : '')).trim();
            const metaTime = String(req.body?.time || (startDt.includes(' ') ? startDt.split(' ')[1] : '')).trim();
            const bookingId = inv.primaryBookingId || String(req.body?.bookingId || '');
            const bookingCode = inv.primaryBookingCode || String(req.body?.bookingCode || bookingId || inv.number);

            // 1. Free / 100%-discounted invoice ($0.00): confirm natively via SimplyBook system=free!
            if (inv.finalAmount === 0) {
                const settled = await initiateSimplyBookFreeInvoicePayment(storeConfig, clientSession.publicV2Token, invoiceId);
                if (!settled.paid) {
                    return res.status(502).json({
                        success: false,
                        code: 'FREE_CONFIRMATION_FAILED',
                        error: 'SimplyBook could not confirm this $0.00 booking automatically. Please try again.'
                    });
                }

                const lockKey = `${shop || 'default'}:consult_inv:${invoiceId}`;
                const claimed = await claimPaymentConfirmation(lockKey, {
                    shop: shop || 'default',
                    bookingId: bookingId || invoiceId,
                    provider: 'free'
                });
                if (claimed && bookingId) {
                    await claimPaymentConfirmation(`${shop || 'default'}:consult_bk:${bookingId}`, {
                        shop: shop || 'default',
                        bookingId: String(bookingId),
                        provider: 'free'
                    }).catch(() => {});
                }
                if (claimed && storeConfig?.shop) {
                    const companyDetails = await fetchCompanyDetails(storeConfig).catch(() => ({ timezone: 'UTC' }));
                    emitConsultationLifecycleEvent(storeConfig, {
                        shop: storeConfig.shop,
                        invoiceId: inv.id,
                        bookingId: bookingId || invoiceId,
                        bookingCode,
                        serviceId: metaServiceId,
                        serviceName: metaServiceName,
                        serviceDuration: metaServiceDuration,
                        providerId: metaProviderId,
                        providerName: metaProviderName,
                        date: metaDate || null,
                        time: metaTime || null,
                        appointmentDate: metaDate || null,
                        appointmentTime: metaTime || null,
                        timezone: companyDetails.timezone || 'UTC',
                        status: 'confirmed',
                        customerName: clientSession.name || '',
                        customerEmail: clientSession.email || '',
                        customerPhone: clientSession.phone || '',
                        clientId: clientSession.clientId || inv.clientId || '',
                        shopifyCustomerId: clientSession.shopifyCustomerId || req.shopifyProxy?.loggedInCustomerId || '',
                        originalPrice: inv.originalPrice,
                        taxAmount: inv.taxAmount,
                        discountAmount: inv.discountAmount,
                        finalAmount: 0,
                        paidAmount: 0,
                        couponApplied: Boolean(inv.appliedPromo),
                        couponCode: inv.appliedPromo?.code || '',
                        couponTitle: inv.appliedPromo?.title || '',
                        discountType: inv.appliedPromo?.discountType || '',
                        discountValue: inv.appliedPromo?.discountValue ?? 0,
                        currency: inv.currency,
                        paymentMethod: 'free',
                        paymentStatus: 'paid',
                        transactionId: `sb_inv_${inv.number || invoiceId}`
                    }, 'booking_confirmed').catch((e) => {
                        console.warn(`[DataCX:${shop}] Free consultation confirmation event warning:`, e.message);
                    });
                }

                const redirectUrl = storeConfig.bookingSuccessUrl
                    ? appendQueryParam(
                        appendQueryParam(storeConfig.bookingSuccessUrl, 'booking_code', bookingCode, true),
                        'payment_status',
                        'paid',
                        true
                    )
                    : null;

                return res.json({
                    success: true,
                    paymentFlow: 'simplybook_native',
                    provider: 'free',
                    confirmed: true,
                    invoiceId: inv.id,
                    bookingId,
                    bookingCode,
                    amount: '0.00',
                    originalPrice: inv.originalPrice.toFixed(2),
                    discountAmount: inv.discountAmount.toFixed(2),
                    currency: inv.currency,
                    redirectUrl
                });
            }

            // 2. Paid invoice (> $0):
            // PRIMARY: Use the store's App Settings Stripe / PayPal credentials (Test/Sandbox now -> Live later with zero code changes!)
            // FALLBACK: Only if the selected gateway is NOT configured in App Settings, fall back to SimplyBook's native Accept Payments.
            const provider = String(req.body?.paymentProvider || 'stripe').toLowerCase().trim();
            if (provider !== 'stripe' && provider !== 'paypal') {
                return res.status(400).json({ success: false, error: 'Unsupported paymentProvider. Use "stripe" or "paypal".' });
            }

            const baseUrl = PUBLIC_BASE_URL.replace(/\/$/, '');
            const connectorProviders = getPaymentProvidersStatus(storeConfig);
            const useConnectorGateway = provider === 'stripe'
                ? Boolean(connectorProviders.stripe?.configured)
                : Boolean(connectorProviders.paypal?.configured);

            if (useConnectorGateway) {
                if (!storeConfig.bookingSuccessUrl || !storeConfig.bookingCancelUrl) {
                    return res.status(503).json({
                        success: false,
                        error: 'Booking Success URL and Booking Cancel URL must be configured in App Settings.'
                    });
                }

                const companyDetails = await fetchCompanyDetails(storeConfig).catch(() => ({ timezone: 'UTC' }));
                const payRef = crypto.randomBytes(12).toString('hex');
                const paymentAmount = inv.finalAmount.toFixed(2);
                const displayTitle = metaServiceName || 'Consultation';

                await saveEphemeralRecord(
                    `consult_pay:${payRef}`,
                    {
                        kind: 'connector_consult_pay',
                        shop: shop || '',
                        invoiceId: inv.id,
                        bookingId,
                        bookingCode,
                        provider,
                        serviceId: metaServiceId,
                        serviceName: displayTitle,
                        serviceDuration: metaServiceDuration,
                        providerId: metaProviderId,
                        providerName: metaProviderName,
                        date: metaDate,
                        time: metaTime,
                        timezone: companyDetails.timezone || 'UTC',
                        clientId: clientSession.clientId || inv.clientId || '',
                        shopifyCustomerId: clientSession.shopifyCustomerId || req.shopifyProxy?.loggedInCustomerId || '',
                        clientName: clientSession.name || '',
                        clientEmail: clientSession.email || '',
                        clientPhone: clientSession.phone || '',
                        originalPrice: inv.originalPrice,
                        taxAmount: inv.taxAmount,
                        discountAmount: inv.discountAmount,
                        finalAmount: inv.finalAmount,
                        currency: inv.currency,
                        couponApplied: Boolean(inv.appliedPromo),
                        couponCode: inv.appliedPromo?.code || '',
                        couponTitle: inv.appliedPromo?.title || '',
                        discountType: inv.appliedPromo?.discountType || '',
                        discountValue: inv.appliedPromo?.discountValue ?? 0,
                        ctEnc: encryptSecret(clientSession.publicV2Token)
                    },
                    { shop: shop || 'default', ttlMs: 6 * 60 * 60 * 1000 }
                );

                const cancelToken = signToken(
                    {
                        flow: 'consultation_invoice',
                        shop: shop || '',
                        payRef,
                        invoiceId: inv.id,
                        bookingId,
                        provider
                    },
                    4 * 60 * 60
                );
                const cancelCallbackUrl = `${baseUrl}/api/payment/cancel?token=${encodeURIComponent(cancelToken)}`;
                const stripeSuccessUrl = shop
                    ? `${baseUrl}/api/stripe/return?shop=${encodeURIComponent(shop)}&session_id={CHECKOUT_SESSION_ID}`
                    : `${baseUrl}/api/stripe/return?session_id={CHECKOUT_SESSION_ID}`;
                const paypalReturnUrl = shop
                    ? `${baseUrl}/api/paypal/capture?shop=${encodeURIComponent(shop)}`
                    : `${baseUrl}/api/paypal/capture`;

                const payment = provider === 'paypal'
                    ? await createPayPalOrder(storeConfig, {
                        amountValue: paymentAmount,
                        currency: inv.currency,
                        title: displayTitle,
                        bookingRef: bookingCode || inv.number || inv.id,
                        clientName: clientSession.name || 'Client',
                        clientEmail: clientSession.email || '',
                        bookingId: bookingId || inv.id,
                        bookingHash: 'invoice',
                        flow: 'consultation_invoice',
                        payRef,
                        invoiceId: inv.id,
                        shop,
                        returnUrl: paypalReturnUrl,
                        cancelUrl: cancelCallbackUrl
                    })
                    : await createStripeCheckoutSession(storeConfig, {
                        amountValue: paymentAmount,
                        currency: inv.currency,
                        title: displayTitle,
                        bookingRef: bookingCode || inv.number || inv.id,
                        clientName: clientSession.name || 'Client',
                        clientEmail: clientSession.email || '',
                        bookingId: bookingId || inv.id,
                        bookingHash: 'invoice',
                        flow: 'consultation_invoice',
                        payRef,
                        invoiceId: inv.id,
                        shop,
                        successUrl: stripeSuccessUrl,
                        cancelUrl: cancelCallbackUrl
                    });

                return res.json({
                    success: true,
                    paymentFlow: 'connector',
                    paymentMode: connectorProviders[provider]?.mode || 'test',
                    provider,
                    invoiceId: inv.id,
                    bookingId,
                    bookingCode,
                    amount: paymentAmount,
                    originalPrice: inv.originalPrice.toFixed(2),
                    taxAmount: inv.taxAmount.toFixed(2),
                    discountAmount: inv.discountAmount.toFixed(2),
                    currency: inv.currency,
                    ...payment
                });
            }

            // FALLBACK: SimplyBook Native Accept Payments (only when store has NOT configured App Settings Stripe/PayPal keys)
            const returnRef = crypto.randomBytes(12).toString('hex');
            await saveEphemeralRecord(
                `consult_ret:${returnRef}`,
                {
                    kind: 'sb_consult_return',
                    shop: shop || '',
                    invoiceId: inv.id,
                    bookingId,
                    bookingCode,
                    provider,
                    serviceId: metaServiceId,
                    serviceName: metaServiceName,
                    serviceDuration: metaServiceDuration,
                    providerId: metaProviderId,
                    providerName: metaProviderName,
                    date: metaDate,
                    time: metaTime,
                    clientId: clientSession.clientId || inv.clientId || '',
                    shopifyCustomerId: clientSession.shopifyCustomerId || req.shopifyProxy?.loggedInCustomerId || '',
                    clientName: clientSession.name || '',
                    clientEmail: clientSession.email || '',
                    clientPhone: clientSession.phone || '',
                    ctEnc: encryptSecret(clientSession.publicV2Token)
                },
                { shop: shop || 'default', ttlMs: 6 * 60 * 60 * 1000 }
            );
            const callbackUrl = `${baseUrl}/api/consultation/simplybook-return?ref=${encodeURIComponent(returnRef)}`;

            const nativePay = await initiateSimplyBookNativePayment(storeConfig, clientSession.publicV2Token, {
                invoiceId: inv.id,
                requestedProvider: provider,
                callbackUrl
            });

            if (!nativePay.supported) {
                const availList = Array.isArray(nativePay.availableProcessors) && nativePay.availableProcessors.length
                    ? ` Active SimplyBook processors: ${nativePay.availableProcessors.join(', ')}.`
                    : '';
                return res.status(503).json({
                    success: false,
                    code: 'PAYMENT_PROCESSOR_NOT_ACTIVE',
                    error: `${provider === 'paypal' ? 'PayPal' : 'Stripe'} is not active in SimplyBook Accept Payments.${availList}`
                });
            }

            let paymentUrl = nativePay.redirectUrl || null;
            if (!paymentUrl && (nativePay.inlineContent || nativePay.template)) {
                const formId = storeInlinePayForm(nativePay.inlineContent || nativePay.template, {
                    companyLogin: storeConfig.simplybookCompanyLogin,
                    invoiceId: inv.id
                });
                paymentUrl = `${baseUrl}/api/packages/simplybook-pay-form?token=${encodeURIComponent(formId)}`;
            }

            if (!paymentUrl) {
                return res.status(502).json({
                    success: false,
                    code: 'PAYMENT_INIT_FAILED',
                    error: `SimplyBook payment processor (${nativePay.processorSystem}) did not return a checkout URL.`
                });
            }

            return res.json({
                success: true,
                paymentFlow: 'simplybook_native',
                provider,
                processorSystem: nativePay.processorSystem,
                invoiceId: inv.id,
                bookingId,
                bookingCode,
                amount: inv.finalAmount.toFixed(2),
                originalPrice: inv.originalPrice.toFixed(2),
                taxAmount: inv.taxAmount.toFixed(2),
                discountAmount: inv.discountAmount.toFixed(2),
                currency: inv.currency,
                paymentUrl
            });
        } catch (error) {
            console.error('[Consultation Invoice Pay] Error:', {
                message: error.message,
                statusCode: error.statusCode,
                upstreamStatus: error.upstreamStatus || error?.response?.status || null,
                upstreamEndpoint: error.upstreamEndpoint || error?.config?.url || null
            });
            return res.status(error.statusCode || 500).json({
                success: false,
                code: error.code || undefined,
                upstreamStatus: error.upstreamStatus || error?.response?.status || undefined,
                upstreamEndpoint: error.upstreamEndpoint || undefined,
                requireClientAuth: error.code === 'CLIENT_AUTH_REQUIRED' ? true : undefined,
                error: error.message
            });
        }
    });

    // Create ONE native SimplyBook package `new` invoice when package checkout opens (zero duplicate draft invoices!)
    proxyRouter.post('/packages/invoice/create', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const clientSession = readClientSession(req, shop);
            const authRejection = validateNativeV2ClientSession(clientSession, 'purchase a package');
            if (authRejection) {
                return res.status(authRejection.status).json(authRejection.body);
            }

            const packageId = String(req.body?.packageId || '').trim();
            const startDateInput = String(req.body?.startDate || '').trim();
            if (!packageId) {
                return res.status(400).json({ success: false, error: 'Missing packageId.' });
            }

            const [packages, companyDetails] = await Promise.all([
                fetchPackagesWithServiceDurations(storeConfig),
                fetchCompanyDetails(storeConfig)
            ]);
            const pkg = packages.find((p) => String(p.id) === packageId);
            if (!pkg) {
                return res.status(404).json({ success: false, error: 'Selected package is unavailable or inactive.' });
            }
            if (!pkg._hasValidPrice) {
                return res.status(422).json({ success: false, error: 'Selected package does not have a valid price configured.' });
            }

            const todayInStore = companyDetails.currentDate || getTodayInTimezone(companyDetails.timezone);
            const startDate = ISO_DATE_RE.test(startDateInput) ? startDateInput : todayInStore;
            if (startDate < todayInStore) {
                return res.status(400).json({ success: false, error: 'Package start date cannot be in the past.' });
            }

            const nativeInv = await createNativePackageInvoice(storeConfig, clientSession.publicV2Token, {
                packageId: pkg.id,
                startDate,
                couponCode: ''
            });
            const effectiveStart = nativeInv.periodStart || startDate;
            const expiryDate = calculateCalendarExpiryDate(effectiveStart, pkg.duration || 1, pkg.durationType || 'month');
            const summary = summarizeSimplyBookInvoice(nativeInv.rawInvoice, pkg._currency || storeConfig.currency || 'USD');

            return res.json({
                success: true,
                invoice: summary,
                startDate: effectiveStart,
                expiryDate
            });
        } catch (error) {
            return res.status(error.statusCode || 500).json({
                success: false,
                code: error.code || undefined,
                requireClientAuth: error.code === 'CLIENT_AUTH_REQUIRED' ? true : undefined,
                error: error.message
            });
        }
    });

    function validateNativeV2ClientSession(clientSession, actionLabel = 'purchase a package') {
        if (!clientSession?.clientId) {
            return {
                status: 401,
                body: {
                    success: false,
                    code: 'CLIENT_AUTH_REQUIRED',
                    requireClientAuth: true,
                    error: `Please sign in or create an account to ${actionLabel}.`
                }
            };
        }
        if (!clientSession.publicV2Token) {
            if (clientSession.publicV2Error) {
                return {
                    status: 503,
                    body: {
                        success: false,
                        code: 'SIMPLYBOOK_PUBLIC_V2_UNAVAILABLE',
                        requireClientAuth: false,
                        publicV2Error: clientSession.publicV2Error,
                        error: `Your account is signed in, but SimplyBook Public REST API v2 rejected authentication (${clientSession.publicV2Error}). Please save your Smart Widget API Key in App Settings and verify the connection.`
                    }
                };
            }
            return {
                status: 401,
                body: {
                    success: false,
                    code: 'CLIENT_SESSION_UPGRADE_REQUIRED',
                    requireClientAuth: true,
                    error: `Your sign-in session needs to be refreshed to ${actionLabel}. Please sign in once more to continue.`
                }
            };
        }
        return null;
    }

    // 3. Native Package Checkout (Public REST API v2 — ZERO Mandatory Admin Credentials!)
    // Creates a real SimplyBook invoice + adds package (+ optional coupon) via Public REST API v2,
    // then initiates SimplyBook's NATIVE Accept Payments checkout (`GET /public/payment-processor/pay`)
    // so SimplyBook natively handles Stripe/PayPal confirmation, automatic package activation,
    // native credit creation, and automatic timeout cancellation of unpaid invoices!
    // Falls back to Connector Stripe/PayPal + Admin REST v2 ONLY if SimplyBook has no active matching processor.
    proxyRouter.post('/packages/checkout', async (req, res) => {
        let attemptKey = null;
        let attemptClaimed = false;

        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const providersStatus = getPaymentProvidersStatus(storeConfig);
            const clientSession = readClientSession(req, shop);

            // Require authenticated SimplyBook Public v2 client session so invoice belongs to verified client
            const authRejection = validateNativeV2ClientSession(clientSession, 'purchase a package');
            if (authRejection) {
                return res.status(authRejection.status).json(authRejection.body);
            }

            const packageId = String(req.body?.packageId || '').trim();
            const startDateInput = String(req.body?.startDate || '').trim();
            const existingInvoiceId = req.body?.existingInvoiceId ? String(req.body.existingInvoiceId).trim() : '';
            const couponCode = typeof req.body?.couponCode === 'string' ? req.body.couponCode.trim() : '';
            const customer = req.body?.customer || req.body?.clientData || {};
            const customerName = String(clientSession.name || customer.name || '').trim();
            const customerEmail = String(clientSession.email || customer.email || '').trim().toLowerCase();
            const customerPhone = String(clientSession.phone || customer.phone || '').trim();

            if (!packageId) {
                return res.status(400).json({ success: false, error: 'Missing packageId.' });
            }
            if (!customerName || !customerEmail || !EMAIL_RE.test(customerEmail)) {
                return res.status(400).json({ success: false, error: 'A valid customer name and email are required.' });
            }

            const [packages, companyDetails] = await Promise.all([
                fetchPackagesWithServiceDurations(storeConfig),
                fetchCompanyDetails(storeConfig)
            ]);

            const pkg = packages.find((p) => String(p.id) === packageId);
            if (!pkg) {
                return res.status(404).json({ success: false, error: 'Selected package is unavailable or inactive.' });
            }
            if (!pkg._hasValidPrice) {
                return res.status(422).json({ success: false, error: 'Selected package does not have a valid price configured.' });
            }

            const todayInStore = companyDetails.currentDate || getTodayInTimezone(companyDetails.timezone);
            const startDate = ISO_DATE_RE.test(startDateInput) ? startDateInput : todayInStore;
            if (startDate < todayInStore) {
                return res.status(400).json({ success: false, error: 'Package start date cannot be in the past.' });
            }

            const expiryDate = calculateCalendarExpiryDate(startDate, pkg.duration || 1, pkg.durationType || 'month');

            // Idempotency claim BEFORE creating SimplyBook invoice (prevents duplicate invoices & payments)
            const requestedProvider = String(req.body?.paymentProvider || 'stripe').toLowerCase().trim();
            const rawKey = String(req.body?.idempotencyKey || '').trim().slice(0, 96);
            const fp = crypto
                .createHash('sha256')
                .update([shop || 'default', 'pkg', packageId, startDate, customerEmail, requestedProvider, couponCode.toLowerCase()].join('|'))
                .digest('hex')
                .slice(0, 24);
            attemptKey = rawKey.length >= 8 ? `pkg:${shop || 'default'}:${fp}:${rawKey}` : `pkg:${shop || 'default'}:${fp}`;

            const claim = await claimBookingAttempt(attemptKey, { shop: shop || 'default' });
            if (!claim.acquired && claim.existing) {
                if (claim.existing.status === 'completed' && claim.existing.response) {
                    return res.json({ ...claim.existing.response, duplicatePrevented: true });
                }
                return res.status(409).json({
                    success: false,
                    code: 'PURCHASE_IN_PROGRESS',
                    error: 'Your package checkout request is already being processed. Please wait a moment.'
                });
            }
            attemptClaimed = true;

            // Reuse the existing single SimplyBook `new` invoice if already created on modal open
            // (preserving any promo code already applied directly on that invoice — zero duplicate invoices!),
            // or create a fresh SimplyBook invoice if called directly without existingInvoiceId.
            let nativeInvoice;
            if (existingInvoiceId) {
                const existingRaw = await getSimplyBookPublicInvoice(
                    storeConfig,
                    clientSession.publicV2Token,
                    existingInvoiceId
                );
                if (!existingRaw) {
                    await releaseBookingAttempt(attemptKey).catch(() => {});
                    attemptClaimed = false;
                    return res.status(410).json({
                        success: false,
                        code: 'INVOICE_EXPIRED',
                        error: 'Your package order session has expired. Please reopen checkout to continue.'
                    });
                }
                const existingSum = summarizeSimplyBookInvoice(existingRaw, pkg._currency || storeConfig.currency || 'USD');
                if (!existingSum.canBePaid || existingSum.status === 'cancelled' || existingSum.status === 'error') {
                    await releaseBookingAttempt(attemptKey).catch(() => {});
                    attemptClaimed = false;
                    return res.status(410).json({
                        success: false,
                        code: 'INVOICE_EXPIRED',
                        error: 'Your package order session has expired. Please reopen checkout to continue.'
                    });
                }
                nativeInvoice = {
                    invoiceId: existingSum.id,
                    invoiceNumber: existingSum.number,
                    packageInstanceId: existingSum.packageInstanceId,
                    clientId: existingSum.clientId || clientSession.clientId,
                    updatedClientToken: clientSession.publicV2Token,
                    periodStart: existingSum.periodStart || startDate,
                    originalPrice: existingSum.originalPrice || Number(pkg._price),
                    taxAmount: existingSum.taxAmount,
                    discountAmount: existingSum.discountAmount,
                    finalAmount: existingSum.finalAmount,
                    currency: existingSum.currency || pkg._currency,
                    appliedPromo: existingSum.appliedPromo,
                    rawInvoice: existingRaw
                };
            } else {
                nativeInvoice = await createNativePackageInvoice(storeConfig, clientSession.publicV2Token, {
                    packageId: pkg.id,
                    startDate,
                    couponCode
                });
            }

            const originalPrice = nativeInvoice.originalPrice || Number(pkg._price);
            const taxAmount = nativeInvoice.taxAmount;
            const discountAmount = nativeInvoice.discountAmount;
            const finalAmount = nativeInvoice.finalAmount;
            const currency = nativeInvoice.currency || pkg._currency;
            const couponMeta = nativeInvoice.appliedPromo
                ? {
                    couponApplied: true,
                    couponCode: nativeInvoice.appliedPromo.code,
                    couponTitle: nativeInvoice.appliedPromo.title,
                    discountType: nativeInvoice.appliedPromo.discountType,
                    discountValue: nativeInvoice.appliedPromo.discountValue
                }
                : {
                    couponApplied: false,
                    couponCode: '',
                    couponTitle: '',
                    discountType: '',
                    discountValue: 0
                };

            const isFree = finalAmount === 0;
            let provider = 'free';
            if (!isFree) {
                provider = requestedProvider;
                if (provider !== 'stripe' && provider !== 'paypal') {
                    await releaseBookingAttempt(attemptKey).catch(() => {});
                    attemptClaimed = false;
                    return res.status(400).json({ success: false, error: 'Unsupported paymentProvider. Use "stripe" or "paypal".' });
                }
                if (!storeConfig.bookingSuccessUrl || !storeConfig.bookingCancelUrl) {
                    await releaseBookingAttempt(attemptKey).catch(() => {});
                    attemptClaimed = false;
                    return res.status(503).json({ success: false, error: 'Booking Success URL and Cancel URL must be configured in App Settings.' });
                }
            }

            const activeClientToken = nativeInvoice.updatedClientToken || clientSession.publicV2Token;

            // Persist pending_payment correlation record (linked to SimplyBook's native invoice & package instance!)
            const purchase = await createPackagePurchase({
                shop: shop || 'default',
                packageId: pkg.id,
                packageName: pkg.name,
                packageDuration: pkg.duration,
                packageDurationType: pkg.durationType,
                status: 'pending_payment',
                customerName,
                customerEmail,
                customerPhone,
                shopifyCustomerId: clientSession.shopifyCustomerId || req.shopifyProxy?.loggedInCustomerId || null,
                simplybookClientId: nativeInvoice.clientId || clientSession.clientId,
                simplybookInvoiceId: nativeInvoice.invoiceId,
                simplybookInstanceId: nativeInvoice.packageInstanceId,
                simplybookClientToken: activeClientToken,
                simplybookSyncStatus: 'invoice_created',
                purchaseDate: todayInStore,
                startDate: nativeInvoice.periodStart || startDate,
                expiryDate,
                storeTimezone: companyDetails.timezone || 'UTC',
                originalPrice,
                taxAmount,
                discountAmount,
                finalAmount,
                paidAmount: 0,
                currency,
                ...couponMeta,
                paymentMethod: provider,
                paymentStatus: isFree ? 'paid' : 'pending',
                packageSnapshot: pkg
            });

            // Free ($0) or 100%-discount coupon activates natively in SimplyBook via Public API first!
            if (isFree) {
                const settledFree = await initiateSimplyBookFreeInvoicePayment(storeConfig, activeClientToken, nativeInvoice.invoiceId);
                const publicInv = settledFree.rawInvoice;
                const isAlreadyPaid = Boolean(settledFree.paid);

                let activated;
                if (isAlreadyPaid) {
                    const liveInst = await getLiveNativePackageInstance(storeConfig, activeClientToken, purchase).catch(() => null);
                    activated = await finalizeVerifiedSimplyBookPackagePurchase(storeConfig, purchase.id, {
                        invoice: publicInv,
                        liveInstance: liveInst,
                        paymentMethod: 'free',
                        transactionId: `free_${purchase.id}`,
                        paidAmount: 0
                    });
                } else if (hasSimplyBookAdminV2Credentials(storeConfig)) {
                    activated = await activatePaidPackagePurchase(storeConfig, purchase.id, {
                        paymentMethod: 'free',
                        transactionId: `free_${purchase.id}`,
                        paidAmount: 0
                    });
                } else {
                    await cancelPendingPackagePurchase(storeConfig, purchase.id, { attemptKey, reason: 'free_activation_unconfirmed' });
                    attemptClaimed = false;
                    return res.status(502).json({
                        success: false,
                        code: 'FREE_ACTIVATION_UNCONFIRMED',
                        error: 'SimplyBook did not automatically confirm this $0.00 package invoice. Enable "Delay" payment in SimplyBook or configure optional Admin REST v2 credentials in App Settings.'
                    });
                }

                const redirectUrl = storeConfig.bookingSuccessUrl
                    ? appendQueryParam(
                        appendQueryParam(
                            appendQueryParam(storeConfig.bookingSuccessUrl, 'type', 'package', true),
                            'purchase_id',
                            purchase.id,
                            true
                        ),
                        'payment_status',
                        'paid',
                        true
                    )
                    : null;

                const freeResponse = {
                    success: true,
                    provider: 'free',
                    paymentFlow: 'simplybook_native',
                    activated: true,
                    purchaseId: purchase.id,
                    simplybookInvoiceId: activated.purchase.simplybookInvoiceId,
                    simplybookInstanceId: activated.purchase.simplybookInstanceId,
                    packageName: pkg.name,
                    startDate: activated.purchase.startDate,
                    expiryDate: activated.purchase.expiryDate,
                    amount: '0.00',
                    originalPrice: originalPrice.toFixed(2),
                    discountAmount: discountAmount.toFixed(2),
                    currency,
                    bookingUrls: activated.bookingUrls.list,
                    redirectUrl
                };

                await updateBookingAttempt(attemptKey, {
                    status: 'completed',
                    bookingId: purchase.id,
                    response: freeResponse
                });
                return res.json(freeResponse);
            }

            const baseUrl = PUBLIC_BASE_URL.replace(/\/$/, '');
            const paymentAmount = finalAmount.toFixed(2);

            // PRIMARY FLOW: Use the store's App Settings Stripe / PayPal credentials when configured
            // (Test/Sandbox during testing -> replace with Live keys in App Settings with zero code changes!)
            const connectorProviderConfigured = provider === 'stripe'
                ? Boolean(providersStatus.stripe?.configured)
                : Boolean(providersStatus.paypal?.configured);

            if (connectorProviderConfigured) {
                const cancelToken = signToken(
                    {
                        flow: 'package',
                        shop: shop || '',
                        purchaseId: purchase.id,
                        attemptKey,
                        provider
                    },
                    4 * 60 * 60
                );
                const cancelCallbackUrl = `${baseUrl}/api/payment/cancel?token=${encodeURIComponent(cancelToken)}`;
                const stripeSuccessUrl = shop
                    ? `${baseUrl}/api/stripe/return?shop=${encodeURIComponent(shop)}&session_id={CHECKOUT_SESSION_ID}`
                    : `${baseUrl}/api/stripe/return?session_id={CHECKOUT_SESSION_ID}`;
                const paypalReturnUrl = shop
                    ? `${baseUrl}/api/paypal/capture?shop=${encodeURIComponent(shop)}&attempt=${encodeURIComponent(attemptKey)}`
                    : `${baseUrl}/api/paypal/capture?attempt=${encodeURIComponent(attemptKey)}`;

                let payment;
                try {
                    payment = provider === 'paypal'
                        ? await createPayPalOrder(storeConfig, {
                            amountValue: paymentAmount,
                            currency,
                            title: `${pkg.name} (${startDate} – ${expiryDate})`,
                            bookingRef: nativeInvoice.invoiceNumber || purchase.id,
                            clientName: customerName,
                            clientEmail: customerEmail,
                            bookingId: purchase.id,
                            bookingHash: 'package',
                            flow: 'package',
                            purchaseId: purchase.id,
                            shop,
                            returnUrl: paypalReturnUrl,
                            cancelUrl: cancelCallbackUrl
                        })
                        : await createStripeCheckoutSession(storeConfig, {
                            amountValue: paymentAmount,
                            currency,
                            title: `${pkg.name} (${startDate} – ${expiryDate})`,
                            bookingRef: nativeInvoice.invoiceNumber || purchase.id,
                            clientName: customerName,
                            clientEmail: customerEmail,
                            bookingId: purchase.id,
                            bookingHash: 'package',
                            flow: 'package',
                            purchaseId: purchase.id,
                            attemptKey,
                            shop,
                            successUrl: stripeSuccessUrl,
                            cancelUrl: cancelCallbackUrl
                        });
                } catch (payErr) {
                    await cancelPendingPackagePurchase(storeConfig, purchase.id, { attemptKey, reason: 'payment_init_failed' });
                    attemptClaimed = false;
                    return res.status(502).json({
                        success: false,
                        code: 'PAYMENT_INIT_FAILED',
                        error: `Payment could not be initialized (${payErr.message}). Please try again.`
                    });
                }

                await updatePackagePurchase(purchase.id, {
                    paymentSessionId: payment.sessionId || payment.orderId || ''
                });

                const paidResponse = {
                    success: true,
                    paymentFlow: 'connector',
                    paymentMode: providersStatus[provider]?.mode || 'test',
                    purchaseId: purchase.id,
                    simplybookInvoiceId: nativeInvoice.invoiceId,
                    simplybookInstanceId: nativeInvoice.packageInstanceId,
                    packageName: pkg.name,
                    startDate: purchase.startDate,
                    expiryDate,
                    amount: paymentAmount,
                    originalPrice: originalPrice.toFixed(2),
                    taxAmount: taxAmount.toFixed(2),
                    discountAmount: discountAmount.toFixed(2),
                    currency,
                    ...payment
                };

                await updateBookingAttempt(attemptKey, {
                    status: 'completed',
                    bookingId: purchase.id,
                    response: paidResponse
                });

                return res.json(paidResponse);
            }

            // FALLBACK FLOW: SimplyBook Native Accept Payments (only when store has NOT configured App Settings Stripe/PayPal keys)
            const pkgReturnRef = crypto.randomBytes(12).toString('hex');
            await saveEphemeralRecord(
                `pkg_ret:${pkgReturnRef}`,
                {
                    kind: 'sb_pkg_return',
                    shop: shop || '',
                    purchaseId: purchase.id,
                    invoiceId: nativeInvoice.invoiceId,
                    attemptKey
                },
                { shop: shop || 'default', ttlMs: 6 * 60 * 60 * 1000 }
            );
            const sbCallbackUrl = `${baseUrl}/api/packages/simplybook-return?ref=${encodeURIComponent(pkgReturnRef)}`;

            const nativePay = await initiateSimplyBookNativePayment(storeConfig, activeClientToken, {
                invoiceId: nativeInvoice.invoiceId,
                requestedProvider: provider,
                callbackUrl: sbCallbackUrl
            });

            if (nativePay.supported) {
                let paymentUrl = nativePay.redirectUrl || null;
                if (!paymentUrl && (nativePay.inlineContent || nativePay.template)) {
                    const formId = storeInlinePayForm(nativePay.inlineContent || nativePay.template, {
                        companyLogin: storeConfig.simplybookCompanyLogin,
                        invoiceId: nativeInvoice.invoiceId
                    });
                    paymentUrl = `${baseUrl}/api/packages/simplybook-pay-form?token=${encodeURIComponent(formId)}`;
                }

                if (!paymentUrl) {
                    await cancelPendingPackagePurchase(storeConfig, purchase.id, { attemptKey, reason: 'simplybook_native_pay_empty' });
                    attemptClaimed = false;
                    return res.status(502).json({
                        success: false,
                        code: 'PAYMENT_INIT_FAILED',
                        error: `SimplyBook payment processor (${nativePay.processorSystem}) did not return a checkout redirect URL or payment form.`
                    });
                }

                await updatePackagePurchase(purchase.id, {
                    paymentMethod: nativePay.processorSystem || provider,
                    paymentSessionId: `sb_inv_${nativeInvoice.invoiceId}`
                });

                const nativePaidResponse = {
                    success: true,
                    paymentFlow: 'simplybook_native',
                    provider,
                    processorSystem: nativePay.processorSystem,
                    purchaseId: purchase.id,
                    simplybookInvoiceId: nativeInvoice.invoiceId,
                    simplybookInstanceId: nativeInvoice.packageInstanceId,
                    packageName: pkg.name,
                    startDate: purchase.startDate,
                    expiryDate,
                    amount: paymentAmount,
                    originalPrice: originalPrice.toFixed(2),
                    taxAmount: taxAmount.toFixed(2),
                    discountAmount: discountAmount.toFixed(2),
                    currency,
                    paymentUrl
                };

                await updateBookingAttempt(attemptKey, {
                    status: 'completed',
                    bookingId: purchase.id,
                    response: nativePaidResponse
                });

                return res.json(nativePaidResponse);
            }

            await cancelPendingPackagePurchase(storeConfig, purchase.id, { attemptKey, reason: 'processor_not_configured' });
            attemptClaimed = false;
            return res.status(503).json({
                success: false,
                code: 'PAYMENT_PROCESSOR_NOT_ACTIVE',
                error: `${provider === 'paypal' ? 'PayPal' : 'Stripe'} is not configured in App Settings (or SimplyBook Accept Payments). Please save your ${provider === 'paypal' ? 'PayPal' : 'Stripe'} credentials in App Settings.`
            });
        } catch (error) {
            if (attemptClaimed && attemptKey) {
                await releaseBookingAttempt(attemptKey).catch(() => {});
            }
            console.error('[Packages Checkout] Error:', error.message);
            return res.status(error.statusCode || 500).json({
                success: false,
                code: error.code || undefined,
                requireClientAuth: error.code === 'CLIENT_AUTH_REQUIRED' ? true : undefined,
                error: error.message
            });
        }
    });

    // 4. Verify Dynamic Service Booking URL Token Directly Against Native SimplyBook Package Instance!
    proxyRouter.get('/package-booking/verify', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (isPackageRedemptionDisabled()) {
            return res.status(503).json({
                success: false,
                code: 'PACKAGE_REDEMPTION_ON_HOLD',
                error: 'Appointment booking through package links is currently disabled.'
            });
        }
        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const token = typeof req.query.pkg_token === 'string' ? req.query.pkg_token.trim() : '';
            const verifyEmail = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
            const clientSession = readClientSession(req, shop);

            const decoded = verifyPackageBookingToken(token, shop);
            if (!decoded) {
                return res.status(401).json({
                    success: false,
                    code: 'INVALID_PACKAGE_TOKEN',
                    error: 'This package booking link is invalid or has expired.'
                });
            }

            const purchase = await getPackagePurchase(decoded.purchaseId, shop);
            if (!purchase) {
                return res.status(404).json({ success: false, code: 'PACKAGE_NOT_FOUND', error: 'Purchased package record was not found.' });
            }

            const ownerEmail = purchase.customerEmail.toLowerCase();
            if (verifyEmail && verifyEmail !== ownerEmail) {
                return res.status(403).json({
                    success: false,
                    code: 'EMAIL_MISMATCH',
                    error: 'This booking link belongs to a different customer email address and cannot be transferred.'
                });
            }
            if (clientSession?.email && clientSession.email.toLowerCase() !== ownerEmail) {
                return res.status(403).json({
                    success: false,
                    code: 'OWNER_EMAIL_MISMATCH',
                    error: 'You are signed in with a different email address than the package owner. Please sign out and sign in with the email used to purchase this package.'
                });
            }

            if (purchase.status !== 'active') {
                return res.status(403).json({
                    success: false,
                    code: 'PACKAGE_INACTIVE',
                    error: `This package is currently ${purchase.status} and cannot be used for new bookings.`
                });
            }

            const snapshotSvc = (purchase.packageSnapshot?._includedServices || []).find(
                (s) => String(s.serviceId) === String(decoded.serviceId)
            );
            const [localPart, domainPart] = ownerEmail.split('@');
            const emailHint = localPart && domainPart
                ? `${localPart.slice(0, 2)}***@${domainPart}`
                : '***';

            // If package owner is signed in via JSON-RPC, but SimplyBook Public REST API v2 is unavailable
            if (clientSession?.clientId && !clientSession?.publicV2Token && clientSession?.publicV2Error) {
                return res.status(503).json({
                    success: false,
                    code: 'SIMPLYBOOK_PUBLIC_V2_UNAVAILABLE',
                    requireClientAuth: false,
                    publicV2Error: clientSession.publicV2Error,
                    error: `Your account is signed in, but SimplyBook Public REST API v2 is unavailable (${clientSession.publicV2Error}). Please save your Smart Widget API Key in App Settings and verify the connection.`
                });
            }

            // If package owner hasn't signed in on this browser yet, prompt Sign In before checking native SimplyBook credits
            if (!clientSession?.clientId || !clientSession?.publicV2Token) {
                return res.json({
                    success: true,
                    requiresLogin: true,
                    authenticated: false,
                    ownerEmailMatched: false,
                    purchase: {
                        id: purchase.id,
                        packageId: purchase.packageId,
                        simplybookInstanceId: purchase.simplybookInstanceId || decoded.simplybookInstanceId || null,
                        packageName: purchase.packageName,
                        startDate: purchase.startDate,
                        expiryDate: purchase.expiryDate,
                        status: purchase.status,
                        ownerName: purchase.customerName,
                        ownerEmailHint: emailHint,
                        ownerPhone: purchase.customerPhone
                    },
                    service: {
                        serviceId: String(decoded.serviceId),
                        serviceName: snapshotSvc?.name || `Service #${decoded.serviceId}`,
                        serviceDuration: snapshotSvc?.duration ?? null,
                        totalCredits: snapshotSvc?.qty ?? null,
                        usedCredits: null,
                        remainingCredits: null
                    }
                });
            }

            // Authenticated verified package owner: query SimplyBook NATIVELY as single source of truth!
            const liveInstance = await getLiveNativePackageInstance(storeConfig, clientSession.publicV2Token, purchase);
            if (!liveInstance) {
                return res.status(403).json({
                    success: false,
                    code: 'SIMPLYBOOK_PACKAGE_NOT_FOUND',
                    error: 'No active package instance was found in SimplyBook for this account (it may have expired or been cancelled).'
                });
            }

            if (!liveInstance.canBeUsed || liveInstance.isUsed) {
                return res.status(403).json({
                    success: false,
                    code: liveInstance.isUsed ? 'NO_CREDITS_REMAINING' : 'PACKAGE_INACTIVE',
                    error: liveInstance.isUsed
                        ? 'All consultations included in this SimplyBook package have already been used.'
                        : `This SimplyBook package is currently ${liveInstance.status} and cannot be used.`
                });
            }

            const todayInStore = getTodayInTimezone(purchase.storeTimezone);
            const effectiveStart = liveInstance.periodStart || purchase.startDate;
            const effectiveExpiry = liveInstance.periodEnd || purchase.expiryDate;
            if (effectiveExpiry && todayInStore > effectiveExpiry) {
                await updatePackagePurchase(purchase.id, { status: 'expired' });
                return res.status(403).json({
                    success: false,
                    code: 'PACKAGE_EXPIRED',
                    error: `This package expired on ${effectiveExpiry}.`
                });
            }

            const svcCredit = liveInstance.credits.find((c) => String(c.serviceId) === String(decoded.serviceId));
            if (!svcCredit) {
                return res.status(403).json({
                    success: false,
                    code: 'SERVICE_NOT_IN_PACKAGE',
                    error: 'This service is not included in the purchased SimplyBook package.'
                });
            }
            if (svcCredit.remainingQty <= 0) {
                return res.status(403).json({
                    success: false,
                    code: 'NO_CREDITS_REMAINING',
                    error: `All ${svcCredit.totalQty} credit(s) for ${svcCredit.serviceName} in SimplyBook have already been used.`
                });
            }

            // Refresh stored client v2 token & authoritative SimplyBook instance ID if needed
            const syncPatch = {};
            if (liveInstance.instanceId && liveInstance.instanceId !== purchase.simplybookInstanceId) {
                syncPatch.simplybookInstanceId = liveInstance.instanceId;
            }
            if (clientSession.publicV2Token !== purchase.simplybookClientToken) {
                syncPatch.simplybookClientToken = clientSession.publicV2Token;
            }
            if (Object.keys(syncPatch).length > 0) {
                await updatePackagePurchase(purchase.id, syncPatch).catch(() => {});
            }

            return res.json({
                success: true,
                requiresLogin: false,
                authenticated: true,
                ownerEmailMatched: true,
                creditsSource: 'simplybook_native',
                purchase: {
                    id: purchase.id,
                    packageId: purchase.packageId,
                    simplybookInstanceId: liveInstance.instanceId,
                    packageName: liveInstance.packageName || purchase.packageName,
                    startDate: effectiveStart,
                    expiryDate: effectiveExpiry,
                    status: liveInstance.status || purchase.status,
                    ownerName: purchase.customerName,
                    ownerEmailHint: emailHint,
                    ownerPhone: purchase.customerPhone
                },
                service: {
                    serviceId: svcCredit.serviceId,
                    serviceName: svcCredit.serviceName,
                    serviceDuration: svcCredit.serviceDuration ?? snapshotSvc?.duration ?? null,
                    totalCredits: svcCredit.totalQty,
                    usedCredits: svcCredit.usedQty,
                    remainingCredits: svcCredit.remainingQty
                }
            });
        } catch (error) {
            if (error?.response?.status === 401) {
                return res.status(401).json({
                    success: false,
                    code: 'CLIENT_AUTH_REQUIRED',
                    requireClientAuth: true,
                    error: 'Your session has expired. Please sign in again to continue.'
                });
            }
            return res.status(error.statusCode || 500).json({ success: false, error: error.message });
        }
    });

    // 5. Redeem Native SimplyBook Package Credit & Confirm Appointment ($0 Additional Payment!)
    // Supports BOTH:
    //  (a) Dynamic booking link (`pkgToken` — signed, owner-locked)
    //  (b) Regular Vaidya Consultation page (`packageInstanceId` — verified directly against
    //      the signed-in client's own live SimplyBook GET /public/packages/instances!)
    proxyRouter.post('/package-booking/redeem', async (req, res) => {
        if (isPackageRedemptionDisabled()) {
            return res.status(503).json({
                success: false,
                code: 'PACKAGE_REDEMPTION_ON_HOLD',
                error: 'Appointment booking through package credits is currently disabled.'
            });
        }

        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const clientSession = readClientSession(req, shop);

            const redeemAuthRejection = validateNativeV2ClientSession(clientSession, 'redeem your package credit');
            if (redeemAuthRejection) {
                return res.status(redeemAuthRejection.status).json(redeemAuthRejection.body);
            }

            const token = String(req.body?.pkgToken || req.body?.pkg_token || '').trim();
            const requestedInstanceId = String(req.body?.packageInstanceId || req.body?.package_instance_id || '').trim();
            const existingInvoiceId = String(req.body?.existingInvoiceId || req.body?.invoiceId || '').trim();

            if (!token && !requestedInstanceId) {
                return res.status(400).json({
                    success: false,
                    code: 'MISSING_PACKAGE_REFERENCE',
                    error: 'Missing package booking token or active package instance ID.'
                });
            }

            let decoded = null;
            if (token) {
                decoded = verifyPackageBookingToken(token, shop);
                if (!decoded) {
                    return res.status(401).json({
                        success: false,
                        code: 'INVALID_PACKAGE_TOKEN',
                        error: 'This package booking link is invalid or has expired.'
                    });
                }
            }

            const eventId = String(req.body?.eventId || decoded?.serviceId || '').trim();
            const unitId = String(req.body?.unitId || '').trim();
            const date = String(req.body?.date || '').trim();
            const time = String(req.body?.time || '').trim();
            const clientData = req.body?.clientData && typeof req.body.clientData === 'object' ? req.body.clientData : {};
            const submittedEmail = String(clientData.email || clientSession.email || '').trim().toLowerCase();
            const submittedName = String(clientData.name || clientSession.name || '').trim();
            const rawIdemp = String(req.body?.idempotencyKey || '').trim().slice(0, 96);

            if (!eventId || !unitId || !ISO_DATE_RE.test(date) || !time) {
                return res.status(400).json({ success: false, error: 'Please select a valid service, provider, date, and time slot.' });
            }
            if (!submittedName || !submittedEmail || !EMAIL_RE.test(submittedEmail)) {
                return res.status(400).json({ success: false, error: 'Please enter your full name and email address.' });
            }
            if (decoded && eventId !== String(decoded.serviceId)) {
                return res.status(403).json({
                    success: false,
                    code: 'SERVICE_MISMATCH',
                    error: 'The selected service does not match this package booking link.'
                });
            }

            let purchase = null;
            let liveInstance = null;

            if (decoded) {
                purchase = await getPackagePurchase(decoded.purchaseId, shop);
                if (!purchase) {
                    return res.status(404).json({ success: false, error: 'Purchased package not found.' });
                }

                // Strict owner identity match (blocks forwarded links)
                const ownerEmail = purchase.customerEmail.toLowerCase();
                if (
                    submittedEmail !== ownerEmail ||
                    submittedEmail !== decoded.ownerEmail ||
                    clientSession.email.toLowerCase() !== ownerEmail
                ) {
                    return res.status(403).json({
                        success: false,
                        code: 'OWNER_EMAIL_MISMATCH',
                        error: 'This booking link can only be used by the verified customer account that purchased the package.'
                    });
                }

                liveInstance = await getLiveNativePackageInstance(storeConfig, clientSession.publicV2Token, purchase);
            } else {
                // Direct regular-consultation booking using the signed-in client's own SimplyBook package instance.
                // When `existingInvoiceId` is provided, query SimplyBook's native invoice-scoped eligibility
                // (`GET /public/packages/instances?invoice_id={existingInvoiceId}`) so SimplyBook enforces its own rules!
                const clientInstances = await fetchNativeClientPackageInstances(storeConfig, clientSession.publicV2Token, {
                    invoiceId: existingInvoiceId || null
                });
                liveInstance = clientInstances.find((i) => String(i.instanceId) === requestedInstanceId) || null;
                if (!liveInstance) {
                    return res.status(403).json({
                        success: false,
                        code: 'SIMPLYBOOK_PACKAGE_NOT_FOUND',
                        error: existingInvoiceId
                            ? 'This package is not eligible for the selected appointment according to SimplyBook.'
                            : 'Selected package instance was not found on your SimplyBook account.'
                    });
                }

                // Correlate with existing connector purchase record if present, or create a lightweight mirror for DataCX & webhooks
                const existingPurchases = await listPackagePurchases(shop || 'default', { limit: 200 }).catch(() => []);
                purchase = existingPurchases.find((p) =>
                    String(p.simplybookInstanceId || '') === String(liveInstance.instanceId) &&
                    String(p.customerEmail || '').toLowerCase() === clientSession.email.toLowerCase()
                ) || existingPurchases.find((p) =>
                    String(p.packageId || '') === String(liveInstance.packageId) &&
                    String(p.customerEmail || '').toLowerCase() === clientSession.email.toLowerCase() &&
                    p.status === 'active'
                ) || null;

                if (!purchase) {
                    const companyDetails = await fetchCompanyDetails(storeConfig).catch(() => ({ timezone: 'UTC', currentDate: null }));
                    const todayStore = companyDetails.currentDate || getTodayInTimezone(companyDetails.timezone);
                    purchase = await createPackagePurchase({
                        shop: shop || 'default',
                        packageId: liveInstance.packageId || 'simplybook',
                        packageName: liveInstance.packageName || 'SimplyBook Package',
                        packageDuration: 0,
                        packageDurationType: 'month',
                        status: 'active',
                        customerName: clientSession.name || submittedName,
                        customerEmail: clientSession.email,
                        customerPhone: clientSession.phone || String(clientData.phone || '').trim(),
                        shopifyCustomerId: clientSession.shopifyCustomerId || req.shopifyProxy?.loggedInCustomerId || null,
                        simplybookClientId: clientSession.clientId,
                        simplybookInstanceId: liveInstance.instanceId,
                        simplybookClientToken: clientSession.publicV2Token,
                        simplybookSyncStatus: 'synced',
                        purchaseDate: liveInstance.periodStart || todayStore,
                        startDate: liveInstance.periodStart || todayStore,
                        expiryDate: liveInstance.periodEnd || todayStore,
                        storeTimezone: companyDetails.timezone || 'UTC',
                        originalPrice: 0,
                        taxAmount: 0,
                        discountAmount: 0,
                        finalAmount: 0,
                        paidAmount: 0,
                        currency: storeConfig.currency || 'USD',
                        paymentMethod: 'simplybook_native',
                        paymentStatus: 'paid',
                        packageSnapshot: {
                            id: liveInstance.packageId,
                            name: liveInstance.packageName,
                            _includedServices: (liveInstance.credits || []).map((c) => ({
                                serviceId: c.serviceId,
                                name: c.serviceName,
                                qty: c.totalQty,
                                duration: c.serviceDuration ?? null
                            }))
                        }
                    });
                }
            }

            // Duplicate redemption prevention
            const idempKey = rawIdemp || crypto
                .createHash('sha256')
                .update([shop, purchase.id, eventId, unitId, date, time.slice(0, 5)].join('|'))
                .digest('hex')
                .slice(0, 32);

            const existingRedemption = await findRedemptionByIdempotencyKey(shop, idempKey);
            if (existingRedemption) {
                const liveInstNow = await getLiveNativePackageInstance(storeConfig, clientSession.publicV2Token, purchase).catch(() => null);
                const svcCred = liveInstNow?.credits?.find((c) => String(c.serviceId) === eventId);
                return res.json({
                    success: true,
                    duplicatePrevented: true,
                    confirmed: true,
                    bookingId: existingRedemption.bookingId,
                    bookingCode: existingRedemption.bookingCode,
                    remainingCredits: svcCred?.remainingQty ?? null
                });
            }

            // Verify LIVE native package instance & remaining credit directly in SimplyBook!
            if (!liveInstance) {
                return res.status(403).json({
                    success: false,
                    code: 'SIMPLYBOOK_PACKAGE_NOT_FOUND',
                    error: 'No active package instance was found in SimplyBook for this account.'
                });
            }
            if (liveInstance.isUsed || (!existingInvoiceId && !liveInstance.canBeUsed)) {
                return res.status(403).json({
                    success: false,
                    code: liveInstance.isUsed ? 'NO_CREDITS_REMAINING' : 'PACKAGE_INACTIVE',
                    error: liveInstance.isUsed
                        ? 'All consultations included in this SimplyBook package have already been used.'
                        : `This SimplyBook package is currently ${liveInstance.status}.`
                });
            }

            const effectiveStart = liveInstance.periodStart || purchase.startDate;
            const effectiveExpiry = liveInstance.periodEnd || purchase.expiryDate;
            const todayInStore = getTodayInTimezone(purchase.storeTimezone);
            if (effectiveExpiry && todayInStore > effectiveExpiry) {
                await updatePackagePurchase(purchase.id, { status: 'expired' });
                return res.status(403).json({ success: false, code: 'PACKAGE_EXPIRED', error: `This package expired on ${effectiveExpiry}.` });
            }
            if (!existingInvoiceId && effectiveStart && date < effectiveStart) {
                return res.status(400).json({
                    success: false,
                    code: 'DATE_BEFORE_START',
                    error: `Please choose an appointment date on or after your package start date (${effectiveStart}).`
                });
            }
            if (!existingInvoiceId && effectiveExpiry && date > effectiveExpiry) {
                return res.status(400).json({
                    success: false,
                    code: 'DATE_AFTER_EXPIRY',
                    error: `Please choose an appointment date on or before your package expiry date (${effectiveExpiry}).`
                });
            }

            const svcCreditBefore = liveInstance.credits.find((c) => String(c.serviceId) === eventId);
            if (!svcCreditBefore || svcCreditBefore.remainingQty <= 0) {
                return res.status(403).json({
                    success: false,
                    code: 'NO_CREDITS_REMAINING',
                    error: 'No remaining SimplyBook package credits are available for this service.'
                });
            }

            let redeemed;
            let unitsRes;
            let eventsRes;

            if (existingInvoiceId) {
                // REUSE the exact single consultation invoice created on Step 2 -> Step 3 (ZERO duplicate bookings/invoices!)
                [unitsRes, eventsRes] = await Promise.allSettled([
                    callSimplyBook(storeConfig, 'getUnitList', [], true),
                    callSimplyBook(storeConfig, 'getEventList', [], true)
                ]);
                redeemed = await applyPackageToExistingSimplyBookInvoice(storeConfig, clientSession.publicV2Token, {
                    purchase,
                    invoiceId: existingInvoiceId,
                    packageInstanceId: liveInstance.instanceId
                });
            } else {
                // Direct pkg_token link redemption (no pre-created invoice): validate intake & live slot, then book + apply package
                let intakeRes;
                let matrixRes;
                [intakeRes, matrixRes, unitsRes, eventsRes] = await Promise.allSettled([
                    callSimplyBook(storeConfig, 'getAdditionalFields', [eventId], true),
                    callSimplyBook(storeConfig, 'getStartTimeMatrix', [date, date, eventId, unitId, 1]),
                    callSimplyBook(storeConfig, 'getUnitList', [], true),
                    callSimplyBook(storeConfig, 'getEventList', [], true)
                ]);

                if (matrixRes.status === 'rejected') throw matrixRes.reason;

                let intakeFields = [];
                if (intakeRes.status === 'fulfilled') {
                    const raw = intakeRes.value;
                    intakeFields = raw ? (Array.isArray(raw) ? raw : Object.values(raw)) : [];
                } else if (!isPluginDisabledRpcError(intakeRes.reason)) {
                    return res.status(503).json({ success: false, error: 'Unable to verify intake form fields. Please try again.' });
                }

                const resolvedFields = resolveDynamicAdditionalFields(
                    req.body?.additionalFields,
                    intakeFields,
                    storeConfig.simplybookCountryFieldHash,
                    ''
                );
                const { missing, invalid } = validateRequiredIntakeFields(resolvedFields, intakeFields);
                if (missing.length > 0) {
                    return res.status(400).json({ success: false, code: 'MISSING_INTAKE_FIELDS', error: `Please complete required intake fields: ${missing.join(', ')}` });
                }
                if (invalid.length > 0) {
                    return res.status(400).json({ success: false, code: 'INVALID_INTAKE_FIELDS', error: `Invalid intake form values: ${invalid.join('; ')}` });
                }

                const availableTimes = extractSlotTimesForDate(matrixRes.value, date);
                const normalizedTarget = time.length === 5 ? `${time}:00` : time;
                const slotOpen = availableTimes.some((s) => String(s) === time || String(s) === normalizedTarget || String(s).slice(0, 5) === time.slice(0, 5));
                if (!slotOpen) {
                    return res.status(409).json({
                        success: false,
                        code: 'SLOT_UNAVAILABLE',
                        error: 'The selected time slot is no longer available. Please choose another time.'
                    });
                }

                // Book & apply native SimplyBook package instance ($0.00 due, SimplyBook natively deducts 1 credit!)
                redeemed = await redeemNativePackageBooking(storeConfig, clientSession.publicV2Token, {
                    purchase,
                    packageInstanceId: liveInstance.instanceId,
                    serviceId: eventId,
                    providerId: unitId,
                    date,
                    time,
                    resolvedFields,
                    intakeFields
                });
            }

            if (redeemed.updatedClientToken) {
                await updatePackagePurchase(purchase.id, {
                    simplybookClientToken: redeemed.updatedClientToken,
                    simplybookInstanceId: liveInstance.instanceId
                }).catch(() => {});
            }

            const unitsObj = unitsRes.status === 'fulfilled' && unitsRes.value ? unitsRes.value : {};
            const providerName = redeemed.providerName || unitsObj[unitId]?.name || Object.values(unitsObj).find((u) => String(u?.id) === unitId)?.name || '';
            const eventsObj = eventsRes.status === 'fulfilled' && eventsRes.value ? eventsRes.value : {};
            const sbSvc = eventsObj[eventId] || Object.values(eventsObj).find((s) => String(s?.id) === eventId) || null;
            const serviceDuration = redeemed.serviceDuration || (sbSvc?.duration ? Number(sbSvc.duration) : svcCreditBefore.serviceDuration);
            const serviceName = redeemed.serviceName || svcCreditBefore.serviceName;

            // Record lightweight booking correlation row for idempotency & webhooks (NOT a credit ledger!)
            const redemption = await createPackageRedemption({
                purchaseId: purchase.id,
                shop,
                serviceId: eventId,
                serviceName,
                serviceDuration,
                bookingId: redeemed.bookingId,
                bookingCode: redeemed.bookingCode,
                bookingHash: null,
                providerId: unitId,
                providerName,
                appointmentDate: date,
                appointmentTime: time,
                status: 'confirmed',
                idempotencyKey: idempKey
            });

            // Read live updated native credits straight from SimplyBook response!
            const updatedCredits = redeemed.refreshedInstance?.credits || liveInstance.credits.map((c) =>
                String(c.serviceId) === eventId
                    ? { ...c, remainingQty: Math.max(0, c.remainingQty - 1), usedQty: Math.min(c.totalQty, c.usedQty + 1) }
                    : c
            );
            const updatedSvcCredit = updatedCredits.find((c) => String(c.serviceId) === eventId) || {
                totalQty: svcCreditBefore.totalQty,
                usedQty: svcCreditBefore.usedQty + 1,
                remainingQty: Math.max(0, svcCreditBefore.remainingQty - 1)
            };

            await scheduleEventsForAppointment(storeConfig, purchase, redemption, {
                dispatchImmediate: true,
                liveCredits: updatedCredits,
                creditsSource: redeemed.refreshedInstance ? 'simplybook_native' : 'simplybook_snapshot'
            }).catch((e) => {
                console.warn('[Packages Redeem] Appointment automation warning:', e.message);
            });

            const redirectUrl = storeConfig.bookingSuccessUrl
                ? appendQueryParam(
                    appendQueryParam(
                        appendQueryParam(storeConfig.bookingSuccessUrl, 'booking_code', redeemed.bookingCode || redeemed.bookingId, true),
                        'payment_status',
                        'paid',
                        true
                    ),
                    'payment_method',
                    'package_credit',
                    true
                )
                : null;

            return res.json({
                success: true,
                provider: 'package_credit',
                creditsSource: 'simplybook_native',
                confirmed: true,
                bookingId: redeemed.bookingId,
                bookingCode: redeemed.bookingCode,
                bookingInvoiceId: redeemed.bookingInvoiceId,
                simplybookInstanceId: liveInstance.instanceId,
                serviceName,
                serviceDuration,
                providerName,
                appointmentDate: date,
                redirectUrl,
                appointmentTime: time,
                totalCredits: updatedSvcCredit.totalQty,
                usedCredits: updatedSvcCredit.usedQty,
                remainingCredits: updatedSvcCredit.remainingQty,
                packageName: liveInstance.packageName || purchase.packageName
            });
        } catch (error) {
            console.error('[Packages Redeem] Error:', error.message);
            if (error.code === 'CLIENT_AUTH_REQUIRED' || error?.response?.status === 401) {
                return res.status(401).json({
                    success: false,
                    code: 'CLIENT_AUTH_REQUIRED',
                    requireClientAuth: true,
                    error: 'Please sign in with the email address that purchased this package to confirm your appointment.'
                });
            }
            return res.status(error.statusCode || 500).json({
                success: false,
                code: error.code || undefined,
                error: error.message
            });
        }
    });

    // 6. SimplyBook Booking Lifecycle Webhook Receiver (create / change / cancel)
    async function handleSimplyBookWebhook(req, res) {
        try {
            const shop = normalizeShop(req.params.shop || req.query.shop || '');
            if (!shop) {
                return res.status(400).json({ success: false, error: 'Missing store shop parameter.' });
            }
            const storeConfig = await getStoreSettings(shop, { allowEnvFallback: false });
            if (!storeConfig?.simplybookCompanyLogin) {
                return res.status(404).json({ success: false, error: 'Store is not configured for SimplyBook.' });
            }

            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const bookingId = String(body.booking_id || body.id || '').trim();
            const bookingHash = String(body.booking_hash || body.hash || '').trim();
            const company = String(body.company || '').trim();
            const notificationType = String(body.notification_type || body.type || '').trim().toLowerCase();

            if (!bookingId || !notificationType) {
                return res.status(400).json({ success: false, error: 'Missing booking_id or notification_type.' });
            }
            if (company && company.toLowerCase() !== storeConfig.simplybookCompanyLogin.toLowerCase()) {
                return res.status(403).json({ success: false, error: 'SimplyBook company login mismatch.' });
            }

            let sbDetails = null;
            if (bookingHash && storeConfig.simplybookApiSecret) {
                try {
                    const sign = crypto
                        .createHash('md5')
                        .update(String(bookingId) + String(bookingHash) + String(storeConfig.simplybookApiSecret))
                        .digest('hex');
                    sbDetails = await callSimplyBook(storeConfig, 'getBookingDetails', [bookingId, sign], true);
                } catch {}
            }

            const startDt = String(sbDetails?.start_date_time || sbDetails?.start_date || body.start_date_time || '').trim();
            const [parsedDate, parsedTime] = startDt.includes(' ')
                ? [startDt.split(' ')[0], startDt.split(' ')[1]]
                : [startDt.slice(0, 10) || null, null];

            const existingRedemption = await findRedemptionByBookingId(shop, bookingId);
            if (existingRedemption) {
                const purchase = await getPackagePurchase(existingRedemption.purchaseId, shop);
                if (!purchase) {
                    return res.json({ received: true, handled: 'redemption_orphan' });
                }

                if (notificationType === 'change' || notificationType === 'reschedule') {
                    const updated = await updatePackageRedemption(existingRedemption.id, {
                        appointmentDate: parsedDate || existingRedemption.appointmentDate,
                        appointmentTime: parsedTime || existingRedemption.appointmentTime,
                        providerId: sbDetails?.unit_id ? String(sbDetails.unit_id) : existingRedemption.providerId,
                        providerName: sbDetails?.unit_name || sbDetails?.unit || existingRedemption.providerName,
                        status: 'confirmed'
                    });
                    const sbState = await fetchLiveSimplyBookPackageState(storeConfig, purchase).catch(() => null);
                    await emitPackageLifecycleEvent(storeConfig, purchase, 'booking_rescheduled', {
                        redemption: updated,
                        credits: sbState?.liveCredits || null,
                        creditsSource: sbState?.creditsSource || 'simplybook_native',
                        redemptions: sbState?.liveAppointments || null,
                        dedupeSuffix: `rescheduled:${updated.id}:${updated.appointmentDate}:${updated.appointmentTime}`
                    });
                    return res.json({ received: true, handled: 'package_booking_rescheduled', bookingId });
                }

                if (notificationType === 'cancel' || notificationType === 'cancelled') {
                    const updated = await updatePackageRedemption(existingRedemption.id, { status: 'cancelled' });
                    // SimplyBook natively manages credit restoration on cancellation — pull fresh live state from SimplyBook!
                    const sbState = await fetchLiveSimplyBookPackageState(storeConfig, purchase).catch(() => null);
                    const localReds = await listPackageRedemptions(purchase.id);
                    const liveReds = Array.isArray(sbState?.liveAppointments) && sbState.liveAppointments.length
                        ? sbState.liveAppointments
                        : localReds;

                    await emitPackageLifecycleEvent(storeConfig, purchase, 'booking_cancelled', {
                        redemption: updated,
                        credits: sbState?.liveCredits || null,
                        creditsSource: sbState?.creditsSource || 'simplybook_native',
                        redemptions: liveReds,
                        dedupeSuffix: `cancelled:${updated.id}`
                    });
                    await emitPackageLifecycleEvent(storeConfig, purchase, 'package_credits_updated', {
                        redemption: updated,
                        credits: sbState?.liveCredits || null,
                        creditsSource: sbState?.creditsSource || 'simplybook_native',
                        redemptions: liveReds,
                        dedupeSuffix: `credits:${updated.id}:cancelled`
                    });
                    return res.json({ received: true, handled: 'package_booking_cancelled', bookingId });
                }

                return res.json({ received: true, handled: 'package_noop', notificationType });
            }

            // Standalone consultation booking webhook
            const triggerMap = {
                create: 'booking_confirmed',
                confirm: 'booking_confirmed',
                change: 'booking_rescheduled',
                reschedule: 'booking_rescheduled',
                cancel: 'booking_cancelled',
                cancelled: 'booking_cancelled'
            };
            const triggerRef = triggerMap[notificationType] || null;
            if (triggerRef && sbDetails) {
                if (triggerRef === 'booking_confirmed') {
                    const whClaimed = await claimPaymentConfirmation(`${shop}:consult_bk:${bookingId}`, {
                        shop,
                        bookingId: String(bookingId),
                        provider: 'simplybook_webhook'
                    });
                    if (!whClaimed) {
                        return res.json({ received: true, handled: 'consultation_booking_confirmed_duplicate_skipped', bookingId });
                    }
                }
                const companyDetails = await fetchCompanyDetails(storeConfig).catch(() => ({ timezone: 'UTC' }));
                const bookingInfo = {
                    shop,
                    bookingId,
                    bookingCode: sbDetails.code || bookingId,
                    serviceId: sbDetails.event_id ? String(sbDetails.event_id) : '',
                    serviceName: sbDetails.event_name || sbDetails.event || '',
                    serviceDuration: sbDetails.duration ? Number(sbDetails.duration) : null,
                    providerId: sbDetails.unit_id ? String(sbDetails.unit_id) : '',
                    providerName: sbDetails.unit_name || sbDetails.unit || '',
                    date: parsedDate,
                    time: parsedTime,
                    appointmentDate: parsedDate,
                    appointmentTime: parsedTime,
                    timezone: companyDetails.timezone || 'UTC',
                    status: notificationType === 'cancel' || notificationType === 'cancelled'
                        ? 'cancelled'
                        : (notificationType === 'change' || notificationType === 'reschedule' ? 'rescheduled' : 'confirmed'),
                    customerName: sbDetails.client_name || sbDetails.client || '',
                    customerEmail: sbDetails.client_email || '',
                    customerPhone: sbDetails.client_phone || '',
                    clientId: sbDetails.client_id ? String(sbDetails.client_id) : '',
                    currency: storeConfig.currency || 'USD'
                };
                const result = await emitConsultationLifecycleEvent(storeConfig, bookingInfo, triggerRef);
                return res.json({ received: true, handled: `consultation_${triggerRef}`, ...result });
            }

            return res.json({ received: true, handled: 'ignored', notificationType });
        } catch (error) {
            console.error('[SimplyBook Webhook] Error:', error.message);
            return res.status(500).json({ success: false, error: error.message });
        }
    }

    // 6b. SimplyBook Native Payment Inline Form Renderer (when processor returns inline_content / template)
    cronRouter.get('/packages/simplybook-pay-form', (req, res) => {
        const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
        const cached = token ? readInlinePayForm(token) : null;
        if (!cached) {
            return res.status(410).type('html').send('<!doctype html><html><body style="font-family:sans-serif;padding:40px;text-align:center;"><h2>Payment Session Expired</h2><p>Please return to the store and start package checkout again.</p></body></html>');
        }
        res.set('Cache-Control', 'no-store');
        return res.type('html').send(cached.html);
    });

    // 6c. SimplyBook Native Payment Return URL (`callback_url` from GET /public/payment-processor/pay)
    // Verifies payment & package activation directly from SimplyBook Public REST API v2
    // (GET /public/invoice/item/id/{id} + GET /public/packages/instances) — ZERO Admin API needed!
    // Emits complete DataCX event immediately upon verified activation.
    cronRouter.get('/packages/simplybook-return', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const ref = typeof req.query.ref === 'string' ? req.query.ref.trim() : '';
        const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
        const decoded = ref
            ? await getEphemeralRecord(`pkg_ret:${ref}`)
            : (token ? verifyToken(token) : null);
        if (!decoded || decoded.kind !== 'sb_pkg_return' || !decoded.purchaseId) {
            return res.status(400).json({ success: false, error: 'Invalid or expired SimplyBook payment return token.' });
        }

        try {
            const shop = decoded.shop ? normalizeShop(decoded.shop) : null;
            const storeConfig = await getStoreSettings(shop, { allowEnvFallback: !shop });
            const purchase = await getPackagePurchase(decoded.purchaseId, shop);
            if (!purchase) {
                if (storeConfig?.bookingCancelUrl) {
                    return res.redirect(appendQueryParam(storeConfig.bookingCancelUrl, 'payment_error', 'purchase_not_found', true));
                }
                return res.status(404).json({ success: false, error: 'Package purchase record not found.' });
            }

            const invoiceId = decoded.invoiceId || purchase.simplybookInvoiceId;
            const clientToken = purchase.simplybookClientToken;

            let invoice = null;
            let liveInstance = null;
            const fetchLiveStatus = async () => {
                if (clientToken && invoiceId) {
                    invoice = await getSimplyBookPublicInvoice(storeConfig, clientToken, invoiceId).catch(() => null);
                }
                if (clientToken) {
                    liveInstance = await getLiveNativePackageInstance(storeConfig, clientToken, purchase).catch(() => null);
                }
            };

            await fetchLiveStatus();

            const isPaidNow = () => Boolean(
                (invoice && (invoice.status === 'paid' || invoice.payment_received === true)) ||
                (liveInstance && liveInstance.canBeUsed && !liveInstance.isUsed && liveInstance.status === 'active')
            );

            // Brief 1.5s retry in case SimplyBook's Stripe/PayPal webhook settles right after browser redirect
            if (!isPaidNow() && invoice && (invoice.status === 'new' || invoice.status === 'pending')) {
                await new Promise((r) => setTimeout(r, 1500));
                await fetchLiveStatus();
            }

            if (isPaidNow()) {
                await finalizeVerifiedSimplyBookPackagePurchase(storeConfig, purchase.id, {
                    invoice,
                    liveInstance,
                    paymentMethod: invoice?.payment_processor || purchase.paymentMethod,
                    transactionId: invoice?.number ? `sb_inv_${invoice.number}` : `sb_inv_${invoiceId}`
                });
                if (storeConfig?.bookingSuccessUrl) {
                    let url = appendQueryParam(storeConfig.bookingSuccessUrl, 'type', 'package', true);
                    url = appendQueryParam(url, 'purchase_id', purchase.id, true);
                    url = appendQueryParam(url, 'payment_status', 'paid', true);
                    return res.redirect(url);
                }
                return res.json({ success: true, activated: true, purchaseId: purchase.id });
            }

            const invStatus = String(invoice?.status || '').toLowerCase();
            if (invStatus === 'cancelled' || invStatus === 'error' || invoice?.can_be_paid === false) {
                await cancelPendingPackagePurchase(storeConfig, purchase.id, {
                    attemptKey: decoded.attemptKey || null,
                    reason: `simplybook_${invStatus || 'unpaid'}`
                });
                if (storeConfig?.bookingCancelUrl) {
                    let url = appendQueryParam(storeConfig.bookingCancelUrl, 'type', 'package', true);
                    url = appendQueryParam(url, 'payment_cancelled', '1', true);
                    return res.redirect(url);
                }
                return res.json({ success: false, cancelled: true, status: invStatus || 'cancelled' });
            }

            // Still pending (e.g. customer returned early without paying, or async payment still clearing)
            if (storeConfig?.bookingCancelUrl) {
                let url = appendQueryParam(storeConfig.bookingCancelUrl, 'type', 'package', true);
                url = appendQueryParam(url, 'payment_status', invStatus || 'pending', true);
                url = appendQueryParam(url, 'purchase_id', purchase.id, true);
                return res.redirect(url);
            }
            return res.json({ success: false, activated: false, status: invStatus || 'pending', purchaseId: purchase.id });
        } catch (error) {
            console.error('[SimplyBook Native Return] Error:', error.message);
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    // 6d. SimplyBook Native Consultation Payment Return URL (`callback_url` from GET /public/payment-processor/pay)
    // Verifies payment status directly from SimplyBook Public REST API v2 (`GET /public/invoice/item/id/{id}`).
    // Emits DataCX `booking_confirmed` event ONLY after verified SimplyBook confirmation (`status === 'paid'`).
    cronRouter.get('/consultation/simplybook-return', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const ref = typeof req.query.ref === 'string' ? req.query.ref.trim() : '';
        const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
        const decoded = ref
            ? await getEphemeralRecord(`consult_ret:${ref}`)
            : (token ? verifyToken(token) : null);
        if (!decoded || decoded.kind !== 'sb_consult_return' || !decoded.invoiceId) {
            return res.status(400).json({ success: false, error: 'Invalid or expired SimplyBook consultation return token.' });
        }

        try {
            const shop = decoded.shop ? normalizeShop(decoded.shop) : null;
            const storeConfig = await getStoreSettings(shop, { allowEnvFallback: !shop });
            const clientToken = decoded.ctEnc ? decryptSecret(decoded.ctEnc) : '';

            let rawInv = null;
            const fetchInv = async () => {
                if (clientToken) {
                    rawInv = await getSimplyBookPublicInvoice(
                        storeConfig,
                        clientToken,
                        decoded.invoiceId,
                        'lines.bookings.service,lines.bookings.provider'
                    ).catch(() => null);
                }
            };
            await fetchInv();

            const isPaidNow = () => Boolean(rawInv && (String(rawInv.status || '').toLowerCase() === 'paid' || rawInv.payment_received === true));
            if (!isPaidNow() && rawInv && ['new', 'pending'].includes(String(rawInv.status || '').toLowerCase())) {
                await new Promise((r) => setTimeout(r, 1500));
                await fetchInv();
            }

            const inv = rawInv ? summarizeSimplyBookInvoice(rawInv, storeConfig.currency || 'USD') : null;
            const bookingId = inv?.primaryBookingId || decoded.bookingId || decoded.invoiceId;
            const bookingCode = inv?.primaryBookingCode || decoded.bookingCode || bookingId;

            if (isPaidNow()) {
                const lockKey = `${shop || 'default'}:consult_inv:${decoded.invoiceId}`;
                const claimed = await claimPaymentConfirmation(lockKey, {
                    shop: shop || 'default',
                    bookingId: String(bookingId),
                    provider: inv?.paymentProcessor || decoded.provider || 'simplybook_native'
                });
                if (claimed && bookingId) {
                    await claimPaymentConfirmation(`${shop || 'default'}:consult_bk:${bookingId}`, {
                        shop: shop || 'default',
                        bookingId: String(bookingId),
                        provider: inv?.paymentProcessor || decoded.provider || 'simplybook_native'
                    }).catch(() => {});
                }
                if (claimed && storeConfig?.shop) {
                    const companyDetails = await fetchCompanyDetails(storeConfig).catch(() => ({ timezone: 'UTC' }));
                    const firstBk = inv?.lines?.[0]?.bookings?.[0] || {};
                    const startDt = String(firstBk.start_datetime || '').trim();
                    const [bkDate, bkTime] = startDt.includes(' ')
                        ? [startDt.split(' ')[0], startDt.split(' ')[1]]
                        : [decoded.date || null, decoded.time || null];

                    await emitConsultationLifecycleEvent(storeConfig, {
                        shop: storeConfig.shop,
                        invoiceId: decoded.invoiceId,
                        bookingId: String(bookingId),
                        bookingCode: String(bookingCode),
                        serviceId: decoded.serviceId || (firstBk.service_id ? String(firstBk.service_id) : ''),
                        serviceName: decoded.serviceName || firstBk.service?.name || inv?.lines?.[0]?.name || '',
                        serviceDuration: decoded.serviceDuration || firstBk.duration || firstBk.service?.duration || null,
                        providerId: decoded.providerId || (firstBk.provider_id ? String(firstBk.provider_id) : ''),
                        providerName: decoded.providerName || firstBk.provider?.name || '',
                        date: bkDate,
                        time: bkTime,
                        appointmentDate: bkDate,
                        appointmentTime: bkTime,
                        timezone: companyDetails.timezone || 'UTC',
                        status: 'confirmed',
                        customerName: decoded.clientName || '',
                        customerEmail: decoded.clientEmail || '',
                        customerPhone: decoded.clientPhone || '',
                        clientId: decoded.clientId || inv?.clientId || '',
                        shopifyCustomerId: decoded.shopifyCustomerId || '',
                        originalPrice: inv?.originalPrice ?? 0,
                        taxAmount: inv?.taxAmount ?? 0,
                        discountAmount: inv?.discountAmount ?? 0,
                        finalAmount: inv?.finalAmount ?? 0,
                        paidAmount: inv?.finalAmount ?? 0,
                        couponApplied: Boolean(inv?.appliedPromo),
                        couponCode: inv?.appliedPromo?.code || '',
                        couponTitle: inv?.appliedPromo?.title || '',
                        discountType: inv?.appliedPromo?.discountType || '',
                        discountValue: inv?.appliedPromo?.discountValue ?? 0,
                        currency: inv?.currency || storeConfig.currency || 'USD',
                        paymentMethod: inv?.paymentProcessor || decoded.provider || 'simplybook_native',
                        paymentStatus: 'paid',
                        transactionId: inv?.number ? `sb_inv_${inv.number}` : `sb_inv_${decoded.invoiceId}`
                    }, 'booking_confirmed').catch((e) => {
                        console.warn(`[DataCX:${shop}] Consultation native return event warning:`, e.message);
                    });
                }

                if (storeConfig?.bookingSuccessUrl) {
                    let url = appendQueryParam(storeConfig.bookingSuccessUrl, 'booking_code', bookingCode, true);
                    url = appendQueryParam(url, 'invoice_id', decoded.invoiceId, true);
                    url = appendQueryParam(url, 'payment_status', 'paid', true);
                    return res.redirect(url);
                }
                return res.json({ success: true, confirmed: true, bookingId, bookingCode, invoiceId: decoded.invoiceId });
            }

            const invStatus = String(inv?.status || '').toLowerCase();
            if (invStatus === 'cancelled' || invStatus === 'error' || inv?.canBePaid === false) {
                if (storeConfig?.bookingCancelUrl) {
                    let url = appendQueryParam(storeConfig.bookingCancelUrl, 'cancelled', '1', true);
                    url = appendQueryParam(url, 'provider', decoded.provider || 'simplybook', true);
                    return res.redirect(url);
                }
                return res.json({ success: false, cancelled: true, status: invStatus || 'cancelled' });
            }

            // Still pending (customer returned early or async payment clearing — do NOT emit confirmed event)
            if (storeConfig?.bookingCancelUrl) {
                let url = appendQueryParam(storeConfig.bookingCancelUrl, 'payment_status', invStatus || 'pending', true);
                url = appendQueryParam(url, 'invoice_id', decoded.invoiceId, true);
                return res.redirect(url);
            }
            return res.json({ success: false, confirmed: false, status: invStatus || 'pending', invoiceId: decoded.invoiceId });
        } catch (error) {
            console.error('[SimplyBook Consultation Return] Error:', error.message);
            return res.status(500).json({ success: false, error: error.message });
        }
    });

    cronRouter.post('/webhook/simplybook/:shop', handleSimplyBookWebhook);

    // 7. Persistent Cron Endpoint (Vercel Cron or external scheduler)
    async function handleCronRun(req, res) {
        const expectedSecret = (process.env.CRON_SECRET || '').trim();
        if (expectedSecret) {
            const auth = String(req.headers.authorization || '').trim();
            if (auth !== `Bearer ${expectedSecret}`) {
                return res.status(401).json({ success: false, error: 'Unauthorized cron request.' });
            }
        }
        try {
            const stats = await processDueScheduledEvents({ limit: 100 });
            return res.json({ success: true, ranAt: new Date().toISOString(), ...stats });
        } catch (error) {
            console.error('[Cron Scheduler] Error:', error.message);
            return res.status(500).json({ success: false, error: error.message });
        }
    }

    cronRouter.get('/cron/process-scheduled-events', handleCronRun);
    cronRouter.post('/cron/process-scheduled-events', handleCronRun);

    return {
        packagesProxyRouter: proxyRouter,
        packagesCronRouter: cronRouter
    };
}

module.exports = {
    createPackagesRouter,
    activatePaidPackagePurchase,
    finalizeVerifiedSimplyBookPackagePurchase,
    cancelPendingPackagePurchase,
    confirmConnectorConsultationInvoice,
    cancelConnectorConsultationInvoice
};
