import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { createFakePaymentAdapter } from "../src/modules/billing/fake-payment-adapter.js";
import { runPaymentCapabilityAcceptance, type PaymentAcceptanceFixture } from "../src/modules/billing/payment-capability-harness.js";

function scenario(mode: "CONFIRMED" | "UNKNOWN" = "CONFIRMED", options = {}) {
  const fake = createFakePaymentAdapter(mode, options);
  const payment = { requestKey: randomUUID(), orderReference: "exercise-order", amount: 199, currency: "TWD" as const };
  const fixture: PaymentAcceptanceFixture = {
    expectedIdentity: { provider: "isolated-fake", environment: "FAKE", merchantReference: "fixture-merchant" },
    payment,
    refund: { requestKey: randomUUID(), refundReference: "exercise-partial-refund", amount: 75 },
    renewal: { authorizationReference: "fixture-renewal", nextChargeAt: "2030-02-07T02:00:00.000Z",
      rescheduleKey: randomUUID(), cancelKey: randomUUID() },
    signedEvent: () => fake.signEvent(payment.orderReference),
  };
  return { fake, fixture };
}

test("confirmed FAKE capabilities use original references and never activate entitlements or rewards", async () => {
  const { fake, fixture } = scenario();
  const result = await runPaymentCapabilityAcceptance(fake.adapter, fixture);
  expect(result).toMatchObject({ evidenceLevel: "FAKE_FIXTURE_ONLY", result: "CONTRACT_PASSED", livePaymentsEnabled: false,
    entitlementActivation: "NOT_IMPLEMENTED", durableIntentAndRefundLedger: "NOT_IMPLEMENTED",
    durableWebhookDeduplication: "NOT_IMPLEMENTED", referralRewardIssued: false, rewardsConsumed: false });
  expect(result.cases.map(({ outcome }) => outcome)).toEqual(["PASS", "PASS", "PASS", "PASS", "PASS"]);
  expect(fake.diagnostics).toEqual({ payments: 1, paymentQueries: 1, refunds: 1, reschedules: 1, cancellations: 1 });
  await expect(fake.adapter.lookupRenewal(fixture.renewal.authorizationReference)).resolves.toMatchObject({ status: "CANCELLED", nextChargeAt: null });
});

test("unknown payment looks up the original reference once and does not retry checkout or refund", async () => {
  const { fake, fixture } = scenario("UNKNOWN");
  const createPayment = vi.spyOn(fake.adapter, "createPayment");
  const lookup = vi.spyOn(fake.adapter, "lookupPayment");
  const result = await runPaymentCapabilityAcceptance(fake.adapter, fixture);
  expect(result).toMatchObject({ result: "INCOMPLETE", referralRewardIssued: false, rewardsConsumed: false, entitlementActivation: "NOT_IMPLEMENTED" });
  expect(result.cases).toEqual(expect.arrayContaining([
    { name: "payment-original-reference-and-idempotency", outcome: "UNKNOWN", code: "PAYMENT_NOT_CONFIRMED" },
    { name: "partial-refund-original-reference-and-idempotency", outcome: "UNKNOWN", code: "ORIGINAL_PAYMENT_NOT_CONFIRMED" },
  ]));
  expect(createPayment).toHaveBeenCalledExactlyOnceWith(fixture.payment);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(fixture.payment.orderReference);
  expect(fake.diagnostics.refunds).toBe(0);
});

test("wrong merchant and LIVE contexts are refused before any adapter call", async () => {
  const { fake, fixture } = scenario();
  const createPayment = vi.spyOn(fake.adapter, "createPayment");
  await expect(runPaymentCapabilityAcceptance(fake.adapter, {
    ...fixture, expectedIdentity: { ...fixture.expectedIdentity, merchantReference: "another-fixture-merchant" },
  })).rejects.toMatchObject({ code: "PROVIDER_CONTEXT_MISMATCH" });
  await expect(runPaymentCapabilityAcceptance({ ...fake.adapter, identity: { ...fake.adapter.identity, environment: "LIVE" } }, fixture))
    .rejects.toMatchObject({ code: "LIVE_ACCEPTANCE_FORBIDDEN" });
  expect(createPayment).not.toHaveBeenCalled();
});

