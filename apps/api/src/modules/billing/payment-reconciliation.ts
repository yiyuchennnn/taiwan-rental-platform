import { z } from "zod";
import {
  PaymentAdapterError, assertPaymentIdentity, paymentAmountSchema, paymentFactSchema,
  paymentIdentitySchema, paymentReferenceSchema, refundFactSchema,
} from "./payment-adapter.js";

const scopeSchema = z.object({
  identity: paymentIdentitySchema,
  batchReference: paymentReferenceSchema,
  asOf: z.iso.datetime(),
}).strict();
const disputeFact = z.object({
  identity: paymentIdentitySchema,
  disputeReference: paymentReferenceSchema,
  paymentReference: paymentReferenceSchema,
  amount: paymentAmountSchema.positive(),
  currency: z.literal("TWD"),
  status: z.enum(["PENDING", "UNKNOWN", "DEBITED", "RELEASED"]),
}).strict();
const statementSchema = scopeSchema.extend({
  evidence: z.enum(["PLATFORM_LEDGER", "MERCHANT_REPORT"]),
  coverage: z.enum(["COMPLETE", "PARTIAL"]),
  payments: z.array(paymentFactSchema.extend({ amount: paymentAmountSchema.positive() })),
  refunds: z.array(refundFactSchema.extend({ amount: paymentAmountSchema.positive() })),
  disputes: z.array(disputeFact),
});
export type ReconciliationStatement = z.infer<typeof statementSchema>;

type Kind = "PAYMENT" | "REFUND" | "DISPUTE";
type Source = ReconciliationStatement["evidence"];
type IssueCode = "PARTIAL_EVIDENCE" | "NO_ENTRIES" | "DUPLICATE_REFERENCE" | "DUPLICATE_PROVIDER_REFERENCE" |
  "MULTIPLE_ACTIVE_PAYMENT_ATTEMPTS" | "PARENT_PAYMENT_MISSING" | "PARENT_PAYMENT_UNCONFIRMED" | "EXCEEDS_ORIGINAL_PAYMENT" |
  "MERCHANT_RECORD_MISSING" | "PLATFORM_RECORD_MISSING" | "BINDING_MISMATCH" |
  "OUTCOME_UNRESOLVED" | "OUTCOME_CONFLICT";
interface Issue {
  severity: "UNRESOLVED" | "MISMATCHED";
  code: IssueCode;
  source?: Source;
  kind?: Kind;
  reference?: string;
}
interface Entry {
  kind: Kind;
  reference: string;
  providerReference: string;
  parentReference: string | null;
  amount: number;
  status: "PENDING" | "UNKNOWN" | "SUCCEEDED" | "FAILED" | "DEBITED" | "RELEASED";
}

function statementEntries(statement: ReconciliationStatement): Entry[] {
  const { identity } = statement;
  return [
    ...statement.payments.map(payment => {
      assertPaymentIdentity(identity, payment.identity);
      return { kind: "PAYMENT" as const, reference: payment.orderReference,
        providerReference: payment.providerReference, parentReference: null,
        amount: payment.amount, status: payment.status };
    }),
    ...statement.refunds.map(refund => {
      assertPaymentIdentity(identity, refund.identity);
      return { kind: "REFUND" as const, reference: refund.refundReference,
        providerReference: refund.providerReference, parentReference: refund.paymentReference,
        amount: refund.amount, status: refund.status };
    }),
    ...statement.disputes.map(dispute => {
      assertPaymentIdentity(identity, dispute.identity);
      return { kind: "DISPUTE" as const, reference: dispute.disputeReference,
        providerReference: dispute.disputeReference, parentReference: dispute.paymentReference,
        amount: dispute.amount, status: dispute.status };
    }),
  ];
}

const pending = (status: Entry["status"]) => status === "PENDING" || status === "UNKNOWN";
const inactive = (status: Entry["status"]) => status === "FAILED" || status === "RELEASED";
const key = (kind: Kind, reference: string) => `${kind}:${reference}`;

