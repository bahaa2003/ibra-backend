'use strict';
const clock=require('./clock');
// RFC 4226 / 6238, SHA-1, six digits, 30 seconds. No remote QR service.
const crypto = require('crypto');
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const encode = bytes => { let bits=0,value=0,out=''; for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){bits-=5;out+=alphabet[(value>>>bits)&31];}} if(bits)out+=alphabet[(value<<(5-bits))&31];return out; };
const decode = text => {let bits=0,value=0,out=[];for(const char of text){const n=alphabet.indexOf(char);if(n<0)throw new Error('Invalid authenticator secret');value=(value<<5)|n;bits+=5;if(bits>=8){bits-=8;out.push((value>>>bits)&255);}}return Buffer.from(out);};
const generate = () => encode(crypto.randomBytes(20));
const code = (secret, step) => {const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));const digest=crypto.createHmac('sha1',decode(secret)).update(counter).digest();const offset=digest[19]&15;return String((digest.readUInt32BE(offset)&0x7fffffff)%1000000).padStart(6,'0');};
const match = (secret, otp, now=clock.now()) => {if(!/^\d{6}$/.test(String(otp)))return null;const step=Math.floor(now/30000);for(const candidate of [step,step-1,step+1]){if(crypto.timingSafeEqual(Buffer.from(code(secret,candidate)),Buffer.from(String(otp))))return candidate;}return null;};
const keyring = () => {let keys;try{keys=JSON.parse(process.env.MFA_ENCRYPTION_KEYS||'{}');}catch{throw new Error('Invalid MFA encryption keyring');}const id=process.env.MFA_ACTIVE_KEY_ID;const key=Buffer.from(keys[id]||'','base64');if(!id||key.length!==32)throw new Error('MFA encryption keyring is required');return {keys,id,key};};
const encrypt = (secret,userId) => {const {id,key}=keyring();const iv=crypto.randomBytes(12);const cipher=crypto.createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.from(`ibra:mfa:${userId}`));const data=Buffer.concat([cipher.update(secret,'utf8'),cipher.final()]);return [id,iv.toString('base64'),cipher.getAuthTag().toString('base64'),data.toString('base64')].join('.');};
const decrypt = (value,userId) => {const [id,iv,tag,data]=String(value).split('.');const {keys}=keyring();const key=Buffer.from(keys[id]||'','base64');if(key.length!==32)throw new Error('MFA key unavailable');const cipher=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(iv,'base64'));cipher.setAAD(Buffer.from(`ibra:mfa:${userId}`));cipher.setAuthTag(Buffer.from(tag,'base64'));return Buffer.concat([cipher.update(Buffer.from(data,'base64')),cipher.final()]).toString('utf8');};
module.exports={generate,code,match,encrypt,decrypt,keyring};
