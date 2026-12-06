import {
  PaymentAdapterError, assertPaymentIdentity, bindPayment, bindRefund, bindRenewal,
  paymentCommandSchema, paymentIdentitySchema, renewalCommandSchema, rescheduleCommandSchema,
  refundableRemainder, type PaymentAdapter, type PaymentCommand, type PaymentFact, type PaymentIdentity,
  type RenewalFact,
} from "./payment-adapter.js";

export interface PaymentAcceptanceFixture {
  expectedIdentity: PaymentIdentity;
  payment: PaymentCommand;
  refund: { requestKey: string; refundReference: string; amount: number };
  renewal: { authorizationReference: string; nextChargeAt: string; rescheduleKey: string; cancelKey: string };
  signedEvent?: () => { body: Uint8Array; signature: string };
}
export interface PaymentAcceptanceCase {
  name: string;
  outcome: "PASS" | "UNKNOWN" | "FAIL";
  code: string;
}
const no = (code: string): never => { throw new PaymentAdapterError(code); };
const unknown = (code: string) => ({ outcome: "UNKNOWN" as const, code });
const terminal = (status: PaymentFact["status"]) => status === "SUCCEEDED" || status === "FAILED";

function checkSameAttempt(first: { providerReference: string; status: PaymentFact["status"] },
  next: typeof first, referenceCode: string, statusCode: string) {
  if (first.providerReference !== next.providerReference) no(referenceCode);
  if (terminal(first.status) && terminal(next.status) && first.status !== next.status) no(statusCode);
}

/** A runnable adapter acceptance contract, NOT a durable billing engine.
 * Only explicitly selected FAKE/SANDBOX identities are accepted. A sandbox
 * caller must supply its own approved fixture and adapter; this repository
 * ships no real provider, secret loader, network client or runtime mount.
 * Successful adapter facts NEVER activate plans, issue rewards or mutate DBs.
 */
