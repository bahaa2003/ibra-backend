'use strict';
const path = require('path');
const { DepositRequest } = require('../../modules/deposits/deposit.model');
const { AppError } = require('../errors/AppError');
const authenticate = require('../middlewares/authenticate');
module.exports = (req, res, next) => {
    let decoded;
    try { decoded=path.posix.normalize(decodeURIComponent(req.path).replace(/\\/g,'/')); }
    catch { return next(new AppError('Invalid file path.',400,'INVALID_INPUT')); }
    if (/\.svg$/i.test(decoded)) return next(new AppError('File not found.',404,'NOT_FOUND'));
    if (!/^\/deposits(?:\/|$)/i.test(decoded)) return next();
    authenticate(req, res, async (error) => {
        if (error) return next(error);
        try {
            const filename = decoded.slice('/deposits/'.length);
            if (!/^[a-zA-Z0-9_-]+\.(png|jpe?g|webp|gif|pdf)$/i.test(filename)) throw new AppError('File not found.',404,'NOT_FOUND');
            const storedPath = `/uploads/deposits/${filename}`;
            const query = {
                receiptImage: {
                    $in: [
                        storedPath,
                        storedPath.slice(1)
                    ]
                }
            };
            const staff = req.user.role === 'ADMIN' || (req.user.role === 'SUPERVISOR' && req.user.permissions?.includes('topups.review'));
            if (!staff) query.userId = req.user._id;
            if (!await DepositRequest.exists(query)) throw new AppError('File not found.',404,'NOT_FOUND');
            res.set('Cache-Control','private, no-store'); res.set('X-Content-Type-Options','nosniff');
            if (/\.pdf$/i.test(filename)) res.set('Content-Disposition', 'attachment');
            res.sendFile(path.resolve(__dirname,'../../../uploads/deposits',filename), err=> { if(err) next(new AppError('File not found.',404,'NOT_FOUND')); });
        } catch (err) { next(err); }
    });
};
