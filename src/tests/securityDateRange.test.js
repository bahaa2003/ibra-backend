'use strict';
const {connectTestDB,disconnectTestDB,clearCollections,createCustomerWithGroup,createProduct}=require('./testHelpers');
const orders=require('../modules/orders/order.service');
const {Order}=require('../modules/orders/order.model');
beforeAll(connectTestDB);afterAll(disconnectTestDB);beforeEach(clearCollections);
test('date-only customer history includes the entire local calendar day and excludes adjacent days',async()=>{
 const {customer}=await createCustomerWithGroup({walletBalance:1000});const product=await createProduct({basePrice:10,executionType:'manual'});
 const ids=[];
 for(const time of ['2026-12-03T23:59:59.999','2026-12-04T00:00:00.000','2026-12-04T01:00:00.000','2026-12-04T23:59:59.999','2026-12-05T00:00:00.000']){
 const {order}=await orders.createOrder({userId:customer._id,productId:product._id,quantity:1});ids.push(String(order._id));
 await Order.collection.updateOne({_id:order._id},{$set:{createdAt:new Date(time)}});
 }
 const result=await orders.listOrdersForUser(customer._id,{from:'2026-12-04',to:'2026-12-04'});
 expect(result.orders.map(row=>String(row._id)).sort()).toEqual(ids.slice(1,4).sort());
 expect(result.pagination.total).toBe(3);
});
