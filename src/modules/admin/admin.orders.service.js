'use strict';

/**
 * admin.orders.service.js
 *
 * Admin-level order inspection, retry, and manual refund.
 */

const mongoose = require('mongoose');
const { Order, ORDER_STATUS } = require('../orders/order.model');
const { markOrderAsFailed, processOrderRefund } = require('../orders/order.service');
const { forcedDebitWallet } = require('../wallet/wallet.service');
const { getProviderAdapter } = require('../providers/adapters/adapter.factory');
const { Provider } = require('../providers/provider.model');
const { Product } = require('../products/product.model');
const { User } = require('../users/user.model');
const { escapeRegex } = require('../../shared/utils/escapeRegex');
const { NotFoundError, BusinessRuleError } = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { ADMIN_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');
const { notifyOrderCompleted, notifyOrderFailed } = require('../notifications/notification.events');

// ─── List (admin) ─────────────────────────────────────────────────────────────

/**
 * @param {Object} opts
 * @param {string}  [opts.status]
 * @param {string}  [opts.userId]
 * @param {string}  [opts.providerId]  - filter by provider on the linked product
 * @param {string}  [opts.search]      - free-text search (orderNumber, _id, playerID)
 * @param {Date}    [opts.from]
 * @param {Date}    [opts.to]
 * @param {number}  [opts.page]
 * @param {number}  [opts.limit]
 */
const listOrders = async ({
    status,
    userId,
    providerId,
    providerCode,
    type,
    search,
    from,
    to,
    page = 1,
    limit = 20,
} = {}) => {
    limit = Math.min(limit, 500);
    const skip = (page - 1) * limit;

    // 1. Single queryFilter — every condition goes directly onto this object.
    const queryFilter = {};
    const statusGroups = {
        processing: [ORDER_STATUS.PENDING, ORDER_STATUS.PROCESSING],
        completed: [ORDER_STATUS.COMPLETED],
        incomplete: [ORDER_STATUS.FAILED, ORDER_STATUS.CANCELED, ORDER_STATUS.PARTIAL],
        manual_review: [ORDER_STATUS.MANUAL_REVIEW],
    };
    const normalizedStatus = String(status ?? '').trim();
    if (normalizedStatus && normalizedStatus !== 'all') {
        const statuses = statusGroups[normalizedStatus.toLowerCase()] || [normalizedStatus.toUpperCase()];
        queryFilter.status = statuses.length === 1 ? statuses[0] : { $in: statuses };
    }
    if (userId) queryFilter.userId = new mongoose.Types.ObjectId(userId);
    if (providerCode) queryFilter.providerCode = String(providerCode).trim().toLowerCase();
    if (type) {
        const normalizedType = String(type).trim().toLowerCase();
        queryFilter.executionType = normalizedType === 'auto' ? 'automatic' : normalizedType;
    }
    if (providerId) {
        const productIds = await Product.find({ provider: new mongoose.Types.ObjectId(providerId) }).select('_id').lean();
        queryFilter.productId = { $in: productIds.map((product) => product._id) };
    }
    if (from || to) {
        queryFilter.createdAt = {};
        if (from) queryFilter.createdAt.$gte = new Date(from);
        // Date inputs arrive as YYYY-MM-DD; interpret the end boundary as the
        // full selected day rather than its opening instant.
        const normalizedTo = String(to ?? '').trim();
        if (to) queryFilter.createdAt.$lte = new Date(/^\d{4}-\d{2}-\d{2}$/.test(normalizedTo)
            ? `${normalizedTo}T23:59:59.999`
            : normalizedTo);
    }

    // 2. Search conditions — appended as queryFilter.$or
    if (search && String(search).trim()) {
        const s = String(search).trim();
        const escapedSearch = escapeRegex(s);
        const searchRegex = new RegExp(escapedSearch, 'i');

        const [matchingUsers, matchingProducts, matchingProviders] = await Promise.all([
            User.find({ $or: [{ name: searchRegex }, { email: searchRegex }] }).select('_id').lean(),
            Product.find({ $or: [{ name: searchRegex }, { description: searchRegex }, { category: searchRegex }] }).select('_id provider').lean(),
            Provider.find({ $or: [{ name: searchRegex }, { slug: searchRegex }] }).select('_id').lean(),
        ]);
        const providerIds = new Set(matchingProviders.map((provider) => String(provider._id)));
        const providerProducts = providerIds.size
            ? await Product.find({ provider: { $in: [...providerIds].map((id) => new mongoose.Types.ObjectId(id)) } }).select('_id').lean()
            : [];

        const orConditions = [
            { 'customerInput.values.playerId': searchRegex },
            { 'customerInput.values.player_id': searchRegex },
            { 'customerInput.values.uid': searchRegex },
            { 'customerInput.values.userId': searchRegex },
            { 'customerInput.values.username': searchRegex },
            { providerOrderId: searchRegex },
            { providerCode: searchRegex },
        ];
        if (matchingUsers.length) orConditions.push({ userId: { $in: matchingUsers.map((user) => user._id) } });
        if (matchingProducts.length) orConditions.push({ productId: { $in: matchingProducts.map((product) => product._id) } });
        if (providerProducts.length) orConditions.push({ productId: { $in: providerProducts.map((product) => product._id) } });

        // Safe ObjectId match
        if (s.length === 24 && /^[a-f\d]{24}$/i.test(s)) {
            orConditions.push({ _id: s });
        }

        // Preserve partial order-number search. A numeric query also includes
        // an indexed exact match before the string fallback.
        if (/^\d+$/.test(s)) {
            orConditions.push({ orderNumber: Number(s) });
        }
        orConditions.push({
            $expr: {
                $regexMatch: {
                    input: { $toString: '$orderNumber' },
                    regex: escapedSearch,
                },
            },
        });

        queryFilter.$or = orConditions;
    }

    // 3. CRITICAL: Pass the EXACT SAME queryFilter to BOTH countDocuments and find.
    const total = await Order.countDocuments(queryFilter);
    const orders = await Order.find(queryFilter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('productId', 'name basePrice executionType provider')
        .populate('userId', 'name email');

    return { orders, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

// ─── Get One ──────────────────────────────────────────────────────────────────

const getOrderById = async (id) => {
    const order = await Order.findById(id)
        .populate('productId', 'name basePrice minQty maxQty executionType provider')
        .populate('userId', 'name email walletBalance');
    if (!order) throw new NotFoundError('Order');
    return order;
};

// ─── Retry ────────────────────────────────────────────────────────────────────

/**
 * Re-submit a FAILED order to the provider.
 *
 * This sets the order back to PROCESSING and attempts a fresh fulfillment.
 * The wallet is NOT re-debited (money was already taken; we're retrying the
 * provider call only).
 *
 * @param {string} orderId
 * @param {string} adminId
 */
const retryOrder = async (orderId, adminId) => {
    await require('../../shared/security/transaction')(async session => {
        const order = await Order.findById(orderId).session(session);
        if (!order) throw new NotFoundError('Order');
        if (order.status !== ORDER_STATUS.FAILED) throw new BusinessRuleError('Only definitely failed orders can be retried.', 'INVALID_STATUS_FOR_RETRY');
        const rejected = require('../providers/statusMapper').requiresRefund(order.providerStatus);
        if ((order.dispatchStartedAt || order.providerOrderId) && !rejected) {
            throw new BusinessRuleError('Supplier outcome must be reconciled before retry.', 'PROVIDER_RECONCILIATION_REQUIRED');
        }
        if (order.refunded) {
            const amount=await require('../../shared/security/refundCurrency').reversal(order,session);
            if (!Number.isFinite(amount) || amount <= 0) {
                throw new BusinessRuleError('Legacy refund must be reconciled before retry.', 'REFUND_RECONCILIATION_REQUIRED');
            }
            await require('../wallet/wallet.service').debitWalletAtomic({ userId:order.userId,amount,reference:order._id,
                description:'Admin retry: reverse previous refund', session });
        }
        order.status=ORDER_STATUS.PROCESSING; order.refunded=false; order.refundedAt=null; order.refundedAmount=0;
        order.dispatchStartedAt=null; order.providerOrderId=null; order.retryCount=(order.retryCount||0)+1;
        await order.save({session});
        const actor=await User.findById(adminId).select('role').session(session);
        await require('../audit/audit.service').writeAuditLog({actorId:adminId,actorRole:actor?.role||ACTOR_ROLES.ADMIN,
            action:ADMIN_ACTIONS.ORDER_RETRIED,entityType:ENTITY_TYPES.ORDER,entityId:order._id,
            metadata:{retryCount:order.retryCount},session});
    });
    await require('../orders/orderFulfillment.service').executeOrder(orderId);
    return Order.findById(orderId);
};
// ─── Manual Refund ────────────────────────────────────────────────────────

/**
 * Admin-forced refund of an order.
 *
 * Supports full refund (CANCELED/FAILED) and partial refund (PARTIAL).
 *
 * For non-refunded orders:
 *   - If remains > 0: triggers partial refund via processOrderRefund
 *   - If remains === 0: triggers full refund via markOrderAsFailed
 *
 * @param {string} orderId
 * @param {string} adminId
 * @param {number} [remains=0] - undelivered units for partial refund
 */
const refundOrder = async (orderId, adminId, remains = 0) => {
    const order = await Order.findById(orderId);
    if (!order) throw new NotFoundError('Order');

    // Guard: already refunded
    if (order.refunded === true) {
        throw new BusinessRuleError('A refund has already been issued for this order.', 'ALREADY_REFUNDED');
    }

    // Guard: terminal non-refundable states
    if (order.status === ORDER_STATUS.FAILED || order.status === ORDER_STATUS.CANCELED) {
        if (order.refundedAt) {
            throw new BusinessRuleError('Order is already in a refunded state.', 'ALREADY_REFUNDED');
        }
    }

    const auditContext = {
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
    };

    const remainsCount = parseInt(remains, 10) || 0;
    let refunded;

    if (remainsCount > 0) {
        // Partial refund — set status to PARTIAL first
        if (order.status !== ORDER_STATUS.PARTIAL) {
            order.status = ORDER_STATUS.PARTIAL;
            await order.save();
        }
        refunded = await processOrderRefund(orderId, remainsCount, auditContext);
    } else {
        // Full refund — use existing markOrderAsFailed for FAILED status path
        refunded = await markOrderAsFailed(orderId, auditContext);
    }

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.ORDER_REFUNDED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: {
            userId: order.userId,
            totalPrice: order.totalPrice,
            remains: remainsCount,
            isPartial: remainsCount > 0,
        },
    });

    return refunded;
};

// ─── Sync Order Provider Status ───────────────────────────────────────────────

/**
 * Fetch the latest status for this order from the external provider API.
 * Maps provider status → internal ORDER_STATUS and updates the order.
 *
 * Provider status mapping:
 *   'Completed'  → ORDER_STATUS.COMPLETED
 *   'Cancelled'  → ORDER_STATUS.FAILED
 *   'Pending'    → ORDER_STATUS.PROCESSING (no change if already PROCESSING)
 */
const syncOrderProviderStatus = async (orderId, adminId) => {
    const order = await Order.findById(orderId).populate('product');
    if (!order) throw new NotFoundError('Order');

    if (!order.providerOrderId) {
        throw new BusinessRuleError(
            'This order has no provider order ID — it was not sent to any provider.',
            'NO_PROVIDER_ORDER'
        );
    }

    // Resolve the provider from the product's provider ref
    const providerId = order.product?.provider;
    if (!providerId) {
        throw new BusinessRuleError(
            'This order\'s product has no linked provider.',
            'NO_PROVIDER_LINKED'
        );
    }

    const provider = await Provider.findById(providerId);
    if (!provider) throw new NotFoundError('Provider');

    const adapter = getProviderAdapter(provider);

    let statusResult;
    try {
        statusResult = await adapter.checkOrder(order.providerOrderId);
    } catch (err) {
        throw new BusinessRuleError(
            `Failed to fetch status from provider: ${err.message}`,
            'PROVIDER_API_ERROR'
        );
    }

    const before = {
        providerStatus: order.providerStatus,
        status: order.status,
    };

    // Update provider-level fields
    order.providerStatus = statusResult.providerStatus || order.providerStatus;
    order.providerRawResponse = statusResult.rawResponse || order.providerRawResponse;
    order.lastCheckedAt = new Date();

    // Map provider status → internal order status
    const ps = (statusResult.providerStatus || '').toLowerCase();
    let statusChanged = false;
    let newStatus = null;

    if (ps === 'completed' && order.status !== ORDER_STATUS.COMPLETED) {
        order.status = ORDER_STATUS.COMPLETED;
        statusChanged = true;
        newStatus = 'COMPLETED';
    } else if ((ps === 'cancelled' || ps === 'canceled') && order.status !== ORDER_STATUS.CANCELED) {
        order.status = ORDER_STATUS.CANCELED;
        statusChanged = true;
        newStatus = 'CANCELED';
    } else if ((ps === 'partial' || ps === 'partially_completed') && order.status !== ORDER_STATUS.PARTIAL) {
        const remainsStr = statusResult.rawResponse?.remains
            || statusResult.rawResponse?.data?.remains
            || '0';
        order.remains = parseInt(remainsStr, 10) || 0;
        order.status = ORDER_STATUS.PARTIAL;
        statusChanged = true;
        newStatus = 'PARTIAL';
    }
    // 'Pending' → no status change (stays PROCESSING)

    await order.save();

    // ── Trigger refund if status changed to CANCELED or PARTIAL ──────────
    if (statusChanged && (newStatus === 'CANCELED' || newStatus === 'PARTIAL')) {
        const remains = newStatus === 'PARTIAL' ? (order.remains || 0) : 0;
        let refundIssued = false;
        let notificationOrder = null;
        try {
            notificationOrder = await processOrderRefund(order._id, remains, {
                actorId: adminId,
                actorRole: ACTOR_ROLES.ADMIN,
                notificationSource: 'admin_provider_sync',
                notificationReason: newStatus === 'PARTIAL' ? 'PARTIAL_DELIVERY' : 'PROVIDER_CANCELLED',
                providerRejected: newStatus === 'CANCELED',
            });
            refundIssued = true;
        } catch (refundErr) {
            // Don't break the sync — log the refund failure
            console.error(`[AdminOrders] Refund failed after sync for order ${orderId}:`, refundErr.message);
            notificationOrder = await Order.findById(order._id).catch(() => null);
        }

        if (newStatus === 'CANCELED') {
            notifyOrderFailed(notificationOrder || order, {
                source: 'admin_provider_sync',
                reason: 'PROVIDER_CANCELLED',
                notifyUser: !(refundIssued || notificationOrder?.refunded === true),
            });
        }
    }

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.ORDER_RETRIED,  // reuse — closest existing action
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: {
            action: 'sync_provider_status',
            before,
            after: { providerStatus: order.providerStatus, status: order.status },
            providerOrderId: order.providerOrderId,
            statusChanged,
            newStatus,
        },
    });

    if (statusChanged && newStatus === 'COMPLETED') {
        notifyOrderCompleted(order, { source: 'admin_provider_sync' });
    }

    return order;
};


