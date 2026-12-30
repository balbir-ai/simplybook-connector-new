const crypto = require('crypto');
const { getPool, ensureSchema } = require('./db');
const { encryptSecret, decryptSecret } = require('./crypto');

// Ephemeral in-memory stores for local/unit test environments without PostgreSQL
const mem = {
    purchases: new Map(),
    credits: new Map(),       // key: `${purchaseId}:${serviceId}`
    redemptions: new Map(),   // key: id
    rules: new Map(),         // key: id
    scheduled: new Map(),     // key: id
    logs: []                  // newest first
};

function genId(prefix = '') {
    const id = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}_${crypto.randomBytes(8).toString('hex')}`;
    return prefix ? `${prefix}_${id}` : id;
}

function toIsoDate(val) {
    if (!val) return null;
    if (typeof val === 'string') return val.slice(0, 10);
    if (val instanceof Date && !Number.isNaN(val.getTime())) {
        return val.toISOString().slice(0, 10);
    }
    return String(val).slice(0, 10);
}

function mapPurchaseRow(r) {
    if (!r) return null;
    return {
        id: r.id,
        shop: r.shop,
        packageId: String(r.package_id),
        packageName: r.package_name,
        packageDuration: r.package_duration !== null ? Number(r.package_duration) : null,
        packageDurationType: r.package_duration_type || null,
        status: r.status,
        customerName: r.customer_name || '',
        customerEmail: r.customer_email || '',
        customerPhone: r.customer_phone || '',
        shopifyCustomerId: r.shopify_customer_id || null,
        simplybookClientId: r.simplybook_client_id || null,
        simplybookInvoiceId: r.simplybook_invoice_id || null,
        simplybookInstanceId: r.simplybook_instance_id || null,
        simplybookClientToken: r.simplybook_client_token_enc ? decryptSecret(r.simplybook_client_token_enc) : null,
        simplybookSyncStatus: r.simplybook_sync_status || 'not_synced',
        simplybookSyncError: r.simplybook_sync_error || null,
        purchaseDate: toIsoDate(r.purchase_date),
        startDate: toIsoDate(r.start_date),
        expiryDate: toIsoDate(r.expiry_date),
        storeTimezone: r.store_timezone || null,
        originalPrice: Number(r.original_price ?? 0),
        taxAmount: Number(r.tax_amount ?? 0),
        discountAmount: Number(r.discount_amount ?? 0),
        finalAmount: Number(r.final_amount ?? 0),
        paidAmount: Number(r.paid_amount ?? 0),
        currency: r.currency || 'USD',
        couponApplied: Boolean(r.coupon_applied),
        couponCode: r.coupon_code || '',
        couponTitle: r.coupon_title || '',
        discountType: r.discount_type || '',
        discountValue: r.discount_value !== null && r.discount_value !== undefined ? Number(r.discount_value) : 0,
        paymentMethod: r.payment_method || '',
        paymentStatus: r.payment_status || 'pending',
        transactionId: r.transaction_id || '',
        paymentSessionId: r.payment_session_id || '',
        packageSnapshot: r.package_snapshot_json || null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null
    };
}

function mapCreditRow(r) {
    if (!r) return null;
    const totalQty = Number(r.total_qty ?? 0);
    const usedQty = Number(r.used_qty ?? 0);
    return {
        id: r.id,
        purchaseId: r.purchase_id,
        shop: r.shop,
        serviceId: String(r.service_id),
        serviceName: r.service_name,
        totalQty,
        usedQty,
        remainingQty: Math.max(0, totalQty - usedQty)
    };
}

function mapRedemptionRow(r) {
    if (!r) return null;
    return {
        id: r.id,
        purchaseId: r.purchase_id,
        shop: r.shop,
        serviceId: String(r.service_id),
        serviceName: r.service_name || '',
        serviceDuration: r.service_duration !== null && r.service_duration !== undefined ? Number(r.service_duration) : null,
        bookingId: r.booking_id ? String(r.booking_id) : null,
        bookingCode: r.booking_code || null,
        bookingHash: r.booking_hash || null,
        providerId: r.provider_id ? String(r.provider_id) : null,
        providerName: r.provider_name || '',
        appointmentDate: toIsoDate(r.appointment_date),
        appointmentTime: r.appointment_time || '',
        status: r.status || 'confirmed',
        idempotencyKey: r.idempotency_key || null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null
    };
}

function mapRuleRow(r) {
    if (!r) return null;
    return {
        id: r.id,
        shop: r.shop,
        ruleScope: r.rule_scope === 'consultation' ? 'consultation' : 'package',
        name: r.name,
        eventName: r.event_name,
        enabled: Boolean(r.enabled),
        packageId: r.package_id ? String(r.package_id) : null,
        serviceId: r.service_id ? String(r.service_id) : null,
        triggerReference: r.trigger_reference || 'package_start_date',
        dayOffsets: Array.isArray(r.day_offsets_json) ? r.day_offsets_json.map(Number).filter(Number.isFinite) : [],
        rangeEndDay: r.range_end_day !== null && r.range_end_day !== undefined ? Number(r.range_end_day) : null,
        rangeMode: r.range_mode || 'start_day',
        sendHour: Number.isFinite(Number(r.send_hour)) ? Number(r.send_hour) : 9,
        responsibleTeam: r.responsible_team || '',
        description: r.description || '',
        includeBookingUrls: r.include_booking_urls !== false,
        skipIfExhausted: Boolean(r.skip_if_exhausted),
        skipIfBooked: Boolean(r.skip_if_booked),
        respectExpiry: r.respect_expiry !== false,
        expiryBehavior: r.expiry_behavior || 'clamp_to_expiry',
        propertyMappings: Array.isArray(r.property_mappings_json) ? r.property_mappings_json : [],
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null
    };
}

function mapScheduledRow(r) {
    if (!r) return null;
    return {
        id: r.id,
        shop: r.shop,
        purchaseId: r.purchase_id,
        ruleId: r.rule_id,
        redemptionId: r.redemption_id || null,
        dedupeKey: r.dedupe_key,
        eventName: r.event_name,
        programDay: r.program_day !== null && r.program_day !== undefined ? Number(r.program_day) : null,
        scheduledDate: toIsoDate(r.scheduled_date),
        scheduledFor: r.scheduled_for ? new Date(r.scheduled_for).toISOString() : null,
        status: r.status,
        skipReason: r.skip_reason || null,
        attempts: Number(r.attempts ?? 0),
        maxAttempts: Number(r.max_attempts ?? 5),
        nextRetryAt: r.next_retry_at ? new Date(r.next_retry_at).toISOString() : null,
        lastError: r.last_error || null,
        sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null
    };
}

function mapLogRow(r) {
    if (!r) return null;
    return {
        id: r.id,
        shop: r.shop,
        scheduledEventId: r.scheduled_event_id || null,
        purchaseId: r.purchase_id || null,
        ruleId: r.rule_id || null,
        eventName: r.event_name,
        endpoint: r.endpoint,
        messageId: r.message_id,
        isTest: Boolean(r.is_test),
        requestPayload: r.request_payload_json || null,
        httpStatus: r.http_status !== null && r.http_status !== undefined ? Number(r.http_status) : null,
        responseBody: r.response_body || '',
        success: Boolean(r.success),
        errorMessage: r.error_message || null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
    };
}

// =========================================================================
// Package Purchases
// =========================================================================

async function createPackagePurchase(data) {
    const id = data.id || genId('pkgp');
    const now = new Date().toISOString();
    const row = {
        id,
        shop: data.shop,
        package_id: String(data.packageId),
        package_name: String(data.packageName || 'Package'),
        package_duration: data.packageDuration ?? null,
        package_duration_type: data.packageDurationType || null,
        status: data.status || 'pending_payment',
        customer_name: data.customerName || '',
        customer_email: String(data.customerEmail || '').trim().toLowerCase(),
        customer_phone: data.customerPhone || '',
        shopify_customer_id: data.shopifyCustomerId || null,
        simplybook_client_id: data.simplybookClientId || null,
        simplybook_invoice_id: data.simplybookInvoiceId ? String(data.simplybookInvoiceId) : null,
        simplybook_instance_id: data.simplybookInstanceId ? String(data.simplybookInstanceId) : null,
        simplybook_client_token_enc: data.simplybookClientToken ? encryptSecret(String(data.simplybookClientToken)) : null,
        simplybook_sync_status: data.simplybookSyncStatus || 'not_synced',
        simplybook_sync_error: data.simplybookSyncError || null,
        purchase_date: data.purchaseDate || null,
        start_date: data.startDate,
        expiry_date: data.expiryDate,
        store_timezone: data.storeTimezone || null,
        original_price: Number(data.originalPrice ?? 0),
        tax_amount: Number(data.taxAmount ?? 0),
        discount_amount: Number(data.discountAmount ?? 0),
        final_amount: Number(data.finalAmount ?? 0),
        paid_amount: Number(data.paidAmount ?? 0),
        currency: String(data.currency || 'USD').toUpperCase(),
        coupon_applied: Boolean(data.couponApplied),
        coupon_code: data.couponCode || null,
        coupon_title: data.couponTitle || null,
        discount_type: data.discountType || null,
        discount_value: data.discountValue ?? null,
        payment_method: data.paymentMethod || null,
        payment_status: data.paymentStatus || 'pending',
        transaction_id: data.transactionId || null,
        payment_session_id: data.paymentSessionId || null,
        package_snapshot_json: data.packageSnapshot || null,
        created_at: now,
        updated_at: now
    };

    const db = getPool();
    if (!db) {
        mem.purchases.set(id, row);
        return mapPurchaseRow(row);
    }

    await ensureSchema();
    const { rows } = await db.query(
        `INSERT INTO package_purchases (
            id, shop, package_id, package_name, package_duration, package_duration_type,
            status, customer_name, customer_email, customer_phone, shopify_customer_id,
            simplybook_client_id, simplybook_invoice_id, simplybook_instance_id, simplybook_client_token_enc,
            simplybook_sync_status, simplybook_sync_error,
            purchase_date, start_date, expiry_date, store_timezone,
            original_price, tax_amount, discount_amount, final_amount, paid_amount, currency,
            coupon_applied, coupon_code, coupon_title, discount_type, discount_value,
            payment_method, payment_status, transaction_id, payment_session_id, package_snapshot_json
        ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
            $19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37
        ) RETURNING *`,
        [
            row.id, row.shop, row.package_id, row.package_name, row.package_duration, row.package_duration_type,
            row.status, row.customer_name, row.customer_email, row.customer_phone, row.shopify_customer_id,
            row.simplybook_client_id, row.simplybook_invoice_id, row.simplybook_instance_id, row.simplybook_client_token_enc,
            row.simplybook_sync_status, row.simplybook_sync_error,
            row.purchase_date, row.start_date, row.expiry_date, row.store_timezone,
            row.original_price, row.tax_amount, row.discount_amount, row.final_amount, row.paid_amount, row.currency,
            row.coupon_applied, row.coupon_code, row.coupon_title, row.discount_type, row.discount_value,
            row.payment_method, row.payment_status, row.transaction_id, row.payment_session_id,
            row.package_snapshot_json ? JSON.stringify(row.package_snapshot_json) : null
        ]
    );
    return mapPurchaseRow(rows[0]);
}

async function getPackagePurchase(purchaseId, shop = null) {
    if (!purchaseId) return null;
    const db = getPool();
    if (!db) {
        const r = mem.purchases.get(purchaseId);
        if (!r || (shop && r.shop !== shop)) return null;
        return mapPurchaseRow(r);
    }

    await ensureSchema();
    const { rows } = shop
        ? await db.query('SELECT * FROM package_purchases WHERE id = $1 AND shop = $2 LIMIT 1', [purchaseId, shop])
        : await db.query('SELECT * FROM package_purchases WHERE id = $1 LIMIT 1', [purchaseId]);
    return mapPurchaseRow(rows[0]);
}

async function updatePackagePurchase(purchaseId, patch = {}) {
    const mapField = {
        status: 'status',
        shopifyCustomerId: 'shopify_customer_id',
        simplybookClientId: 'simplybook_client_id',
        simplybookInvoiceId: 'simplybook_invoice_id',
        simplybookInstanceId: 'simplybook_instance_id',
        simplybookClientTokenEnc: 'simplybook_client_token_enc',
        simplybookSyncStatus: 'simplybook_sync_status',
        simplybookSyncError: 'simplybook_sync_error',
        purchaseDate: 'purchase_date',
        startDate: 'start_date',
        expiryDate: 'expiry_date',
        paidAmount: 'paid_amount',
        paymentMethod: 'payment_method',
        paymentStatus: 'payment_status',
        transactionId: 'transaction_id',
        paymentSessionId: 'payment_session_id'
    };

    const normalizedPatch = { ...patch };
    if (normalizedPatch.simplybookClientToken !== undefined) {
        normalizedPatch.simplybookClientTokenEnc = normalizedPatch.simplybookClientToken
            ? encryptSecret(String(normalizedPatch.simplybookClientToken))
            : null;
        delete normalizedPatch.simplybookClientToken;
    }

    const db = getPool();
    if (!db) {
        const cur = mem.purchases.get(purchaseId);
        if (!cur) return null;
        for (const [k, col] of Object.entries(mapField)) {
            if (normalizedPatch[k] !== undefined) cur[col] = normalizedPatch[k];
        }
        cur.updated_at = new Date().toISOString();
        mem.purchases.set(purchaseId, cur);
        return mapPurchaseRow(cur);
    }

    await ensureSchema();
    const sets = [];
    const vals = [purchaseId];
    let idx = 2;
    for (const [k, col] of Object.entries(mapField)) {
        if (normalizedPatch[k] !== undefined) {
            sets.push(`${col} = $${idx++}`);
            vals.push(normalizedPatch[k]);
        }
    }
    if (!sets.length) return getPackagePurchase(purchaseId);
    sets.push('updated_at = NOW()');
    const { rows } = await db.query(
        `UPDATE package_purchases SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
        vals
    );
    return mapPurchaseRow(rows[0]);
}

