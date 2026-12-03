'use strict';

/**
 * admin.wallet.service.js
 *
 * Admin manual wallet adjustments.
 *
 * Uses sequential await operations — compatible with standalone MongoDB
 * instances (no replica set required).
 */

const { User, ROLES } = require('../users/user.model');
const { WalletTransaction, TRANSACTION_TYPES } = require('../wallet/walletTransaction.model');
const { NotFoundError, BusinessRuleError, AuthorizationError } = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { ADMIN_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');
const { notifyManualWalletAdjustment } = require('../notifications/notification.events');

const MAX_ADJUSTMENT = 100_000;  // guard against fat-finger typos

/**
 * Safe rounding via integer math — kills IEEE-754 dust like 5.684e-14.
 * Number.toFixed(2) still leaks because it returns a string that Number()
 * re-parses, preserving intermediate float imprecision.
 */
const safeRound = (value, decimals = 2) => {
    const factor = Math.pow(10, decimals);
    return Math.round(value * factor) / factor;
};

function normalizeActorRole(role) {
    const normalized = String(role || ACTOR_ROLES.ADMIN).toUpperCase();
    return ACTOR_ROLES[normalized] || normalized;
}

function normalizeActorContext(actorContext) {
    const isContextObject = actorContext && typeof actorContext === 'object' && (
        Object.prototype.hasOwnProperty.call(actorContext, 'actorId') ||
        Object.prototype.hasOwnProperty.call(actorContext, 'actorRole') ||
        Object.prototype.hasOwnProperty.call(actorContext, 'role') ||
        Object.prototype.hasOwnProperty.call(actorContext, 'ipAddress') ||
        Object.prototype.hasOwnProperty.call(actorContext, 'userAgent')
    );

    if (!isContextObject) {
        return {
            actorId: actorContext || null,
            actorRole: ACTOR_ROLES.ADMIN,
            ipAddress: null,
            userAgent: null,
        };
    }

    return {
        actorId: actorContext.actorId || actorContext._id || actorContext.id || actorContext.userId || null,
        actorRole: normalizeActorRole(actorContext.actorRole || actorContext.role),
        ipAddress: actorContext.ipAddress || null,
        userAgent: actorContext.userAgent || null,
    };
}

function isSameId(left, right) {
    return String(left || '') === String(right || '');
}

function isSupervisorActor(actor) {
    return actor.actorRole === ACTOR_ROLES.SUPERVISOR || actor.actorRole === ROLES.SUPERVISOR;
}

function assertSupervisorWalletAccess({ actor, targetUser, operation }) {
    if (!isSupervisorActor(actor)) return;

    if (operation !== 'ADD') {
        throw new AuthorizationError('Supervisors can only add balance to customer wallets.');
    }

    if (isSameId(actor.actorId, targetUser?._id)) {
        throw new AuthorizationError('Supervisors cannot adjust their own wallet balance.');
    }

    if (targetUser?.role !== ROLES.CUSTOMER) {
        throw new AuthorizationError('Supervisors can only add balance to customer wallets.');
    }
}

function assertAdminOnlyWalletOperation(actor, operationLabel) {
    if (isSupervisorActor(actor)) {
        throw new AuthorizationError(`${operationLabel} is restricted to admins.`);
    }
}

// ─── List wallets (summary of all users) ─────────────────────────────────────

const listWallets = async ({ page = 1, limit = 20 } = {}) => {
    limit = Math.min(limit, 100);
    const skip = (page - 1) * limit;

    const [users, total] = await Promise.all([
        User.find({ deletedAt: null })
            .select('name email walletBalance creditLimit creditUsed currency role status')
            .sort({ walletBalance: -1 })
            .skip(skip)
            .limit(limit),
        User.countDocuments({ deletedAt: null }),
    ]);

    return { wallets: users, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

// ─── Get one user's wallet ─────────────────────────────────────────────────────

const getWallet = async (userId) => {
    const user = await User.findById(userId)
        .select('name email walletBalance creditLimit creditUsed currency status');
    if (!user) throw new NotFoundError('User');

    // Fetch recent transactions WITH populated references so the frontend
    // store is never overwritten with unpopulated/missing transaction data.
    const recentTransactions = await WalletTransaction.find({ userId })
        .sort({ createdAt: -1 })
        .limit(20)
        .populate('reference', 'orderNumber customerInput status totalPrice');

    return { user, recentTransactions };
};

// ─── Transaction history ───────────────────────────────────────────────────────

const getTransactionHistory = async (userId, { page = 1, limit = 20 } = {}) => {
    const user = await User.findById(userId).select('_id');
    if (!user) throw new NotFoundError('User');

    limit = Math.min(limit, 100);
    const skip = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
        WalletTransaction.find({ userId })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('reference', 'orderNumber customerInput status totalPrice'),
        WalletTransaction.countDocuments({ userId }),
    ]);

    return { transactions, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

// ─── Manual Add ───────────────────────────────────────────────────────────────

/**
 * Admin: add funds to a user's wallet balance.
 *
 * IMPORTANT: The `amount` parameter is always in the USER'S LOCAL CURRENCY
 * (the same currency as their walletBalance). No USD conversion is applied.
 * The admin dashboard displays balances in local currency, so the input
 * is naturally in the same denomination.
 *
 * No MongoDB transactions — uses atomic findOneAndUpdate + sequential create.
 */
const WalletAdjustment = require('../wallet/walletAdjustment.model');
const transact = require('../../shared/security/transaction');
const { writeAuditLog } = require('../audit/audit.service');
const crypto = require('crypto');
const adjustWallet = async (operation, userId, rawAmount, reason, actorContext) => {
    const actor = normalizeActorContext(actorContext);
    const amount = safeRound(Number(rawAmount));
    if (!Number.isFinite(amount) || (operation !== 'SET' && amount <= 0) ||
        Math.abs(amount) > MAX_ADJUSTMENT * (operation === 'SET' ? 10 : 1)) {
        throw new BusinessRuleError('Invalid adjustment amount.', 'INVALID_ADJUSTMENT_AMOUNT');
    }
    const key = actorContext?.idempotencyKey || crypto.randomUUID();
    const actorId = String(actor.actorId || 'internal');
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([operation, String(userId), amount, reason || ''])).digest('hex');
    const replay = async (session) => {
        const record = await WalletAdjustment.findOne({ actorId, key }).session(session || null);
        if (!record) return null;
        if (record.fingerprint !== fingerprint) throw new BusinessRuleError('Idempotency key payload mismatch.', 'IDEMPOTENCY_CONFLICT');
        return { transaction: await WalletTransaction.findById(record.transactionId).session(session || null), replayed: true };
    };
    let result;
    try {
        result = await transact(async (session) => {
            const previous = await replay(session);
            if (previous) return previous;
            const user = await User.findById(userId).session(session);
            if (!user || user.deletedAt) throw new NotFoundError('User');
            if (operation === 'ADD') assertSupervisorWalletAccess({ actor, targetUser: user, operation });
            else assertAdminOnlyWalletOperation(actor, 'Wallet adjustment');
            const balanceBefore = safeRound(user.walletBalance || 0);
            const balanceAfter = operation === 'SET' ? amount : safeRound(balanceBefore + (operation === 'ADD' ? amount : -amount));
            // IBRA stores debt in walletBalance. creditUsed is diagnostic, not a second debit.
            if (operation === 'DEDUCT' && balanceAfter < -Number(user.creditLimit || 0)) {
                throw new BusinessRuleError('Insufficient balance and credit.', 'INSUFFICIENT_BALANCE');
            }
            const creditUsedAfter = safeRound(Math.min(Math.max(0, -balanceAfter), Number(user.creditLimit || 0)));
            const delta = safeRound(balanceAfter - balanceBefore);
            user.walletBalance = balanceAfter;
            user.creditUsed = creditUsedAfter;
            await user.save({ session });
            const [transaction] = await WalletTransaction.create([{
                executionCurrency:user.currency, userId, type: delta >= 0 ? TRANSACTION_TYPES.CREDIT : TRANSACTION_TYPES.DEBIT,
                amount: Math.abs(delta), balanceBefore, balanceAfter, reference: null,
                status: 'COMPLETED', description: reason || ('Admin wallet ' + operation),
            }], { session });
            await WalletAdjustment.create([{ actorId, key, fingerprint, transactionId: transaction._id }], { session });
            await writeAuditLog({ actorId: actor.actorId, actorRole: actor.actorRole,
                action: ADMIN_ACTIONS.WALLET_ADJUSTED, entityType: ENTITY_TYPES.WALLET, entityId: userId,
                metadata: { type: operation, amount, balanceBefore, balanceAfter, creditUsedAfter, transactionId: transaction._id },
                ipAddress: actor.ipAddress, userAgent: actor.userAgent, session,
            });
            return { transaction, user: { walletBalance: balanceAfter, creditUsed: creditUsedAfter }, currency: user.currency };
        });
    } catch (error) {
        if (error.code === 11000) { const previous = await replay(); if (previous) return previous; }
        throw error;
    }
    if (!result.replayed) notifyManualWalletAdjustment({ userId, operation, amount,
        currency: result.currency, transactionId: result.transaction._id,
        balanceBefore: result.transaction.balanceBefore, balanceAfter: result.transaction.balanceAfter, actorRole: actor.actorRole });
    return result;
};
const addFunds = (userId, amount, reason, actor) => adjustWallet('ADD', userId, amount, reason, actor);
const deductFunds = (userId, amount, reason, actor) => adjustWallet('DEDUCT', userId, amount, reason, actor);
const setBalance = (userId, amount, reason, actor) => adjustWallet('SET', userId, amount, reason, actor);

// ─── Bulk Debt Adjustment (Currency Devaluation) ─────────────────────────────

/**
 * Adjust all negative wallet balances by a percentage increase to account
 * for currency devaluation (debt pegging).
 *
 * For each user with walletBalance < 0:
 *   adjustment = |walletBalance| × (percentageIncrease / 100)
 *   newBalance = walletBalance - adjustment  (more negative)
 *
 * A DEBT_ADJUSTMENT transaction is created for each affected user
 * with a clear description so the user understands the deduction.
 *
 * @param {number} percentageIncrease - e.g. 5 for a 5% devaluation
 * @param {string|ObjectId} adminId       - the admin who triggered this action
 * @param {string}          [currencyCode] - ISO 4217 code to filter users by (e.g. 'EGP')
 * @returns {{ usersAdjusted, totalAdjustment, totalUsersInDebt, errors }}
 */
const adjustDebtBatch = async (direction,percentage,actorContext,currencyCode=null,existingSession=null) => {
    const actor=normalizeActorContext(actorContext);
    if (actor.actorRole!==ACTOR_ROLES.ADMIN || !actor.actorId) throw new AuthorizationError('Administrator context required.');
    if (!Number.isFinite(percentage) || percentage<=0 || percentage>100) throw new BusinessRuleError('Percentage must be between 0.01 and 100.','INVALID_PERCENTAGE');
    const key=actorContext?.idempotencyKey || crypto.randomUUID();
    const actorId=String(actor.actorId),fingerprint=crypto.createHash('sha256').update(JSON.stringify([direction,percentage,currencyCode])).digest('hex');
    const execute=async session=>{
        const previous=await WalletAdjustment.findOne({actorId,key}).session(session);
        if(previous){if(previous.fingerprint!==fingerprint)throw new BusinessRuleError('Idempotency key payload mismatch.','IDEMPOTENCY_CONFLICT');return previous.result;}
        const query={walletBalance:{$lt:0},deletedAt:null};if(currencyCode)query.currency=currencyCode.toUpperCase();
        const users=await User.find(query).session(session);
        let usersAdjusted=0,totalAdjustment=0;
        for(const user of users){
            const balanceBefore=safeRound(user.walletBalance),amount=safeRound(Math.abs(balanceBefore)*percentage/100);
            if(amount<0.01)continue;
            const balanceAfter=safeRound(balanceBefore+(direction==='INFLATION'?-amount:amount));
            user.walletBalance=balanceAfter;user.creditUsed=safeRound(Math.min(Math.max(0,-balanceAfter),Number(user.creditLimit||0)));
            await user.save({session});
            const [transaction]=await WalletTransaction.create([{executionCurrency:user.currency,userId:user._id,type:TRANSACTION_TYPES.DEBT_ADJUSTMENT,amount,
                balanceBefore,balanceAfter,reference:null,status:'COMPLETED',description:'Debt '+direction+' adjustment ('+percentage+'%)'}],{session});
            await writeAuditLog({actorId:actor.actorId,actorRole:actor.actorRole,action:ADMIN_ACTIONS.DEBT_ADJUSTED,
                entityType:ENTITY_TYPES.WALLET,entityId:user._id,metadata:{direction,percentage,amount,balanceBefore,balanceAfter,transactionId:transaction._id},session});
            usersAdjusted++;totalAdjustment=safeRound(totalAdjustment+amount);
        }
        const result={usersAdjusted,totalAdjustment,totalUsersInDebt:users.length,errors:[]};
        await WalletAdjustment.create([{actorId,key,fingerprint,result}],{session});return result;
    };
    if(existingSession)return execute(existingSession);
    try{return await transact(execute);}catch(error){
        if(error.code===11000){const previous=await WalletAdjustment.findOne({actorId,key});if(previous?.fingerprint===fingerprint)return previous.result;}
        throw error;
    }
};
const adjustNegativeBalancesForInflation=(percentage,actor,currency,session)=>adjustDebtBatch('INFLATION',percentage,actor,currency,session);
const adjustNegativeBalancesForDeflation=(percentage,actor,currency,session)=>adjustDebtBatch('DEFLATION',percentage,actor,currency,session);

module.exports = {
    listWallets,
    getWallet,
    getTransactionHistory,
    addFunds,
    deductFunds,
    setBalance,
    adjustNegativeBalancesForInflation,
    adjustNegativeBalancesForDeflation,
};