// ─── Manual Complete ──────────────────────────────────────────────────────────

/**
 * Manually mark an order as COMPLETED.
 * Used by admin when fulfillment was done outside the automated engine.
 *
 * Guards:
 *   - Cannot complete an already COMPLETED order
 *   - Cannot complete a FAILED (refunded) order
 */
const completeOrder = async (orderId, adminId) => {
    const completed = await require('../../shared/security/transaction')(async session => {
        const order = await Order.findById(orderId).session(session);
        if (!order) throw new NotFoundError('Order');
        if (order.status === ORDER_STATUS.COMPLETED) throw new BusinessRuleError('Order already completed.', 'ALREADY_COMPLETED');
        if (order.refunded) {
            // Use the actual refund, never the full purchase amount after a partial refund.
            let refundedAmount = Number(order.refundedAmount || 0);
            if (!refundedAmount) {
                const rows = await require('../wallet/walletTransaction.model').WalletTransaction.find({
                    reference: order._id, userId:order.userId, type:'REFUND',
                    ...(order.refundedAt ? { createdAt:{ $gte:new Date(order.refundedAt.getTime()-1000) } } : {}),
                }).session(session);
                if (rows.length !== 1) throw new BusinessRuleError('Legacy refund requires reconciliation.', 'REFUND_RECONCILIATION_REQUIRED');
                refundedAmount = rows[0].amount;
            }
            if (!Number.isFinite(refundedAmount) || refundedAmount <= 0) {
                throw new BusinessRuleError('Refund amount requires reconciliation.', 'REFUND_RECONCILIATION_REQUIRED');
            }
            if(order.refundedAmount)refundedAmount=await require('../../shared/security/refundCurrency').reversal(order,session);
            await forcedDebitWallet({ userId: order.userId, amount:refundedAmount, reference:order._id,
                description:'Admin completion: reverse actual refund', session });
        }
        order.status=ORDER_STATUS.COMPLETED; order.refunded=false; order.refundedAt=null; order.refundedAmount=0;
        await order.save({ session });
        await require('../audit/audit.service').writeAuditLog({ actorId:adminId,actorRole:ACTOR_ROLES.ADMIN,
            action:ADMIN_ACTIONS.ORDER_COMPLETED, entityType:ENTITY_TYPES.ORDER, entityId:order._id,
            metadata:{ orderId:String(order._id), status:order.status },session });
        return order;
    });
    notifyOrderCompleted(completed, { source:'admin_manual' });
    return completed;
};
// ─── Unified Status Update ────────────────────────────────────────────────────