async function listPackagePurchases(shop, { status = null, limit = 100 } = {}) {
    const db = getPool();
    if (!db) {
        return Array.from(mem.purchases.values())
            .filter((r) => r.shop === shop && (!status || r.status === status))
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
            .slice(0, limit)
            .map(mapPurchaseRow);
    }

    await ensureSchema();
    const { rows } = status
        ? await db.query(
            'SELECT * FROM package_purchases WHERE shop = $1 AND status = $2 ORDER BY created_at DESC LIMIT $3',
            [shop, status, limit]
        )
        : await db.query(
            'SELECT * FROM package_purchases WHERE shop = $1 ORDER BY created_at DESC LIMIT $2',
            [shop, limit]
        );
    return rows.map(mapPurchaseRow);
}

// =========================================================================
// Package Service Credits (Atomic Decrement + Rollback)
// =========================================================================

async function initializeServiceCredits(purchaseId, shop, includedServices = []) {
    const db = getPool();
    const out = [];
    for (const svc of includedServices) {
        const serviceId = String(svc.serviceId || svc.service_id || svc.id || '').trim();
        if (!serviceId) continue;
        const serviceName = String(svc.name || svc.serviceName || `Service #${serviceId}`).trim();
        const totalQty = Math.max(1, parseInt(svc.qty || svc.totalQty || 1, 10) || 1);
        const id = genId('pcr');

        if (!db) {
            const key = `${purchaseId}:${serviceId}`;
            if (!mem.credits.has(key)) {
                mem.credits.set(key, {
                    id,
                    purchase_id: purchaseId,
                    shop,
                    service_id: serviceId,
                    service_name: serviceName,
                    total_qty: totalQty,
                    used_qty: 0
                });
            }
            out.push(mapCreditRow(mem.credits.get(key)));
            continue;
        }

        await ensureSchema();
        const { rows } = await db.query(
            `INSERT INTO package_service_credits (id, purchase_id, shop, service_id, service_name, total_qty, used_qty)
             VALUES ($1, $2, $3, $4, $5, $6, 0)
             ON CONFLICT (purchase_id, service_id) DO UPDATE SET service_name = EXCLUDED.service_name
             RETURNING *`,
            [id, purchaseId, shop, serviceId, serviceName, totalQty]
        );
        out.push(mapCreditRow(rows[0]));
    }
    return out;
}