export async function runPaymentCapabilityAcceptance(adapter: PaymentAdapter, fixture: PaymentAcceptanceFixture) {
  const expected = paymentIdentitySchema.parse(fixture.expectedIdentity);
  if (expected.environment === "LIVE" || adapter.identity.environment === "LIVE") no("LIVE_ACCEPTANCE_FORBIDDEN");
  assertPaymentIdentity(expected, adapter.identity);
  const paymentCommand = paymentCommandSchema.parse(fixture.payment);
  const cases: PaymentAcceptanceCase[] = [];
  let observedPayment: PaymentFact | null = null, confirmedPayment: PaymentFact | null = null, originalRenewal: RenewalFact | null = null;
  async function check(name: string, action: () => Promise<{ outcome: "UNKNOWN"; code: string } | void>) {
    try {
      const result = await action();
      cases.push({ name, ...(result ?? { outcome: "PASS", code: "NORMALIZED_CONTRACT_CONFIRMED" }) });
    } catch (error) {
      cases.push({ name, outcome: "FAIL", code: error instanceof PaymentAdapterError ? error.code : "ADAPTER_CONTRACT_ERROR" });
    }
  }
  // Transport errors carry no success/failure fact. Query the original platform
  // reference once, never create a replacement intent after a lost response.
  async function external<T>(call: () => Promise<T>): Promise<T | null> {
    try { return await call(); } catch { return null; }
  }
  await check("payment-original-reference-and-idempotency", async () => {
    const submitted = await external(() => adapter.createPayment(paymentCommand));
    const first = submitted === null ? null : bindPayment(expected, paymentCommand, submitted);
    const lookedUp = await external(() => adapter.lookupPayment(paymentCommand.orderReference));
    if (!lookedUp) return unknown("PAYMENT_LOOKUP_UNRESOLVED");
    const payment = bindPayment(expected, paymentCommand, lookedUp);
    if (first) checkSameAttempt(first, payment, "PAYMENT_REFERENCE_CHANGED", "PAYMENT_TERMINAL_STATUS_CONFLICT");
    observedPayment = payment;
    if (payment.status !== "SUCCEEDED") return unknown("PAYMENT_NOT_CONFIRMED");
    // Repeat the identical key/body only after original success is confirmed.
    const repeated = await external(() => adapter.createPayment(paymentCommand));
    if (!repeated) return unknown("IDEMPOTENCY_NOT_CONFIRMED");
    const replay = bindPayment(expected, paymentCommand, repeated);
    checkSameAttempt(payment, replay, "PAYMENT_IDEMPOTENCY_FAILED", "PAYMENT_TERMINAL_STATUS_CONFLICT");
    if (replay.status !== "SUCCEEDED") return unknown("PAYMENT_REPLAY_NOT_CONFIRMED");
    confirmedPayment = payment;
  });
  await check("partial-refund-original-reference-and-idempotency", async () => {
    if (!confirmedPayment) return unknown("ORIGINAL_PAYMENT_NOT_CONFIRMED");
    const remaining = refundableRemainder(confirmedPayment.amount, 0, 0);
    if (!Number.isSafeInteger(fixture.refund.amount) || fixture.refund.amount <= 0 || fixture.refund.amount > remaining) no("REFUND_RESERVATION_INVALID");
    const command = { ...fixture.refund, paymentReference: confirmedPayment.providerReference, currency: "TWD" as const };
    const raw = await external(() => adapter.createRefund(command));
    const first = raw === null ? null : bindRefund(expected, command, raw);
    const lookedUp = await external(() => adapter.lookupRefund(command.refundReference));
    if (!lookedUp) return unknown("REFUND_LOOKUP_UNRESOLVED");
    const fact = bindRefund(expected, command, lookedUp);
    if (first) checkSameAttempt(first, fact, "REFUND_REFERENCE_CHANGED", "REFUND_TERMINAL_STATUS_CONFLICT");
    if (fact.status !== "SUCCEEDED") return unknown("REFUND_NOT_CONFIRMED_RESERVATION_RETAINED");
    const repeated = await external(() => adapter.createRefund(command));
    if (!repeated) return unknown("REFUND_IDEMPOTENCY_NOT_CONFIRMED");
    const replay = bindRefund(expected, command, repeated);
    checkSameAttempt(fact, replay, "REFUND_IDEMPOTENCY_FAILED", "REFUND_TERMINAL_STATUS_CONFLICT");
    if (replay.status !== "SUCCEEDED") return unknown("REFUND_REPLAY_NOT_CONFIRMED_RESERVATION_RETAINED");
  });
  await check("reward-renewal-postponement-without-new-authorization", async () => {
    const raw = await external(() => adapter.lookupRenewal(fixture.renewal.authorizationReference));
    if (!raw) return unknown("RENEWAL_SOURCE_UNAVAILABLE");
    // Bind the baseline to the independently supplied target authorization.
    originalRenewal = bindRenewal(expected, { ...raw, authorizationReference: fixture.renewal.authorizationReference }, raw);
    if (originalRenewal.status !== "ACTIVE" || !originalRenewal.nextChargeAt) return unknown("ACTIVE_RENEWAL_NOT_CONFIRMED");
    const command = rescheduleCommandSchema.parse({ requestKey: fixture.renewal.rescheduleKey,
      authorizationReference: fixture.renewal.authorizationReference, nextChargeAt: fixture.renewal.nextChargeAt });
    if (Date.parse(command.nextChargeAt) <= Date.parse(originalRenewal.nextChargeAt)) no("POSTPONEMENT_MUST_BE_LATER");
    const submitted = await external(() => adapter.rescheduleRenewal(command));
    if (submitted) bindRenewal(expected, originalRenewal, submitted);
    const lookedUp = await external(() => adapter.lookupRenewal(command.authorizationReference));
    if (!lookedUp) return unknown("POSTPONEMENT_LOOKUP_UNRESOLVED_NO_REWARD_CONSUMED");
    const fact = bindRenewal(expected, originalRenewal, lookedUp);
    if (fact.status !== "ACTIVE" || fact.nextChargeAt !== command.nextChargeAt)
      return unknown("POSTPONEMENT_NOT_CONFIRMED_NO_REWARD_CONSUMED");
  });
  await check("renewal-cancellation-and-original-lookup", async () => {
    if (!originalRenewal) return unknown("RENEWAL_SOURCE_UNAVAILABLE");
    const command = renewalCommandSchema.parse({ requestKey: fixture.renewal.cancelKey,
      authorizationReference: fixture.renewal.authorizationReference });
    const submitted = await external(() => adapter.cancelRenewal(command));
    if (submitted) bindRenewal(expected, originalRenewal, submitted);
    const lookedUp = await external(() => adapter.lookupRenewal(command.authorizationReference));
    if (!lookedUp) return unknown("CANCELLATION_LOOKUP_UNRESOLVED");
    const fact = bindRenewal(expected, originalRenewal, lookedUp);
    if (fact.status !== "CANCELLED") return unknown("CANCELLATION_NOT_CONFIRMED");
    const repeated = await external(() => adapter.cancelRenewal(command));
    if (!repeated) return unknown("CANCELLATION_IDEMPOTENCY_NOT_CONFIRMED");
    if (bindRenewal(expected, originalRenewal, repeated).status !== "CANCELLED") no("CANCELLED_AUTHORIZATION_REOPENED");
  });
  await check("webhook-signature-and-bound-fact", async () => {
    if (!fixture.signedEvent) return unknown("SIGNED_FIXTURE_UNAVAILABLE");
    const event = fixture.signedEvent();
    const invalid = await adapter.verifyPaymentEvent(event.body, "invalid-signature");
    if (invalid.verified) no("INVALID_SIGNATURE_ACCEPTED");
    const verified = await adapter.verifyPaymentEvent(event.body, event.signature);
    if (!verified.verified || typeof verified.eventReference !== "string" || !verified.eventReference.trim() || verified.eventReference.length > 200) {
      return no("VALID_SIGNED_EVENT_NOT_VERIFIED");
    }
    const fact = bindPayment(expected, paymentCommand, verified.fact);
    if (observedPayment) checkSameAttempt(observedPayment, fact, "WEBHOOK_PAYMENT_REFERENCE_CHANGED", "PAYMENT_TERMINAL_STATUS_CONFLICT");
    // Signature validation is not a durable event inbox or entitlement effect.
  });
  const failed = cases.some(value => value.outcome === "FAIL"), incomplete = cases.some(value => value.outcome === "UNKNOWN");
  return {
    evidenceLevel: expected.environment === "FAKE" ? "FAKE_FIXTURE_ONLY" as const : "SANDBOX_CONTRACT_ONLY" as const,
    result: failed ? "FAILED" as const : incomplete ? "INCOMPLETE" as const : "CONTRACT_PASSED" as const,
    identity: expected, cases, livePaymentsEnabled: false,
    entitlementActivation: "NOT_IMPLEMENTED" as const, durableIntentAndRefundLedger: "NOT_IMPLEMENTED" as const,
    durableWebhookDeduplication: "NOT_IMPLEMENTED" as const, referralRewardIssued: false, rewardsConsumed: false,
  };
}