/**
 * Unified admin order status update.
 *
 * Dispatches to the correct action based on the target status:
 *   'completed' | 'approved'  → completeOrder
 *   'failed' | 'rejected' | 'refunded' | 'cancelled' | 'canceled' → refundOrder (+ sets rejectionReason)
 *   'processing' | 'retry' | 'pending' → retryOrder
 *
 * This is the SINGLE entry point the frontend should call via
 *   PATCH /admin/orders/:id/status   { status, rejectionReason? }
 *
 * @param {string} orderId
 * @param {string} status - target status string
 * @param {string} adminId
 * @param {Object} [opts]
 * @param {string} [opts.rejectionReason] - required when rejecting
 * @returns {Promise<Order>}
 */
const updateOrderStatus = async (orderId, status, adminId, { rejectionReason } = {}) => {
    const normalised = String(status || '').trim().toLowerCase();

    if (['completed', 'approved'].includes(normalised)) {
        return completeOrder(orderId, adminId);
    }

    if (['failed', 'rejected', 'denied', 'refunded', 'cancelled', 'canceled'].includes(normalised)) {
        // Persist the admin's rejection reason on the order BEFORE the refund
        // so the customer can see why.
        if (rejectionReason) {
            await Order.findByIdAndUpdate(orderId, {
                rejectionReason: String(rejectionReason).trim(),
            });
        }
        return refundOrder(orderId, adminId);
    }

    if (['processing', 'retry', 'pending'].includes(normalised)) {
        return retryOrder(orderId, adminId);
    }

    throw new BusinessRuleError(
        `Unknown target status '${status}'. Use: completed, rejected, processing.`,
        'INVALID_TARGET_STATUS'
    );
};

module.exports = { listOrders, getOrderById, retryOrder, refundOrder, syncOrderProviderStatus, completeOrder, updateOrderStatus };