async function getServiceCredits(purchaseId) {
    const db = getPool();
    if (!db) {
        return Array.from(mem.credits.values())
            .filter((r) => r.purchase_id === purchaseId)
            .map(mapCreditRow);
    }

    await ensureSchema();
    const { rows } = await db.query(
        'SELECT * FROM package_service_credits WHERE purchase_id = $1 ORDER BY service_id ASC',
        [purchaseId]
    );
    return rows.map(mapCreditRow);
}

/**
 * Atomically consumes 1 credit ONLY if used_qty < total_qty.
 * Prevents credit over-consumption under concurrent requests.
 */
async function consumeServiceCreditAtomic(purchaseId, serviceId) {
    const svcId = String(serviceId);
    const db = getPool();
    if (!db) {
        const key = `${purchaseId}:${svcId}`;
        const cur = mem.credits.get(key);
        if (!cur || cur.used_qty >= cur.total_qty) return null;
        cur.used_qty += 1;
        mem.credits.set(key, cur);
        return mapCreditRow(cur);
    }

    await ensureSchema();
    const { rows } = await db.query(
        `UPDATE package_service_credits
         SET used_qty = used_qty + 1, updated_at = NOW()
         WHERE purchase_id = $1 AND service_id = $2 AND used_qty < total_qty
         RETURNING *`,
        [purchaseId, svcId]
    );
    return mapCreditRow(rows[0]);
}

