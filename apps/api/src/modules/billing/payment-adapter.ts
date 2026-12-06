import { z } from "zod";

/** A normalization boundary, not a payment authorization or entitlement writer.
 * Amounts are whole TWD after the server's C06 pricing/rounding. Provider minor
 * units must be converted explicitly by its adapter; never guess their scale.
 * Persist the intent/reservation BEFORE any real outbound call. */
export const paymentReferenceSchema = z.string().trim().min(1).max(200);
export const paymentAmountSchema = z.number().int().nonnegative().safe();
const reference = paymentReferenceSchema;
const amount = paymentAmountSchema;
export const paymentIdentitySchema = z.object({
  provider: reference, environment: z.enum(["FAKE", "SANDBOX", "LIVE"]), merchantReference: reference,
}).strict();
export type PaymentIdentity = z.infer<typeof paymentIdentitySchema>;
export const paymentCommandSchema = z.object({
  requestKey: z.uuidv4(), orderReference: reference, amount: amount.positive(), currency: z.literal("TWD"),
}).strict();
export type PaymentCommand = z.infer<typeof paymentCommandSchema>;
export const paymentFactSchema = z.object({
  identity: paymentIdentitySchema, orderReference: reference, providerReference: reference,
  amount, currency: z.literal("TWD"), status: z.enum(["PENDING", "SUCCEEDED", "FAILED", "UNKNOWN"]),
}).strict();
export type PaymentFact = z.infer<typeof paymentFactSchema>;
export const refundCommandSchema = z.object({
  requestKey: z.uuidv4(), refundReference: reference, paymentReference: reference,
  amount: amount.positive(), currency: z.literal("TWD"),
}).strict();
export type RefundCommand = z.infer<typeof refundCommandSchema>;
export const refundFactSchema = z.object({
  identity: paymentIdentitySchema, refundReference: reference, paymentReference: reference,
  providerReference: reference, amount, currency: z.literal("TWD"),
  status: z.enum(["PENDING", "SUCCEEDED", "FAILED", "UNKNOWN"]),
}).strict();
export type RefundFact = z.infer<typeof refundFactSchema>;
export const renewalFactSchema = z.object({
  identity: paymentIdentitySchema, authorizationReference: reference,
  agreedAmount: amount.positive(), currency: z.literal("TWD"),
  status: z.enum(["ACTIVE", "CANCELLED", "UNKNOWN"]), nextChargeAt: z.iso.datetime().nullable(),
}).strict().superRefine((value, ctx) => {
  if ((value.status === "ACTIVE" && value.nextChargeAt === null) ||
      (value.status === "CANCELLED" && value.nextChargeAt !== null))
    ctx.addIssue({ code: "custom", message: "Renewal status and schedule disagree" });
});
export type RenewalFact = z.infer<typeof renewalFactSchema>;
export const renewalCommandSchema = z.object({ requestKey: z.uuidv4(), authorizationReference: reference }).strict();
export const rescheduleCommandSchema = renewalCommandSchema.extend({ nextChargeAt: z.iso.datetime() });
export type RenewalCommand = z.infer<typeof renewalCommandSchema>;
export type RescheduleCommand = z.infer<typeof rescheduleCommandSchema>;
export type VerifiedPaymentEvent = { verified: false } | {
  verified: true; eventReference: string; fact: PaymentFact;
};
export interface PaymentAdapter {
  readonly identity: PaymentIdentity;
  createPayment(command: PaymentCommand): Promise<PaymentFact>;
  lookupPayment(orderReference: string): Promise<PaymentFact | null>;
  createRefund(command: RefundCommand): Promise<RefundFact>;
  lookupRefund(refundReference: string): Promise<RefundFact | null>;
  cancelRenewal(command: RenewalCommand): Promise<RenewalFact>;
  rescheduleRenewal(command: RescheduleCommand): Promise<RenewalFact>;
  lookupRenewal(authorizationReference: string): Promise<RenewalFact | null>;
  verifyPaymentEvent(body: Uint8Array, signature: string): Promise<VerifiedPaymentEvent>;
}
export class PaymentAdapterError extends Error {
  constructor(readonly code: string) { super(code); this.name = "PaymentAdapterError"; }
}
const fail = (code: string): never => { throw new PaymentAdapterError(code); };
export function assertPaymentIdentity(expected: PaymentIdentity, actual: PaymentIdentity) {
  if (!paymentIdentitySchema.safeParse(actual).success || expected.provider !== actual.provider ||
      expected.environment !== actual.environment || expected.merchantReference !== actual.merchantReference)
    fail("PROVIDER_CONTEXT_MISMATCH");
}
export function bindPayment(identity: PaymentIdentity, command: PaymentCommand, raw: unknown): PaymentFact {
  const fact = paymentFactSchema.safeParse(raw);
  if (!fact.success) return fail("INVALID_PAYMENT_FACT");
  assertPaymentIdentity(identity, fact.data.identity);
  if (fact.data.orderReference !== command.orderReference || fact.data.amount !== command.amount || fact.data.currency !== command.currency)
    fail("PAYMENT_BINDING_MISMATCH");
  return fact.data;
}
export function bindRefund(identity: PaymentIdentity, command: RefundCommand, raw: unknown): RefundFact {
  const fact = refundFactSchema.safeParse(raw);
  if (!fact.success) return fail("INVALID_REFUND_FACT");
  assertPaymentIdentity(identity, fact.data.identity);
  if (fact.data.refundReference !== command.refundReference || fact.data.paymentReference !== command.paymentReference ||
      fact.data.amount !== command.amount || fact.data.currency !== command.currency) fail("REFUND_BINDING_MISMATCH");
  return fact.data;
}
export function bindRenewal(identity: PaymentIdentity, original: RenewalFact, raw: unknown): RenewalFact {
  const fact = renewalFactSchema.safeParse(raw);
  if (!fact.success) return fail("INVALID_RENEWAL_FACT");
  assertPaymentIdentity(identity, fact.data.identity);
  if (fact.data.authorizationReference !== original.authorizationReference || fact.data.agreedAmount !== original.agreedAmount ||
      fact.data.currency !== original.currency) fail("RENEWAL_AUTHORIZATION_CHANGED");
  return fact.data;
}
/** Reservation arithmetic only. C04 termination eligibility, C06 unused value,
 * disputes and source locks belong to a durable ledger not yet implemented. */
export function refundableRemainder(paid: number, refunded: number, reserved: number): number {
  if (![paid, refunded, reserved].every(value => Number.isSafeInteger(value) && value >= 0)) return fail("INVALID_REFUND_LEDGER");
  if (refunded > paid || reserved > paid - refunded) return fail("INVALID_REFUND_LEDGER");
  return paid - refunded - reserved;
}
