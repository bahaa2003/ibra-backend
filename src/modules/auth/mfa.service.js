'use strict';
const clock=require('../../shared/security/clock');
const crypto=require('crypto');
const mongoose=require('mongoose');
const tokens=require('../../shared/security/tokens');
const totp=require('../../shared/security/totp');
const {User}=require('../users/user.model');
const {MfaChallenge,MfaNotification,MfaRecovery}=require('./mfa.model');
const {AuditLog}=require('../audit/audit.model');
const {AuthenticationError,AppError}=require('../../shared/errors/AppError');
const attempts=new (require('../../shared/security/mongoRateStore'))('mfa-account-attempts');attempts.init({windowMs:900000});
const safe=require('../../shared/utils/profileCompletion').toSafeUserWithProfileCompletion;
const fields='+sessionVersion +totpSecret +totpLastStep +recoveryHashes';
const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
const deny=()=>{throw new AuthenticationError('Invalid, expired or already used MFA proof.');};
const active=user=>{if(!user||user.deletedAt||user.status!=='ACTIVE'||!user.verified)deny();};
const fresh=auth=>{if(!auth?.mfa||!Number.isFinite(auth.mfaAt)||clock.now()/1000-auth.mfaAt>300)throw new AppError('Authenticator verification required for this sensitive operation.',403,'STEP_UP_REQUIRED');};
const event=async(user,eventName,session,actor=user)=>{
 await AuditLog.create([{actorId:actor._id,actorRole:actor.role,action:'USER_MFA_SECURITY',entityType:'USER',entityId:user._id,metadata:{event:eventName}}],{session});
 await MfaNotification.create([{userId:user._id,event:eventName}],{session});
};
// Persistent outbox: no OTPs/secrets in notifications; delivery failures retain work.
const deliverNotifications=async()=>{
 const rows=await MfaNotification.find({deliveredAt:null,nextAttemptAt:{$lte:new Date(clock.now())}}).limit(20);
 for(const row of rows){try{const user=await User.findById(row.userId);if(!user)continue;
 await require('../../services/email.service').sendEmail({to:user.email,subject:'IBRA account security change',text:`Security event: ${row.event}. If this was unexpected, contact support immediately.`});
 await MfaNotification.updateOne({_id:row._id},{$set:{deliveredAt:new Date(clock.now())}});
 }catch{await MfaNotification.updateOne({_id:row._id},{$inc:{attempts:1},$set:{nextAttemptAt:new Date(clock.now()+300000)}});}}
};
const transaction=async work=>{let result;await mongoose.connection.transaction(async session=>{result=await work(session);});return result;};
const issue=async(user,kind,proof={})=>{
 active(user);const started=proof.sessionStartedAt??Math.floor(clock.now()/1000);
 const end=proof.sessionExpiresAt??started+86400;
 const purpose=kind==='enroll'?'mfa-enroll':kind==='step-up'?'mfa-step-up':'mfa-login';
 const tempToken=tokens.sign(user,purpose,{sessionStartedAt:started,absoluteExp:end,sourceJti:proof.jti});
 const secret=kind==='enroll'?totp.generate():null;
 await MfaChallenge.create({digest:hash(tempToken),userId:user._id,kind,sessionVersion:user.sessionVersion||'0',
 sourceJti:proof.jti,sessionStartedAt:started,absoluteExp:end,expiresAt:new Date(Math.min(clock.now()+600000,end*1000)),
 ...(secret?{secret:totp.encrypt(secret,user._id)}:{})});
 if(!secret)return {requires2FA:true,method:'totp',tempToken,requestId:tempToken,expiresIn:600};
 const uri=`otpauth://totp/${encodeURIComponent('IBRA:'+user.email)}?secret=${secret}&issuer=IBRA&algorithm=SHA1&digits=6&period=30`;
 return {tempToken,secret,otpauthUri:uri,qrDataUrl:await require('qrcode').toDataURL(uri,{errorCorrectionLevel:'M'}),expiresIn:600};
};
const restricted=user=>({requiresMfaEnrollment:true,token:tokens.sign(user,'mfa-enroll-session'),user:safe(user)});
const login=async user=>{
 if(tokens.privileged(user)&&!user.totpEnabled)return restricted(user);
 if(user.totpEnabled)return issue(user,'login');
 return null;
};
const context=async raw=>{
 const auth=tokens.verify(raw);if(!['access','mfa-enroll-session'].includes(auth.purpose))deny();
 const user=await User.findById(auth.id).select(fields);active(user);
 if(auth.sessionVersion!==(user.sessionVersion||'0'))deny();
 if(auth.purpose==='access'&&tokens.requiresMfa(user)&&(!auth.mfa||(tokens.privileged(user)&&!user.totpEnabled)))deny();
 return {user,auth};
};
const access=(user,proof)=>({token:tokens.sign(user,'access',{mfaVerified:true,mfaAt:proof.mfaAt??Math.floor(clock.now()/1000),sessionStartedAt:proof.sessionStartedAt,absoluteExp:proof.absoluteExp??proof.sessionExpiresAt}),user:safe(user)});
const recoveryCodes=()=>Array.from({length:10},()=>crypto.randomBytes(16).toString('hex'));
// Attempt reservation happens outside the transaction so failed/concurrent attempts count.
const reserve=async(raw,kind)=>{
 let auth;try{auth=tokens.verify(raw);}catch{deny();}
 const purpose={enroll:'mfa-enroll',login:'mfa-login','step-up':'mfa-step-up'}[kind];if(auth.purpose!==purpose)deny();
 const challenge=await MfaChallenge.findOneAndUpdate({digest:hash(raw),kind,consumedAt:null,expiresAt:{$gt:new Date(clock.now())},attempts:{$lt:5}},{$inc:{attempts:1}},{new:true}).select('+secret');
 if(!challenge)deny();
 if((await attempts.increment(String(challenge.userId))).totalHits>10)throw new AppError('Too many MFA attempts. Try again later.',429,'MFA_RATE_LIMITED');
 return {challenge,auth};
};
const verify=async({tempToken,otp,recoveryCode,kind='login',sourceAuth,enrollmentUserId})=>{
 const {challenge}=await reserve(tempToken,kind);
 if(kind==='enroll'&&String(challenge.userId)!==String(enrollmentUserId))deny();
 if(kind==='step-up'&&(!sourceAuth||sourceAuth.jti!==challenge.sourceJti))deny();
 const codes=kind==='enroll'?recoveryCodes():null;
 return transaction(async session=>{
 const user=await User.findById(challenge.userId).select(fields).session(session);active(user);
 if((user.sessionVersion||'0')!==challenge.sessionVersion)deny();
 let step=null;
 if(recoveryCode){if(kind!=='login'||!user.totpEnabled||!/^[a-f0-9]{32}$/.test(String(recoveryCode)))deny();
 const digest=hash(recoveryCode);if(!user.recoveryHashes.includes(digest))deny();
 // Recover to restricted reenrollment; password/email alone never grants access.
 const changed=await User.updateOne({_id:user._id,sessionVersion:user.sessionVersion,recoveryHashes:digest},{$set:{totpEnabled:false,totpSecret:null,recoveryHashes:[]}}, {session});if(changed.modifiedCount!==1)deny();
 }else{
 if(kind!=='enroll'&&!user.totpEnabled)deny();
 step=totp.match(totp.decrypt(kind==='enroll'?challenge.secret:user.totpSecret,user._id),otp);
 if(step===null||(kind!=='enroll'&&step<=user.totpLastStep))deny();
 const filter={_id:user._id,sessionVersion:user.sessionVersion};if(kind!=='enroll')filter.totpLastStep={$lt:step};
 const update={$set:{totpLastStep:step,...(kind==='enroll'?{totpEnabled:true,totpSecret:challenge.secret,recoveryHashes:codes.map(hash)}:{})}};
 if((await User.updateOne(filter,update,{session})).modifiedCount!==1)deny();
 }
 if((await MfaChallenge.updateOne({_id:challenge._id,consumedAt:null,expiresAt:{$gt:new Date(clock.now())}},{$set:{consumedAt:new Date(clock.now())}},{session})).modifiedCount!==1)deny();
 const updated=await User.findById(user._id).select(fields).session(session);
 await event(updated,recoveryCode?'RECOVERY_USED':kind==='enroll'?'TOTP_ENROLLED':kind==='step-up'?'STEP_UP_VERIFIED':'TOTP_VERIFIED',session);
 if(recoveryCode){return {...restricted(updated),token:tokens.sign(updated,'mfa-enroll-session',{sessionStartedAt:challenge.sessionStartedAt,absoluteExp:challenge.absoluteExp})};}
 return {...access(updated,challenge),...(codes?{recoveryCodes:codes}:{})};
 });
};
const regenerate=async({user,auth})=>{fresh(auth);const codes=recoveryCodes();return transaction(async session=>{
 const updated=await User.findOneAndUpdate({_id:user._id,sessionVersion:user.sessionVersion,totpEnabled:true},{$set:{recoveryHashes:codes.map(hash)}},{new:true,session}).select(fields);if(!updated)deny();
 await event(updated,'RECOVERY_CODES_REGENERATED',session);return {...access(updated,auth),recoveryCodes:codes};});};