async function refundServiceCreditAtomic(purchaseId, serviceId) {
    const svcId = String(serviceId);
    const db = getPool();
    if (!db) {
        const key = `${purchaseId}:${svcId}`;
        const cur = mem.credits.get(key);
        if (!cur || cur.used_qty <= 0) return mapCreditRow(cur);
        cur.used_qty -= 1;
        mem.credits.set(key, cur);
        return mapCreditRow(cur);
    }

    await ensureSchema();
    const { rows } = await db.query(
        `UPDATE package_service_credits
         SET used_qty = GREATEST(0, used_qty - 1), updated_at = NOW()
         WHERE purchase_id = $1 AND service_id = $2
         RETURNING *`,
        [purchaseId, svcId]
    );
    return mapCreditRow(rows[0]);
}

async function syncServiceCreditUsage(purchaseId, serviceId, usedQty) {
    const svcId = String(serviceId);
    const safeUsed = Math.max(0, parseInt(usedQty, 10) || 0);
    const db = getPool();
    if (!db) {
        const key = `${purchaseId}:${svcId}`;
        const cur = mem.credits.get(key);
        if (!cur) return null;
        cur.used_qty = Math.min(cur.total_qty, safeUsed);
        mem.credits.set(key, cur);
        return mapCreditRow(cur);
    }

    await ensureSchema();
    const { rows } = await db.query(
        `UPDATE package_service_credits
         SET used_qty = LEAST(total_qty, $3), updated_at = NOW()
         WHERE purchase_id = $1 AND service_id = $2
         RETURNING *`,
        [purchaseId, svcId, safeUsed]
    );
    return mapCreditRow(rows[0]);
}

// =========================================================================
// Package Redemptions (Appointments Booked via Package Credits)
// =========================================================================

async function findRedemptionByIdempotencyKey(shop, idempotencyKey) {
    if (!idempotencyKey) return null;
    const db = getPool();
    if (!db) {
        for (const r of mem.redemptions.values()) {
            if (r.shop === shop && r.idempotency_key === idempotencyKey) return mapRedemptionRow(r);
        }
        return null;
    }

    await ensureSchema();
    const { rows } = await db.query(
        'SELECT * FROM package_redemptions WHERE shop = $1 AND idempotency_key = $2 LIMIT 1',
        [shop, idempotencyKey]
    );
    return mapRedemptionRow(rows[0]);
}

async function createPackageRedemption(data) {
    const id = data.id || genId('pred');
    const now = new Date().toISOString();
    const row = {
        id,
        purchase_id: data.purchaseId,
        shop: data.shop,
        service_id: String(data.serviceId),
        service_name: data.serviceName || '',
        service_duration: data.serviceDuration !== undefined && data.serviceDuration !== null ? Number(data.serviceDuration) : null,
        booking_id: data.bookingId ? String(data.bookingId) : null,
        booking_code: data.bookingCode || null,
        booking_hash: data.bookingHash || null,
        provider_id: data.providerId ? String(data.providerId) : null,
        provider_name: data.providerName || '',
        appointment_date: data.appointmentDate || null,
        appointment_time: data.appointmentTime || '',
        status: data.status || 'confirmed',
        idempotency_key: data.idempotencyKey || null,
        created_at: now,
        updated_at: now
    };

    const db = getPool();
    if (!db) {
        mem.redemptions.set(id, row);
        return mapRedemptionRow(row);
    }

    await ensureSchema();
    const { rows } = await db.query(
        `INSERT INTO package_redemptions (
            id, purchase_id, shop, service_id, service_name, service_duration,
            booking_id, booking_code, booking_hash, provider_id, provider_name,
            appointment_date, appointment_time, status, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
        RETURNING *`,
        [
            row.id, row.purchase_id, row.shop, row.service_id, row.service_name, row.service_duration,
            row.booking_id, row.booking_code, row.booking_hash, row.provider_id, row.provider_name,
            row.appointment_date, row.appointment_time, row.status, row.idempotency_key
        ]
    );
    return mapRedemptionRow(rows[0]);
}

