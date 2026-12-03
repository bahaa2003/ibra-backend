'use strict';

const mongoose = require('mongoose');

const connectDB = async () => {
  try {
    const conn = await mongoose.connect(process.env.MONGO_URI, {
      autoIndex:process.env.NODE_ENV !== 'production',
    });
    if (process.env.NODE_ENV === 'production') {
      const topology = await conn.connection.db.admin().command({ hello: 1 });
      if (!topology.setName && topology.msg !== 'isdbgrid') throw new Error('MongoDB replica set or mongos required for financial transactions.');
      const mfaIndexes=await conn.connection.db.collection('mfachallenges').indexes();
      if(!mfaIndexes.some(index=>index.key.digest===1&&index.unique)||!mfaIndexes.some(index=>index.key.expiresAt===1&&index.expireAfterSeconds===0))throw new Error('MFA challenge index migration required.');
      const indexes=await conn.connection.db.collection('orders').indexes();
      for(const name of ['unique_user_idempotency_key_v2','orderNumber_unique_v2'])if(!indexes.some(index=>index.name===name))throw new Error('Reviewed security index migration is required before production startup.');
    }
    console.log('MongoDB connected');
  } catch (error) {
    console.error(`❌ MongoDB Connection Error: ${error.message}`);
    process.exit(1);
  }
};

mongoose.connection.on('disconnected', () => {
  console.warn('⚠️  MongoDB disconnected');
});

mongoose.connection.on('reconnected', () => {
  console.log('✅ MongoDB reconnected');
});

module.exports = connectDB;
