'use strict';

const mongoose = require('mongoose');
const { encryptCredential, decryptCredential } = require('./providerCredentialCrypto');
const { trustedDestination } = require('../../shared/security/supplierHttp');

/**
 * Provider — an external data source that supplies raw product inventory.
 *
 * Layer 1 of the 3-layer architecture:
 *   Provider → ProviderProduct → Product
 *
 * Each provider has its own HTTP API adapter. The sync engine calls the
 * adapter and writes raw data into ProviderProducts. Admins then
 * cherry-pick which raw products to expose as platform Products.
 */
const providerSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, 'Provider name is required'],
            trim: true,
            unique: true,
            minlength: [2, 'Provider name must be at least 2 characters'],
            maxlength: [100, 'Provider name cannot exceed 100 characters'],
        },

        /**
         * URL-safe identifier, e.g. "royal-crown".
         * Auto-generated from name if not supplied.
         * Used as adapter registry key.
         */
        slug: {
            type: String,
            trim: true,
            unique: true,
            sparse: true,
            lowercase: true,
        },

        /**
         * Base URL of the provider's API.
         * The adapter uses this as the root for all HTTP calls.
         */
        baseUrl: {
            type: String,
            required: [true, 'baseUrl is required'],
            trim: true,
        },

        /**
         * Primary API token / key for this provider.
         * Stored in plain text — use env vars for production secrets.
         * Aliased as apiKey for backward compatibility with existing code.
         */
        apiToken: {
            type: String,
            trim: true,
            default: null,
        },

        /**
         * @deprecated — kept for backward compatibility, maps to apiToken.
         */
        apiKey: {
            type: String,
            trim: true,
            default: null,
        },

        isActive: {
            type: Boolean,
            default: true,
        },

        /**
         * How often (in minutes) the scheduler should sync this provider.
         * 0 = never sync automatically (manual-only).
         */
        syncInterval: {
            type: Number,
            default: 60,
            min: [0, 'syncInterval cannot be negative'],
        },

        /**
         * List of feature strings this provider supports.
         * Examples: ['placeOrder', 'checkOrder', 'checkOrdersBatch', 'fetchProducts']
         * Used by the adapter factory to validate capabilities before calling.
         */
        supportedFeatures: {
            type: [String],
            default: [],
        },

        /** Soft-delete timestamp. Null = not deleted. */
        deletedAt: {
            type: Date,
            default: null,
        },
    },
    {
        timestamps: true,
    }
);

// ─── Virtuals ──────────────────────────────────────────────────────────────────

/**
 * effectiveToken — resolves apiToken → apiKey for backward compatibility.
 * Always use this in adapters instead of reading either field directly.
 */
providerSchema.virtual('effectiveToken').get(function () {
    return decryptCredential(this.apiToken || this.apiKey || null, this.baseUrl);
});

// ─── Pre-save: auto-generate slug ───────────────────────────────────────────────

providerSchema.pre('save', function (next) {
    try {
        if (this.isModified('baseUrl') && !this.isNew && !this.isModified('apiToken') && !this.isModified('apiKey')) {
            throw new Error('Changing provider destination requires replacement credentials.');
        }
        if (process.env.NODE_ENV !== 'test') trustedDestination(this.baseUrl);
        for (const field of ['apiToken', 'apiKey']) {
            if (this.isModified(field) && this[field]) this[field] = encryptCredential(this[field], this.baseUrl);
        }
    } catch (error) { return next(error); }

    if (!this.slug && this.name) {
        this.slug = this.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
    }
    next();
});

const redact = (_doc, object) => {
    object.hasCredentials = Boolean(object.apiToken || object.apiKey);
    delete object.apiToken; delete object.apiKey; delete object.effectiveToken;
    return object;
};
providerSchema.set('toJSON', { transform: redact });
providerSchema.set('toObject', { transform: redact });
for (const operation of ['find', 'findOne']) providerSchema.post(operation, function (result) {
    if (!this.mongooseOptions().lean) return;
    for (const row of Array.isArray(result) ? result : [result]) if (row) redact(null, row);
});
// Query credential writes bypass encryption hooks: require document.save instead.
for (const operation of ['findOneAndUpdate', 'updateOne', 'updateMany', 'replaceOne']) providerSchema.pre(operation, function (next) {
    const update = this.getUpdate();
    if (Array.isArray(update) || ['apiToken', 'apiKey', 'baseUrl'].some((key) => Object.hasOwn(update || {}, key) || Object.hasOwn(update?.$set || {}, key) || Object.hasOwn(update?.$unset || {}, key))) {
        return next(new Error('Provider credential/destination writes require document.save.'));
    }
    next();
});
// ─── Indexes ──────────────────────────────────────────────────────────────────

providerSchema.index({ isActive: 1 });

const Provider = mongoose.model('Provider', providerSchema);

module.exports = { Provider };
