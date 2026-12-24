'use strict';

/**
 * seasonal.routes.js — public seasonal decorations (New Year look).
 *
 * GET /api/theme/seasonal — the same for every visitor, safe to cache briefly.
 * Writes go through the admin router (/api/admin/theme/seasonal).
 */

const { Router } = require('express');
const catchAsync = require('../../shared/utils/catchAsync');
const { sendSuccess } = require('../../shared/utils/apiResponse');
const seasonal = require('./seasonal.service');

const router = Router();

router.get('/seasonal', catchAsync(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    sendSuccess(res, await seasonal.getPublic());
}));

module.exports = router;
