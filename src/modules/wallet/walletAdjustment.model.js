'use strict';
const mongoose = require('mongoose');
const schema = new mongoose.Schema({
    actorId: { type: String, required: true }, key: { type: String, required: true },
    result: { type:mongoose.Schema.Types.Mixed,default:null },
    fingerprint: { type: String, required: true }, transactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletTransaction' },
}, { timestamps: true });
schema.index({ actorId: 1, key: 1 }, { unique: true });
module.exports = mongoose.model('WalletAdjustment', schema);
