'use strict';
const mongoose = require('mongoose');
const { AppError } = require('../errors/AppError');
const schema = new mongoose.Schema({ _id: String, totalHits: Number, resetTime: Date });
schema.index({ resetTime: 1 }, { expireAfterSeconds: 0 });
const Counter = mongoose.model('SecurityRateCounter', schema);
class MongoRateStore {
    constructor(prefix) { this.prefix = prefix; this.localKeys = false; }
    init(options) { this.windowMs = options.windowMs; }
    bucket(key) { return `${this.prefix}:${Math.floor(Date.now() / this.windowMs)}:${key}`; }
    async increment(key) {
        const resetTime = new Date((Math.floor(Date.now() / this.windowMs) + 1) * this.windowMs);
        const query = { _id: this.bucket(key) };
        const update = { $inc: { totalHits: 1 }, $setOnInsert: { resetTime } };
        try {
            let row;
            try { row = await Counter.findOneAndUpdate(query, update, { upsert: true, new: true }); }
            catch (error) { if (error.code !== 11000) throw error; row = await Counter.findOneAndUpdate(query, update, { new: true }); }
            return { totalHits: row.totalHits, resetTime: row.resetTime };
        } catch { throw new AppError('Abuse protection temporarily unavailable.', 503, 'RATE_STORE_UNAVAILABLE'); }
    }
    async decrement(key) { await Counter.updateOne({ _id: this.bucket(key) }, { $inc: { totalHits: -1 } }); }
    async resetKey(key) { await Counter.deleteOne({ _id: this.bucket(key) }); }
}
module.exports = MongoRateStore;