const disable=async({user,auth})=>{fresh(auth);if(tokens.privileged(user))throw new AppError('Authenticator MFA is mandatory for privileged accounts.',403,'MFA_REQUIRED');
 return transaction(async session=>{const updated=await User.findOneAndUpdate({_id:user._id,sessionVersion:user.sessionVersion},{$set:{totpEnabled:false,totpSecret:null,recoveryHashes:[],isTwoFactorEnabled:false}},{new:true,session}).select(fields);if(!updated)deny();await event(updated,'MFA_DISABLED',session);return {...access(updated,auth),user:safe(updated)};});};
const requestRecovery=async({user,auth},targetId,evidence)=>{fresh(auth);if(user.role!=='ADMIN'||String(user._id)===String(targetId))deny();if(typeof evidence!=='string'||evidence.length<12||evidence.length>250)throw new AppError('A verified identity evidence reference is required.',400,'RECOVERY_EVIDENCE_REQUIRED');
 const target=await User.findById(targetId);active(target);if(!tokens.privileged(target))deny();
 return transaction(async session=>{const [request]=await MfaRecovery.create([{targetId,requestedBy:user._id,requesterSessionVersion:user.sessionVersion||'0',evidence,expiresAt:new Date(clock.now()+86400000)}],{session});await event(target,'CONTROLLED_RECOVERY_REQUESTED',session,user);return {requestId:String(request._id)};});};
