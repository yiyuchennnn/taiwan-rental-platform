import { deepStrictEqual, equal } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createFakePaymentAdapter } from "../src/modules/billing/fake-payment-adapter.js";
import { runPaymentCapabilityAcceptance } from "../src/modules/billing/payment-capability-harness.js";
import { reconcilePaymentEvidence, type ReconciliationStatement } from "../src/modules/billing/payment-reconciliation.js";

async function rehearse(mode: "CONFIRMED" | "UNKNOWN") {
  const fake = createFakePaymentAdapter(mode);
  const orderReference = "isolated-rehearsal-order";
  const expectedIdentity = { provider: "isolated-fake", environment: "FAKE" as const, merchantReference: "fixture-merchant" };
  const report = await runPaymentCapabilityAcceptance(fake.adapter, {
    expectedIdentity,
    payment: { requestKey: randomUUID(), orderReference, amount: 199, currency: "TWD" },
    refund: { requestKey: randomUUID(), refundReference: "isolated-rehearsal-refund", amount: 75 },
    renewal: { authorizationReference: "fixture-renewal", nextChargeAt: "2030-02-07T02:00:00.000Z",
      rescheduleKey: randomUUID(), cancelKey: randomUUID() },
    signedEvent: () => fake.signEvent(orderReference),
  });
  equal(report.evidenceLevel, "FAKE_FIXTURE_ONLY");
  equal(report.livePaymentsEnabled, false);
  equal(report.entitlementActivation, "NOT_IMPLEMENTED");
  equal(report.referralRewardIssued, false);
  equal(report.rewardsConsumed, false);
  equal(report.result, mode === "CONFIRMED" ? "CONTRACT_PASSED" : "INCOMPLETE");
  deepStrictEqual(report.cases.map(result => result.outcome), mode === "CONFIRMED"
    ? ["PASS", "PASS", "PASS", "PASS", "PASS"] : ["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", "PASS"]);
  equal(fake.diagnostics.payments, 1);
  equal(fake.diagnostics.paymentQueries, 1);
  equal(fake.diagnostics.refunds, mode === "CONFIRMED" ? 1 : 0);

  const scope = { identity: expectedIdentity, batchReference: "isolated-rehearsal", asOf: "2030-02-07T02:00:00Z" };
  const ledger: ReconciliationStatement = {
    ...scope, evidence: "PLATFORM_LEDGER", coverage: "COMPLETE", disputes: [],
    payments: [{ identity: expectedIdentity, orderReference, providerReference: "fake-payment-1", amount: 199,
      currency: "TWD", status: mode === "CONFIRMED" ? "SUCCEEDED" : "UNKNOWN" }],
    refunds: mode === "CONFIRMED" ? [{ identity: expectedIdentity, refundReference: "isolated-rehearsal-refund",
      providerReference: "fake-refund-1", paymentReference: "fake-payment-1", amount: 75, currency: "TWD", status: "SUCCEEDED" }] : [],
  };
  const statement: ReconciliationStatement = { ...scope, evidence: "MERCHANT_REPORT", coverage: "COMPLETE", ...fake.transactionFacts() };
  const reconciliation = reconcilePaymentEvidence(scope, ledger, statement);
  equal(reconciliation.status, mode === "CONFIRMED" ? "MATCHED" : "UNRESOLVED");
  const mismatchedAmount = reconcilePaymentEvidence(scope, ledger, { ...statement,
    payments: statement.payments.map(payment => ({ ...payment, amount: payment.amount + 1 })),
  });
  equal(mismatchedAmount.status, "MISMATCHED");
  equal(mismatchedAmount.issues[0]?.code, "BINDING_MISMATCH");
  return { mode, ...report, operations: { ...fake.diagnostics }, reconciliation, amountMismatchDetected: true };
}

const confirmed = await rehearse("CONFIRMED");
const unresolved = await rehearse("UNKNOWN");
console.log(JSON.stringify({
  scope: "FAKE_FIXTURE_ONLY",
  summary: { confirmedCases: confirmed.cases.length, unresolvedCases: unresolved.cases.filter(entry => entry.outcome === "UNKNOWN").length,
    livePaymentsEnabled: false, entitlementActivation: "NOT_IMPLEMENTED",
    reconciliation: [confirmed.reconciliation.status, unresolved.reconciliation.status, "MISMATCHED"] },
  scenarios: [confirmed, unresolved],
}, null, 2));
