'use strict';

/**
 * Rate Limiting Middleware
 *
 * Provides two pre-configured limiters:
 *
 * 1. apiLimiter     — general protection for all /api routes
 *                      500 requests per 15-minute window per IP
 *
 * 2. authLimiter    — strict limiter for sensitive endpoints
 *                      (login, register, password reset, resend-verification)
 *                      10 requests per 15-minute window per IP
 *
 * Both return standard JSON responses that match the project's error format.
 */

const rateLimit = require('express-rate-limit');
const MongoRateStore = require('../security/mongoRateStore');

// ── General API Rate Limiter ──────────────────────────────────────────────────

const apiLimiter = rateLimit({
    store: new MongoRateStore('api'),
    windowMs: 15 * 60 * 1000,    // 15 minutes
    max: 500,                     // 500 requests per window per IP
    standardHeaders: true,        // Return rate limit info in RateLimit-* headers
    legacyHeaders: false,         // Disable X-RateLimit-* headers
    message: {
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests from this IP. Please try again after 15 minutes.',
    },
});

// ── Strict Auth Rate Limiter ──────────────────────────────────────────────────

const authLimiter = rateLimit({
    store: new MongoRateStore('auth'),
    windowMs: 15 * 60 * 1000,    // 15 minutes
    max: 10,                      // 10 requests per window per IP
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        code: 'AUTH_RATE_LIMIT_EXCEEDED',
        message: 'Too many authentication attempts. Please try again after 15 minutes.',
    },
});

// ── Wallet Mutation Rate Limiter ──────────────────────────────────────────────

const walletLimiter = rateLimit({
    store: new MongoRateStore('wallet'),
    windowMs: 15 * 60 * 1000,    // 15 minutes
    max: 20,                      // 20 wallet mutations per window per IP
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        code: 'WALLET_RATE_LIMIT_EXCEEDED',
        message: 'Too many wallet operations. Please try again after 15 minutes.',
    },
});

const loginIpLimiter = rateLimit({
    windowMs:15*60*1000, limit:100, store:new MongoRateStore('login-ip'),
    skipSuccessfulRequests:true, standardHeaders:true, legacyHeaders:false,
    message:{success:false,code:'AUTH_RATE_LIMIT_EXCEEDED',message:'Too many failed login attempts. Try again later.'},
});
const loginAccountLimiter = rateLimit({
    windowMs:15*60*1000, limit:10, store:new MongoRateStore('login-account'),
    keyGenerator:req=>require('crypto').createHash('sha256').update(String(req.body?.email||'').trim().toLowerCase()).digest('hex'),
    skipSuccessfulRequests:true, standardHeaders:true, legacyHeaders:false,
    message:{success:false,code:'AUTH_RATE_LIMIT_EXCEEDED',message:'Too many failed login attempts. Try again later.'},
});

const createAuthFlowLimiter = (scope, limit) => rateLimit({
    store: new MongoRateStore(scope),
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        code: 'AUTH_RATE_LIMIT_EXCEEDED',
        message: 'Too many authentication attempts. Please try again later.',
    },
});

const googleStartLimiter =
    createAuthFlowLimiter('oauth-start', 30);

const googleCallbackLimiter =
    createAuthFlowLimiter('oauth-callback', 30);

const oauthExchangeLimiter =
    createAuthFlowLimiter('oauth-exchange', 30);

const registrationLimiter =
    createAuthFlowLimiter('register', 10);

const resendVerificationLimiter =
    createAuthFlowLimiter('email-resend', 5);

const googleProfileLimiter =
    createAuthFlowLimiter('google-profile', 10);

module.exports = {
    apiLimiter,
    authLimiter,
    walletLimiter,
    loginIpLimiter,
    loginAccountLimiter,
    googleStartLimiter,
    googleCallbackLimiter,
    oauthExchangeLimiter,
    registrationLimiter,
    resendVerificationLimiter,
    googleProfileLimiter
};
