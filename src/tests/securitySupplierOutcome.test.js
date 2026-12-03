'use strict';
const {connectTestDB,disconnectTestDB}=require('./testHelpers');
const {RoyalCrownAdapter:Royal}=require('../modules/providers/adapters/royalCrown.adapter');
const {TorosfonAdapter:Toros}=require('../modules/providers/adapters/toros.adapter');
const {AlkasrVipAdapter:Alkasr}=require('../modules/providers/adapters/alkasr.adapter');
beforeAll(connectTestDB);afterAll(disconnectTestDB);
for(const [name,Adapter]of [['Royal',Royal],['Toros',Toros],['Alkasr',Alkasr]]){
 test(name+' transport exception is never represented as confirmed rejection',async()=>{
  const adapter=new Adapter({name,baseUrl:'https://supplier.example',apiToken:'synthetic-fixture'});
  adapter._client={get:jest.fn().mockRejectedValue(new Error('uncertain timeout'))};
  await expect(adapter.placeOrder({externalProductId:'fixture',quantity:1})).rejects.toThrow('uncertain timeout');
 });
 test(name+' missing supplier identifier requires reconciliation',async()=>{
  const adapter=new Adapter({name,baseUrl:'https://supplier.example',apiToken:'synthetic-fixture'});
  adapter._client={get:jest.fn().mockResolvedValue({data:{success:true,status:'OK',data:{}}})};
  await expect(adapter.placeOrder({externalProductId:'fixture',quantity:1})).rejects.toThrow(/uncertain/);
 });
}
