'use strict';

const tokens = require('../security/tokens');
const { AppError } = require('../errors/AppError');
const config = require('../../config/config');
const { AuthenticationError } = require('../errors/AppError');
const catchAsync = require('../utils/catchAsync');
const { User, USER_STATUS } = require('../../modules/users/user.model');
const { ACTOR_ROLES } = require('../../modules/audit/audit.constants');

/**
 * Verifies the JWT in the Authorization header.
 * Attaches the full user document to req.user.
 *
 * Status enforcement:
 *   Only ACTIVE users pass this middleware.
 *   PENDING and REJECTED users receive 401 Unauthorized.
 *   (Business routes additionally use requireActiveUser for defence-in-depth.)
 */
const authenticate = catchAsync(async (req, res, next) => {
    // 1. Extract token
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        token = req.headers.authorization.split(' ')[1];
    }

    if (!token) {
        throw new AuthenticationError('No token provided. Please log in.');
    }

    // 2. Verify signature
    const decoded = tokens.verify(token);

    if (decoded.purpose !== 'access') {
        throw new AuthenticationError(
            decoded.purpose === '2fa-pending'
                ? 'Two-factor verification is required before accessing this resource.'
                : 'This token cannot access authenticated resources.'
        );
    }

    // 3. Confirm user still exists
    const currentUser = await User.findById(decoded.id).select('+sessionVersion');
    if (!currentUser || currentUser.deletedAt) {
        throw new AuthenticationError('The user belonging to this token no longer exists.');
    }

    if ((currentUser.sessionVersion || '0') !== decoded.sessionVersion) {
        throw new AppError('Session revoked. Please log in again.', 401, 'SESSION_REVOKED');
    }

    // 4. Status gate — only ACTIVE users can use authenticated routes
    if (currentUser.status !== USER_STATUS.ACTIVE) {
        // Use a generic message; do not expose the exact status to token holders
        throw new AuthenticationError(
            'Your account is not active. Contact an administrator.'
        );
    }

    if (tokens.requiresMfa(currentUser) && (!decoded.mfa || (tokens.privileged(currentUser) && !currentUser.totpEnabled))) {
        throw new AppError('Authenticator enrollment or verification required.', 403, 'MFA_REQUIRED');
    }
    req.auth = decoded;
    req.user = currentUser;
    require('../security/stepUp').guard(req);
    // 5. Attach to request
    req.user = currentUser;

    /**
     * Audit context — available to any controller or service that receives `req`.
     * Services accept this as an optional parameter so they remain testable
     * without an HTTP request object.
     *
     * actorRole maps the Mongoose role string to the ACTOR_ROLES enum so we
     * have a single source of truth in audit.constants.js.
     */
    req.auditContext = {
        actorId: currentUser._id,
        actorRole: ACTOR_ROLES[currentUser.role] ?? currentUser.role,
        ipAddress: req.ip || null,
        userAgent: req.headers['user-agent'] || null,
    };

    const context = require('../security/requestContext').storage.getStore();
    if (context) Object.assign(context,req.auditContext);
    next();
});

module.exports = authenticate;
