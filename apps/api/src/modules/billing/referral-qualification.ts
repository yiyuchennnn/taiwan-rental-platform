/**
 * R06 initial referral establishment policy, over authoritative server facts.
 *
 * This is a proposal, NOT a reward grant, approval, payment verifier or claim.
 * The persistence caller must read complete first-payment/member histories and
 * reward ledgers in a consistent transaction, serialize each affected referrer
 * and ORIGINAL Taiwan year, recheck current case facts, and atomically persist
 * proposals with unique event/member constraints, Audit and Outbox. Independent
 * calls over stale snapshots do not prevent concurrent over-allocation.
 *
 * Established records are never displaced or revoked here. Relationship
 * corrections, appeals, authorized revocation, compensation and claim/schedule
 * coordination require their own recorded commands; none is inferred here.
 * No plan price, payment provider, storage capacity or new approval is needed.
 */

export const REFERRAL_WAIT_MILLISECONDS = 14 * 86_400_000;
export const REFERRAL_ANNUAL_LIMIT = 12;
export const REFERRAL_BASIC_SECONDS = 604_800;

export type ReferralRelationship =
  | "VERIFIED_AT_REGISTRATION"
  | "PENDING_REVIEW"
  | "NO_REGISTRATION_EVIDENCE"
  | "CONFIRMED_INVALID";

/** Classification concerns ONLY the original first-payment source. Pure
 * excess-charge corrections and unrelated later refunds do not invalidate it.
 * A service refund approval is effective before the provider pays it out.
 * Resolved/withdrawn cases may be CLEAR only after transaction/service validity
 * was authoritatively rechecked; a UI action or received webhook is not proof.
 */
export type ReferralPaymentReview =
  | "CLEAR"
  | "INQUIRY_OR_RENEWAL_CANCEL_ONLY"
  | "EXCESS_CORRECTION_OR_UNRELATED_REFUND"
  | "PENDING_FIRST_PAYMENT_CASE"
  | "APPROVED_FIRST_PAYMENT_SERVICE_REFUND"
  | "FIRST_PAYMENT_INVALID"
  | "UNKNOWN";

export interface ReferralFirstPayment {
  readonly paymentId: string;
  /** FIRST_PLAN_PURCHASE requires complete prior payment history, not merely
   * the earliest transaction currently present in a webhook batch. */
  readonly kind: "FIRST_PLAN_PURCHASE" | "RENEWAL_OR_UPGRADE" | "FREE_OR_GRANT";
  readonly status: "CONFIRMED" | "PENDING" | "FAILED";
  readonly paidMinor: bigint;
  /** Trusted original success instant; null is unknown, not observedAt/now. */
  readonly succeededAt: Date | null;
}

export interface ReferralCandidate {
  readonly eventId: string;
  readonly referrerId: string;
  readonly referredMemberId: string;
  readonly relationship: ReferralRelationship;
  readonly firstPayment: ReferralFirstPayment | null;
  readonly paymentReview: ReferralPaymentReview;
}

export type EstablishedReferralState =
  | "PENDING_CLAIM" | "CLAIMED" | "SCHEDULED" | "IN_USE" | "USED" | "REVOKED";

export interface EstablishedReferral {
  readonly eventId: string;
  readonly referrerId: string;
  readonly referredMemberId: string;
  readonly firstPaymentId: string;
  readonly maturesAt: Date;
  readonly qualificationYear: number;
  readonly establishedAt: Date;
  readonly state: EstablishedReferralState;
}

export type ReferralDecisionState =
  | "WAITING_PAYMENT" | "WAITING_MATURITY" | "REVIEW_REQUIRED" | "INELIGIBLE"
  | "PROPOSE_ESTABLISHMENT" | "ANNUAL_WAITLIST" | "ALREADY_ESTABLISHED" | "REVOKED";

export type ReferralDecisionReason =
  | "PAYMENT_NOT_CONFIRMED" | "PAYMENT_TIME_UNKNOWN" | "PAYMENT_TIME_IN_FUTURE"
  | "NOT_FIRST_PAID_PURCHASE" | "WAITING_14_DAYS" | "RELATIONSHIP_REVIEW"
  | "NO_REGISTRATION_EVIDENCE" | "INVALID_RELATIONSHIP" | "SELF_REFERRAL"
  | "FIRST_PAYMENT_CASE_PENDING" | "FIRST_PAYMENT_REFUNDED" | "FIRST_PAYMENT_INVALID"
  | "INCOMPLETE_HISTORY" | "MEMBER_HAS_REWARD_HISTORY" | "PAYMENT_HAS_REWARD_HISTORY"
  | "CONFLICTING_MEMBER_CANDIDATES" | "CONFLICTING_PAYMENT_CANDIDATES"
  | "ELIGIBLE_ORIGINAL_YEAR_SLOT" | "ORIGINAL_YEAR_FULL" | "EXISTING_EVENT";

