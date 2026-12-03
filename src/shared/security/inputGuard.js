'use strict';
const { AppError } = require('../errors/AppError');
const inspect = (value, depth = 0) => {
    if (!value || typeof value !== 'object') return;
    if (depth > 30) throw new AppError('Input nesting exceeds limit.', 400, 'INVALID_INPUT');
    for (const key of Object.keys(value)) {
        if (key.startsWith('$') || ['__proto__', 'prototype', 'constructor'].includes(key)) {
            throw new AppError('Unsafe input key.', 400, 'INVALID_INPUT');
        }
        inspect(value[key], depth + 1);
    }
};
module.exports = (req, _res, next) => {
    try { inspect(req.body); inspect(req.query); next(); } catch (error) { next(error); }
};
