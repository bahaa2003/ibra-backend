'use strict';
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { connectTestDB, disconnectTestDB, clearCollections, createCustomerWithGroup, createAdmin } = require('./testHelpers');
const { User } = require('../modules/users/user.model');
const { DepositRequest } = require('../modules/deposits/deposit.model');
const tokens = require('../shared/security/tokens');
const oauth = require('../shared/security/oauthHandoff');
const app = require('../app');
let server, base, customer, admin, supervisor;
beforeAll(async () => { await connectTestDB(); server=app.listen(5059,'127.0.0.1'); await new Promise(r=>server.once('listening',r)); base=`http://127.0.0.1:${server.address().port}`; });
afterAll(async () => { await new Promise(r=>server.close(r)); await disconnectTestDB(); });
beforeEach(async () => {
    await clearCollections(); ({customer}=await createCustomerWithGroup({ phone:'01012345678' }));
    admin=await createAdmin(); supervisor=await User.create({ name:'Test Supervisor',email:'staff@test.invalid',password:'StaffPass@1',role:'SUPERVISOR',totpEnabled:true,status:'ACTIVE',verified:true,groupId:customer.groupId,permissions:[] });
});
const send = async (route, { user, token, method='GET', body, headers={} }={}) => {
    const response=await fetch(base+route,{method,headers:{ ...(user||token?{Authorization:`Bearer ${token||tokens.sign(user,'access',{mfaVerified:true})}`}:{ }),...(body?{'Content-Type':'application/json'}:{}),...headers },...(body?{body:JSON.stringify(body)}:{})});
    return { status:response.status, body:await response.json(), headers:response.headers };
};
const routes=[
    ['GET','/api/admin/users'],['GET','/api/admin/supervisors'],['GET','/api/admin/wallets'],
    ['GET','/api/admin/orders'],['GET','/api/admin/deposits'],['GET','/api/admin/settings'],
    ['GET','/api/admin/audit'],['GET','/api/admin/providers'],['GET','/api/providers'],
    ['POST','/api/admin/providers'],['PATCH','/api/admin/providers/000000000000000000000001'],
    ['POST','/api/admin/wallets/000000000000000000000001/add'],['POST','/api/admin/wallets/000000000000000000000001/deduct'],
    ['PUT','/api/admin/wallets/000000000000000000000001/set'],['POST','/api/admin/orders/000000000000000000000001/refund'],
    ['POST','/api/admin/orders/000000000000000000000001/retry'],['POST','/api/admin/orders/000000000000000000000001/complete'],
    ['PATCH','/api/admin/deposits/000000000000000000000001/approve'],['PATCH','/api/admin/deposits/000000000000000000000001/reject'],
    ['PATCH','/api/admin/users/000000000000000000000001/role'],['DELETE','/api/admin/users/000000000000000000000001'],
];
describe('actual HTTP role boundaries',()=>{
    test.each(routes)('%s %s denies anonymous requests',async(method,route)=>expect((await send(route,{method,body:method==='GET'?undefined:{}})).status).toBe(401));
    test.each(routes)('%s %s denies customers',async(method,route)=>expect((await send(route,{user:customer,method,body:method==='GET'?undefined:{}})).status).toBe(403));
    test.each(routes)('%s %s denies unprivileged supervisors',async(method,route)=>expect((await send(route,{user:supervisor,method,body:method==='GET'?undefined:{}})).status).toBe(403));
    test('supervisor with user-status permission cannot reject an administrator',async()=>{
        supervisor.permissions=['users.status'];await supervisor.save();
        const fresh=await User.findById(supervisor._id).select('+sessionVersion');
        expect((await send(`/api/admin/users/${admin._id}/reject`,{method:'PATCH',user:fresh,body:{}})).status).toBe(403);
        expect((await User.findById(admin._id)).status).toBe('ACTIVE');
    });
    test('logout revokes token on the server',async()=>{
        const token=tokens.sign(customer);
        expect((await send('/api/users/me',{token})).status).toBe(200);
        expect((await send('/api/auth/logout',{method:'POST',token,body:{}})).status).toBe(200);
        const result=await send('/api/users/me',{token}); expect(result.status).toBe(401);expect(result.body.code).toBe('SESSION_REVOKED');
    });
    test('admin wallet HTTP requests require idempotency and preserve replay response',async()=>{
        const route=`/api/admin/wallets/${customer._id}/add`, body={amount:10,reason:'integration'};
        expect((await send(route,{method:'POST',user:admin,body})).body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
        const headers={'Idempotency-Key':crypto.randomUUID()};
        const first=await send(route,{method:'POST',user:admin,body,headers});
        const second=await send(route,{method:'POST',user:admin,body,headers});
        expect(first.status).toBe(201);expect(second.body.data.transaction._id).toBe(first.body.data.transaction._id);
        expect((await User.findById(customer._id)).walletBalance).toBe(110);
    });
    test('NoSQL injection fails before authentication lookup',async()=>{
        const result=await send('/api/auth/login',{method:'POST',body:{email:{$ne:null},password:{$ne:null}}});
        expect(result.status).toBe(400);expect(result.body.code).toBe('INVALID_INPUT');
    });
    test('compatibility API preserves missing-token JSON contract',async()=>{
        const result=await send('/api/client/products'); expect(result.status).toBe(401);expect(result.body).toMatchObject({success:false,error_code:120});
    });
});
describe('OAuth state, PKCE and MFA',()=>{
    test('browser-bound state is one-use and produces a short-lived handoff',async()=>{
        const verifier=crypto.randomBytes(32).toString('base64url');let cookie;
        const req={query:{challenge:oauth.hash(verifier)}};
        const res={cookie:(_name,value)=>{cookie=value;},clearCookie:()=>{}};
        let error;await oauth.start(req,res,e=>{error=e;});expect(error).toBeUndefined();
        const callback={query:{state:req.oauthState},headers:{cookie:`ibra-oauth=${cookie}`}};
        await oauth.callback(callback,res,e=>{error=e;});expect(error).toBeUndefined();
        expect(callback.oauthChallenge).toBe(oauth.hash(verifier));
        await oauth.callback(callback,res,e=>{error=e;});expect(error).toBeInstanceOf(Error);
    });
    test('wrong verifier cannot consume handoff; concurrent exchange succeeds once',async()=>{
        const verifier=crypto.randomBytes(32).toString('base64url');const code=await oauth.issue(customer._id,oauth.hash(verifier));
        await expect(oauth.exchange(code,crypto.randomBytes(32).toString('base64url'))).rejects.toBeInstanceOf(Error);
        const attempts=await Promise.allSettled([1,2,3].map(()=>oauth.exchange(code,verifier)));
        expect(attempts.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    });
    test('HTTP exchange enforces application MFA and never accepts legacy query JWT login',async()=>{
        customer.isTwoFactorEnabled=true;await customer.save();
        const verifier=crypto.randomBytes(32).toString('base64url');const code=await oauth.issue(customer._id,oauth.hash(verifier));
        const result=await send('/api/auth/oauth/exchange',{method:'POST',body:{code,verifier}});
        expect(result.status).toBe(200);expect(result.body.data.requires2FA).toBe(true);expect(result.body.data.token).toBeUndefined();
    });
});
describe('upload content and private ownership',()=>{
    test('rejects spoofed image and SVG; accepts and re-encodes a real PNG',async()=>{
        for(const [name,mime,data]of [['spoof.png','image/png','<script>alert(1)</script>'],['x.svg','image/svg+xml','<svg/>']]){
            const body=new FormData();body.append('image',new Blob([data],{type:mime}),name);
            const response=await fetch(base+'/api/upload/products',{method:'POST',headers:{Authorization:`Bearer ${tokens.sign(admin,'access',{mfaVerified:true})}`},body});
            expect(response.status).toBe(422);
        }
        const png=await require('sharp')({create:{width:2,height:2,channels:3,background:'red'}}).png().toBuffer();
        const body=new FormData();body.append('image',new Blob([png],{type:'image/png'}),'valid.png');
        const response=await fetch(base+'/api/upload/products',{method:'POST',headers:{Authorization:`Bearer ${tokens.sign(admin,'access',{mfaVerified:true})}`},body});
        expect(response.status).toBe(200);const result=await response.json();
        await fs.unlink(path.join(__dirname,'../..',result.data.path));
    });
    test('receipt is readable only by its owner and permitted reviewers',async()=>{
        const filename=`security-${crypto.randomUUID()}.png`, dir=path.join(__dirname,'../../uploads/deposits');
        await fs.mkdir(dir,{recursive:true});const file=path.join(dir,filename);await fs.writeFile(file,Buffer.from('fixture'));
        try{
            await DepositRequest.create({userId:customer._id,paymentMethodId:'bank',requestedAmount:10,currency:'USD',exchangeRate:1,amountUsd:10,receiptImage:`/uploads/deposits/${filename}`});
            const route=`/uploads/deposits/${filename}`;
            expect((await fetch(base+route)).status).toBe(401);
            expect((await fetch(base+`/uploads/%64eposits/${filename}`)).status).toBe(401);
            expect((await fetch(base+`/uploads/deposits%2F${filename}`)).status).toBe(401);
            expect((await fetch(base+route,{headers:{Authorization:`Bearer ${tokens.sign(customer)}`}})).status).toBe(200);
            const {customer:other}=await createCustomerWithGroup();
            expect((await fetch(base+route,{headers:{Authorization:`Bearer ${tokens.sign(other)}`}})).status).toBe(404);
            expect((await fetch(base+route,{headers:{Authorization:`Bearer ${tokens.sign(supervisor,'access',{mfaVerified:true})}`}})).status).toBe(404);
            expect((await fetch(base+route,{headers:{Authorization:`Bearer ${tokens.sign(admin,'access',{mfaVerified:true})}`}})).status).toBe(200);
        }finally{await fs.unlink(file);}
    });
});
