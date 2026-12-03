'use strict';
const axios = require('axios');
const dns = require('node:dns');
const https = require('node:https');
const net = require('node:net');
const ipaddr = require('ipaddr.js');
const { AppError } = require('../errors/AppError');
const assertExecutionAllowed = () => { if (process.env.NODE_ENV === 'test') throw new AppError('Real supplier calls are forbidden during tests.', 503, 'TEST_EGRESS_DENIED'); };
const denied = () => new AppError('Supplier destination rejected by outbound policy.', 403, 'SUPPLIER_DESTINATION_DENIED');
const publicAddress = (address) => {
    if (!net.isIP(address)) return false;
    const ip = ipaddr.parse(address);
    if (ip.kind() === 'ipv6' && ip.isIPv4MappedAddress()) return false;
    if (ip.range() !== 'unicast') return false;
    // Permit global IPv6 unicast only; exclude documentation and transition ranges.
    if (ip.kind() === 'ipv6') return ip.match(ipaddr.parse('2000::'), 3)
        && !ip.match(ipaddr.parse('2001::'), 23)
        && !ip.match(ipaddr.parse('2001:db8::'), 32)
        && !ip.match(ipaddr.parse('2002::'), 16)
        && !ip.match(ipaddr.parse('3fff::'), 20);
    return !ip.match(ipaddr.parse('192.0.0.0'), 24)
        && !ip.match(ipaddr.parse('192.88.99.0'), 24)
        && !ip.match(ipaddr.parse('198.18.0.0'), 15);
};
const parseDestination = (raw) => {
    let url;
    try { url = new URL(raw); } catch { throw denied(); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash
        || (url.port && url.port !== '443') || url.hostname.endsWith('.')
        || net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) throw denied();
    return url;
};
const trustedOrigins = () => String(process.env.SUPPLIER_TRUSTED_ORIGINS || '').split(',').filter(Boolean).map((value) => {
    const entry = parseDestination(value.trim());
    if (entry.pathname !== '/' || entry.search) throw denied();
    return entry.origin;
});
const trustedDestination = (raw, allowed = trustedOrigins()) => {
    const url = parseDestination(raw);
    if (!allowed.includes(url.origin)) throw denied();
    return url;
};
// Lookup is performed by the socket itself. No second DNS lookup after validation,
// and no connection pooling across requests/DNS answers. Reject mixed DNS answers.
const safeLookup = (hostname, options, callback) => {
    let finished = false;
    const complete = (...args) => { if (!finished) { finished = true; clearTimeout(timer); callback(...args); } };
    const timer = setTimeout(() => complete(denied()), 5000);
    dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
        if (error) return complete(denied());
        if (!Array.isArray(addresses) || !addresses.length || addresses.some(({ address }) => !publicAddress(address))) return complete(denied());
        const candidates = options?.family ? addresses.filter((entry) => entry.family === options.family) : addresses;
        if (!candidates.length) return complete(denied());
        if (options?.all) return complete(null, candidates);
        return complete(null, candidates[0].address, candidates[0].family);
    });
};
const create = (defaults = {}, allowedOrigins = null) => {
    const client = axios.create(defaults);
    const allowed = () => (Array.isArray(allowedOrigins) ? allowedOrigins : trustedOrigins());
    const redactResponse = (value, secrets, seen = new WeakSet()) => {
        if (typeof value === 'string') {
            for (const secret of secrets) value = value.split(secret).join('[REDACTED]');
            return value;
        }
        if (!value || typeof value !== 'object' || seen.has(value)) return value;
        seen.add(value);
        if (Array.isArray(value)) return value.map((entry) => redactResponse(entry, secrets, seen));
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key,
            /secret|password|credential|api.?token|^token$|^access.?token$|^refresh.?token$|authorization|cookie|api.?key/i.test(key) ? '[REDACTED]' : redactResponse(entry, secrets, seen)]));
    };
    const secretsFor = (request) => {
        const secrets = [];
        let body = request?.data;
        if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
        for (const record of [request?.headers, request?.params, defaults.headers, defaults.params, body]) {
            for (const [key, value] of Object.entries(record || {})) if (/secret|password|token|authorization|api.?key|access.?key|^code$/i.test(key) && typeof value === 'string') {
                const secret = value.replace(/^Bearer\s+/i, '');
                if (secret) secrets.push(secret);
            }
        }
        return secrets;
    };
    client.interceptors.request.use((request) => {
        assertExecutionAllowed();
        const base = trustedDestination(defaults.baseURL, allowed());
        const url = trustedDestination(client.getUri(request), allowed());
        if (url.origin !== base.origin) throw denied();
        // Freeze transport options after caller options and other interceptors.
        Object.assign(request, {
            proxy: false, maxRedirects: 0, timeout: Math.min(Number(request.timeout) || 20000, 180000),
            maxContentLength: 8 * 1024 * 1024, maxBodyLength: 1024 * 1024,
            httpsAgent: new https.Agent({ keepAlive: false, rejectUnauthorized: true, lookup: safeLookup }),
            transport: undefined, socketPath: undefined, lookup: safeLookup,
            adapter: 'http', responseType: 'json',
        });
        return request;
    });
    client.interceptors.response.use((response) => {
        response.data = redactResponse(response.data, secretsFor(response.config));
        return response;
    }, (error) => {
        const secrets = secretsFor(error.config);
        const safe = new Error(redactResponse(error.message || 'Supplier request failed.', secrets));
        safe.code = error.code;
        safe.statusCode = error.statusCode;
        safe.isOperational = error.isOperational;
        if (error.response) safe.response = { status: error.response.status, data: redactResponse(error.response.data, secrets) };
        return Promise.reject(safe);
    });
    return client;
};
module.exports = { create, publicAddress, safeLookup, trustedDestination, parseDestination };
