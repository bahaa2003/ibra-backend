'use strict';
const mongoose=require('mongoose');
const challengeSchema=new mongoose.Schema({
 digest:{type:String,required:true,unique:true}, userId:{type:mongoose.Schema.Types.ObjectId,required:true,index:true},
 kind:{type:String,enum:['enroll','login','step-up'],required:true}, secret:{type:String,select:false},
 sessionVersion:String, sourceJti:String, sessionStartedAt:Number, absoluteExp:Number,
 attempts:{type:Number,default:0}, consumedAt:{type:Date,default:null},
 expiresAt:{type:Date,required:true,index:{expireAfterSeconds:0}},
},{timestamps:true});
const eventSchema=new mongoose.Schema({userId:{type:mongoose.Schema.Types.ObjectId,required:true},event:String,
 deliveredAt:{type:Date,default:null},attempts:{type:Number,default:0},nextAttemptAt:{type:Date,default:Date.now},
},{timestamps:true});
const recoverySchema=new mongoose.Schema({targetId:{type:mongoose.Schema.Types.ObjectId,required:true},
 requestedBy:{type:mongoose.Schema.Types.ObjectId,required:true},requesterSessionVersion:String,evidence:{type:String,required:true},
 expiresAt:{type:Date,required:true},completedAt:{type:Date,default:null},approvedBy:mongoose.Schema.Types.ObjectId,
},{timestamps:true});
module.exports={MfaChallenge:mongoose.model('MfaChallenge',challengeSchema),MfaNotification:mongoose.model('MfaNotification',eventSchema),MfaRecovery:mongoose.model('MfaRecovery',recoverySchema)};
