'use strict';
const mongoose=require('mongoose');
const crypto=require('crypto');
const {connectTestDB,disconnectTestDB,clearCollections,createCustomerWithGroup,createAdmin}=require('./testHelpers');
const {User}=require('../modules/users/user.model');
const {WalletTransaction}=require('../modules/wallet/walletTransaction.model');
const {AuditLog}=require('../modules/audit/audit.model');
const {Currency}=require('../modules/currency/currency.model');
const wallet=require('../modules/admin/admin.wallet.service');
const currency=require('../modules/currency/currency.service');
const migration=require('../scripts/security-migration');
let customer,admin;
beforeAll(connectTestDB);afterAll(disconnectTestDB);beforeEach(async()=>{await clearCollections();({customer}=await createCustomerWithGroup({walletBalance:-100,creditLimit:500,currency:'EGP'}));admin=await createAdmin();});
const actor=key=>({actorId:admin._id,actorRole:'ADMIN',idempotencyKey:key});
test('bulk debt adjustment is transactional and replay-safe across concurrent requests',async()=>{
 await Promise.all([1,2,3].map(()=>wallet.adjustNegativeBalancesForInflation(10,actor('bulk-fixture'),'EGP')));
 expect((await User.findById(customer._id)).walletBalance).toBe(-110);
 expect(await WalletTransaction.countDocuments({userId:customer._id})).toBe(1);
 expect(await AuditLog.countDocuments({entityId:customer._id})).toBe(1);
});
test('bulk adjustment failure rolls back all previously updated accounts',async()=>{
 const {customer:second}=await createCustomerWithGroup({walletBalance:-50,creditLimit:100,currency:'EGP'});
 const original=WalletTransaction.create.bind(WalletTransaction);let count=0;
 const spy=jest.spyOn(WalletTransaction,'create').mockImplementation((...args)=>++count===2?Promise.reject(new Error('second ledger failure')):original(...args));
 await expect(wallet.adjustNegativeBalancesForInflation(10,actor('bulk-rollback'),'EGP')).rejects.toThrow('second ledger failure');spy.mockRestore();
 expect((await User.findById(customer._id)).walletBalance).toBe(-100);expect((await User.findById(second._id)).walletBalance).toBe(-50);expect(await WalletTransaction.countDocuments()).toBe(0);
});
test('rate update and opted-in debt adjustment commit or roll back together',async()=>{
 await Currency.create({code:'EGP',name:'Egyptian Pound',symbol:'EGP',platformRate:50,isActive:true});
 const spy=jest.spyOn(WalletTransaction,'create').mockRejectedValueOnce(new Error('coupled rate rollback'));
 await expect(currency.updateCurrencyRate('EGP',{platformRate:55,applyDebtAdjustment:true,adminId:admin._id,idempotencyKey:'rate-rollback'})).rejects.toThrow('coupled rate rollback');spy.mockRestore();
 expect((await Currency.findOne({code:'EGP'})).platformRate).toBe(50);expect((await User.findById(customer._id)).walletBalance).toBe(-100);
 await currency.updateCurrencyRate('EGP',{platformRate:55,applyDebtAdjustment:true,adminId:admin._id,idempotencyKey:'rate-success'});
 expect((await Currency.findOne({code:'EGP'})).platformRate).toBe(55);expect((await User.findById(customer._id)).walletBalance).toBe(-110);
});
test('reseller API stores only token digest and invalidates it after password change',async()=>{
 const service=require('../modules/users/user.service');
 const result=await service.regenerateMyApiToken(customer._id);const raw=await User.collection.findOne({_id:customer._id});
 expect(raw.apiToken).toMatch(/^sha256:/);expect(raw.apiToken).not.toBe(result.apiToken);
 expect(raw.apiToken).toBe('sha256:'+crypto.createHash('sha256').update(result.apiToken).digest('hex'));
 customer.password='ReplacementPassword@1';await customer.save();expect((await User.collection.findOne({_id:customer._id})).apiToken).toBeNull();
});
test('credential migration dry run is read-only and apply preserves credentials and balances',async()=>{
 const db=mongoose.connection.db;process.env.SUPPLIER_TRUSTED_ORIGINS='https://provider.example';
 await db.collection('providers').insertOne({name:'Migration fixture',baseUrl:'https://provider.example',apiToken:'legacy-provider-fixture'});
 await User.collection.updateOne({_id:customer._id},{$set:{apiToken:'legacy-api-fixture'}});
 const before=await db.collection('providers').findOne({name:'Migration fixture'});
 const dry=await migration.run(db);expect(dry.mode).toBe('dry-run');expect(dry.providerCredentialsPending).toBe(1);expect(dry.apiCredentialsPending).toBe(1);
 expect((await db.collection('providers').findOne({_id:before._id})).apiToken).toBe('legacy-provider-fixture');
 await migration.run(db,{apply:true,indexes:true});
 const provider=await db.collection('providers').findOne({_id:before._id});
 expect(require('../modules/providers/providerCredentialCrypto').decryptCredential(provider.apiToken,provider.baseUrl)).toBe('legacy-provider-fixture');
 expect((await User.collection.findOne({_id:customer._id})).apiToken).toMatch(/^sha256:/);expect((await User.findById(customer._id)).walletBalance).toBe(-100);
 expect((await migration.run(db)).providerCredentialsPending).toBe(0);
 expect((await db.collection('orders').indexes()).map(x=>x.name)).toEqual(expect.arrayContaining(['unique_user_idempotency_key_v2','orderNumber_unique_v2']));
});
test('migration validates every provider before writing any credential',async()=>{
 const db=mongoose.connection.db;process.env.SUPPLIER_TRUSTED_ORIGINS='https://provider.example';
 await db.collection('providers').insertMany([{name:'Valid migration fixture',baseUrl:'https://provider.example',apiToken:'fixture-a'},
 {name:'Invalid migration fixture',baseUrl:'http://127.0.0.1',apiToken:'fixture-b'}]);
 await expect(migration.run(db,{apply:true})).rejects.toThrow('prerequisites');
 expect((await db.collection('providers').findOne({name:'Valid migration fixture'})).apiToken).toBe('fixture-a');
});
test('SMTP patched dependency composes mail without filesystem or URL access',async()=>{
 const transport=require('nodemailer').createTransport({jsonTransport:true,disableFileAccess:true,disableUrlAccess:true});
 const result=await transport.sendMail({from:'sender@example.invalid',to:'recipient@example.invalid',subject:'Fixture OTP',text:'Synthetic test message'});
 const message=JSON.parse(result.message);expect(message.subject).toBe('Fixture OTP');expect(message.to[0].address).toBe('recipient@example.invalid');
});
test('production seeding fails before connecting to a database',()=>{
 const result=require('child_process').spawnSync(process.execPath,['src/scripts/seed.js'],{env:{...process.env,NODE_ENV:'production'},encoding:'utf8',cwd:require('path').resolve(__dirname,'../..')});
 expect(result.status).not.toBe(0);expect(result.stderr).toContain('Production seeding is prohibited');
});
