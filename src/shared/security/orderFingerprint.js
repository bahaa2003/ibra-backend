'use strict';
const crypto=require('crypto');
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
module.exports=({productId,quantity,orderFieldsValues,customerInput})=>crypto.createHash('sha256').update(JSON.stringify(canonical({productId:String(productId),quantity:Number(quantity),orderFieldsValues:orderFieldsValues||null,customerInput:customerInput||null}))).digest('hex');
