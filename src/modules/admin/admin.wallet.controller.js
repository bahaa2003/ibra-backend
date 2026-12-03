'use strict';

/**
 * admin.wallet.controller.js
 */

const svc = require('./admin.wallet.service');
const catchAsync = require('../../shared/utils/catchAsync');
const { sendSuccess, sendCreated, sendPaginated } = require('../../shared/utils/apiResponse');

const getActorContext = (req) => {
    const key = req.get('Idempotency-Key');
    if (['addFunds', 'deductFunds', 'setBalance', 'adjustDebt'].includes(req.walletOperation) && (!key || !/^[A-Za-z0-9_-]{16,128}$/.test(key))) {
        const { BusinessRuleError } = require('../../shared/errors/AppError');
        throw new BusinessRuleError('A stable Idempotency-Key header is required.', 'IDEMPOTENCY_KEY_REQUIRED');
    }
    return { ...(req.auditContext || { actorId: req.user?._id, actorRole: req.user?.role, ipAddress: req.ip, userAgent: req.get('User-Agent') }), idempotencyKey: key };
};

// GET /admin/wallets
const listWallets = catchAsync(async (req, res) => {
    const { page, limit } = req.query;
    const result = await svc.listWallets({
        page: parseInt(page ?? 1, 10),
        limit: parseInt(limit ?? 20, 10),
    });
    sendPaginated(res, result.wallets, result.pagination, 'Wallets retrieved');
});

// GET /admin/wallets/:userId
const getWallet = catchAsync(async (req, res) => {
    const wallet = await svc.getWallet(req.params.userId);
    sendSuccess(res, { wallet }, 'Wallet retrieved');
});

// GET /admin/wallets/:userId/transactions
const getTransactionHistory = catchAsync(async (req, res) => {
    const { page, limit } = req.query;
    const result = await svc.getTransactionHistory(req.params.userId, {
        page: parseInt(page ?? 1, 10),
        limit: parseInt(limit ?? 20, 10),
    });
    sendPaginated(res, result.transactions, result.pagination, 'Transactions retrieved');
});

// POST /admin/wallets/:userId/add
const addFunds = catchAsync(async (req, res) => {
    req.walletOperation = 'addFunds';
    const { amount, reason, description } = req.body;
    const result = await svc.addFunds(req.params.userId, amount, reason || description, getActorContext(req));
    sendCreated(res, { transaction: result.transaction }, 'Funds added to wallet');
});

// POST /admin/wallets/:userId/deduct
const deductFunds = catchAsync(async (req, res) => {
    req.walletOperation = 'deductFunds';
    const { amount, reason, description } = req.body;
    const result = await svc.deductFunds(req.params.userId, amount, reason || description, getActorContext(req));
    sendSuccess(res, { transaction: result.transaction }, 'Funds deducted from wallet');
});

// PUT /admin/wallets/:userId/set
const setBalance = catchAsync(async (req, res) => {
    req.walletOperation = 'setBalance';
    const { targetBalance, reason, description } = req.body;
    const result = await svc.setBalance(req.params.userId, targetBalance, reason || description, getActorContext(req));
    sendSuccess(res, { transaction: result.transaction, user: result.user }, 'Balance set successfully');
});

// POST /admin/users/adjust-debt
const adjustDebt = catchAsync(async (req, res) => {
    req.walletOperation = 'adjustDebt';
    const { percentage } = req.body;
    const result = await svc.adjustNegativeBalancesForInflation(percentage, getActorContext(req));
    sendSuccess(res, {
        usersAdjusted: result.usersAdjusted,
        totalAdjustment: result.totalAdjustment,
        totalUsersInDebt: result.totalUsersInDebt,
        errors: result.errors.length > 0 ? result.errors : undefined,
    }, `Debt adjustment (${percentage}%) applied to ${result.usersAdjusted} users`);
});

module.exports = { listWallets, getWallet, getTransactionHistory, addFunds, deductFunds, setBalance, adjustDebt };
