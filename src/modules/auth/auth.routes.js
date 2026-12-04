'use strict';

/**
 * auth.routes.js
 *
 * Public authentication routes:
 *   POST  /api/auth/register
 *   POST  /api/auth/login
 *   GET   /api/auth/verify-email?token=…
 *   POST  /api/auth/resend-verification
 *   GET   /api/auth/google                  → Passport redirect to Google
 *   GET   /api/auth/google/callback         → Passport OAuth callback
 */

const { Router } = require('express');
const oauth = require('../../shared/security/oauthHandoff');
const passport = require('../../config/google.strategy');
const authController = require('./auth.controller');
const {
    registerValidation,
    loginValidation,
    enable2FAValidation,
    disable2FAValidation,
    verify2FAValidation,
    completeGoogleProfileValidation,
} = require('./auth.validation');
const validate = require('../../shared/middlewares/validate');
const authenticate = require('../../shared/middlewares/authenticate');
const { body } = require('express-validator');
const config = require('../../config/config');
const {
    authLimiter,
    googleStartLimiter,
    googleCallbackLimiter,
    oauthExchangeLimiter,
    registrationLimiter,
    resendVerificationLimiter,
    googleProfileLimiter
} = require('../../shared/middlewares/rateLimiter');

const router = Router();
router.use('/mfa', require('./mfa.routes'));

// ── Guard middleware: return 503 when Google credentials are not configured ───
const requireGoogleConfig = (req, res, next) => {
    if (!config.google.clientId || !config.google.clientSecret) {
        return res.status(503).json({
            success: false,
            message: 'Google OAuth is not configured on this server. ' +
                'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in your .env.',
        });
    }
    next();
};

// ─── Email / Password ─────────────────────────────────────────────────────────

/**
 * @route  POST /api/auth/register
 * @desc   Create a new customer account + send verification email
 * @access Public
 */
router.post('/register', registrationLimiter, registerValidation, validate, authController.register);

/**
 * @route  POST /api/auth/login
 * @desc   Authenticate user and get JWT
 * @access Public
 */
router.post('/logout', authenticate, require('../../shared/utils/catchAsync')(async (req, res) => {
    const { User } = require('../users/user.model');
    await User.updateOne({ _id: req.user._id }, { $set: { sessionVersion: require('crypto').randomUUID() } });
    res.json({ success: true, message: 'Logged out' });
}));
router.post('/login', require('../../shared/middlewares/rateLimiter').loginIpLimiter, require('../../shared/middlewares/rateLimiter').loginAccountLimiter, loginValidation, validate, authController.login);
router.post('/2fa/generate', authLimiter, authenticate, authController.generate2FASecret);
router.post('/2fa/enable', authLimiter, authenticate, enable2FAValidation, validate, authController.enable2FA);
router.post('/2fa/disable', authLimiter, authenticate, disable2FAValidation, validate, authController.disable2FA);
router.post('/verify-2fa', authLimiter, verify2FAValidation, validate, authController.verify2FA);
router.post(
    '/google/complete-profile',
    googleProfileLimiter,
    completeGoogleProfileValidation,
    validate,
    authController.completeGoogleProfile
);

// ─── Email Verification ───────────────────────────────────────────────────────

/**
 * @route  GET /api/auth/verify-email?token=RAW_TOKEN
 * @desc   Verify email address via link in email
 * @access Public (token-gated)
 */
router.get('/verify-email', authController.verifyEmail);

/**
 * @route  POST /api/auth/resend-verification
 * @desc   Re-send verification email
 * @access Public
 * @note   Apply express-rate-limit in production (e.g. 3 requests / hour)
 */
router.post(
    '/resend-verification',
    resendVerificationLimiter,
    [
        body('email')
            .isEmail().withMessage('A valid email address is required.')
            .normalizeEmail(),
    ],
    validate,
    authController.resendVerification
);

// ─── Google OAuth ─────────────────────────────────────────────────────────────

/**
 * @route  GET /api/auth/google
 * @desc   Redirect user to Google consent screen
 * @access Public
 */
router.get(
    '/google',
    requireGoogleConfig,
    googleStartLimiter, oauth.start,
    (req, res, next) => passport.authenticate('google', { scope: ['profile', 'email'], session: false, state: req.oauthState })(req, res, next)
);

/**
 * @route  GET /api/auth/google/callback
 * @desc   Google calls this after authentication
 * @access Public (OAuth callback)
 */
router.get(
    '/google/callback',
    requireGoogleConfig, googleCallbackLimiter, oauth.callback,
    passport.authenticate('google', {
        session: false,
        failureRedirect: '/api/auth/google/failure',
    }),
    authController.googleCallback
);

/**
 * @route  GET /api/auth/google/failure
 * @desc   Generic fallback when Google OAuth fails
 * @access Public
 */
router.post('/oauth/exchange', oauthExchangeLimiter, require('../../shared/utils/catchAsync')(async (req, res) => {
    const id = await oauth.exchange(req.body.code, req.body.verifier);
    const { User } = require('../users/user.model');
    const user = await User.findById(id).select('+sessionVersion');
    if (!user || user.deletedAt || !user.verified) throw new (require('../../shared/errors/AppError').AuthenticationError)('Account unavailable.');
    const result = await require('./auth.service').loginWithGoogle(user);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: result });
}));
router.get('/google/failure', (req, res) => {
    res.status(401).json({
        success: false,
        message: 'Google authentication failed. Please try again.',
    });
});

module.exports = router;
