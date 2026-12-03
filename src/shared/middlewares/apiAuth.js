'use strict';

const { User } = require('../../modules/users/user.model');

const sendApiAuthError = (res, statusCode, errorCode, message) => (
    res.status(statusCode).json({
        success: false,
        error_code: errorCode,
        message,
    })
);

const apiAuth = async (req, res, next) => {
    try {
        const rawToken = req.headers['api-token'];
        const apiToken = Array.isArray(rawToken) ? rawToken[0] : rawToken;
        const token = typeof apiToken === 'string' ? apiToken.trim() : apiToken;

        if (!token) {
            return sendApiAuthError(res, 401, 120, 'Api Token is required!');
        }

        if (typeof token !== 'string' || token.length > 256) return sendApiAuthError(res,401,121,'Token error');
        const digest='sha256:'+require('crypto').createHash('sha256').update(token).digest('hex');
        const user = await User.findOne({ apiToken: digest });
        if (!user) {
            return sendApiAuthError(res, 401, 121, 'Token error');
        }

        if (user.status !== 'ACTIVE' || user.deletedAt || !user.verified) return sendApiAuthError(res, 403, 122, 'Not allowed to use API');

        if (['ADMIN','SUPERVISOR'].includes(user.role)) return sendApiAuthError(res,403,122,'Privileged accounts require interactive MFA sessions');

        if (user.isApiEnabled !== true) {
            return sendApiAuthError(res, 403, 122, 'Not allowed to use API');
        }

        req.user = user;
        req.auditContext = { actorId:user._id,actorRole:user.role,ipAddress:req.ip,userAgent:req.headers['user-agent'] };
        const context = require('../security/requestContext').storage.getStore();
        if (context) Object.assign(context,req.auditContext);
        return next();
    } catch (err) {
        return next(err);
    }
};

module.exports = apiAuth;
