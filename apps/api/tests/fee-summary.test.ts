import { expect,test } from 'vitest';
import { currentFeeItemsSchema, feeItemSchema } from '../src/modules/listings/input-rules.js';
import { summarizeRentalFees } from '../src/modules/listings/fee-summary.js';
const noDeposit={mode:'NONE',amount:null,months:null};
const fee=(value:unknown)=>feeItemSchema.parse(value);
test('R03 example, optional parking, deposit and one-time service stay separate',()=>{
 const fees=[fee({kind:'MANAGEMENT',label:'管理費',mode:'FIXED',amount:3000,frequency:'QUARTERLY',required:true}),
 fee({kind:'CAR_PARKING',label:'必租車位',mode:'FIXED',amount:2000,frequency:'MONTHLY',required:true}),
 fee({kind:'OTHER',label:'選配',mode:'FIXED',amount:1000,frequency:'MONTHLY',required:false}),
 fee({kind:'SERVICE',label:'服務費',mode:'PERCENT',percentage:50,frequency:'ONCE',required:true,payee:'房仲',paymentTiming:'簽約時'})];
 const summary=summarizeRentalFees(20000,fees,[{kind:'ELECTRICITY',mode:'BY_BILL',source:'台電'}],{mode:'MONTHS',amount:null,months:1.5});
 expect(summary.fixedMonthlyTotal).toBe(23000);expect(summary.depositAmount).toBe(30000);
 expect(summary.oneTimeFees[0]?.amount).toBe(10000);expect(summary.optionalFeeIndexes).toEqual([2]);expect(summary.guaranteedMoveInTotal).toBeNull();
 expect(summary.serviceFee).toEqual({mode:'HALF_MONTH',amount:10000,index:3,payee:'房仲',paymentTiming:'簽約時'});
});

test('new service fee inputs allow only one no-fee or half-month choice', () => {
 const noFee = { kind: 'SERVICE', label: '服務費', mode: 'NONE', required: true };
 const half = { ...noFee, mode: 'PERCENT', percentage: 50, frequency: 'ONCE' };
 expect(currentFeeItemsSchema.safeParse([noFee]).success).toBe(true);
 expect(currentFeeItemsSchema.safeParse([half]).success).toBe(true);
 for (const invalid of [
   [{ ...noFee, mode: 'FIXED', amount: 5000, frequency: 'ONCE' }],
   [{ ...half, percentage: 12.25 }], [{ ...half, amount: 10000 }],
   [{ ...half, required: false }], [{ ...half, frequency: 'MONTHLY' }], [noFee, half],
 ]) expect(currentFeeItemsSchema.safeParse(invalid).success).toBe(false);
});
test('sum annual fractions before rounding once; fixed utilities included',()=>{
 const fees=Array.from({length:6},()=>fee({kind:'OTHER',label:'年費',mode:'FIXED',amount:1,frequency:'YEARLY',required:true}));
 const result=summarizeRentalFees(1,fees,[{kind:'INTERNET',mode:'FIXED',amount:1,frequency:'YEARLY'}],noDeposit);
 expect(result.fixedMonthlyTotal).toBe(2);expect(result.approximate).toBe(true);
});
test('missing compulsory fixed charge never becomes zero',()=>{
 expect(summarizeRentalFees(20000,[fee({kind:'MANAGEMENT',label:'未知',mode:'FIXED',required:true})],[],noDeposit).fixedMonthlyTotal).toBeNull();
});
test.each([0,100.01,1.234])('reject service percentage %s',percentage=>{
 expect(feeItemSchema.safeParse({kind:'SERVICE',label:'費',mode:'PERCENT',percentage,required:true}).success).toBe(false);
});
test('percentage never applies to non-service fee; conflicting amounts rejected',()=>{
 expect(feeItemSchema.safeParse({kind:'OTHER',label:'費',mode:'PERCENT',percentage:10,required:true}).success).toBe(false);
 expect(feeItemSchema.safeParse({kind:'SERVICE',label:'費',mode:'PERCENT',percentage:10,amount:20,required:true}).success).toBe(false);
});