function indexStatement(statement: ReconciliationStatement, issues: Issue[]) {
  const byReference = new Map<string, Entry>();
  const byProvider = new Map<string, Entry>();
  const activeOrders = new Set<string>();
  for (const entry of statementEntries(statement)) {
    const providerKey = key(entry.kind, entry.providerReference);
    // A retry after a confirmed failure can share the platform order reference.
    const referenceKey = entry.kind === "PAYMENT" ? providerKey : key(entry.kind, entry.reference);
    const identity = { kind: entry.kind, reference: entry.reference, source: statement.evidence };
    if (byProvider.has(providerKey)) {
      issues.push({ ...identity, severity: "MISMATCHED", code: "DUPLICATE_PROVIDER_REFERENCE" });
      continue;
    }
    if (byReference.has(referenceKey)) {
      issues.push({ ...identity, severity: "MISMATCHED", code: "DUPLICATE_REFERENCE" });
      continue;
    }
    byReference.set(referenceKey, entry);
    byProvider.set(providerKey, entry);
    if (entry.kind === "PAYMENT" && !inactive(entry.status)) {
      if (activeOrders.has(entry.reference)) {
        issues.push({ ...identity, severity: "MISMATCHED", code: "MULTIPLE_ACTIVE_PAYMENT_ATTEMPTS" });
      }
      activeOrders.add(entry.reference);
    }
  }

  const covered = new Map<string, bigint>();
  for (const entry of byReference.values()) {
    if (entry.parentReference === null) continue;
    const parent = byProvider.get(key("PAYMENT", entry.parentReference));
    const identity = { kind: entry.kind, reference: entry.reference, source: statement.evidence };
    if (!parent) {
      issues.push({ ...identity, severity: "UNRESOLVED", code: "PARENT_PAYMENT_MISSING" });
      continue;
    }
    if (inactive(entry.status)) continue;
    if (parent.status !== "SUCCEEDED") {
      issues.push({ ...identity, severity: pending(parent.status) ? "UNRESOLVED" : "MISMATCHED",
        code: "PARENT_PAYMENT_UNCONFIRMED" });
      continue;
    }
    // Refund reservations and disputes both count against the available original payment.
    const used = (covered.get(parent.providerReference) ?? 0n) + BigInt(entry.amount);
    covered.set(parent.providerReference, used);
    if (used > BigInt(parent.amount)) {
      issues.push({ ...identity, severity: "MISMATCHED", code: "EXCEEDS_ORIGINAL_PAYMENT" });
    }
  }
  return byReference;
}

/** Compare independent, normalized transaction evidence for the same closed cohort.
 * The caller verifies report provenance and includes each original payment and all
 * related refund/dispute records as of the supplied cutoff, even if they span dates.
 * A result grants no entitlement, triggers no retries and proves no bank payout.
 */
export function reconcilePaymentEvidence(scopeInput: unknown, ledgerInput: unknown, merchantInput: unknown) {
  const scope = scopeSchema.safeParse(scopeInput);
  const ledger = statementSchema.safeParse(ledgerInput);
  const merchant = statementSchema.safeParse(merchantInput);
  if (!scope.success || !ledger.success || !merchant.success) throw new PaymentAdapterError("INVALID_RECONCILIATION_EVIDENCE");
  if (ledger.data.evidence !== "PLATFORM_LEDGER" || merchant.data.evidence !== "MERCHANT_REPORT") {
    throw new PaymentAdapterError("RECONCILIATION_EVIDENCE_SOURCE_MISMATCH");
  }

  const issues: Issue[] = [];
  for (const statement of [ledger.data, merchant.data]) {
    assertPaymentIdentity(scope.data.identity, statement.identity);
    if (scope.data.batchReference !== statement.batchReference || scope.data.asOf !== statement.asOf) {
      throw new PaymentAdapterError("RECONCILIATION_SCOPE_MISMATCH");
    }
    if (statement.coverage === "PARTIAL") {
      issues.push({ severity: "UNRESOLVED", code: "PARTIAL_EVIDENCE", source: statement.evidence });
    }
  }

  const local = indexStatement(ledger.data, issues);
  const remote = indexStatement(merchant.data, issues);
  if (local.size === 0 && remote.size === 0) issues.push({ severity: "UNRESOLVED", code: "NO_ENTRIES" });
  let compared = 0;
  for (const [referenceKey, entry] of local) {
    const counterpart = remote.get(referenceKey);
    const identity = { kind: entry.kind, reference: entry.reference };
    if (!counterpart) {
      issues.push({ ...identity, severity: "UNRESOLVED", code: "MERCHANT_RECORD_MISSING" });
      continue;
    }
    compared++;
    if (entry.reference !== counterpart.reference || entry.amount !== counterpart.amount || entry.providerReference !== counterpart.providerReference ||
        entry.parentReference !== counterpart.parentReference) {
      issues.push({ ...identity, severity: "MISMATCHED", code: "BINDING_MISMATCH" });
    } else if (pending(entry.status) || pending(counterpart.status)) {
      issues.push({ ...identity, severity: "UNRESOLVED", code: "OUTCOME_UNRESOLVED" });
    } else if (entry.status !== counterpart.status) {
      issues.push({ ...identity, severity: "MISMATCHED", code: "OUTCOME_CONFLICT" });
    }
  }
  for (const [referenceKey, entry] of remote) {
    if (!local.has(referenceKey)) {
      const severity = ledger.data.coverage === "COMPLETE" && !pending(entry.status) ? "MISMATCHED" : "UNRESOLVED";
      issues.push({ kind: entry.kind, reference: entry.reference, severity, code: "PLATFORM_RECORD_MISSING" });
    }
  }
  return {
    status: issues.some(issue => issue.severity === "MISMATCHED") ? "MISMATCHED" as const
      : issues.length > 0 ? "UNRESOLVED" as const : "MATCHED" as const,
    compared,
    issues,
  };
}
