'use strict';

const mongoose = require('mongoose');
const transact = require('../../shared/security/transaction');
const { writeAuditLog } = require('../audit/audit.service');
const { DepositRequest, DEPOSIT_STATUS } = require('./deposit.model');
const { User } = require('../users/user.model');
const { creditWalletDirect } = require('../wallet/wallet.service');
const {
    safeCreateNotification,
    safeCreateAdminActorNotifications,
} = require('../notifications/notification.service');
const {
    notifyDepositApproved,
    notifyDepositRejected,
} = require('../notifications/notification.events');
// convertUsdToUserCurrency removed — deposits now credit requestedAmount directly
const {
    NotFoundError,
    BusinessRuleError,
    AuthorizationError,
} = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { DEPOSIT_ACTIONS, WALLET_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');

// =============================================================================
// CREATE
// =============================================================================

/**
 * Customer creates a new deposit request (multi-currency).
 *
 * Business rules:
 *   - User must exist and be ACTIVE (enforced upstream by requireActiveUser middleware).
 *   - A user may NOT have more than one PENDING deposit at a time.
 *   - requestedAmount must be > 0 (enforced by schema).
 *   - amountUsd is pre-calculated by the controller using the frozen exchangeRate.
 *   - No wallet credit at this stage; the request is PENDING until admin review.
 *
 * Audit: DEPOSIT_REQUESTED — fire-and-forget after save.
 *
 * @param {Object} params
 * @param {string|ObjectId} params.userId
 * @param {string}          params.paymentMethodId
 * @param {number}          params.requestedAmount
 * @param {string}          params.currency
 * @param {number}          params.exchangeRate
 * @param {number}          params.amountUsd
 * @param {string}          params.receiptImage
 * @param {string|null}     [params.notes]
 * @param {Object|null}     [params.auditContext]
 *
 * @returns {Promise<DepositRequest>}
 */
const createDepositRequest = async ({
    userId,
    paymentMethodId,
    requestedAmount,
    currency,
    exchangeRate,
    amountUsd,
    receiptImage,
    notes = null,
    auditContext = null,
}) => {
    // Confirm user exists (belt-and-suspenders — middleware already checks ACTIVE)
    const user = await User.findById(userId).select('_id role');
    if (!user) throw new NotFoundError('User');

    // ── Guard: prevent duplicate pending deposits ────────────────────────
    const existingPending = await DepositRequest.findOne({
        userId,
        status: DEPOSIT_STATUS.PENDING,
    });
    if (existingPending) {
        throw new BusinessRuleError(
            'You already have a pending deposit request. Please wait for it to be processed.',
            'DUPLICATE_PENDING_DEPOSIT'
        );
    }

    const deposit = await DepositRequest.create({
        userId,
        paymentMethodId,
        requestedAmount: Number(parseFloat(requestedAmount).toFixed(2)),
        currency,
        exchangeRate,
        amountUsd: Number(parseFloat(amountUsd).toFixed(2)),
        receiptImage,
        notes,
        status: DEPOSIT_STATUS.PENDING,
    }).catch(error=>{if(error.code===11000)throw new BusinessRuleError('A deposit is already pending review.','DUPLICATE_PENDING_DEPOSIT');throw error;});

    // Audit: fire-and-forget
    createAuditLog({
        actorId: auditContext?.actorId ?? userId,
        actorRole: auditContext?.actorRole ?? ACTOR_ROLES.CUSTOMER,
        action: DEPOSIT_ACTIONS.REQUESTED,
        entityType: ENTITY_TYPES.DEPOSIT,
        entityId: deposit._id,
        metadata: {
            userId: userId.toString(),
            paymentMethodId,
            requestedAmount: deposit.requestedAmount,
            currency,
            exchangeRate,
            amountUsd: deposit.amountUsd,
        },
        ipAddress: auditContext?.ipAddress ?? null,
        userAgent: auditContext?.userAgent ?? null,
    });

    void safeCreateNotification({
        userId,
        title: 'تم استلام طلب الشحن',
        message: `تم استلام طلب شحن الرصيد بمبلغ ${deposit.requestedAmount} ${deposit.currency} وجاري مراجعته من قبل الإدارة.`,
        type: 'deposit',
        priority: 'normal',
        route: '/wallet',
        entityType: 'topup',
        entityId: deposit._id,
        metadata: {
            eventKey: `user:${userId.toString()}:topup:${deposit._id.toString()}:requested`,
            eventType: 'topup_requested',
            depositId: deposit._id.toString(),
            requestedAmount: deposit.requestedAmount,
            currency: deposit.currency,
            amountUsd: deposit.amountUsd,
            status: deposit.status,
        },
    });

    void safeCreateAdminActorNotifications({
        roles: ['ADMIN', 'SUPERVISOR'],
        permissions: ['topups.review'],
        permissionMode: 'any',
        title: 'طلب شحن رصيد جديد',
        message: `هناك طلب شحن رصيد جديد بمبلغ ${deposit.requestedAmount} ${deposit.currency} في انتظار المراجعة.`,
        type: 'deposit',
        priority: 'high',
        route: `/admin/payments?topupId=${deposit._id.toString()}`,
        entityType: 'topup',
        entityId: deposit._id,
        metadata: {
            eventKey: `topup:${deposit._id.toString()}:requested`,
            eventType: 'topup_requested',
            depositId: deposit._id.toString(),
            userId: userId.toString(),
            requestedAmount: deposit.requestedAmount,
            currency: deposit.currency,
            amountUsd: deposit.amountUsd,
            status: deposit.status,
        },
    });

    return deposit;
};

// =============================================================================
// APPROVE
// =============================================================================

/**
 * Admin approves a deposit request and credits the user's wallet with amountUsd.
 *
 * All mutations use an atomic compare-and-swap on { _id, status: PENDING }:
 *   1. Load and validate the deposit.
 *   2. Atomic findOneAndUpdate — prevents double-approval even under
 *      concurrent requests (no-op if status changed).
 *   3. Atomically credit the user's wallet with the pre-calculated amountUsd.
 *
 * Concurrency safety:
 *   findOneAndUpdate with { _id, status: PENDING } acts as a compare-and-swap.
 *   The first concurrent approve wins; the second finds no matching document
 *   (status is no longer PENDING) and throws DEPOSIT_ALREADY_APPROVED.
 *
 * Audit: DEPOSIT_APPROVED + WALLET_CREDIT — both fire-and-forget AFTER commit.
 *
 * @param {string|ObjectId} depositId
 * @param {string|ObjectId} adminId
 * @param {Object|null}     [auditContext]
 *
 * @returns {Promise<DepositRequest>}
 */
const approveDeposit = async (depositId, adminId, adminOverrides = {}, auditContext = null) => {
    const approved = await transact(async (session) => {
    // Read within the transaction; conflicting pending edits force a retry.
    const existing = await DepositRequest.findById(depositId).session(session);
    if (!existing) throw new NotFoundError('DepositRequest');

    if (existing.status === DEPOSIT_STATUS.APPROVED) {
        throw new BusinessRuleError(
            'This deposit request has already been approved.',
            'DEPOSIT_ALREADY_APPROVED'
        );
    }
    if (existing.status === DEPOSIT_STATUS.REJECTED) {
        throw new BusinessRuleError(
            'A rejected deposit cannot be approved. Create a new request.',
            'DEPOSIT_ALREADY_REJECTED'
        );
    }

    // ── Resolve final amount & currency (admin overrides take priority) ────
    const finalAmount = Number(parseFloat(
        adminOverrides.amount ?? existing.requestedAmount
    ).toFixed(2));
    const finalCurrency = (
        adminOverrides.currency || existing.currency || 'USD'
    ).toUpperCase();

    if (!Number.isFinite(finalAmount) || finalAmount <= 0) {
        throw new BusinessRuleError('Deposit amount must be greater than zero.', 'INVALID_AMOUNT');
    }

    // ── Atomic compare-and-swap on { _id, status: PENDING } ──────────────
    const $setFields = {
        status: DEPOSIT_STATUS.APPROVED,
        reviewedBy: adminId,
        reviewedAt: new Date(),
    };

    // Persist admin overrides on the deposit document if provided
    if (adminOverrides.amount != null) {
        $setFields.requestedAmount = finalAmount;
    }
    if (adminOverrides.currency) {
        $setFields.currency = finalCurrency;
    }
    if (adminOverrides.adminNotes) {
        $setFields.adminNotes = String(adminOverrides.adminNotes).trim();
    }

    const updated = await DepositRequest.findOneAndUpdate(
        { _id: depositId, status: DEPOSIT_STATUS.PENDING },
        { $set: $setFields },
        { new: true, session }
    );

    if (!updated) {
        throw new BusinessRuleError(
            'This deposit request has already been approved.',
            'DEPOSIT_ALREADY_APPROVED'
        );
    }

    // ── Determine the wallet credit amount (smart cross-currency) ─────────
    // walletBalance is stored in the user's local currency.
    //
    // Case 1 (same currency): Deposit SAR, wallet SAR → credit exact amount.
    // Case 2 (cross-currency): Deposit EGP, wallet SAR → EGP → USD → SAR.
    const userDoc = await User.findById(updated.userId).select('currency').session(session);
    const walletCurrency = (userDoc?.currency ?? 'USD').toUpperCase();

    let walletCreditAmount;
    let conversionNote;

    if (finalCurrency === walletCurrency) {
        // Same currency — direct credit, no conversion loss
        walletCreditAmount = finalAmount;
        conversionNote = `${finalAmount} ${finalCurrency} (direct, no conversion)`;
    } else {
        // Cross-currency: finalCurrency → USD → walletCurrency
        const { getConversionRate } = require('../../services/currencyConverter.service');
        const fromRate = await getConversionRate(finalCurrency);   // e.g. EGP → 1 USD = 50 EGP  → rate=50
        const toRate   = await getConversionRate(walletCurrency);  // e.g. SAR → 1 USD = 3.75 SAR → rate=3.75

        const amountInUsd = Number((finalAmount / fromRate).toFixed(6));
        walletCreditAmount = Number((amountInUsd * toRate).toFixed(2));
        conversionNote = `${finalAmount} ${finalCurrency} → ${amountInUsd} USD → ${walletCreditAmount} ${walletCurrency}`;
    }

    // Credit the wallet
    await creditWalletDirect({
        userId: updated.userId,
        amount: walletCreditAmount,
        reference: updated._id,
        description: `Deposit #${updated._id.toString().slice(-6)} (${finalAmount} ${finalCurrency})`,
        session,
    });

    await writeAuditLog({ actorId: auditContext?.actorId || adminId, actorRole: auditContext?.actorRole || ACTOR_ROLES.ADMIN,
        action: DEPOSIT_ACTIONS.APPROVED, entityType: ENTITY_TYPES.DEPOSIT, entityId: updated._id,
        metadata: { walletCreditAmount, walletCurrency, finalAmount, finalCurrency, originalRequestedAmount:existing.requestedAmount }, session });
    return { updated, existing, finalAmount, finalCurrency, walletCurrency, walletCreditAmount, conversionNote };
    });
    const { updated, existing, finalAmount, finalCurrency, walletCurrency, walletCreditAmount, conversionNote } = approved;
    // ── Post-commit notifications and supplementary audit ──────────────────
    const actorId = auditContext?.actorId ?? adminId;
    const actorRole = auditContext?.actorRole ?? ACTOR_ROLES.ADMIN;
    const ipAddress = auditContext?.ipAddress ?? null;
    const userAgent = auditContext?.userAgent ?? null;

    createAuditLog({
        actorId, actorRole, ipAddress, userAgent,
        action: DEPOSIT_ACTIONS.APPROVED,
        entityType: ENTITY_TYPES.DEPOSIT,
        entityId: updated._id,
        metadata: {
            userId: updated.userId.toString(),
            finalAmount,
            finalCurrency,
            originalRequestedAmount: existing.requestedAmount,
            originalCurrency: existing.currency,
            adminOverrideApplied: !!(adminOverrides.amount || adminOverrides.currency),
            walletCurrency,
            walletCreditAmount,
            conversionNote,
            reviewedBy: adminId.toString(),
        },
    });

    createAuditLog({
        actorId, actorRole, ipAddress, userAgent,
        action: WALLET_ACTIONS.CREDIT,
        entityType: ENTITY_TYPES.WALLET,
        entityId: updated.userId,
        metadata: {
            depositId: updated._id.toString(),
            walletCurrency,
            walletCreditAmount,
            reason: 'DEPOSIT_APPROVED',
        },
    });

    // ── Populate refs before returning to the frontend ────────────────────
    // Without this, the Zustand store overwrites the populated userId object
    // with a raw string ID, breaking the admin table's user column.
    const populated = await DepositRequest.findById(updated._id)
        .populate('userId', 'name email avatar currency walletBalance')
        .populate('reviewedBy', 'name email');

    notifyDepositApproved(populated || updated, {
        walletCreditAmount,
        walletCurrency,
    });

    return populated;
};

// =============================================================================
// REJECT
// =============================================================================

/**
 * Admin rejects a deposit request.
 *
 * Only PENDING requests can be rejected.
 * No financial operation is performed — wallet is untouched.
 *
 * Audit: DEPOSIT_REJECTED — fire-and-forget after save.
 *
 * @param {string|ObjectId} depositId
 * @param {string|ObjectId} adminId
 * @param {string|null}     [adminNotes]      - optional reason for rejection
 * @param {Object|null}     [auditContext]
 *
 * @returns {Promise<DepositRequest>}
 */
const rejectDeposit = async (depositId, adminId, adminNotes = null, auditContext = null) => {
    const deposit = await DepositRequest.findById(depositId);
    if (!deposit) throw new NotFoundError('DepositRequest');

    if (deposit.status === DEPOSIT_STATUS.REJECTED) {
        throw new BusinessRuleError(
            'This deposit request has already been rejected.',
            'DEPOSIT_ALREADY_REJECTED'
        );
    }
    if (deposit.status === DEPOSIT_STATUS.APPROVED) {
        throw new BusinessRuleError(
            'An approved deposit cannot be rejected. It has already been credited.',
            'DEPOSIT_ALREADY_APPROVED'
        );
    }

    deposit.status = DEPOSIT_STATUS.REJECTED;
    deposit.reviewedBy = adminId;
    deposit.reviewedAt = new Date();
    if (adminNotes) deposit.adminNotes = adminNotes;
    const rejected = await DepositRequest.findOneAndUpdate({ _id: deposit._id, status: DEPOSIT_STATUS.PENDING },
        { $set: { status: DEPOSIT_STATUS.REJECTED, reviewedBy: adminId, reviewedAt: deposit.reviewedAt, adminNotes: deposit.adminNotes } }, { new:true });
    if (!rejected) throw new BusinessRuleError('Deposit already reviewed.', 'DEPOSIT_ALREADY_APPROVED');

    // Audit: fire-and-forget after save
    createAuditLog({
        actorId: auditContext?.actorId ?? adminId,
        actorRole: auditContext?.actorRole ?? ACTOR_ROLES.ADMIN,
        action: DEPOSIT_ACTIONS.REJECTED,
        entityType: ENTITY_TYPES.DEPOSIT,
        entityId: deposit._id,
        metadata: {
            userId: deposit.userId.toString(),
            requestedAmount: deposit.requestedAmount,
            currency: deposit.currency,
            amountUsd: deposit.amountUsd,
            adminNotes: adminNotes || null,
            reviewedBy: adminId.toString(),
        },
        ipAddress: auditContext?.ipAddress ?? null,
        userAgent: auditContext?.userAgent ?? null,
    });

    notifyDepositRejected(deposit);

    return deposit;
};

// =============================================================================
// QUERIES
// =============================================================================

/**
 * Admin: list deposit requests with optional status filter, paginated.
 * Sorted newest-first so the most recent requests appear on Page 1.
 */
const listDeposits = async ({ page = 1, limit = 20, status, search } = {}) => {
    const filter = {};
    // Enforce uppercase to match DEPOSIT_STATUS enum (PENDING, APPROVED, REJECTED)
    if (status) filter.status = String(status).toUpperCase();

    // Search by user name or email
    if (search && String(search).trim()) {
        const regex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const matchingUsers = await User.find({
            $or: [{ name: regex }, { email: regex }],
        }).select('_id').lean();
        filter.userId = { $in: matchingUsers.map((u) => u._id) };
    }

    const skip = (page - 1) * limit;

    const [deposits, total, summaryStats] = await Promise.all([
        DepositRequest.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('userId', 'name email walletBalance currency')
            .populate('reviewedBy', 'name email'),
        DepositRequest.countDocuments(filter),
        // Base stats — always unfiltered so dashboard cards remain stable
        DepositRequest.aggregate([
            {
                $group: {
                    _id: null,
                    total: { $sum: 1 },
                    pending: { $sum: { $cond: [{ $eq: ['$status', DEPOSIT_STATUS.PENDING] }, 1, 0] } },
                    approved: { $sum: { $cond: [{ $eq: ['$status', DEPOSIT_STATUS.APPROVED] }, 1, 0] } },
                },
            },
        ]).then((r) => r[0] || { total: 0, pending: 0, approved: 0 }),
    ]);

    return {
        deposits,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        summary: {
            totalDeposits: summaryStats.total,
            pendingCount: summaryStats.pending,
            approvedCount: summaryStats.approved,
        },
    };
};

/**
 * Customer: list their own deposit requests, paginated.
 * Sorted newest-first.
 */
const listMyDeposits = async (userId, { page = 1, limit = 20, status } = {}) => {
    const filter = { userId };
    if (status) filter.status = status;

    const skip = (page - 1) * limit;

    const [deposits, total] = await Promise.all([
        DepositRequest.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit),
        DepositRequest.countDocuments(filter),
    ]);

    return {
        deposits,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
};

/**
 * Get a single deposit request by ID.
 * Customers may only see their own; admins may see any.
 *
 * @param {string|ObjectId}      depositId
 * @param {string|ObjectId|null} [requestingUserId] - if set, enforces ownership
 */
const getDepositById = async (depositId, requestingUserId = null) => {
    const deposit = await DepositRequest.findById(depositId)
        .populate('userId', 'name email')
        .populate('reviewedBy', 'name email');

    if (!deposit) throw new NotFoundError('DepositRequest');

    if (requestingUserId && deposit.userId._id.toString() !== requestingUserId.toString()) {
        throw new AuthorizationError('You do not have permission to view this deposit request.');
    }

    return deposit;
};

// =============================================================================
// UPDATE PENDING DEPOSIT
// =============================================================================

/**
 * Update a PENDING deposit request (admin editing fields).
 *
 * Guard: strictly rejects updates if the deposit is NOT in PENDING status.
 *
 * @param {string}          depositId
 * @param {Object}          data
 * @param {number}          [data.requestedAmount]
 * @param {string|ObjectId} adminId
 *
 * @returns {Promise<DepositRequest>}
 */
const updatePendingDeposit = async (depositId, data, adminId) => {
    const deposit = await DepositRequest.findById(depositId);
    if (!deposit) throw new NotFoundError('Deposit request');

    if (deposit.status !== DEPOSIT_STATUS.PENDING) {
        throw new BusinessRuleError(
            `Cannot update a ${deposit.status.toLowerCase()} deposit. Only PENDING deposits can be edited.`,
            'DEPOSIT_NOT_PENDING'
        );
    }

    const before = {
        requestedAmount: deposit.requestedAmount,
    };

    if (data.requestedAmount !== undefined) {
        deposit.requestedAmount = Number(parseFloat(data.requestedAmount).toFixed(2));
        // Recalculate amountUsd with stored exchangeRate
        deposit.amountUsd = Number((deposit.requestedAmount / deposit.exchangeRate).toFixed(2));
    }

    const edited = await DepositRequest.findOneAndUpdate({ _id: deposit._id, status: DEPOSIT_STATUS.PENDING,
        updatedAt: deposit.updatedAt }, { $set: { requestedAmount: deposit.requestedAmount, amountUsd: deposit.amountUsd } },
        { new: true, runValidators: true });
    if (!edited) throw new BusinessRuleError('Deposit changed during edit.', 'DEPOSIT_NOT_PENDING');

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: DEPOSIT_ACTIONS.UPDATED,
        entityType: ENTITY_TYPES.DEPOSIT,
        entityId: deposit._id,
        metadata: {
            before,
            after: {
                requestedAmount: deposit.requestedAmount,
                amountUsd: deposit.amountUsd,
            },
        },
    });

    return deposit;
};

module.exports = {
    createDepositRequest,
    approveDeposit,
    rejectDeposit,
    listDeposits,
    listMyDeposits,
    getDepositById,
    updatePendingDeposit,
};
