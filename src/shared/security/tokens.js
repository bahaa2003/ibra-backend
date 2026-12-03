'use strict';
const clock=require('./clock');
// Adapted from the read-only MS-STORE scoped/absolute-session pattern.
const jwt=require('jsonwebtoken');
const crypto=require('crypto');
const config=require('../../config/config');
const {AuthenticationError,AppError}=require('../errors/AppError');
const options={algorithms:['HS256'],issuer:'ibra',audience:'ibra-app'};
const privileged=user=>['ADMIN','SUPERVISOR'].includes(user.role);
const requiresMfa=user=>privileged(user)||user.totpEnabled||user.isTwoFactorEnabled;
const sign=(user,purpose='access',durationOrProof={})=>{
 const proof=typeof durationOrProof==='object'?durationOrProof:{};
 const now=Math.floor(clock.now()/1000);
 if(purpose==='access'&&requiresMfa(user)&&!proof.mfaVerified)throw new AuthenticationError('MFA completion proof required.');
 const origin=proof.sessionStartedAt??now;
 const end=proof.absoluteExp??origin+86400;
 if(!Number.isInteger(end)||end<=now||end>origin+86400)throw new AuthenticationError('Session expired.');
 const lifetime=typeof durationOrProof==='object'?Math.min(end-now,purpose==='access'?86400:600):durationOrProof;
 return jwt.sign({id:String(user._id),role:user.role,purpose,sessionVersion:user.sessionVersion||'0',
 iat:now,exp:now+(typeof lifetime==='number'?lifetime:require('ms')(lifetime)/1000),sessionStartedAt:origin,sessionExpiresAt:end,mfa:purpose==='access'&&proof.mfaVerified===true,
 mfaAt:proof.mfaAt??(proof.mfaVerified?now:null),sourceJti:proof.sourceJti||null},config.jwt.secret,
 {algorithm:'HS256',issuer:options.issuer,audience:options.audience,jwtid:crypto.randomUUID()});
};
const verify=token=>{const decoded=jwt.verify(token,config.jwt.secret,{...options,clockTimestamp:Math.floor(clock.now()/1000)});
 if(!Number.isInteger(decoded.sessionStartedAt)||!Number.isInteger(decoded.sessionExpiresAt)||decoded.sessionExpiresAt>decoded.sessionStartedAt+86400||decoded.exp>decoded.sessionExpiresAt)throw new AppError('Session format revoked. Please log in again.',401,'SESSION_REVOKED');
 return decoded;
};
module.exports={sign,verify,privileged,requiresMfa};
