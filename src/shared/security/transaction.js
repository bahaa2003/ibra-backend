'use strict';
const mongoose = require('mongoose');
module.exports = async (callback) => {
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => { result = await callback(session); }, {
            readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' },
        });
        return result;
    } finally { await session.endSession(); }
};
