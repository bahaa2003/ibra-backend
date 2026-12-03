'use strict';
// Prevent test fixtures from reaching providers, SMTP, or production databases.
const net = require('net');
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    let options = args[0];
    if (Array.isArray(options)) options = options[0];
    const host = typeof options === 'object' ? (options.host || options.hostname || 'localhost') : (typeof args[1] === 'string' ? args[1] : 'localhost');
    if (!['127.0.0.1','::1','localhost'].includes(host) || (typeof options === 'object' && options.path)) {
        throw new Error('Test egress blocked: only loopback TCP connections are permitted.');
    }
    return original.apply(this,args);
};
