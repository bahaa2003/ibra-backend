'use strict';

/**
 * globalSetup.js — runs ONCE before all test suites in a separate process.
 *
 * Spins up an in-memory MongoDB replica set (required for multi-document
 * transactions). The URI is written to an env var so individual test files
 * can connect with mongoose.
 */

const { MongoMemoryReplSet } = require('mongodb-memory-server');

module.exports = async () => {
    const tempRoot=require('path').resolve(__dirname,'../../../security-review/.tmp');
    require('fs').mkdirSync(tempRoot,{recursive:true});
    process.env.TEMP=tempRoot;process.env.TMP=tempRoot;
    const dbPath=require('fs').mkdtempSync(require('path').join(tempRoot,'mongo-'));
    // one-node replica set is enough for transactions
    const replSet = await MongoMemoryReplSet.create({
        replSet: { count: 1, storageEngine: 'wiredTiger' },
        instanceOpts:[{dbPath}],
    });

    await replSet.waitUntilRunning();

    const uri = replSet.getUri();

    // Store on process.env so Jest workers inherit it
    process.env.MONGO_TEST_URI = uri;
    process.env.PROVIDER_CREDENTIAL_KEY_ID = 'test';
    process.env.PROVIDER_CREDENTIAL_KEYS = JSON.stringify({ test: require('crypto').randomBytes(32).toString('hex') });
    process.env.MFA_ACTIVE_KEY_ID = 'test';
    process.env.MFA_ENCRYPTION_KEYS = JSON.stringify({test:require('crypto').randomBytes(32).toString('base64')});
    process.env.JWT_SECRET = 'test-jwt-secret-for-tests-only';
    process.env.JWT_EXPIRES_IN = '1h';
    process.env.BCRYPT_ROUNDS = '1'; // fast hashing in tests
    process.env.MONGO_URI = uri;     // config.js reads this

    // Attach to global so globalTeardown can stop it
    global.__MONGOD__ = replSet;
};
