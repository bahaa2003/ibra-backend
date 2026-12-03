'use strict';
// Routine wallet/deposit/order/catalog/sync work deliberately has no recency gate.
const guard=req=>{
 if(['GET','HEAD','OPTIONS'].includes(req.method))return;
 const path=req.originalUrl?.split('?')[0]||'';
 const body=req.body||{};
 const has=keys=>keys.some(key=>Object.hasOwn(body,key));
 const sensitive=(/\/providers(?:\/|$)/.test(path)&&has(['apiToken','apiKey','baseUrl','adapterType']))
 ||(/\/(?:users|supervisors)(?:\/|$)/.test(path)&&has(['role','permissions','isApiEnabled']))
 ||(/\/settings\/(?:security|mfa|jwt|allowedOrigins|authentication|session)/i.test(path));
 if(sensitive)require('../../modules/auth/mfa.service').fresh(req.auth);
};
module.exports={guard};
