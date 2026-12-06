import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  PaymentAdapterError, paymentCommandSchema, refundCommandSchema, refundableRemainder, renewalCommandSchema, rescheduleCommandSchema,
  type PaymentAdapter, type PaymentCommand, type PaymentFact, type RefundCommand, type RefundFact,
  type RenewalCommand, type RenewalFact, type RescheduleCommand,
} from "./payment-adapter.js";

/** Explicit process-local fixture. No credentials, HTTP, database or production
 * environment option. It must never be wired into runtime billing writers. */
export function createFakePaymentAdapter(mode: "CONFIRMED" | "UNKNOWN" = "CONFIRMED", options: { refundUnknown?: boolean } = {}) {
  const identity = { provider: "isolated-fake", environment: "FAKE" as const, merchantReference: "fixture-merchant" };
  const payments = new Map<string, PaymentFact>(), refunds = new Map<string, RefundFact>();
  const keys = new Map<string, { digest: string; reference: string }>();
  const secret = "FIXTURE_ONLY_NOT_A_REAL_WEBHOOK_SECRET";
  const renewal: RenewalFact = { identity, authorizationReference: "fixture-renewal", agreedAmount: 399,
    currency: "TWD", status: "ACTIVE", nextChargeAt: "2030-01-31T02:00:00.000Z" };
  const counts = { payments: 0, refunds: 0, cancellations: 0, reschedules: 0, paymentQueries: 0 };
  function once(kind: string, key: string, input: unknown, reference: string, commit = false) {
    const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex"), scoped = `${kind}:${key}`;
    const old = keys.get(scoped);
    if (old && old.digest !== digest) throw new PaymentAdapterError("IDEMPOTENCY_KEY_REUSED");
    if (old) return true;
    if (commit) keys.set(scoped, { digest, reference });
    return false;
  }
  const adapter: PaymentAdapter = {
    identity,
    async createPayment(input: PaymentCommand) {
      const c = paymentCommandSchema.parse(input);
      if (once("payment", c.requestKey, c, c.orderReference)) return structuredClone(payments.get(c.orderReference)!);
      if (payments.has(c.orderReference)) throw new PaymentAdapterError("ORDER_ALREADY_EXISTS");
      once("payment", c.requestKey, c, c.orderReference, true);
      counts.payments++;
      const fact: PaymentFact = { identity, orderReference: c.orderReference, providerReference: `fake-payment-${counts.payments}`,
        amount: c.amount, currency: c.currency, status: mode === "CONFIRMED" ? "SUCCEEDED" : "UNKNOWN" };
      payments.set(c.orderReference, fact); return structuredClone(fact);
    },
    async lookupPayment(id) { counts.paymentQueries++; return structuredClone(payments.get(id) ?? null); },
    async createRefund(input: RefundCommand) {
      const c = refundCommandSchema.parse(input);
      if (once("refund", c.requestKey, c, c.refundReference)) return structuredClone(refunds.get(c.refundReference)!);
      const original = [...payments.values()].find(p => p.providerReference === c.paymentReference && p.status === "SUCCEEDED");
      if (!original) throw new PaymentAdapterError("PAYMENT_NOT_CONFIRMED");
      if (refunds.has(c.refundReference)) throw new PaymentAdapterError("REFUND_ALREADY_EXISTS");
      const used = [...refunds.values()].filter(r => r.paymentReference === c.paymentReference && r.status !== "FAILED")
        .reduce((sum, r) => sum + r.amount, 0);
      if (c.amount > refundableRemainder(original.amount, 0, used)) throw new PaymentAdapterError("REFUND_EXCEEDS_PAYMENT");
      once("refund", c.requestKey, c, c.refundReference, true);
      counts.refunds++;
      const fact: RefundFact = { identity, refundReference: c.refundReference, paymentReference: c.paymentReference,
        providerReference: `fake-refund-${counts.refunds}`, amount: c.amount, currency: c.currency,
        status: mode === "CONFIRMED" && !options.refundUnknown ? "SUCCEEDED" : "UNKNOWN" };
      refunds.set(c.refundReference, fact); return structuredClone(fact);
    },
    async lookupRefund(id) { return structuredClone(refunds.get(id) ?? null); },
    async cancelRenewal(input: RenewalCommand) {
      const c = renewalCommandSchema.parse(input);
      if (c.authorizationReference !== renewal.authorizationReference) throw new PaymentAdapterError("UNKNOWN_AUTHORIZATION");
      if (!once("cancel", c.requestKey, c, c.authorizationReference, true)) {
        counts.cancellations++;
        if (mode === "CONFIRMED") { renewal.status = "CANCELLED"; renewal.nextChargeAt = null; }
        else renewal.status = "UNKNOWN";
      }
      return structuredClone(renewal);
    },
    async rescheduleRenewal(input: RescheduleCommand) {
      const c = rescheduleCommandSchema.parse(input);
      if (c.authorizationReference !== renewal.authorizationReference) throw new PaymentAdapterError("UNKNOWN_AUTHORIZATION");
      if (renewal.status === "CANCELLED") throw new PaymentAdapterError("AUTHORIZATION_CANCELLED");
      if (renewal.nextChargeAt && Date.parse(c.nextChargeAt) < Date.parse(renewal.nextChargeAt)) throw new PaymentAdapterError("EARLIER_RENEWAL_NOT_ALLOWED");
      if (!once("reschedule", c.requestKey, c, c.authorizationReference, true)) {
        counts.reschedules++;
        if (mode === "CONFIRMED") renewal.nextChargeAt = c.nextChargeAt;
        else renewal.status = "UNKNOWN";
      }
      return structuredClone(renewal);
    },
    async lookupRenewal(id) { return id === renewal.authorizationReference ? structuredClone(renewal) : null; },
    async verifyPaymentEvent(body, signature) {
      const expected = createHmac("sha256", secret).update(body).digest();
      if (!/^[0-9a-f]{64}$/.test(signature)) return { verified: false };
      const supplied = Buffer.from(signature, "hex");
      if (!timingSafeEqual(expected, supplied)) return { verified: false };
      try {
        const value = JSON.parse(Buffer.from(body).toString("utf8")) as { eventReference: string; orderReference: string };
        const fact = payments.get(value.orderReference);
        return fact ? { verified: true, eventReference: value.eventReference, fact: structuredClone(fact) } : { verified: false };
      } catch { return { verified: false }; }
    },
  };
  return {
    adapter, diagnostics: counts,
    transactionFacts() {
      return structuredClone({ payments: [...payments.values()], refunds: [...refunds.values()], disputes: [] });
    },
    signEvent(orderReference: string) {
      const eventReference = `fake-event-${createHash("sha256").update(orderReference).digest("hex")}`;
      const body = Buffer.from(JSON.stringify({ eventReference, orderReference }));
      return { body, signature: createHmac("sha256", secret).update(body).digest("hex") };
    },
  };
}