const approveRecovery=async({user,auth},id)=>{fresh(auth);if(user.role!=='ADMIN')deny();return transaction(async session=>{
 const request=await MfaRecovery.findOneAndUpdate({_id:id,completedAt:null,expiresAt:{$gt:new Date(clock.now())},requestedBy:{$ne:user._id},targetId:{$ne:user._id}},{$set:{completedAt:new Date(clock.now()),approvedBy:user._id}},{new:true,session});if(!request)deny();
 const initiator=await User.findById(request.requestedBy).select(fields).session(session);if(!initiator||initiator.role!=='ADMIN'||!initiator.totpEnabled||initiator.status!=='ACTIVE'||initiator.deletedAt||!initiator.verified||(initiator.sessionVersion||'0')!==request.requesterSessionVersion)deny();
 const target=await User.findOneAndUpdate({_id:request.targetId,role:{$in:['ADMIN','SUPERVISOR']}},{$set:{totpEnabled:false,totpSecret:null,recoveryHashes:[],isTwoFactorEnabled:false}},{new:true,session}).select(fields);if(!target)deny();
 await event(target,'CONTROLLED_RECOVERY_APPROVED',session,user);return {reenrollmentRequired:true};});};
module.exports={issue,login,restricted,context,verify,regenerate,disable,requestRecovery,approveRecovery,deliverNotifications,fresh,fields};
