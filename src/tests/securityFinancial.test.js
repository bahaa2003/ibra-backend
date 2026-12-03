'use strict';
const {connectTestDB,disconnectTestDB,clearCollections,createCustomerWithGroup,createAdmin,createProduct}=require('./testHelpers');
const {User}=require('../modules/users/user.model');
const {Order,ORDER_STATUS,MAX_RETRY_COUNT}=require('../modules/orders/order.model');
const {WalletTransaction}=require('../modules/wallet/walletTransaction.model');
const orders=require('../modules/orders/order.service');
const fulfillment=require('../modules/orders/orderFulfillment.service');
const adminOrders=require('../modules/admin/admin.orders.service');
let customer,product,admin;
beforeAll(connectTestDB);afterAll(disconnectTestDB);beforeEach(async()=>{await clearCollections();({customer}=await createCustomerWithGroup({phone:'01012345678'}));product=await createProduct({basePrice:'10'});admin=await createAdmin();});
const purchase=async(options={})=>(await orders.createOrder({userId:customer._id,productId:product._id,quantity:1,...options})).order;
const freshBalance=async()=>(await User.findById(customer._id)).walletBalance;
const processing=async()=>{const order=await purchase();order.status=ORDER_STATUS.PROCESSING;order.executionType='automatic';await order.save();return order;};
test('multiple keyless orders remain valid and preserve exact debits',async()=>{
 await purchase();await purchase();expect(await freshBalance()).toBe(78);expect(await Order.countDocuments()).toBe(2);expect(await WalletTransaction.countDocuments()).toBe(2);
});
test('same-key retry returns original order and rejects changed quantity',async()=>{
 const order=await purchase({idempotencyKey:'purchase-key'});const replay=await purchase({idempotencyKey:'purchase-key'});
 expect(String(replay._id)).toBe(String(order._id));expect(await freshBalance()).toBe(89);
 await expect(purchase({idempotencyKey:'purchase-key',quantity:2})).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
});
test('concurrent same-key submissions charge once',async()=>{
 const attempts=await Promise.allSettled([1,2,3].map(()=>purchase({idempotencyKey:'concurrent-purchase'})));
 expect(attempts.some(x=>x.status==='fulfilled')).toBe(true);expect(await Order.countDocuments()).toBe(1);expect(await freshBalance()).toBe(89);expect(await WalletTransaction.countDocuments()).toBe(1);
});
test('concurrent failed-order refunds credit once from the persisted snapshot',async()=>{
 const order=await purchase();order.status=ORDER_STATUS.FAILED;await order.save();
 const attempts=await Promise.allSettled([1,2,3,4].map(()=>fulfillment.refundFailedOrder(order)));
 expect(attempts.filter(x=>x.status==='fulfilled'&&x.value===true)).toHaveLength(1);
 expect(await freshBalance()).toBe(100);expect(await WalletTransaction.countDocuments({type:'REFUND'})).toBe(1);expect((await Order.findById(order._id)).refunded).toBe(true);
});
test('failed refund ledger insert rolls back marker and wallet',async()=>{
 const order=await purchase();order.status=ORDER_STATUS.FAILED;await order.save();
 const spy=jest.spyOn(WalletTransaction,'create').mockRejectedValueOnce(new Error('refund rollback fixture'));
 await expect(fulfillment.refundFailedOrder(order)).rejects.toThrow('refund rollback fixture');spy.mockRestore();
 expect(await freshBalance()).toBe(89);expect((await Order.findById(order._id)).refunded).toBe(false);
 await fulfillment.refundFailedOrder(order);expect(await freshBalance()).toBe(100);
});
test('partial refund preserves cents and completion reverses only actual refund exactly once',async()=>{
 const order=await purchase({quantity:4});await orders.processOrderRefund(order._id,1);
 expect(await freshBalance()).toBe(67); // 100 - 44 + 11
 const attempts=await Promise.allSettled([1,2].map(()=>adminOrders.completeOrder(order._id,admin._id)));
 expect(attempts.filter(x=>x.status==='fulfilled')).toHaveLength(1);expect(await freshBalance()).toBe(56);
 expect((await Order.findById(order._id)).status).toBe(ORDER_STATUS.COMPLETED);
});
test('fractional partial refunds do not truncate to whole currency units',async()=>{
 product.basePrice='0.5';await product.save();const order=await purchase({quantity:2});
 await orders.processOrderRefund(order._id,1);expect(await freshBalance()).toBe(99.45); // 1.10 charge, .55 refund
 expect((await WalletTransaction.findOne({reference:order._id,type:'REFUND'})).amount).toBe(0.55);
});
test.each([-1,1.5,5,NaN])('invalid refundable quantity %s never credits money',async remains=>{
 const order=await purchase({quantity:4});await expect(orders.processOrderRefund(order._id,remains)).rejects.toMatchObject({code:'INVALID_REFUND_QUANTITY'});expect(await freshBalance()).toBe(56);
});
test('concurrent dispatch invokes supplier once',async()=>{
 const order=await processing();const provider={placeOrder:jest.fn(async()=>({success:true,providerOrderId:'fixture-1',providerStatus:'Pending',rawResponse:{}}))};
 await Promise.all([1,2,3].map(()=>fulfillment.executeOrder(order._id,provider)));
 expect(provider.placeOrder).toHaveBeenCalledTimes(1);expect(await freshBalance()).toBe(89);expect((await Order.findById(order._id)).dispatchStartedAt).toBeTruthy();
});
test('uncertain supplier exception requires review without refund or redispatch',async()=>{
 const order=await processing();const provider={placeOrder:jest.fn(async()=>{throw new Error('Uncertain synthetic network failure');})};
 await fulfillment.executeOrder(order._id,provider);await fulfillment.executeOrder(order._id,provider);
 expect(provider.placeOrder).toHaveBeenCalledTimes(1);expect(await freshBalance()).toBe(89);expect((await Order.findById(order._id)).status).toBe(ORDER_STATUS.MANUAL_REVIEW);expect(await WalletTransaction.countDocuments({type:'REFUND'})).toBe(0);
});
test('immediate canceled supplier order is refunded rather than marked completed',async()=>{
 const order=await processing();await fulfillment.executeOrder(order._id,{placeOrder:async()=>({success:true,providerOrderId:'fixture-cancel',providerStatus:'Cancelled',rawResponse:{}})});
 expect(await freshBalance()).toBe(100);expect((await Order.findById(order._id)).status).not.toBe(ORDER_STATUS.COMPLETED);expect(await WalletTransaction.countDocuments({type:'REFUND'})).toBe(1);
});
test('poll exhaustion and invalid partial response never auto-refund uncertain outcomes',async()=>{
 const order=await processing();order.retryCount=MAX_RETRY_COUNT;order.providerOrderId='fixture-poll';await order.save();
 await fulfillment.processOrderStatusResult(order,{providerOrderId:'fixture-poll',providerStatus:'Pending',rawResponse:{}});
 expect((await Order.findById(order._id)).status).toBe(ORDER_STATUS.MANUAL_REVIEW);expect(await freshBalance()).toBe(89);
 const another=await processing();another.providerOrderId='fixture-partial';await another.save();
 await fulfillment.processOrderStatusResult(another,{providerOrderId:'fixture-partial',providerStatus:'Partial',rawResponse:{remains:0}});
 expect((await Order.findById(another._id)).status).toBe(ORDER_STATUS.MANUAL_REVIEW);expect(await WalletTransaction.countDocuments({type:'REFUND'})).toBe(0);
});
test('stale simultaneous completion and cancellation cannot produce completed-and-refunded order',async()=>{
 const order=await processing();order.providerOrderId='fixture-race';await order.save();
 await Promise.allSettled(['Completed','Cancelled'].map(providerStatus=>fulfillment.processOrderStatusResult(order,{providerOrderId:'fixture-race',providerStatus,rawResponse:{}})));
 const final=await Order.findById(order._id);expect([ORDER_STATUS.COMPLETED,ORDER_STATUS.CANCELED,ORDER_STATUS.FAILED]).toContain(final.status);
 expect(await freshBalance()).toBe(final.status===ORDER_STATUS.COMPLETED?89:100);
 expect(final.refunded).toBe(final.status!==ORDER_STATUS.COMPLETED);
});
test('retry reverses a known refund once before a new controlled dispatch',async()=>{
 const order=await purchase();order.status=ORDER_STATUS.FAILED;order.providerStatus='Cancelled';await order.save();await fulfillment.refundFailedOrder(order);
 const spy=jest.spyOn(fulfillment,'executeOrder').mockResolvedValue({placed:true});
 const attempts=await Promise.allSettled([1,2].map(()=>adminOrders.retryOrder(order._id,admin._id)));spy.mockRestore();
 expect(attempts.filter(x=>x.status==='fulfilled')).toHaveLength(1);expect(await freshBalance()).toBe(89);
 expect(await WalletTransaction.countDocuments({reference:order._id,type:'DEBIT'})).toBe(2);
});
