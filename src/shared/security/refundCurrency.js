'use strict';
const {User}=require('../../modules/users/user.model');
const {Currency}=require('../../modules/currency/currency.model');
const {Decimal,toFiat}=require('../utils/decimalPrecision');
const {BusinessRuleError,NotFoundError}=require('../errors/AppError');
const invalid=()=>new BusinessRuleError('Historical refund currency requires reconciliation.','REFUND_RECONCILIATION_REQUIRED');
const positive=value=>{const result=new Decimal(value||0);if(!result.isFinite()||!result.isPositive())throw invalid();return result;};
const target=async(order,session)=>{
 const user=await User.findById(order.userId).select('currency').session(session);if(!user)throw new NotFoundError('User');
 const currency=user.currency||'USD';
 const doc=currency==='USD'?null:await Currency.findOne({code:currency,isActive:true}).session(session);
 if(currency!=='USD'&&!doc)throw invalid();
 return {currency,rate:currency==='USD'?new Decimal(1):positive(doc.platformRate)};
};
const calculate=async(order,originalAmount,session,fraction=null)=>{
 const destination=await target(order,session),originalCurrency=order.currency||'USD';
 const charged=positive(order.chargedAmount||order.walletDeducted);
 const ratio=fraction===null?positive(originalAmount).div(charged):positive(fraction);
 let usd;
 if(order.usdAmount&&new Decimal(order.usdAmount).isPositive())usd=positive(order.usdAmount).mul(ratio);
 else if(originalCurrency==='USD')usd=positive(originalAmount);
 else usd=positive(originalAmount).div(positive(order.rateSnapshot));
 const amount=destination.currency===originalCurrency?Number(originalAmount):toFiat(usd.mul(destination.rate).toString());
 if(!Number.isFinite(amount)||amount<=0)throw invalid();
 return {amount,currency:destination.currency,usdAmount:usd.toString(),rate:destination.rate.toString(),originalCurrency,originalAmount:Number(originalAmount)};
};
const record=(order,refund)=>{
 order.refundedAmount=refund.amount;order.refundCurrency=refund.currency;
 order.refundUsdAmount=refund.usdAmount;order.refundRateSnapshot=refund.rate;
};
const reversal=async(order,session)=>{
 const destination=await target(order,session),currency=order.refundCurrency||order.currency||'USD';
 const amount=positive(order.refundedAmount);
 if(destination.currency===currency)return amount.toNumber();
 const usd=order.refundUsdAmount?positive(order.refundUsdAmount):amount.div(positive(order.refundRateSnapshot||order.rateSnapshot));
 if(order.usdAmount&&usd.gt(positive(order.usdAmount)))throw invalid();
 const converted=toFiat(usd.mul(destination.rate).toString());if(!Number.isFinite(converted)||converted<=0)throw invalid();return converted;
};
module.exports={calculate,record,reversal};
