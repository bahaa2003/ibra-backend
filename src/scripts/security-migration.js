'use strict';
// No .env loading, seed calls, balance changes or credential rotation. CLI defaults to dry run.
const crypto=require('crypto');
const mongoose=require('mongoose');
const {encryptCredential,decryptCredential,keyring}=require('../modules/providers/providerCredentialCrypto');
const {trustedDestination}=require('../shared/security/supplierHttp');
const plans=[
 ['depositrequests',{userId:1},{name:'one_pending_deposit_per_user',unique:true,partialFilterExpression:{status:'PENDING'}}],
 ['orders',{userId:1,idempotencyKey:1},{name:'unique_user_idempotency_key_v2',unique:true,partialFilterExpression:{idempotencyKey:{$type:'string'}}}],
 ['orders',{orderNumber:1},{name:'orderNumber_unique_v2',unique:true,partialFilterExpression:{orderNumber:{$type:'number'}}}],
 ['walletadjustments',{actorId:1,key:1},{unique:true}],
 ['oauthgrants',{digest:1},{unique:true}],['oauthgrants',{expiresAt:1},{expireAfterSeconds:0}],
 ['mfachallenges',{digest:1},{unique:true}],['mfachallenges',{expiresAt:1},{expireAfterSeconds:0}],
 ['mfanotifications',{nextAttemptAt:1,deliveredAt:1},{}],
 ['securityratecounters',{resetTime:1},{expireAfterSeconds:0}],['auditlogs',{correlationId:1},{}],
];
const run=async(db,{apply=false,indexes=false}={})=>{
 const report={mode:apply?'apply':'dry-run',providers:0,providerCredentialsPending:0,apiCredentialsPending:0,invalidCredentials:0,duplicateApiCredentialGroups:0,indexes:plans.map(x=>({collection:x[0],keys:x[1],options:x[2]})),blockers:[]};
 require('../shared/security/totp').keyring();
 report.privilegedWithoutTotp=await db.collection('users').countDocuments({role:{$in:['ADMIN','SUPERVISOR']},deletedAt:null,totpEnabled:{$ne:true}});
 const providers=await db.collection('providers').find({}, {projection:{baseUrl:1,apiToken:1,apiKey:1}}).toArray();
 const providerUpdates=[];
 for(const provider of providers){report.providers++;const updates={};
  for(const field of ['apiToken','apiKey']){const value=provider[field];if(!value)continue;
   try{trustedDestination(provider.baseUrl);keyring();
    if(String(value).startsWith('enc:v2:')){decryptCredential(value,provider.baseUrl);continue;}
    if(String(value).startsWith('enc:'))throw new Error('Unrecognized envelope');
    updates[field]=encryptCredential(value,provider.baseUrl);report.providerCredentialsPending++;
   }catch{report.invalidCredentials++;}
  }
  if(Object.keys(updates).length){const filter={_id:provider._id,baseUrl:provider.baseUrl};for(const field of Object.keys(updates))filter[field]=provider[field];providerUpdates.push({filter,updates});}
 }
 const users=await db.collection('users').find({apiToken:{$type:'string'}},{projection:{apiToken:1}}).toArray();
 const digests=new Map();
 for(const user of users){if(!user.apiToken)continue;const digest=/^sha256:[a-f0-9]{64}$/.test(user.apiToken)?user.apiToken:'sha256:'+crypto.createHash('sha256').update(user.apiToken).digest('hex');digests.set(digest,(digests.get(digest)||0)+1);}
 report.duplicateApiCredentialGroups=[...digests.values()].filter(n=>n>1).length;
 const duplicates=await db.collection('depositrequests').aggregate([{$match:{status:'PENDING'}},{$group:{_id:'$userId',count:{$sum:1}}},{$match:{count:{$gt:1}}},{$count:'groups'}]).toArray();
 report.duplicatePendingDepositGroups=duplicates[0]?.groups||0;
 if(report.duplicatePendingDepositGroups)report.blockers.push('Existing duplicate pending deposits require approved manual review; no deposit is automatically changed.');
 if(report.invalidCredentials)report.blockers.push('Provider credentials require a valid independent keyring and exact trusted origins.');
 if(report.duplicateApiCredentialGroups)report.blockers.push('Duplicate API credentials require separately approved reconciliation.');
 if(report.blockers.length){if(apply)throw new Error('Migration prerequisites failed; no further changes permitted.');return report;}
 const userUpdates=[];
 for(const user of users){if(!user.apiToken||/^sha256:[a-f0-9]{64}$/.test(user.apiToken))continue;report.apiCredentialsPending++;
  const digest='sha256:'+crypto.createHash('sha256').update(user.apiToken).digest('hex');userUpdates.push({filter:{_id:user._id,apiToken:user.apiToken},updates:{apiToken:digest}});}
 if(apply){const session=await mongoose.startSession();try{await session.withTransaction(async()=>{
  for(const [collection,updates]of [['providers',providerUpdates],['users',userUpdates]])for(const item of updates){const result=await db.collection(collection).updateOne(item.filter,{$set:item.updates},{session});if(result.modifiedCount!==1)throw new Error('Credential changed during migration.');}
 });}finally{await session.endSession();}}
 if(apply&&indexes){
  // Build replacement unique constraints BEFORE dropping the legacy ones, so no uniqueness gap exists.
  for(const [name,keys,options]of plans)await db.collection(name).createIndex(keys,options);
  const existing=await db.collection('orders').indexes();
  for(const old of ['unique_user_idempotency_key','orderNumber_1'])if(existing.some(x=>x.name===old))await db.collection('orders').dropIndex(old);
 }
 return report;
};
if(require.main===module)(async()=>{
 const uri=process.env.MONGO_MIGRATION_URI;
 if(!uri)throw new Error('Explicit MONGO_MIGRATION_URI required. No default database is used.');
 const apply=process.argv.includes('--apply'),indexes=process.argv.includes('--indexes');
 if(apply&&process.env.IBRA_MIGRATION_APPROVED!=='yes')throw new Error('Apply requires separately approved maintenance and IBRA_MIGRATION_APPROVED=yes.');
 const local=/^mongodb:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|,|\?)/.test(uri);
 if(!local&&!process.argv.includes('--allow-nonlocal'))throw new Error('Nonlocal migration requires an explicit --allow-nonlocal flag and separate authorization.');
 if(indexes&&apply&&process.env.IBRA_MAINTENANCE_MODE!=='confirmed')throw new Error('Index changes require confirmed maintenance with writes stopped.');
 await mongoose.connect(uri,{autoIndex:false});
 try{const report=await run(mongoose.connection.db,{apply,indexes});process.stdout.write(JSON.stringify(report,null,2)+'\n');if(report.blockers.length)process.exitCode=2;}finally{await mongoose.disconnect();}
})().catch(()=>{process.stderr.write('Security migration failed. Inspect prerequisites and sanitized database state; no credentials are printed.\n');process.exitCode=1;});
module.exports={run,plans};
