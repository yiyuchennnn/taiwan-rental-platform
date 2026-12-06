import { expect, test } from "vitest";
import { reconcilePaymentEvidence, type ReconciliationStatement } from "../src/modules/billing/payment-reconciliation.js";

const identity = { provider: "isolated-fake", environment: "FAKE" as const, merchantReference: "fixture-merchant" };
const scope = { identity, batchReference: "fixture-batch", asOf: "2030-02-01T00:00:00Z" };
const payment = { identity, orderReference: "order-1", providerReference: "charge-1", amount: 199,
  currency: "TWD" as const, status: "SUCCEEDED" as const };
const priorFailure = { ...payment, providerReference: "failed-attempt-1", status: "FAILED" as const };
const refund = { identity, refundReference: "refund-1", providerReference: "merchant-refund-1", paymentReference: "charge-1",
  amount: 75, currency: "TWD" as const, status: "SUCCEEDED" as const };
const dispute = { identity, disputeReference: "dispute-1", paymentReference: "charge-1", amount: 8,
  currency: "TWD" as const, status: "DEBITED" as const };

function ledger(changes: Partial<ReconciliationStatement> = {}): ReconciliationStatement {
  return { ...scope, evidence: "PLATFORM_LEDGER", coverage: "COMPLETE", payments: [payment, priorFailure],
    refunds: [refund], disputes: [dispute], ...changes };
}

function merchant(changes: Partial<ReconciliationStatement> = {}): ReconciliationStatement {
  return ledger({ evidence: "MERCHANT_REPORT", ...changes });
}

test("matches a complete cohort including known failed retry, partial refund and debited dispute", () => {
  expect(reconcilePaymentEvidence(scope, ledger(), merchant({ payments: [priorFailure, payment] })))
    .toEqual({ status: "MATCHED", compared: 4, issues: [] });
});

test("keeps unknown and missing merchant results unresolved without counting a partial report as complete", () => {
  const result = reconcilePaymentEvidence(scope, ledger(), merchant({ coverage: "PARTIAL",
    refunds: [{ ...refund, status: "UNKNOWN" }], disputes: [] }));
  expect(result).toEqual({ status: "UNRESOLVED", compared: 3, issues: expect.arrayContaining([
    { code: "PARTIAL_EVIDENCE", severity: "UNRESOLVED", source: "MERCHANT_REPORT" },
    { code: "OUTCOME_UNRESOLVED", severity: "UNRESOLVED", kind: "REFUND", reference: "refund-1" },
    { code: "MERCHANT_RECORD_MISSING", severity: "UNRESOLVED", kind: "DISPUTE", reference: "dispute-1" },
  ]) });
});

test("flags unrecorded external charges, contradictory results and mismatched bindings", () => {
  const result = reconcilePaymentEvidence(scope, ledger(), merchant({
    payments: [{ ...payment, amount: 200 }, priorFailure, { ...payment, orderReference: "order-2", providerReference: "charge-2" }],
    refunds: [{ ...refund, status: "FAILED" }],
  }));
  expect(result.status).toBe("MISMATCHED");
  expect(result.issues).toEqual(expect.arrayContaining([
    { code: "BINDING_MISMATCH", severity: "MISMATCHED", kind: "PAYMENT", reference: "order-1" },
    { code: "OUTCOME_CONFLICT", severity: "MISMATCHED", kind: "REFUND", reference: "refund-1" },
    { code: "PLATFORM_RECORD_MISSING", severity: "MISMATCHED", kind: "PAYMENT", reference: "order-2" },
  ]));
});

test("flags duplicate, second unconfirmed payment, and combined refund/dispute overhang even when both sources agree", () => {
  const statement = {
    payments: [payment, payment, { ...payment, providerReference: "ambiguous-attempt", status: "PENDING" as const }],
    refunds: [{ ...refund, status: "PENDING" as const }],
    disputes: [{ ...dispute, amount: 125 }],
  };
  const report = reconcilePaymentEvidence(scope, ledger(statement), merchant(statement));
  expect(report.status).toBe("MISMATCHED");
  expect(report.issues.map(issue => issue.code)).toEqual(expect.arrayContaining([
    "DUPLICATE_PROVIDER_REFERENCE", "MULTIPLE_ACTIVE_PAYMENT_ATTEMPTS", "EXCEEDS_ORIGINAL_PAYMENT",
  ]));
});

test("isolates merchants, currencies, evidence origins and cutoffs", () => {
  expect(() => reconcilePaymentEvidence(scope, ledger(), merchant({ identity: { ...identity, environment: "SANDBOX" } })))
    .toThrow("PROVIDER_CONTEXT_MISMATCH");
  expect(() => reconcilePaymentEvidence(scope, ledger(), merchant({ refunds: [{ ...refund, identity: { ...identity, merchantReference: "different" } }] })))
    .toThrow("PROVIDER_CONTEXT_MISMATCH");
  expect(() => reconcilePaymentEvidence(scope, ledger(), { ...merchant(), payments: [{ ...payment, currency: "USD" }] }))
    .toThrow("INVALID_RECONCILIATION_EVIDENCE");
  expect(() => reconcilePaymentEvidence(scope, ledger(), ledger())).toThrow("RECONCILIATION_EVIDENCE_SOURCE_MISMATCH");
  expect(() => reconcilePaymentEvidence(scope, ledger(), merchant({ asOf: "2030-02-02T00:00:00Z" })))
    .toThrow("RECONCILIATION_SCOPE_MISMATCH");
});

test("requires original success evidence and reports empty snapshots separately", () => {
  const missingParent = { payments: [], refunds: [refund], disputes: [] };
  const missingResult = reconcilePaymentEvidence(scope, ledger(missingParent), merchant(missingParent));
  expect(missingResult.status).toBe("UNRESOLVED");
  expect(missingResult.issues.every(issue => issue.code === "PARENT_PAYMENT_MISSING")).toBe(true);
  const empty = { payments: [], refunds: [], disputes: [] };
  expect(reconcilePaymentEvidence(scope, ledger(empty), merchant(empty))).toMatchObject({ status: "UNRESOLVED", compared: 0,
    issues: [{ code: "NO_ENTRIES", severity: "UNRESOLVED" }] });
});