export interface ReferralDecision {
  readonly eventId: string;
  readonly referrerId: string;
  readonly referredMemberId: string;
  readonly state: ReferralDecisionState;
  readonly reason: ReferralDecisionReason;
  readonly maturesAt: string | null;
  readonly qualificationYear: number | null;
  /** No entitlement is started by this value; claim remains a separate command. */
  readonly proposedReward: { readonly plan: "BASIC"; readonly durationSeconds: number } | null;
}

export interface ReferralQualificationInput {
  readonly now: Date;
  /** False also covers partial/corrupt/unknown histories. Never assume an empty
   * ledger is complete. Include all original-year slots and referred-member /
   * first-payment uniqueness history, including revoked records. */
  readonly historyComplete: boolean;
  readonly established: readonly EstablishedReferral[];
  readonly candidates: readonly ReferralCandidate[];
}

export interface ReferralAnnualUsage {
  readonly referrerId: string;
  readonly qualificationYear: number;
  readonly establishedCount: number;
  readonly proposedCount: number;
}

export class ReferralFactsError extends Error {
  constructor(readonly code: string) { super(code); this.name = "ReferralFactsError"; }
}

const taiwanYearFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Taipei", year: "numeric", era: "short",
});
const relationships = new Set<ReferralRelationship>(["VERIFIED_AT_REGISTRATION", "PENDING_REVIEW", "NO_REGISTRATION_EVIDENCE", "CONFIRMED_INVALID"]);
const reviews = new Set<ReferralPaymentReview>(["CLEAR", "INQUIRY_OR_RENEWAL_CANCEL_ONLY", "EXCESS_CORRECTION_OR_UNRELATED_REFUND", "PENDING_FIRST_PAYMENT_CASE", "APPROVED_FIRST_PAYMENT_SERVICE_REFUND", "FIRST_PAYMENT_INVALID", "UNKNOWN"]);
const existingStates = new Set<EstablishedReferralState>(["PENDING_CLAIM", "CLAIMED", "SCHEDULED", "IN_USE", "USED", "REVOKED"]);

