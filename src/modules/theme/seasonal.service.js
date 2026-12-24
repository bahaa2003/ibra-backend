'use strict';

/**
 * seasonal.service.js — seasonal decorations (New Year look).
 *
 * Independent of any platform theme: it never changes colours or layout,
 * it only tells the storefront to show festive decorations
 * (snow, lights, gifts, banner, winter hat on the logo) with a year label.
 * Stored in the generic Setting store under one key. Public read, admin write.
 */

const Joi = require('joi');
const { Setting } = require('../admin/setting.model');
const { createAuditLog } = require('../audit/audit.service');
const { ADMIN_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');
const { ValidationError } = require('../../shared/errors/AppError');

const KEY = 'seasonalTheme';
const CACHE_MS = 30 * 1000;

const defaultYear = (now = new Date()) => {
    // Late in the year the next season's year is the one people celebrate.
    const y = now.getUTCFullYear();
    return now.getUTCMonth() >= 10 ? y + 1 : y;
};

const DEFAULTS = () => ({
    christmas: {
        enabled: false,
        year: defaultYear(),
        snow: true,
        lights: true,
        gifts: true,
        banner: true,
        santaHat: true,
        navYear: true,
        greetingAr: '',
        greetingEn: '',
    },
});

const text = Joi.string().trim().allow('').max(120).pattern(/^[^<>]*$/, 'no angle brackets');

const schema = Joi.object({
    christmas: Joi.object({
        enabled: Joi.boolean().required(),
        year: Joi.number().integer().min(2024).max(2100).required(),
        snow: Joi.boolean().default(true),
        lights: Joi.boolean().default(true),
        gifts: Joi.boolean().default(true),
        banner: Joi.boolean().default(true),
        santaHat: Joi.boolean().default(true),
        navYear: Joi.boolean().default(true),
        greetingAr: text.default(''),
        greetingEn: text.default(''),
    }).required(),
}).required();

let cache = null;

const merge = (value) => {
    const d = DEFAULTS();
    return { christmas: { ...d.christmas, ...(value?.christmas || {}) } };
};

const get = async ({ bypassCache = false } = {}) => {
    if (!bypassCache && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
    const setting = await Setting.findOne({ key: KEY }).select('value').lean();
    const value = merge(setting?.value);
    cache = { at: Date.now(), value };
    return value;
};

/** What every visitor needs — nothing more. */
const getPublic = async () => {
    try {
        const { christmas } = await get();
        return { christmas: christmas.enabled ? christmas : { enabled: false } };
    } catch {
        return { christmas: { enabled: false } };
    }
};

const update = async (body, adminId) => {
    const { value, error } = schema.validate(body, { abortEarly: false, stripUnknown: true });
    if (error) throw new ValidationError('Invalid seasonal theme settings', error.details.map((d) => ({ field: d.path.join('.'), message: d.message })));
    const before = await get({ bypassCache: true });
    const setting = await Setting.findOneAndUpdate(
        { key: KEY },
        { $set: { value, updatedBy: adminId }, $setOnInsert: { key: KEY, description: 'Seasonal decorations (New Year look)' } },
        { upsert: true, new: true, runValidators: true }
    );
    cache = null;
    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.SETTING_UPDATED,
        entityType: ENTITY_TYPES.SETTING,
        entityId: setting._id,
        metadata: { key: KEY, before: before.christmas, after: value.christmas },
    });
    return merge(setting.value);
};

const _resetCache = () => { cache = null; };

module.exports = { get, getPublic, update, defaultYear, _resetCache, KEY };
