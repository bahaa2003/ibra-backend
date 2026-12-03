'use strict';
const {connectTestDB,disconnectTestDB,clearCollections,createCustomerWithGroup,createAdmin,createProduct}=require('./testHelpers');
const {User}=require('../modules/users/user.model');
const {Order,ORDER_STATUS}=require('../modules/orders/order.model');
const {Currency}=require('../modules/currency/currency.model');
const {WalletTransaction}=require('../modules/wallet/walletTransaction.model');
const {DepositRequest}=require('../modules/deposits/deposit.model');
const orders=require('../modules/orders/order.service');
const fulfillment=require('../modules/orders/orderFulfillment.service');
const adminOrders=require('../modules/admin/admin.orders.service');
const users=require('../modules/admin/admin.users.service');
const deposits=require('../modules/deposits/deposit.service');
let customer,product,admin;
beforeAll(connectTestDB);afterAll(disconnectTestDB);beforeEach(async()=>{
 await clearCollections();({customer}=await createCustomerWithGroup({walletBalance:100,creditLimit:50,creditUsed:0,currency:'USD'}));
 product=await createProduct({basePrice:'10'});admin=await createAdmin();
 await Currency.create([{code:'USD',name:'US Dollar',symbol:'$',platformRate:1,isActive:true},{code:'EGP',name:'Egyptian Pound',symbol:'EGP',platformRate:50,isActive:true}]);
});
const purchase=async(quantity=1)=>(await orders.createOrder({userId:customer._id,productId:product._id,quantity})).order;
const current=()=>User.findById(customer._id);
test('full refund after currency change uses frozen USD and current wallet rate',async()=>{
 const order=await purchase();await users.updateUserCurrency(customer._id,'EGP',admin._id);
 expect((await current()).walletBalance).toBe(4450);expect((await current()).creditLimit).toBe(2500);
 await Currency.updateOne({code:'EGP'},{$set:{platformRate:60}});
 await orders.markOrderAsFailed(order._id);
 expect((await current()).walletBalance).toBe(5110); // 4450 + frozen 11 USD * 60
 const refund=await WalletTransaction.findOne({reference:order._id,type:'REFUND'});expect(refund.amount).toBe(660);expect(refund.executionCurrency).toBe('EGP');
 const final=await Order.findById(order._id);expect(final.refundCurrency).toBe('EGP');expect(Number(final.refundUsdAmount)).toBe(11);
});
test('partial converted refund and later completion reverse only actual refunded value',async()=>{
 const order=await purchase(4);await users.updateUserCurrency(customer._id,'EGP',admin._id);
 await orders.processOrderRefund(order._id,1);expect((await current()).walletBalance).toBe(3350); // 56 USD * 50 + 11 USD * 50
 await adminOrders.completeOrder(order._id,admin._id);expect((await current()).walletBalance).toBe(2800);
});
test('refund reversal converts correctly if the wallet currency changes again',async()=>{
 const order=await purchase(4);await users.updateUserCurrency(customer._id,'EGP',admin._id);await orders.processOrderRefund(order._id,1);
 await users.updateUserCurrency(customer._id,'USD',admin._id);expect((await current()).walletBalance).toBe(67);
 await adminOrders.completeOrder(order._id,admin._id);expect((await current()).walletBalance).toBe(56);
});
test('automatic failed-order refund uses the same approved currency conversion',async()=>{
 const order=await purchase();await users.updateUserCurrency(customer._id,'EGP',admin._id);await Order.updateOne({_id:order._id},{$set:{status:ORDER_STATUS.FAILED}});
 await fulfillment.refundFailedOrder(order);expect((await current()).walletBalance).toBe(5000);
});
test('same-currency refunds preserve the exact charge despite rate changes',async()=>{
 await users.updateUserCurrency(customer._id,'EGP',admin._id);const order=await purchase();
 await Currency.updateOne({code:'EGP'},{$set:{platformRate:60}});await orders.markOrderAsFailed(order._id);
 expect((await current()).walletBalance).toBe(5000);
});
test('missing legacy conversion evidence fails closed without changing money or refund marker',async()=>{
 const order=await purchase();await users.updateUserCurrency(customer._id,'EGP',admin._id);
 await Order.updateOne({_id:order._id},{$set:{currency:'EUR',usdAmount:null,rateSnapshot:null}});
 await expect(orders.markOrderAsFailed(order._id)).rejects.toMatchObject({code:'REFUND_RECONCILIATION_REQUIRED'});
 expect((await current()).walletBalance).toBe(4450);expect((await Order.findById(order._id)).refunded).toBe(false);
});
test('one pending deposit per customer is enforced under concurrent submissions',async()=>{
 const payload={userId:customer._id,paymentMethodId:'bank',requestedAmount:25,currency:'USD',exchangeRate:1,amountUsd:25,receiptImage:'/uploads/deposits/fixture.png'};
 const results=await Promise.allSettled([1,2,3,4].map(()=>deposits.createDepositRequest(payload)));
 expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);expect(await DepositRequest.countDocuments({userId:customer._id,status:'PENDING'})).toBe(1);
 for(const result of results.filter(x=>x.status==='rejected'))expect(result.reason.code).toBe('DUPLICATE_PENDING_DEPOSIT');
});
test('deposit edit/review races preserve the credited amount recorded on the approved deposit',async()=>{
 const d=await deposits.createDepositRequest({userId:customer._id,paymentMethodId:'bank',requestedAmount:25,currency:'USD',exchangeRate:1,amountUsd:25,receiptImage:'/uploads/deposits/fixture.png'});
 await Promise.allSettled([deposits.approveDeposit(d._id,admin._id),deposits.updatePendingDeposit(d._id,{requestedAmount:30},admin._id)]);
 const final=await DepositRequest.findById(d._id);const ledger=await WalletTransaction.findOne({reference:d._id});
 expect(final.status).toBe('APPROVED');expect(ledger.amount).toBe(final.requestedAmount);expect((await current()).walletBalance).toBe(100+ledger.amount);
});
test('concurrent approval and rejection produce one coherent terminal decision',async()=>{
 const d=await deposits.createDepositRequest({userId:customer._id,paymentMethodId:'bank',requestedAmount:25,currency:'USD',exchangeRate:1,amountUsd:25,receiptImage:'/uploads/deposits/fixture.png'});
 await Promise.allSettled([deposits.approveDeposit(d._id,admin._id),deposits.rejectDeposit(d._id,admin._id)]);
 const final=await DepositRequest.findById(d._id);expect(['APPROVED','REJECTED']).toContain(final.status);
 expect((await current()).walletBalance).toBe(final.status==='APPROVED'?125:100);
 expect(await WalletTransaction.countDocuments({reference:d._id})).toBe(final.status==='APPROVED'?1:0);
});