async function listPackageRedemptions(purchaseId) {
    const db = getPool();
    if (!db) {
        return Array.from(mem.redemptions.values())
            .filter((r) => r.purchase_id === purchaseId)
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
            .map(mapRedemptionRow);
    }

    await ensureSchema();
    const { rows } = await db.query(
        'SELECT * FROM package_redemptions WHERE purchase_id = $1 ORDER BY created_at DESC',
        [purchaseId]
    );
    return rows.map(mapRedemptionRow);
}

async function findRedemptionByBookingId(shop, bookingId) {
    if (!bookingId) return null;
    const bid = String(bookingId);
    const db = getPool();
    if (!db) {
        for (const r of mem.redemptions.values()) {
            if (r.shop === shop && String(r.booking_id) === bid) return mapRedemptionRow(r);
        }
        return null;
    }

    await ensureSchema();
    const { rows } = await db.query(
        'SELECT * FROM package_redemptions WHERE shop = $1 AND booking_id = $2 LIMIT 1',
        [shop, bid]
    );
    return mapRedemptionRow(rows[0]);
}

async function updatePackageRedemption(redemptionId, patch = {}) {
    const mapField = {
        status: 'status',
        providerId: 'provider_id',
        providerName: 'provider_name',
        appointmentDate: 'appointment_date',
        appointmentTime: 'appointment_time',
        serviceDuration: 'service_duration'
    };
    const db = getPool();
    if (!db) {
        const cur = mem.redemptions.get(redemptionId);
        if (!cur) return null;
        for (const [k, col] of Object.entries(mapField)) {
            if (patch[k] !== undefined) cur[col] = patch[k];
        }
        cur.updated_at = new Date().toISOString();
        mem.redemptions.set(redemptionId, cur);
        return mapRedemptionRow(cur);
    }

    await ensureSchema();
    const sets = [];
    const vals = [redemptionId];
    let idx = 2;
    for (const [k, col] of Object.entries(mapField)) {
        if (patch[k] !== undefined) {
            sets.push(`${col} = $${idx++}`);
            vals.push(patch[k]);
        }
    }
    if (!sets.length) return null;
    sets.push('updated_at = NOW()');
    const { rows } = await db.query(
        `UPDATE package_redemptions SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
        vals
    );
    return mapRedemptionRow(rows[0]);
}

async function listActiveExpiredPurchases(todayIso, shop = null) {
    const db = getPool();
    if (!db) {
        return Array.from(mem.purchases.values())
            .filter((p) => p.status === 'active' && p.expiry_date && String(p.expiry_date) < todayIso && (!shop || p.shop === shop))
            .map(mapPurchaseRow);
    }
    await ensureSchema();
    const { rows } = shop
        ? await db.query("SELECT * FROM package_purchases WHERE shop = $1 AND status = 'active' AND expiry_date < $2 LIMIT 100", [shop, todayIso])
        : await db.query("SELECT * FROM package_purchases WHERE status = 'active' AND expiry_date < $1 LIMIT 100", [todayIso]);
    return rows.map(mapPurchaseRow);
}

async function listPastConfirmedRedemptions(todayIso, shop = null) {
    const db = getPool();
    if (!db) {
        return Array.from(mem.redemptions.values())
            .filter((r) => r.status === 'confirmed' && r.appointment_date && String(r.appointment_date) < todayIso && (!shop || r.shop === shop))
            .map(mapRedemptionRow);
    }
    await ensureSchema();
    const { rows } = shop
        ? await db.query("SELECT * FROM package_redemptions WHERE shop = $1 AND status = 'confirmed' AND appointment_date < $2 LIMIT 100", [shop, todayIso])
        : await db.query("SELECT * FROM package_redemptions WHERE status = 'confirmed' AND appointment_date < $1 LIMIT 100", [todayIso]);
    return rows.map(mapRedemptionRow);
}

// =========================================================================
// Automation Rules (Per-Store, Dynamic & Fully Editable)
// =========================================================================

async function listAutomationRules(shop, { enabledOnly = false } = {}) {
    const db = getPool();
    if (!db) {
        return Array.from(mem.rules.values())
            .filter((r) => r.shop === shop && (!enabledOnly || r.enabled))
            .sort((a, b) => {
                const da = (a.day_offsets_json?.[0] ?? 999);
                const dbv = (b.day_offsets_json?.[0] ?? 999);
                return da - dbv || String(a.created_at).localeCompare(String(b.created_at));
            })
            .map(mapRuleRow);
    }

    await ensureSchema();
    const { rows } = enabledOnly
        ? await db.query('SELECT * FROM automation_rules WHERE shop = $1 AND enabled = TRUE ORDER BY created_at ASC', [shop])
        : await db.query('SELECT * FROM automation_rules WHERE shop = $1 ORDER BY created_at ASC', [shop]);
    return rows.map(mapRuleRow);
}

async function getAutomationRule(ruleId, shop = null) {
    const db = getPool();
    if (!db) {
        const r = mem.rules.get(ruleId);
        if (!r || (shop && r.shop !== shop)) return null;
        return mapRuleRow(r);
    }

    await ensureSchema();
    const { rows } = shop
        ? await db.query('SELECT * FROM automation_rules WHERE id = $1 AND shop = $2 LIMIT 1', [ruleId, shop])
        : await db.query('SELECT * FROM automation_rules WHERE id = $1 LIMIT 1', [ruleId]);
    return mapRuleRow(rows[0]);
}

async function saveAutomationRule(shop, input = {}) {
    const id = input.id || genId('rule');
    const now = new Date().toISOString();
    const dayOffsets = Array.isArray(input.dayOffsets)
        ? [...new Set(input.dayOffsets.map((d) => parseInt(d, 10)).filter((d) => Number.isInteger(d) && d >= -365 && d <= 3650))].sort((a, b) => a - b)
        : [];
    const rangeEndDay = input.rangeEndDay !== null && input.rangeEndDay !== undefined && String(input.rangeEndDay).trim() !== ''
        ? parseInt(input.rangeEndDay, 10)
        : null;
    const propertyMappings = Array.isArray(input.propertyMappings)
        ? input.propertyMappings
            .filter((m) => m && typeof m.key === 'string' && m.key.trim())
            .map((m) => ({
                key: m.key.trim(),
                mode: m.mode === 'static' ? 'static' : 'dynamic',
                value: m.value !== undefined && m.value !== null ? String(m.value) : ''
            }))
        : [];

    const row = {
        id,
        shop,
        rule_scope: input.ruleScope === 'consultation' ? 'consultation' : 'package',
        name: String(input.name || 'Untitled Rule').trim(),
        event_name: String(input.eventName || '').trim(),
        enabled: input.enabled !== false,
        package_id: input.ruleScope === 'consultation' ? null : (input.packageId ? String(input.packageId).trim() : null),
        service_id: input.serviceId ? String(input.serviceId).trim() : null,
        trigger_reference: String(input.triggerReference || (input.ruleScope === 'consultation' ? 'booking_confirmed' : 'package_start_date')).trim(),
        day_offsets_json: dayOffsets,
        range_end_day: Number.isInteger(rangeEndDay) ? rangeEndDay : null,
        range_mode: ['start_day', 'end_day', 'each_day', 'window_once'].includes(input.rangeMode) ? input.rangeMode : 'start_day',
        send_hour: Math.min(23, Math.max(0, parseInt(input.sendHour ?? 9, 10) || 0)),
        responsible_team: String(input.responsibleTeam || '').trim(),
        description: String(input.description || '').trim(),
        include_booking_urls: input.includeBookingUrls !== false,
        skip_if_exhausted: Boolean(input.skipIfExhausted),
        skip_if_booked: Boolean(input.skipIfBooked),
        respect_expiry: input.respectExpiry === true,
        expiry_behavior: ['clamp_to_expiry', 'skip', 'send_after_expiry'].includes(input.expiryBehavior)
            ? input.expiryBehavior
            : 'send_after_expiry',
        property_mappings_json: propertyMappings,
        created_at: now,
        updated_at: now
    };

    if (!row.event_name) {
        throw new Error('Event name is required for an automation rule.');
    }

    const db = getPool();
    if (!db) {
        const existing = mem.rules.get(id);
        if (existing && existing.shop !== shop) throw new Error('Rule not found for this store');
        if (existing) row.created_at = existing.created_at;
        mem.rules.set(id, row);
        return mapRuleRow(row);
    }

    await ensureSchema();
    const { rows } = await db.query(
        `INSERT INTO automation_rules (
            id, shop, rule_scope, name, event_name, enabled, package_id, service_id,
            trigger_reference, day_offsets_json, range_end_day, range_mode,
            send_hour, responsible_team, description, include_booking_urls,
            skip_if_exhausted, skip_if_booked, respect_expiry, expiry_behavior,
            property_mappings_json, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,NOW())
        ON CONFLICT (id) DO UPDATE SET
            rule_scope = EXCLUDED.rule_scope,
            name = EXCLUDED.name,
            event_name = EXCLUDED.event_name,
            enabled = EXCLUDED.enabled,
            package_id = EXCLUDED.package_id,
            service_id = EXCLUDED.service_id,
            trigger_reference = EXCLUDED.trigger_reference,
            day_offsets_json = EXCLUDED.day_offsets_json,
            range_end_day = EXCLUDED.range_end_day,
            range_mode = EXCLUDED.range_mode,
            send_hour = EXCLUDED.send_hour,
            responsible_team = EXCLUDED.responsible_team,
            description = EXCLUDED.description,
            include_booking_urls = EXCLUDED.include_booking_urls,
            skip_if_exhausted = EXCLUDED.skip_if_exhausted,
            skip_if_booked = EXCLUDED.skip_if_booked,
            respect_expiry = EXCLUDED.respect_expiry,
            expiry_behavior = EXCLUDED.expiry_behavior,
            property_mappings_json = EXCLUDED.property_mappings_json,
            updated_at = NOW()
        WHERE automation_rules.shop = $2
        RETURNING *`,
        [
            row.id, row.shop, row.rule_scope, row.name, row.event_name, row.enabled, row.package_id, row.service_id,
            row.trigger_reference, JSON.stringify(row.day_offsets_json), row.range_end_day, row.range_mode,
            row.send_hour, row.responsible_team, row.description, row.include_booking_urls,
            row.skip_if_exhausted, row.skip_if_booked, row.respect_expiry, row.expiry_behavior,
            JSON.stringify(row.property_mappings_json)
        ]
    );
    return mapRuleRow(rows[0]);
}

async function deleteAutomationRule(shop, ruleId) {
    const db = getPool();
    if (!db) {
        const cur = mem.rules.get(ruleId);
        if (!cur || cur.shop !== shop) return false;
        mem.rules.delete(ruleId);
        return true;
    }

    await ensureSchema();
    const res = await db.query('DELETE FROM automation_rules WHERE id = $1 AND shop = $2', [ruleId, shop]);
    return res.rowCount > 0;
}

// =========================================================================
// Scheduled Events (Idempotent Enqueue, Due Claiming, Retry & Cancel)
// =========================================================================

async function enqueueScheduledEvent(data) {
    const id = genId('sev');
    const now = new Date().toISOString();
    const row = {
        id,
        shop: data.shop,
        purchase_id: data.purchaseId,
        rule_id: data.ruleId,
        redemption_id: data.redemptionId || null,
        dedupe_key: data.dedupeKey,
        event_name: data.eventName,
        program_day: data.programDay ?? null,
        scheduled_date: data.scheduledDate,
        scheduled_for: data.scheduledFor,
        status: data.status || 'pending',
        skip_reason: data.skipReason || null,
        attempts: 0,
        max_attempts: data.maxAttempts || 5,
        next_retry_at: null,
        last_error: null,
        sent_at: null,
        created_at: now,
        updated_at: now
    };

    const db = getPool();
    if (!db) {
        for (const existing of mem.scheduled.values()) {
            if (existing.dedupe_key === row.dedupe_key) {
                return { inserted: false, event: mapScheduledRow(existing) };
            }
        }
        mem.scheduled.set(id, row);
        return { inserted: true, event: mapScheduledRow(row) };
    }

    await ensureSchema();
    const { rows } = await db.query(
        `INSERT INTO scheduled_events (
            id, shop, purchase_id, rule_id, redemption_id, dedupe_key,
            event_name, program_day, scheduled_date, scheduled_for, status, skip_reason, max_attempts
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING *`,
        [
            row.id, row.shop, row.purchase_id, row.rule_id, row.redemption_id, row.dedupe_key,
            row.event_name, row.program_day, row.scheduled_date, row.scheduled_for, row.status,
            row.skip_reason, row.max_attempts
        ]
    );
    if (rows.length > 0) {
        return { inserted: true, event: mapScheduledRow(rows[0]) };
    }
    const existingRes = await db.query('SELECT * FROM scheduled_events WHERE dedupe_key = $1 LIMIT 1', [row.dedupe_key]);
    return { inserted: false, event: mapScheduledRow(existingRes.rows[0]) };
}

/**
 * Atomically claims due scheduled events (pending or failed with retry elapsed)
 * and marks them 'processing' so concurrent cron runs never double-send.
 */
async function claimDueScheduledEvents({ shop = null, nowDate = new Date(), limit = 50 } = {}) {
    const nowIso = nowDate.toISOString();
    const db = getPool();
    if (!db) {
        const due = [];
        for (const r of mem.scheduled.values()) {
            if (shop && r.shop !== shop) continue;
            const isPendingDue = r.status === 'pending' && new Date(r.scheduled_for).getTime() <= nowDate.getTime();
            const isRetryDue = r.status === 'failed' && r.attempts < r.max_attempts && (!r.next_retry_at || new Date(r.next_retry_at).getTime() <= nowDate.getTime());
            if (isPendingDue || isRetryDue) {
                r.status = 'processing';
                r.updated_at = nowIso;
                due.push(mapScheduledRow(r));
                if (due.length >= limit) break;
            }
        }
        return due;
    }

    await ensureSchema();
    const params = shop ? [nowIso, shop, limit] : [nowIso, limit];
    const shopClause = shop ? 'AND shop = $2' : '';
    const limitParam = shop ? '$3' : '$2';

    const { rows } = await db.query(
        `WITH due AS (
            SELECT id FROM scheduled_events
            WHERE (
                (status = 'pending' AND scheduled_for <= $1)
                OR (status = 'failed' AND attempts < max_attempts AND (next_retry_at IS NULL OR next_retry_at <= $1))
            )
            ${shopClause}
            ORDER BY scheduled_for ASC
            LIMIT ${limitParam}
            FOR UPDATE SKIP LOCKED
        )
        UPDATE scheduled_events s
        SET status = 'processing', updated_at = NOW()
        FROM due
        WHERE s.id = due.id
        RETURNING s.*`,
        params
    );
    return rows.map(mapScheduledRow);
}

async function updateScheduledEventStatus(eventId, patch = {}) {
    const db = getPool();
    if (!db) {
        const cur = mem.scheduled.get(eventId);
        if (!cur) return null;
        if (patch.status !== undefined) cur.status = patch.status;
        if (patch.skipReason !== undefined) cur.skip_reason = patch.skipReason;
        if (patch.attempts !== undefined) cur.attempts = patch.attempts;
        if (patch.nextRetryAt !== undefined) cur.next_retry_at = patch.nextRetryAt;
        if (patch.lastError !== undefined) cur.last_error = patch.lastError;
        if (patch.sentAt !== undefined) cur.sent_at = patch.sentAt;
        cur.updated_at = new Date().toISOString();
        mem.scheduled.set(eventId, cur);
        return mapScheduledRow(cur);
    }

    await ensureSchema();
    const sets = [];
    const vals = [eventId];
    let idx = 2;
    const fields = {
        status: 'status',
        skipReason: 'skip_reason',
        attempts: 'attempts',
        nextRetryAt: 'next_retry_at',
        lastError: 'last_error',
        sentAt: 'sent_at'
    };
    for (const [k, col] of Object.entries(fields)) {
        if (patch[k] !== undefined) {
            sets.push(`${col} = $${idx++}`);
            vals.push(patch[k]);
        }
    }
    sets.push('updated_at = NOW()');
    const { rows } = await db.query(
        `UPDATE scheduled_events SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
        vals
    );
    return mapScheduledRow(rows[0]);
}

async function cancelPendingScheduledEvents(purchaseId, reason = 'package_cancelled') {
    const db = getPool();
    if (!db) {
        let count = 0;
        for (const r of mem.scheduled.values()) {
            if (r.purchase_id === purchaseId && (r.status === 'pending' || r.status === 'failed')) {
                r.status = 'cancelled';
                r.skip_reason = reason;
                r.updated_at = new Date().toISOString();
                count++;
            }
        }
        return count;
    }

    await ensureSchema();
    const res = await db.query(
        `UPDATE scheduled_events
         SET status = 'cancelled', skip_reason = $2, updated_at = NOW()
         WHERE purchase_id = $1 AND status IN ('pending', 'failed')`,
        [purchaseId, reason]
    );
    return res.rowCount;
}

async function listScheduledEvents(shop, { purchaseId = null, status = null, limit = 150 } = {}) {
    const db = getPool();
    if (!db) {
        return Array.from(mem.scheduled.values())
            .filter((r) => r.shop === shop && (!purchaseId || r.purchase_id === purchaseId) && (!status || r.status === status))
            .sort((a, b) => String(a.scheduled_for).localeCompare(String(b.scheduled_for)))
            .slice(0, limit)
            .map(mapScheduledRow);
    }

    await ensureSchema();
    const conds = ['shop = $1'];
    const vals = [shop];
    let idx = 2;
    if (purchaseId) { conds.push(`purchase_id = $${idx++}`); vals.push(purchaseId); }
    if (status) { conds.push(`status = $${idx++}`); vals.push(status); }
    vals.push(limit);
    const { rows } = await db.query(
        `SELECT * FROM scheduled_events WHERE ${conds.join(' AND ')} ORDER BY scheduled_for ASC LIMIT $${idx}`,
        vals
    );
    return rows.map(mapScheduledRow);
}

async function getScheduledEvent(eventId, shop = null) {
    const db = getPool();
    if (!db) {
        const r = mem.scheduled.get(eventId);
        if (!r || (shop && r.shop !== shop)) return null;
        return mapScheduledRow(r);
    }

    await ensureSchema();
    const { rows } = shop
        ? await db.query('SELECT * FROM scheduled_events WHERE id = $1 AND shop = $2 LIMIT 1', [eventId, shop])
        : await db.query('SELECT * FROM scheduled_events WHERE id = $1 LIMIT 1', [eventId]);
    return mapScheduledRow(rows[0]);
}

// =========================================================================
// DataCX Delivery Logs
// =========================================================================

async function insertDatacxLog(data) {
    const id = genId('dcx');
    const now = new Date().toISOString();
    const row = {
        id,
        shop: data.shop,
        scheduled_event_id: data.scheduledEventId || null,
        purchase_id: data.purchaseId || null,
        rule_id: data.ruleId || null,
        event_name: data.eventName,
        endpoint: data.endpoint,
        message_id: data.messageId,
        is_test: Boolean(data.isTest),
        request_payload_json: data.requestPayload || null,
        http_status: data.httpStatus ?? null,
        response_body: data.responseBody ? String(data.responseBody).slice(0, 4000) : '',
        success: Boolean(data.success),
        error_message: data.errorMessage || null,
        created_at: now
    };

    const db = getPool();
    if (!db) {
        mem.logs.unshift(row);
        if (mem.logs.length > 500) mem.logs.pop();
        return mapLogRow(row);
    }

    await ensureSchema();
    const { rows } = await db.query(
        `INSERT INTO datacx_delivery_logs (
            id, shop, scheduled_event_id, purchase_id, rule_id, event_name,
            endpoint, message_id, is_test, request_payload_json, http_status,
            response_body, success, error_message
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        RETURNING *`,
        [
            row.id, row.shop, row.scheduled_event_id, row.purchase_id, row.rule_id, row.event_name,
            row.endpoint, row.message_id, row.is_test,
            row.request_payload_json ? JSON.stringify(row.request_payload_json) : null,
            row.http_status, row.response_body, row.success, row.error_message
        ]
    );
    return mapLogRow(rows[0]);
}

async function listDatacxLogs(shop, { limit = 100 } = {}) {
    const db = getPool();
    if (!db) {
        return mem.logs.filter((r) => r.shop === shop).slice(0, limit).map(mapLogRow);
    }

    await ensureSchema();
    const { rows } = await db.query(
        'SELECT * FROM datacx_delivery_logs WHERE shop = $1 ORDER BY created_at DESC LIMIT $2',
        [shop, limit]
    );
    return rows.map(mapLogRow);
}

async function getDatacxLog(logId, shop) {
    const db = getPool();
    if (!db) {
        const found = mem.logs.find((r) => r.id === logId && r.shop === shop);
        return mapLogRow(found);
    }

    await ensureSchema();
    const { rows } = await db.query(
        'SELECT * FROM datacx_delivery_logs WHERE id = $1 AND shop = $2 LIMIT 1',
        [logId, shop]
    );
    return mapLogRow(rows[0]);
}

module.exports = {
    genId,
    createPackagePurchase,
    getPackagePurchase,
    updatePackagePurchase,
    listPackagePurchases,
    initializeServiceCredits,
    getServiceCredits,
    consumeServiceCreditAtomic,
    refundServiceCreditAtomic,
    syncServiceCreditUsage,
    findRedemptionByIdempotencyKey,
    findRedemptionByBookingId,
    createPackageRedemption,
    updatePackageRedemption,
    listPackageRedemptions,
    listActiveExpiredPurchases,
    listPastConfirmedRedemptions,
    listAutomationRules,
    getAutomationRule,
    saveAutomationRule,
    deleteAutomationRule,
    enqueueScheduledEvent,
    claimDueScheduledEvents,
    updateScheduledEventStatus,
    cancelPendingScheduledEvents,
    listScheduledEvents,
    getScheduledEvent,
    insertDatacxLog,
    listDatacxLogs,
    getDatacxLog
};