test("a payment fact with the wrong amount fails binding and is not used to refund", async () => {
  const { fake, fixture } = scenario();
  const createPayment = fake.adapter.createPayment;
  const wrongAmount = { ...fake.adapter, async createPayment(command: typeof fixture.payment) {
    const fact = await createPayment(command);
    return { ...fact, amount: fact.amount + 1 };
  } };
  const result = await runPaymentCapabilityAcceptance(wrongAmount, fixture);
  expect(result.result).toBe("FAILED");
  expect(result.cases).toContainEqual({ name: "payment-original-reference-and-idempotency", outcome: "FAIL", code: "PAYMENT_BINDING_MISMATCH" });
  expect(fake.diagnostics.refunds).toBe(0);
});

test.each([
  { attempt: { providerReference: "unrelated-attempt" }, code: "PAYMENT_REFERENCE_CHANGED", modifyLookup: true },
  { attempt: { status: "FAILED" as const }, code: "PAYMENT_TERMINAL_STATUS_CONFLICT", modifyLookup: true },
  { attempt: { providerReference: "second-attempt" }, code: "PAYMENT_IDEMPOTENCY_FAILED", modifyLookup: false },
])("does not send a refund after $code", async ({ attempt, code, modifyLookup }) => {
  const { fake, fixture } = scenario();
  const { createPayment, lookupPayment } = fake.adapter;
  let creates = 0;
  const report = await runPaymentCapabilityAcceptance({
    ...fake.adapter,
    async createPayment(command) {
      const fact = await createPayment(command);
      return ++creates > 1 && !modifyLookup ? { ...fact, ...attempt } : fact;
    },
    async lookupPayment(reference) {
      const fact = await lookupPayment(reference);
      return fact && modifyLookup ? { ...fact, ...attempt } : fact;
    },
  }, fixture);
  expect(report.cases).toEqual(expect.arrayContaining([
    { name: "payment-original-reference-and-idempotency", outcome: "FAIL", code },
    { name: "partial-refund-original-reference-and-idempotency", outcome: "UNKNOWN", code: "ORIGINAL_PAYMENT_NOT_CONFIRMED" },
  ]));
  expect(fake.diagnostics.refunds).toBe(0);
});

test("a lost response is recovered by lookup and identical retransmission without a second payment", async () => {
  const { fake, fixture } = scenario();
  const createPayment = fake.adapter.createPayment;
  const calls = vi.fn(async (command: typeof fixture.payment) => {
    const fact = await createPayment(command);
    if (calls.mock.calls.length === 1) throw new Error("Fictional response loss after commit");
    return fact;
  });
  const result = await runPaymentCapabilityAcceptance({ ...fake.adapter, createPayment: calls }, fixture);
  expect(result.result).toBe("CONTRACT_PASSED");
  expect(calls.mock.calls).toEqual([[fixture.payment], [fixture.payment]]);
  expect(fake.diagnostics).toMatchObject({ payments: 1, paymentQueries: 1, refunds: 1 });
  await expect(createPayment({ ...fixture.payment, amount: 200 })).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  expect(fake.diagnostics.payments).toBe(1);
});

test("an unknown partial refund retains its reservation and blocks over-refund", async () => {
  const { fake, fixture } = scenario("CONFIRMED", { refundUnknown: true });
  const result = await runPaymentCapabilityAcceptance(fake.adapter, fixture);
  expect(result.result).toBe("INCOMPLETE");
  expect(result.cases).toContainEqual({ name: "partial-refund-original-reference-and-idempotency", outcome: "UNKNOWN",
    code: "REFUND_NOT_CONFIRMED_RESERVATION_RETAINED" });
  const original = await fake.adapter.lookupPayment(fixture.payment.orderReference);
  await expect(fake.adapter.createRefund({ requestKey: randomUUID(), refundReference: "over-reservation",
    paymentReference: original!.providerReference, amount: 125, currency: "TWD" })).rejects.toMatchObject({ code: "REFUND_EXCEEDS_PAYMENT" });
  expect(fake.diagnostics.refunds).toBe(1);
});
