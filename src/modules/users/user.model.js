'use strict';

const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const config = require('../../config/config');

/**
 * User roles enum — single source of truth.
 */
const ROLES = Object.freeze({
    ADMIN: 'ADMIN',
    SUPERVISOR: 'SUPERVISOR',
    CUSTOMER: 'CUSTOMER',
});

/**
 * User status lifecycle enum.
 *
 * PENDING  → registered, awaiting admin approval (default for new registrations)
 * ACTIVE   → approved by admin; full platform access
 * REJECTED → denied by admin; cannot log in
 *
 * Transitions allowed:
 *   PENDING  → ACTIVE    (admin approval)
 *   PENDING  → REJECTED  (admin rejection)
 *   ACTIVE   → REJECTED  (admin revoke)
 *   REJECTED → ACTIVE    (admin re-approve)
 */
const USER_STATUS = Object.freeze({
    PENDING: 'PENDING',
    ACTIVE: 'ACTIVE',
    REJECTED: 'REJECTED',
});

const userSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, 'Name is required'],
            trim: true,
            minlength: [2, 'Name must be at least 2 characters'],
            maxlength: [100, 'Name cannot exceed 100 characters'],
        },

        email: {
            type: String,
            required: [true, 'Email is required'],
            unique: true,
            lowercase: true,
            trim: true,
            match: [/^\S+@\S+\.\S+$/, 'Please provide a valid email address'],
        },

        password: {
            type: String,
            // Not required for OAuth users (Google sign-in never sets a password)
            minlength: [8, 'Password must be at least 8 characters'],
            select: false, // Never return password in queries by default
        },

        // Optional at schema level for backwards compatibility. Completion is
        // enforced only for active CUSTOMER business access.
        phone: {
            type: String,
            trim: true,
            default: null,
        },

        // ── OAuth ────────────────────────────────────────────────────────────
        /**
         * Google OAuth sub (subject identifier).
         * Null for email/password accounts.
         * Used by the Google passport strategy to find/link accounts.
         */
        googleId: {
            type: String,
            unique: true,
            sparse: true,   // only indexes documents where googleId is set
            // NOTE: no default — absent field is what sparse indexes expect
        },

        // ── Email Verification ────────────────────────────────────────────────
        /**
         * true  — user has clicked the verification link
         * false — fresh email/password registration (default)
         * Google OAuth users are auto-verified (set to true at creation).
         */
        verified: {
            type: Boolean,
            default: false,
        },

        /**
         * SHA-256 hash of the raw token sent in the verification email.
         * Raw token is NEVER stored here — only the hash.
         * Null once verified.
         */
        emailVerificationToken: {
            type: String,
            select: false,
            default: null,
        },

        /** Token expires 24 hours after issuance. */
        emailVerificationExpires: {
            type: Date,
            select: false,
            default: null,
        },

        twoFactorOtp: {
            type: String,
            select: false,
            default: null,
        },

        twoFactorOtpExpires: {
            type: Date,
            select: false,
            default: null,
        },

        twoFactorTempToken: {
            type: String,
            select: false,
            default: null,
        },

        twoFactorTempTokenExpires: {
            type: Date,
            select: false,
            default: null,
        },

        totpEnabled: { type: Boolean, default: false },
        totpSecret: { type: String, select: false, default: null },
        totpLastStep: { type: Number, select: false, default: -1 },
        recoveryHashes: { type: [String], select: false, default: [] },
        sessionVersion: { type: String, default: '0', select: false },
        twoFactorAttempts: { type: Number, default: 0, select: false },

        isTwoFactorEnabled: {
            type: Boolean,
            default: false,
        },

        role: {
            type: String,
            enum: Object.values(ROLES),
            default: ROLES.CUSTOMER,
        },

        isApiEnabled: {
            type: Boolean,
            default: false,
        },

        apiToken: {
            type: String,
            trim: true,
            default: null,
            select: false,
            index: true,
        },

        permissions: {
            type: [String],
            default: [],
            set: (permissions) => {
                if (!Array.isArray(permissions)) return [];
                return [...new Set(
                    permissions
                        .map((permission) => String(permission || '').trim())
                        .filter(Boolean)
                )];
            },
        },

        // ── Activation Lifecycle ─────────────────────────────────────────────
        /**
         * status governs platform access.
         * New registrations default to PENDING — admin must approve before the
         * user can log in, place orders, or use their wallet.
         *
         * Backwards-compatibility: the `isActive` virtual below delegates to
         * this field so any code that already reads `user.isActive` continues
         * to work without modification.
         */
        status: {
            type: String,
            enum: {
                values: Object.values(USER_STATUS),
                message: 'status must be PENDING, ACTIVE, or REJECTED',
            },
            default: USER_STATUS.PENDING,
            index: true,
        },

        /** Admin who approved the account (null until approved). */
        approvedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },

        approvedAt: {
            type: Date,
            default: null,
        },

        /** Admin who rejected the account (null until rejected). */
        rejectedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },

        rejectedAt: {
            type: Date,
            default: null,
        },

        // ── Pricing Group ────────────────────────────────────────────────────
        groupId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Group',
            required: [true, 'A user must belong to a pricing group'],
            default: null,
        },

        // ── Wallet ───────────────────────────────────────────────────────────
        /**
         * User's wallet balance in their local currency.
         * CAN be negative when a user spends against their creditLimit.
         * Minimum effective balance = -(creditLimit).
         */
        walletBalance: {
            type: Number,
            default: 0,
        },

        creditLimit: {
            type: Number,
            default: 0,
            min: [0, 'Credit limit cannot be negative'],
        },

        /**
         * creditUsed: the amount of the credit line currently drawn.
         *
         * Real spendable formula:
         *   available = walletBalance + (creditLimit - creditUsed)
         *
         * On order creation:
         *   - wallet is used first
         *   - remaining goes against credit → creditUsed increases
         *
         * On refund:
         *   - creditUsed decreases first (credit is "returned")
         *   - then walletBalance is restored
         */
        creditUsed: {
            type: Number,
            default: 0,
            min: [0, 'Credit used cannot be negative'],
        },

        // ── Currency ──────────────────────────────────────────────────────────
        /**
         * The ISO 4217 currency code for this user's wallet.
         * Wallet balances, order charges, and refunds are all denominated in this currency.
         * Products are priced in USD internally; the currency converter applies
         * the platform exchange rate at order creation time.
         *
         * Default: "USD" — no conversion needed.
         */
        currency: {
            type: String,
            uppercase: true,
            trim: true,
            default: 'USD',
            match: [/^[A-Z]{3}$/, 'currency must be a 3-letter ISO 4217 code (e.g. USD, SAR)'],
        },

        // ── Avatar ───────────────────────────────────────────────────────────
        /**
         * URL to the user's profile picture.
         * Can be an absolute URL (external host) or a relative path (local uploads).
         */
        avatar: {
            type: String,
            trim: true,
            default: null,
        },

        /** Soft-delete timestamp. Null = not deleted. */
        deletedAt: {
            type: Date,
            default: null,
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

// ─── Indexes ────────────────────────────────────────────────────────────────
// Note: email already has a unique index from unique:true in the field definition
userSchema.index({ role: 1 });
userSchema.index({ permissions: 1 });
userSchema.index({ groupId: 1 });
userSchema.index({ deletedAt: 1 }, { sparse: true });  // fast filter for non-deleted users
// status index defined inline above

// ─── Virtuals ────────────────────────────────────────────────────────────────

/**
 * Backwards-compatibility shim.
 * Any code that reads `user.isActive` continues to work correctly.
 * Source of truth is now `status`.
 */
userSchema.virtual('isActive').get(function () {
    return this.status === USER_STATUS.ACTIVE;
});

/**
 * Total spendable amount = wallet balance + credit limit.
 * This is the maximum amount the user can spend in a single order.
 * walletBalance may be negative (up to -creditLimit) after credit usage.
 */
userSchema.virtual('availableBalance').get(function () {
    const balance = this.walletBalance || 0;
    const credit = this.creditLimit || 0;
    return parseFloat((balance + credit).toFixed(2));
});

/** How much credit remains available (undrawn). */
userSchema.virtual('availableCredit').get(function () {
    return parseFloat((this.creditLimit - this.creditUsed).toFixed(2));
});

const securityFields = ['password', 'email', 'role', 'permissions', 'status', 'deletedAt', 'isTwoFactorEnabled', 'totpEnabled', 'totpSecret', 'recoveryHashes'];
userSchema.pre('save', function (next) {
    if (!this.isNew && securityFields.some((field) => this.isModified(field))) {
        this.sessionVersion = crypto.randomUUID();
        this.apiToken = null;
        this.twoFactorOtp = null;
        this.twoFactorTempToken = null;
        this.twoFactorOtpExpires = null;
        this.twoFactorTempTokenExpires = null;
        for (const field of ['apiToken','twoFactorOtp','twoFactorTempToken','twoFactorOtpExpires','twoFactorTempTokenExpires']) this.markModified(field);
    }
    next();
});
for (const operation of ['findOneAndUpdate', 'updateOne', 'updateMany']) {
    userSchema.pre(operation, function (next) {
        const update = this.getUpdate();
        if (!Array.isArray(update) && update && securityFields.some((field) =>
            Object.hasOwn(update, field) || Object.hasOwn(update.$set || {}, field) || Object.hasOwn(update.$unset || {}, field))) {
            update.$set = { ...update.$set, sessionVersion: crypto.randomUUID(), apiToken:null,
                twoFactorOtp: null, twoFactorTempToken: null, twoFactorOtpExpires: null, twoFactorTempTokenExpires: null };
        }
        next();
    });
}
// ─── Pre-save Hook: Hash Password ────────────────────────────────────────────
userSchema.pre('save', async function (next) {
    if (this.isModified('apiToken') && this.apiToken && !/^sha256:[a-f0-9]{64}$/.test(this.apiToken)) {
        this.apiToken = 'sha256:' + crypto.createHash('sha256').update(this.apiToken).digest('hex');
    }
    // Skip if no password set (OAuth users) or password not modified
    if (!this.password || !this.isModified('password')) return next();
    this.password = await bcrypt.hash(this.password, config.bcrypt.rounds);
    next();
});

// ─── Instance Methods ─────────────────────────────────────────────────────────
userSchema.methods.comparePassword = async function (candidatePassword) {
    return bcrypt.compare(candidatePassword, this.password);
};

/**
 * Strip sensitive fields when serializing.
 */
userSchema.methods.toSafeObject = function () {
    const obj = this.toObject();
    for (const field of ['totpSecret','totpLastStep','recoveryHashes']) delete obj[field];
    delete obj.password;
    delete obj.emailVerificationToken;
    delete obj.emailVerificationExpires;
    delete obj.twoFactorOtp;
    delete obj.twoFactorOtpExpires;
    delete obj.twoFactorTempToken;
    delete obj.twoFactorTempTokenExpires;
    delete obj.apiToken;
    delete obj.sessionVersion;
    delete obj.twoFactorAttempts;
    return obj;
};

const User = mongoose.model('User', userSchema);

module.exports = { User, ROLES, USER_STATUS };
module.exports.User = User; // CommonJS default export convenience
