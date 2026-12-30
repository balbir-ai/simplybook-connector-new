const express = require('express');
const crypto = require('crypto');
const {
    normalizeShop,
    getStoreSettings,
    claimPaymentConfirmation,
    releasePaymentConfirmation,
    claimBookingAttempt,
    updateBookingAttempt,
    releaseBookingAttempt
} = require('./db');
const {
    createPackagePurchase,
    getPackagePurchase,
    updatePackagePurchase,
    initializeServiceCredits,
    getServiceCredits,
    consumeServiceCreditAtomic,
    refundServiceCreditAtomic,
    findRedemptionByIdempotencyKey,
    findRedemptionByBookingId,
    createPackageRedemption,
    updatePackageRedemption,
    listPackageRedemptions
} = require('./packages.db');
const {
    readClientSession,
    isClientLoginRequired,
    buildSimplyBookAuthorizedClientData,
    isClientAuthRequiredRpcError
} = require('./client-auth.service');
const {
    calculateCalendarExpiryDate,
    fetchActiveSimplyBookPackages,
    activatePackageInSimplyBook,
    syncPackageFromSimplyBook,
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
const { signToken } = require('./crypto');
const { PUBLIC_BASE_URL } = require('./shopify');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isSimplyBookNativePackageActivationEnabled() {
    return process.env.ENABLE_SIMPLYBOOK_PACKAGE_ACTIVATION === 'true';
}

function isPackageRedemptionDisabled() {
    return process.env.DISABLE_PACKAGE_REDEMPTION === 'true';
}

function appendQueryParam(urlStr, key, value, encodeValue = true) {
    const sep = urlStr.includes('?') ? '&' : '?';
    const rendered = encodeValue ? encodeURIComponent(value) : value;
    return `${urlStr}${sep}${encodeURIComponent(key)}=${rendered}`;
}

/**
 * Activates a paid (or $0/100%-coupon) package purchase atomically:
 * - Prevents duplicate activation across concurrent webhook + return-URL calls.
 * - Initializes per-service credit balances (never auto-books consultation slots).
 * - Generates customer-facing dynamic booking URLs & enqueues/dispatches configured DataCX rules.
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

    if (purchase.status === 'active') {
        const credits = await getServiceCredits(purchase.id);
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
        const credits = await getServiceCredits(purchase.id);
        return {
            alreadyActivated: true,
            purchase: refreshed,
            credits,
            bookingUrls: buildDynamicBookingUrls(storeConfig, refreshed, credits)
        };
    }

    try {
        const todayInStore = getTodayInTimezone(purchase.storeTimezone);
        const updatedBeforeSync = await updatePackagePurchase(purchase.id, {
            status: 'active',
            purchaseDate: purchase.purchaseDate || todayInStore,
            paymentMethod: paymentMethod || purchase.paymentMethod || 'free',
            paymentStatus: 'paid',
            paidAmount: paidAmount !== undefined ? Number(paidAmount) : purchase.finalAmount,
            transactionId: transactionId || purchase.transactionId || `free_${purchase.id}`
        });

        let syncResult = {
            simplybookClientId: updatedBeforeSync.simplybookClientId || null,
            simplybookInstanceId: null,
            syncStatus: 'connector_ledger_active',
            syncError: null
        };
        if (isSimplyBookNativePackageActivationEnabled()) {
            syncResult = await activatePackageInSimplyBook(storeConfig, updatedBeforeSync);
        }

        const activatedPurchase = await updatePackagePurchase(purchase.id, {
            simplybookClientId: syncResult.simplybookClientId,
            simplybookInstanceId: syncResult.simplybookInstanceId,
            simplybookSyncStatus: syncResult.syncStatus,
            simplybookSyncError: syncResult.syncError
        });

        const includedServices = activatedPurchase.packageSnapshot?._includedServices || [];
        const credits = await initializeServiceCredits(activatedPurchase.id, shop, includedServices);
        const bookingUrls = buildDynamicBookingUrls(storeConfig, activatedPurchase, credits);

        const automation = await scheduleEventsForPackagePurchase(storeConfig, activatedPurchase, {
            dispatchImmediate: true
        });

        return {
            alreadyActivated: false,
            purchase: activatedPurchase,
            credits,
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
 * Factory creating the packages, package-redemption, SimplyBook webhook, and cron routers.
 */
function createPackagesRouter(rpcDeps) {
    const {
        resolveStoreContext,
        callSimplyBook,
        fetchCompanyDetails,
        resolveDynamicAdditionalFields,
        validateRequiredIntakeFields,
        extractSlotTimesForDate,
        extractCreatedBooking,
        confirmSimplyBookBooking,
        cancelSimplyBookBooking,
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

    // 1. Dynamic Package Listing
    proxyRouter.get('/packages', async (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const [packages, companyDetails] = await Promise.all([
                fetchPackagesWithServiceDurations(storeConfig),
                fetchCompanyDetails(storeConfig)
            ]);
            const providers = getPaymentProvidersStatus(storeConfig);

            return res.json({
                success: true,
                shop,
                companyLogin: storeConfig.simplybookCompanyLogin,
                timezone: companyDetails.timezone,
                currentDate: companyDetails.currentDate,
                serverTimestamp: companyDetails.serverTimestamp || new Date().toISOString(),
                paymentTimeoutMinutes: companyDetails.paymentTimeoutMinutes ?? null,
                currency: storeConfig.currency,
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

    // 2. Dynamic Package Coupon Validation
    proxyRouter.get('/packages/validate-coupon', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
            const packageId = String(req.query.packageId || '').trim();
            if (!code || !packageId) {
                return res.status(400).json({ success: false, error: 'Missing coupon code or packageId.' });
            }

            const { storeConfig } = await resolveStoreContext(req);
            const packages = await fetchPackagesWithServiceDurations(storeConfig);
            const pkg = packages.find((p) => String(p.id) === packageId);
            if (!pkg) {
                return res.status(404).json({ success: false, error: 'Selected package was not found or is inactive.' });
            }
            if (!pkg._hasValidPrice) {
                return res.status(422).json({ success: false, error: 'Selected package does not have a valid price configured.' });
            }

            const evaluation = await validatePackageCoupon(storeConfig, callSimplyBook, { code, packageObj: pkg });
            if (!evaluation.valid) {
                return res.json({ success: false, error: evaluation.error });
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
    });

    // 3. Package Checkout (Creates pending purchase -> direct Stripe/PayPal Checkout, or activates $0/100%-coupon)
    proxyRouter.post('/packages/checkout', async (req, res) => {
        let attemptKey = null;
        let attemptClaimed = false;

        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const providersStatus = getPaymentProvidersStatus(storeConfig);
            const clientSession = readClientSession(req, shop);

            const packageId = String(req.body?.packageId || '').trim();
            const startDateInput = String(req.body?.startDate || '').trim();
            const couponCode = typeof req.body?.couponCode === 'string' ? req.body.couponCode.trim() : '';
            const customer = req.body?.customer || req.body?.clientData || {};
            const customerName = String(customer.name || clientSession?.name || '').trim();
            const customerEmail = String(customer.email || clientSession?.email || '').trim().toLowerCase();
            const customerPhone = String(customer.phone || clientSession?.phone || '').trim();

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

            let originalPrice = Number(pkg._price);
            let taxAmount = Number(pkg._taxAmount || 0);
            let discountAmount = 0;
            let finalAmount = Number((originalPrice + taxAmount).toFixed(2));
            let couponMeta = {
                couponApplied: false,
                couponCode: '',
                couponTitle: '',
                discountType: '',
                discountValue: 0
            };

            if (couponCode) {
                const couponEval = await validatePackageCoupon(storeConfig, callSimplyBook, { code: couponCode, packageObj: pkg });
                if (!couponEval.valid) {
                    return res.status(422).json({ success: false, code: 'INVALID_COUPON', error: couponEval.error });
                }
                discountAmount = couponEval.discountAmount;
                finalAmount = couponEval.finalAmount;
                couponMeta = {
                    couponApplied: true,
                    couponCode: couponEval.couponCode,
                    couponTitle: couponEval.couponTitle,
                    discountType: couponEval.discountType,
                    discountValue: couponEval.discountValue
                };
            }

            const isFree = finalAmount === 0;
            let provider = 'free';
            if (!isFree) {
                provider = String(req.body?.paymentProvider || 'stripe').toLowerCase().trim();
                if (provider !== 'stripe' && provider !== 'paypal') {
                    return res.status(400).json({ success: false, error: 'Unsupported paymentProvider. Use "stripe" or "paypal".' });
                }
                if (provider === 'stripe' && !providersStatus.stripe.configured) {
                    return res.status(503).json({ success: false, error: 'Stripe is not configured for this store.' });
                }
                if (provider === 'paypal' && !providersStatus.paypal.configured) {
                    return res.status(503).json({ success: false, error: 'PayPal is not configured for this store.' });
                }
                if (!storeConfig.bookingSuccessUrl || !storeConfig.bookingCancelUrl) {
                    return res.status(503).json({ success: false, error: 'Booking Success URL and Cancel URL must be configured in App Settings.' });
                }
            }

            const rawKey = String(req.body?.idempotencyKey || '').trim().slice(0, 96);
            const fp = crypto
                .createHash('sha256')
                .update([shop || 'default', 'pkg', packageId, startDate, customerEmail, provider, finalAmount.toFixed(2), couponCode.toLowerCase()].join('|'))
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
                shopifyCustomerId: clientSession?.shopifyCustomerId || req.shopifyProxy?.loggedInCustomerId || null,
                simplybookClientId: clientSession?.clientId || null,
                purchaseDate: todayInStore,
                startDate,
                expiryDate,
                storeTimezone: companyDetails.timezone || 'UTC',
                originalPrice,
                taxAmount,
                discountAmount,
                finalAmount,
                paidAmount: 0,
                currency: pkg._currency,
                ...couponMeta,
                paymentMethod: provider,
                paymentStatus: isFree ? 'paid' : 'pending',
                packageSnapshot: pkg
            });

            if (isFree) {
                const activated = await activatePaidPackagePurchase(storeConfig, purchase.id, {
                    paymentMethod: 'free',
                    transactionId: `free_${purchase.id}`,
                    paidAmount: 0
                });

                const redirectUrl = storeConfig.bookingSuccessUrl
                    ? appendQueryParam(
                        appendQueryParam(storeConfig.bookingSuccessUrl, 'type', 'package', true),
                        'purchase_id',
                        purchase.id,
                        true
                    )
                    : null;

                const freeResponse = {
                    success: true,
                    provider: 'free',
                    activated: true,
                    purchaseId: purchase.id,
                    packageName: pkg.name,
                    startDate,
                    expiryDate,
                    amount: '0.00',
                    originalPrice: originalPrice.toFixed(2),
                    discountAmount: discountAmount.toFixed(2),
                    currency: pkg._currency,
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

            const paymentAmount = finalAmount.toFixed(2);
            let payment;
            try {
                payment = provider === 'paypal'
                    ? await createPayPalOrder(storeConfig, {
                        amountValue: paymentAmount,
                        currency: pkg._currency,
                        title: `${pkg.name} (${startDate} – ${expiryDate})`,
                        bookingRef: purchase.id,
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
                        currency: pkg._currency,
                        title: `${pkg.name} (${startDate} – ${expiryDate})`,
                        bookingRef: purchase.id,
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
                purchaseId: purchase.id,
                packageName: pkg.name,
                startDate,
                expiryDate,
                amount: paymentAmount,
                originalPrice: originalPrice.toFixed(2),
                taxAmount: taxAmount.toFixed(2),
                discountAmount: discountAmount.toFixed(2),
                currency: pkg._currency,
                ...payment
            };

            await updateBookingAttempt(attemptKey, {
                status: 'completed',
                bookingId: purchase.id,
                response: paidResponse
            });

            return res.json(paidResponse);
        } catch (error) {
            if (attemptClaimed && attemptKey) {
                await releaseBookingAttempt(attemptKey).catch(() => {});
            }
            console.error('[Packages Checkout] Error:', error.message);
            return res.status(error.statusCode || 500).json({
                success: false,
                error: error.message
            });
        }
    });

    // 4. Verify Dynamic Service Booking URL Token (Enabled by default)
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

            await syncPackageFromSimplyBook(storeConfig, purchase).catch(() => null);

            const todayInStore = getTodayInTimezone(purchase.storeTimezone);
            if (purchase.status !== 'active') {
                return res.status(403).json({
                    success: false,
                    code: 'PACKAGE_INACTIVE',
                    error: `This package is currently ${purchase.status} and cannot be used for new bookings.`
                });
            }
            if (purchase.expiryDate && todayInStore > purchase.expiryDate) {
                await updatePackagePurchase(purchase.id, { status: 'expired' });
                return res.status(403).json({
                    success: false,
                    code: 'PACKAGE_EXPIRED',
                    error: `This package expired on ${purchase.expiryDate}.`
                });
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

            const credits = await getServiceCredits(purchase.id);
            const svcCredit = credits.find((c) => String(c.serviceId) === String(decoded.serviceId));
            if (!svcCredit) {
                return res.status(403).json({
                    success: false,
                    code: 'SERVICE_NOT_IN_PACKAGE',
                    error: 'This service is not included in the purchased package.'
                });
            }
            if (svcCredit.remainingQty <= 0) {
                return res.status(403).json({
                    success: false,
                    code: 'NO_CREDITS_REMAINING',
                    error: `All ${svcCredit.totalQty} credit(s) for ${svcCredit.serviceName} have already been used.`
                });
            }

            const snapshotSvc = (purchase.packageSnapshot?._includedServices || []).find(
                (s) => String(s.serviceId) === String(svcCredit.serviceId)
            );

            const [localPart, domainPart] = ownerEmail.split('@');
            const emailHint = localPart && domainPart
                ? `${localPart.slice(0, 2)}***@${domainPart}`
                : '***';

            const ownerEmailMatched = Boolean(clientSession?.email && clientSession.email.toLowerCase() === ownerEmail);

            return res.json({
                success: true,
                authenticated: Boolean(clientSession?.clientId),
                ownerEmailMatched,
                purchase: {
                    id: purchase.id,
                    packageId: purchase.packageId,
                    packageName: purchase.packageName,
                    startDate: purchase.startDate,
                    expiryDate: purchase.expiryDate,
                    status: purchase.status,
                    ownerName: purchase.customerName,
                    ownerEmailHint: emailHint,
                    ownerPhone: purchase.customerPhone
                },
                service: {
                    serviceId: svcCredit.serviceId,
                    serviceName: svcCredit.serviceName,
                    serviceDuration: snapshotSvc?.duration ?? null,
                    totalCredits: svcCredit.totalQty,
                    usedCredits: svcCredit.usedQty,
                    remainingCredits: svcCredit.remainingQty
                }
            });
        } catch (error) {
            return res.status(error.statusCode || 500).json({ success: false, error: error.message });
        }
    });

    // 5. Redeem Package Credit & Book Consultation in SimplyBook ($0 charge, verified owner only)
    proxyRouter.post('/package-booking/redeem', async (req, res) => {
        if (isPackageRedemptionDisabled()) {
            return res.status(503).json({
                success: false,
                code: 'PACKAGE_REDEMPTION_ON_HOLD',
                error: 'Appointment booking through package links is currently disabled.'
            });
        }
        let creditConsumed = false;
        let consumedPurchaseId = null;
        let consumedServiceId = null;

        try {
            const { shop, storeConfig } = await resolveStoreContext(req);
            const clientSession = readClientSession(req, shop);
            const token = String(req.body?.pkgToken || req.body?.pkg_token || '').trim();
            const decoded = verifyPackageBookingToken(token, shop);
            if (!decoded) {
                return res.status(401).json({
                    success: false,
                    code: 'INVALID_PACKAGE_TOKEN',
                    error: 'This package booking link is invalid or has expired.'
                });
            }

            const eventId = String(req.body?.eventId || decoded.serviceId || '').trim();
            const unitId = String(req.body?.unitId || '').trim();
            const date = String(req.body?.date || '').trim();
            const time = String(req.body?.time || '').trim();
            const clientData = req.body?.clientData && typeof req.body.clientData === 'object' ? req.body.clientData : {};
            const submittedEmail = String(clientData.email || clientSession?.email || '').trim().toLowerCase();
            const submittedName = String(clientData.name || clientSession?.name || '').trim();
            const submittedPhone = String(clientData.phone || clientSession?.phone || '').trim();
            const rawIdemp = String(req.body?.idempotencyKey || '').trim().slice(0, 96);

            if (!unitId || !ISO_DATE_RE.test(date) || !time) {
                return res.status(400).json({ success: false, error: 'Please select a valid provider, date, and time slot.' });
            }
            if (!submittedName || !submittedEmail || !EMAIL_RE.test(submittedEmail)) {
                return res.status(400).json({ success: false, error: 'Please enter your full name and email address.' });
            }

            if (eventId !== String(decoded.serviceId)) {
                return res.status(403).json({
                    success: false,
                    code: 'SERVICE_MISMATCH',
                    error: 'The selected service does not match this package booking link.'
                });
            }

            const purchase = await getPackagePurchase(decoded.purchaseId, shop);
            if (!purchase) {
                return res.status(404).json({ success: false, error: 'Purchased package not found.' });
            }

            const ownerEmail = purchase.customerEmail.toLowerCase();

            // Enforce authenticated session when SimplyBook Client Login is enabled
            const loginRequired = await isClientLoginRequired(storeConfig, callSimplyBook).catch(() => false);
            if (loginRequired && !clientSession?.clientId) {
                return res.status(401).json({
                    success: false,
                    code: 'CLIENT_AUTH_REQUIRED',
                    requireClientAuth: true,
                    error: 'Please sign in with the email address that purchased this package to confirm your appointment.'
                });
            }

            // Anti-forwarding protection: verified session AND submitted email MUST match package owner!
            if (submittedEmail !== ownerEmail || submittedEmail !== decoded.ownerEmail) {
                return res.status(403).json({
                    success: false,
                    code: 'OWNER_EMAIL_MISMATCH',
                    error: 'This booking link can only be used with the email address that purchased the package.'
                });
            }
            if (clientSession?.email && clientSession.email.toLowerCase() !== ownerEmail) {
                return res.status(403).json({
                    success: false,
                    code: 'OWNER_EMAIL_MISMATCH',
                    error: 'Your signed-in account does not match the package owner. Please sign in with the package owner email.'
                });
            }

            // Package validity window check (notification days NEVER restrict booking dates!)
            const todayInStore = getTodayInTimezone(purchase.storeTimezone);
            if (purchase.status !== 'active') {
                return res.status(403).json({ success: false, code: 'PACKAGE_INACTIVE', error: `This package is ${purchase.status}.` });
            }
            if (purchase.expiryDate && todayInStore > purchase.expiryDate) {
                await updatePackagePurchase(purchase.id, { status: 'expired' });
                return res.status(403).json({ success: false, code: 'PACKAGE_EXPIRED', error: `This package expired on ${purchase.expiryDate}.` });
            }
            if (purchase.startDate && date < purchase.startDate) {
                return res.status(400).json({
                    success: false,
                    code: 'DATE_BEFORE_START',
                    error: `Please choose an appointment date on or after your package start date (${purchase.startDate}).`
                });
            }
            if (purchase.expiryDate && date > purchase.expiryDate) {
                return res.status(400).json({
                    success: false,
                    code: 'DATE_AFTER_EXPIRY',
                    error: `Please choose an appointment date on or before your package expiry date (${purchase.expiryDate}).`
                });
            }

            // Duplicate redemption prevention
            const idempKey = rawIdemp || crypto
                .createHash('sha256')
                .update([shop, purchase.id, eventId, unitId, date, time.slice(0, 5)].join('|'))
                .digest('hex')
                .slice(0, 32);

            const existingRedemption = await findRedemptionByIdempotencyKey(shop, idempKey);
            if (existingRedemption) {
                const creditsNow = await getServiceCredits(purchase.id);
                const svcCred = creditsNow.find((c) => String(c.serviceId) === eventId);
                return res.json({
                    success: true,
                    duplicatePrevented: true,
                    confirmed: true,
                    bookingId: existingRedemption.bookingId,
                    bookingCode: existingRedemption.bookingCode,
                    remainingCredits: svcCred?.remainingQty ?? 0
                });
            }

            // Validate SimplyBook intake form fields & live slot availability BEFORE consuming credit
            const [intakeRes, matrixRes, unitsRes, eventsRes] = await Promise.allSettled([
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

            // Atomically consume 1 service credit BEFORE booking (prevents concurrent over-consumption!)
            const updatedCredit = await consumeServiceCreditAtomic(purchase.id, eventId);
            if (!updatedCredit) {
                return res.status(403).json({
                    success: false,
                    code: 'NO_CREDITS_REMAINING',
                    error: 'No remaining credits are available for this service in your package.'
                });
            }
            creditConsumed = true;
            consumedPurchaseId = purchase.id;
            consumedServiceId = eventId;

            const sbClientPayload = buildSimplyBookAuthorizedClientData(storeConfig, clientSession, {
                name: submittedName,
                email: purchase.customerEmail,
                phone: submittedPhone || purchase.customerPhone || ''
            });

            // Book & confirm appointment in SimplyBook ($0 charge — covered by package credit)
            const rawBooking = await callSimplyBook(storeConfig, 'book', [
                eventId,
                unitId,
                date,
                time,
                sbClientPayload,
                resolvedFields,
                1
            ]);
            const bookingResult = extractCreatedBooking(rawBooking);

            if (!bookingResult.isConfirmed || bookingResult.requireConfirm) {
                try {
                    await confirmSimplyBookBooking(
                        storeConfig,
                        {
                            booking_id: bookingResult.id,
                            booking_hash: bookingResult.hash,
                            client_email: purchase.customerEmail,
                            shop
                        },
                        `pkg_redeem:${bookingResult.id}`,
                        'package_credit'
                    );
                } catch (confErr) {
                    await cancelSimplyBookBooking(storeConfig, bookingResult.id, bookingResult.hash).catch(() => {});
                    throw confErr;
                }
            }

            const unitsObj = unitsRes.status === 'fulfilled' && unitsRes.value ? unitsRes.value : {};
            const providerName = unitsObj[unitId]?.name || Object.values(unitsObj).find((u) => String(u?.id) === unitId)?.name || '';
            const eventsObj = eventsRes.status === 'fulfilled' && eventsRes.value ? eventsRes.value : {};
            const sbSvc = eventsObj[eventId] || Object.values(eventsObj).find((s) => String(s?.id) === eventId) || null;
            const snapshotSvc = (purchase.packageSnapshot?._includedServices || []).find((s) => String(s.serviceId) === eventId);
            const serviceDuration = sbSvc?.duration !== undefined
                ? Number(sbSvc.duration)
                : (snapshotSvc?.duration ?? null);

            const redemption = await createPackageRedemption({
                purchaseId: purchase.id,
                shop,
                serviceId: eventId,
                serviceName: updatedCredit.serviceName,
                serviceDuration,
                bookingId: bookingResult.id,
                bookingCode: bookingResult.code,
                bookingHash: bookingResult.hash,
                providerId: unitId,
                providerName,
                appointmentDate: date,
                appointmentTime: time,
                status: 'confirmed',
                idempotencyKey: idempKey
            });
            creditConsumed = false;

            await scheduleEventsForAppointment(storeConfig, purchase, redemption, { dispatchImmediate: true }).catch((e) => {
                console.warn('[Packages Redeem] Appointment automation warning:', e.message);
            });

            return res.json({
                success: true,
                provider: 'package_credit',
                confirmed: true,
                bookingId: bookingResult.id,
                bookingCode: bookingResult.code,
                serviceName: updatedCredit.serviceName,
                serviceDuration,
                providerName,
                appointmentDate: date,
                appointmentTime: time,
                totalCredits: updatedCredit.totalQty,
                usedCredits: updatedCredit.usedQty,
                remainingCredits: updatedCredit.remainingQty,
                packageName: purchase.packageName
            });
        } catch (error) {
            if (creditConsumed && consumedPurchaseId && consumedServiceId) {
                await refundServiceCreditAtomic(consumedPurchaseId, consumedServiceId).catch(() => {});
            }
            console.error('[Packages Redeem] Error:', error.message);
            if (isClientAuthRequiredRpcError(error)) {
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

            // Fetch authoritative booking details from SimplyBook when hash + secret exist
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
                    await emitPackageLifecycleEvent(storeConfig, purchase, 'booking_rescheduled', {
                        redemption: updated,
                        dedupeSuffix: `rescheduled:${updated.id}:${updated.appointmentDate}:${updated.appointmentTime}`
                    });
                    return res.json({ received: true, handled: 'package_booking_rescheduled', bookingId });
                }

                if (notificationType === 'cancel' || notificationType === 'cancelled') {
                    const wasActive = existingRedemption.status !== 'cancelled';
                    const updated = await updatePackageRedemption(existingRedemption.id, { status: 'cancelled' });
                    if (wasActive) {
                        await refundServiceCreditAtomic(purchase.id, existingRedemption.serviceId);
                    }
                    const [credits, redemptions] = await Promise.all([
                        getServiceCredits(purchase.id),
                        listPackageRedemptions(purchase.id)
                    ]);
                    await emitPackageLifecycleEvent(storeConfig, purchase, 'booking_cancelled', {
                        redemption: updated,
                        credits,
                        redemptions,
                        dedupeSuffix: `cancelled:${updated.id}`
                    });
                    if (wasActive) {
                        await emitPackageLifecycleEvent(storeConfig, purchase, 'package_credits_updated', {
                            redemption: updated,
                            credits,
                            redemptions,
                            dedupeSuffix: `credits:${updated.id}:refunded`
                        });
                    }
                    return res.json({ received: true, handled: 'package_booking_cancelled', creditRefunded: wasActive, bookingId });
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
                const bookingInfo = {
                    shop,
                    bookingId,
                    bookingCode: sbDetails.code || bookingId,
                    serviceId: sbDetails.event_id ? String(sbDetails.event_id) : '',
                    serviceName: sbDetails.event_name || sbDetails.event || '',
                    serviceDuration: sbDetails.duration ? Number(sbDetails.duration) : null,
                    providerId: sbDetails.unit_id ? String(sbDetails.unit_id) : '',
                    providerName: sbDetails.unit_name || sbDetails.unit || '',
                    appointmentDate: parsedDate,
                    appointmentTime: parsedTime,
                    status: notificationType === 'cancel' ? 'cancelled' : (notificationType === 'change' ? 'rescheduled' : 'confirmed'),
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
    cancelPendingPackagePurchase
};