function instant(value: Date): number {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new ReferralFactsError("INVALID_INSTANT");
  return value.getTime();
}
function id(value: string): void {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) throw new ReferralFactsError("INVALID_ID");
}
function identity(fact: { eventId: string; referrerId: string; referredMemberId: string }): void {
  id(fact.eventId); id(fact.referrerId); id(fact.referredMemberId);
}
function originalTaiwanYear(value: number): number {
  const parts = taiwanYearFormatter.formatToParts(new Date(value));
  if (parts.find(part => part.type === "era")?.value !== "AD") throw new ReferralFactsError("INVALID_PAYMENT_YEAR");
  return Number(parts.find(part => part.type === "year")!.value);
}
function coordinates(payment: ReferralFirstPayment | null) {
  if (!payment || payment.kind !== "FIRST_PLAN_PURCHASE" || payment.status !== "CONFIRMED" || payment.paidMinor <= 0n || payment.succeededAt === null) return null;
  const value = instant(payment.succeededAt) + REFERRAL_WAIT_MILLISECONDS;
  if (!Number.isFinite(new Date(value).getTime())) throw new ReferralFactsError("MATURITY_OUT_OF_RANGE");
  return { time: value, iso: new Date(value).toISOString(), year: originalTaiwanYear(value) };
}
function compareId(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function unique<T>(facts: readonly T[], key: (fact: T) => string, fingerprint: (fact: T) => string): T[] {
  const found = new Map<string, { fact: T; signature: string }>();
  for (const fact of facts) {
    const k = key(fact), signature = fingerprint(fact), previous = found.get(k);
    if (previous && previous.signature !== signature) throw new ReferralFactsError("CONFLICTING_EVENT_FACTS");
    if (!previous) found.set(k, { fact, signature });
  }
  return Array.from(found.values(), value => value.fact);
}
function candidateSignature(fact: ReferralCandidate): string {
  identity(fact);
  if (!relationships.has(fact.relationship) || !reviews.has(fact.paymentReview)) throw new ReferralFactsError("INVALID_QUALIFICATION_FACT");
  const payment = fact.firstPayment;
  if (payment) {
    id(payment.paymentId);
    if (!["FIRST_PLAN_PURCHASE", "RENEWAL_OR_UPGRADE", "FREE_OR_GRANT"].includes(payment.kind)
      || !["CONFIRMED", "PENDING", "FAILED"].includes(payment.status)
      || typeof payment.paidMinor !== "bigint" || payment.paidMinor < 0n) throw new ReferralFactsError("INVALID_PAYMENT_FACT");
    if (payment.succeededAt !== null) instant(payment.succeededAt);
  }
  return JSON.stringify([fact.referrerId, fact.referredMemberId, fact.relationship, fact.paymentReview,
    payment && [payment.paymentId, payment.kind, payment.status, payment.paidMinor.toString(), payment.succeededAt?.getTime() ?? null]]);
}

/** Deterministic initial-establishment proposal; this function mutates nothing.
 * Batch sorting is by original M and immutable event ID, never arrival order.
 * Existing lawful allocations stay fixed even when an older candidate arrives.
 */
export function proposeReferralEstablishments(input: ReferralQualificationInput): {
  decisions: ReferralDecision[];
  annualUsage: ReferralAnnualUsage[];
} {
  const now = instant(input.now);
  if (typeof input.historyComplete !== "boolean") throw new ReferralFactsError("HISTORY_COMPLETENESS_REQUIRED");
  const established = unique(input.established, x => x.eventId, x => {
    identity(x); id(x.firstPaymentId);
    const maturity = instant(x.maturesAt), establishedAt = instant(x.establishedAt);
    if (!existingStates.has(x.state) || x.referrerId === x.referredMemberId || establishedAt < maturity || establishedAt > now
      || x.qualificationYear !== originalTaiwanYear(maturity)) throw new ReferralFactsError("INVALID_ESTABLISHED_FACT");
    return JSON.stringify([x.referrerId, x.referredMemberId, x.firstPaymentId, maturity, x.qualificationYear, establishedAt, x.state]);
  });
  const candidates = unique(input.candidates, x => x.eventId, candidateSignature);
  const existingByEvent = new Map(established.map(x => [x.eventId, x]));
  const memberHistory = new Set(established.map(x => x.referredMemberId));
  const paymentHistory = new Set(established.map(x => x.firstPaymentId));
  const activeMember = new Set<string>(), activePayment = new Set<string>();
  const usage = new Map<string, ReferralAnnualUsage>();
  function bucket(referrerId: string, qualificationYear: number): ReferralAnnualUsage {
    const key = JSON.stringify([referrerId, qualificationYear]);
    if (!usage.has(key)) usage.set(key, { referrerId, qualificationYear, establishedCount: 0, proposedCount: 0 });
    return usage.get(key)!;
  }
  for (const record of established) {
    if (record.state === "REVOKED") continue;
    if (activeMember.has(record.referredMemberId) || activePayment.has(record.firstPaymentId)) throw new ReferralFactsError("DUPLICATE_ACTIVE_REWARD");
    activeMember.add(record.referredMemberId); activePayment.add(record.firstPaymentId);
    const before = bucket(record.referrerId, record.qualificationYear);
    if (before.establishedCount >= REFERRAL_ANNUAL_LIMIT) throw new ReferralFactsError("EXISTING_ANNUAL_LIMIT_EXCEEDED");
    usage.set(JSON.stringify([record.referrerId, record.qualificationYear]), { ...before, establishedCount: before.establishedCount + 1 });
  }
  const newCandidates = candidates.filter(x => !existingByEvent.has(x.eventId));
  function repeated(keys: readonly string[]): Set<string> {
    const seen = new Set<string>(), duplicates = new Set<string>();
    for (const key of keys) { if (seen.has(key)) duplicates.add(key); seen.add(key); }
    return duplicates;
  }
  const ambiguousMembers = repeated(newCandidates.map(x => x.referredMemberId));
  const ambiguousPayments = repeated(newCandidates.filter(x => x.firstPayment !== null).map(x => x.firstPayment!.paymentId));
  const ordered = candidates.map(fact => ({ fact, maturity: coordinates(fact.firstPayment) }))
    .sort((a, b) => (a.maturity?.time ?? Infinity) - (b.maturity?.time ?? Infinity) || compareId(a.fact.eventId, b.fact.eventId));
  const decisions = ordered.map(({ fact, maturity }): ReferralDecision => {
    const existing = existingByEvent.get(fact.eventId);
    const base = {
      eventId: fact.eventId, referrerId: fact.referrerId, referredMemberId: fact.referredMemberId,
      maturesAt: existing ? existing.maturesAt.toISOString() : maturity?.iso ?? null,
      qualificationYear: existing ? existing.qualificationYear : maturity?.year ?? null,
    };
    const decision = (state: ReferralDecisionState, reason: ReferralDecisionReason): ReferralDecision => ({ ...base, state, reason, proposedReward: null });
    if (existing) {
      if (existing.referrerId !== fact.referrerId || existing.referredMemberId !== fact.referredMemberId
        || (fact.firstPayment && existing.firstPaymentId !== fact.firstPayment.paymentId)) throw new ReferralFactsError("EXISTING_EVENT_IDENTITY_CHANGED");
      return decision(existing.state === "REVOKED" ? "REVOKED" : "ALREADY_ESTABLISHED", "EXISTING_EVENT");
    }
    if (fact.referrerId === fact.referredMemberId) return decision("INELIGIBLE", "SELF_REFERRAL");
    if (fact.relationship === "NO_REGISTRATION_EVIDENCE") return decision("INELIGIBLE", "NO_REGISTRATION_EVIDENCE");
    if (fact.relationship === "CONFIRMED_INVALID") return decision("INELIGIBLE", "INVALID_RELATIONSHIP");
    if (fact.relationship === "PENDING_REVIEW") return decision("REVIEW_REQUIRED", "RELATIONSHIP_REVIEW");
    if (!input.historyComplete) return decision("REVIEW_REQUIRED", "INCOMPLETE_HISTORY");
    if (memberHistory.has(fact.referredMemberId)) return decision("REVIEW_REQUIRED", "MEMBER_HAS_REWARD_HISTORY");
    if (fact.firstPayment && paymentHistory.has(fact.firstPayment.paymentId)) return decision("REVIEW_REQUIRED", "PAYMENT_HAS_REWARD_HISTORY");
    if (ambiguousMembers.has(fact.referredMemberId)) return decision("REVIEW_REQUIRED", "CONFLICTING_MEMBER_CANDIDATES");
    if (fact.firstPayment && ambiguousPayments.has(fact.firstPayment.paymentId)) return decision("REVIEW_REQUIRED", "CONFLICTING_PAYMENT_CANDIDATES");
    const payment = fact.firstPayment;
    if (!payment || payment.status !== "CONFIRMED") return decision("WAITING_PAYMENT", "PAYMENT_NOT_CONFIRMED");
    if (payment.kind !== "FIRST_PLAN_PURCHASE" || payment.paidMinor === 0n) return decision("INELIGIBLE", "NOT_FIRST_PAID_PURCHASE");
    if (!maturity) return decision("REVIEW_REQUIRED", "PAYMENT_TIME_UNKNOWN");
    if (instant(payment.succeededAt!) > now) return decision("REVIEW_REQUIRED", "PAYMENT_TIME_IN_FUTURE");
    if (fact.paymentReview === "APPROVED_FIRST_PAYMENT_SERVICE_REFUND") return decision("INELIGIBLE", "FIRST_PAYMENT_REFUNDED");
    if (fact.paymentReview === "FIRST_PAYMENT_INVALID") return decision("INELIGIBLE", "FIRST_PAYMENT_INVALID");
    if (fact.paymentReview === "PENDING_FIRST_PAYMENT_CASE" || fact.paymentReview === "UNKNOWN") return decision("REVIEW_REQUIRED", "FIRST_PAYMENT_CASE_PENDING");
    if (now < maturity.time) return decision("WAITING_MATURITY", "WAITING_14_DAYS");
    const before = bucket(fact.referrerId, maturity.year);
    if (before.establishedCount + before.proposedCount >= REFERRAL_ANNUAL_LIMIT) return decision("ANNUAL_WAITLIST", "ORIGINAL_YEAR_FULL");
    usage.set(JSON.stringify([fact.referrerId, maturity.year]), { ...before, proposedCount: before.proposedCount + 1 });
    return { ...decision("PROPOSE_ESTABLISHMENT", "ELIGIBLE_ORIGINAL_YEAR_SLOT"), proposedReward: { plan: "BASIC", durationSeconds: REFERRAL_BASIC_SECONDS } };
  });
  return { decisions, annualUsage: Array.from(usage.values()).sort((a, b) => compareId(a.referrerId, b.referrerId) || a.qualificationYear - b.qualificationYear) };
}
