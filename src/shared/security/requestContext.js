'use strict';
const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const storage = new AsyncLocalStorage();
const middleware = (req, res, next) => storage.run({ id:crypto.randomUUID() }, () => {
    res.setHeader('X-Request-Id',storage.getStore().id);next();
});
module.exports = { storage,middleware };
