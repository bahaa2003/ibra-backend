'use strict';
const crypto = require('crypto');
const mongoose = require('mongoose');
const { AuthenticationError } = require('../errors/AppError');
const schema = new mongoose.Schema({
    digest: { type: String, required: true, unique: true }, kind: String, challenge: String,
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, expiresAt: { type: Date, required: true },
});
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const Grant = mongoose.model('OAuthGrant', schema);
const hash = value => crypto.createHash('sha256').update(value).digest('base64url');
const random = () => crypto.randomBytes(32).toString('base64url');
const start = async (req, res, next) => {
    try {
        if (!/^[A-Za-z0-9_-]{43}$/.test(req.query.challenge || '')) throw new AuthenticationError('Browser challenge required.');
        const state = random(), binding = random();
        await Grant.create({ digest: hash(state), kind: 'state', challenge: `${req.query.challenge}.${hash(binding)}`, expiresAt: new Date(Date.now()+600000) });
        res.cookie('ibra-oauth', binding, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/api/auth/google', maxAge: 600000 });
        req.oauthState = state; next();
    } catch(error) { next(error); }
};
const callback = async (req, res, next) => {
    try {
        const binding = String(req.headers.cookie || '').split(';').map(x=>x.trim()).find(x=>x.startsWith('ibra-oauth='))?.slice(11);
        if (!binding || typeof req.query.state !== 'string') throw new AuthenticationError('Invalid OAuth state.');
        const grant = await Grant.findOneAndDelete({ digest: hash(req.query.state), kind:'state', expiresAt: { $gt: new Date() } });
        if (!grant || grant.challenge.split('.')[1] !== hash(binding)) throw new AuthenticationError('Invalid OAuth state.');
        res.clearCookie('ibra-oauth', { path:'/api/auth/google', secure: process.env.NODE_ENV === 'production', sameSite:'lax', httpOnly:true });
        req.oauthChallenge = grant.challenge.split('.')[0]; next();
    } catch(error) { next(error); }
};
const issue = async (userId, challenge) => {
    const code = random();
    await Grant.create({ digest: hash(code), kind:'code', userId, challenge, expiresAt: new Date(Date.now()+60000) });
    return code;
};
const exchange = async (code, verifier) => {
    if (typeof code !== 'string' || typeof verifier !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(verifier)) throw new AuthenticationError('Invalid OAuth exchange.');
    const grant = await Grant.findOneAndDelete({ digest: hash(code), challenge: hash(verifier), kind:'code', expiresAt: { $gt:new Date() } });
    if (!grant) throw new AuthenticationError('OAuth grant expired or already used.');
    return grant.userId;
};
module.exports = { start, callback, issue, exchange, hash, Grant };
