import { describe, expect, test } from "vitest";
import {
  proposeReferralEstablishments,
  ReferralFactsError,
  REFERRAL_WAIT_MILLISECONDS,
  type EstablishedReferral,
  type ReferralCandidate,
  type ReferralFirstPayment,
  type ReferralPaymentReview,
  type ReferralQualificationInput,
} from "../src/modules/billing/referral-qualification.js";

const now = new Date("2027-02-01T02:00:00.000Z");
function candidate(eventId = "r-100", overrides: Partial<ReferralCandidate> = {}): ReferralCandidate {
  return {
    eventId, referrerId: "owner-1", referredMemberId: "member-" + eventId,
    relationship: "VERIFIED_AT_REGISTRATION", paymentReview: "CLEAR",
    firstPayment: { paymentId: "payment-" + eventId, kind: "FIRST_PLAN_PURCHASE", status: "CONFIRMED", paidMinor: 19900n, succeededAt: new Date("2026-12-01T02:00:00Z") },
    ...overrides,
  };
}
function withPayment(overrides: Partial<ReferralFirstPayment>): ReferralCandidate {
  const base = candidate(); return { ...base, firstPayment: { ...base.firstPayment!, ...overrides } };
}
function established(eventId: string, overrides: Partial<EstablishedReferral> = {}): EstablishedReferral {
  return {
    eventId, referrerId: "owner-1", referredMemberId: "member-" + eventId, firstPaymentId: "payment-" + eventId,
    maturesAt: new Date("2026-12-15T02:00:00Z"), qualificationYear: 2026,
    establishedAt: new Date("2026-12-16T02:00:00Z"), state: "PENDING_CLAIM", ...overrides,
  };
}
function propose(candidates: readonly ReferralCandidate[], overrides: Partial<ReferralQualificationInput> = {}) {
  return proposeReferralEstablishments({ now, historyComplete: true, established: [], candidates, ...overrides });
}
function decide(fact: ReferralCandidate, overrides: Partial<ReferralQualificationInput> = {}) {
  return propose([fact], overrides).decisions[0];
}
function expectFactError(fn: () => unknown, code: string) {
  expect(fn).toThrow(ReferralFactsError);
  try { fn(); } catch (error) { expect((error as ReferralFactsError).code).toBe(code); }
}

describe("R06 original maturity and Taiwan year", () => {
  test("proposes BASIC seven days without activating/claiming anything or leaking payment details", () => {
    const fact = candidate(), result = decide(fact);
    expect(result).toEqual({ eventId: "r-100", referrerId: "owner-1", referredMemberId: "member-r-100",
      state: "PROPOSE_ESTABLISHMENT", reason: "ELIGIBLE_ORIGINAL_YEAR_SLOT", maturesAt: "2026-12-15T02:00:00.000Z",
      qualificationYear: 2026, proposedReward: { plan: "BASIC", durationSeconds: 604800 } });
    expect(result).not.toHaveProperty("paidMinor");
    expect(result).not.toHaveProperty("succeededAt");
    expect(fact.firstPayment?.succeededAt?.toISOString()).toBe("2026-12-01T02:00:00.000Z");
  });
  test("cannot mature one millisecond early; exact maturity is eligible", () => {
    const maturity = Date.parse("2026-12-15T02:00:00Z");
    expect(decide(candidate(), { now: new Date(maturity - 1) }).state).toBe("WAITING_MATURITY");
    expect(decide(candidate(), { now: new Date(maturity) }).state).toBe("PROPOSE_ESTABLISHMENT");
    expect(REFERRAL_WAIT_MILLISECONDS).toBe(14 * 86400 * 1000);
  });
  test.each([
    ["2026-12-20T02:00:00Z", "2027-01-03T02:00:00.000Z", 2027],
    ["2026-12-17T02:00:00Z", "2026-12-31T02:00:00.000Z", 2026],
    ["2026-12-17T15:59:59.999Z", "2026-12-31T15:59:59.999Z", 2026],
    ["2026-12-17T16:00:00Z", "2026-12-31T16:00:00.000Z", 2027],
  ])("original P=%s fixes M=%s and Taiwan Y=%s despite late processing", (p, m, y) => {
    const result = decide(withPayment({ succeededAt: new Date(p) }));
    expect(result).toMatchObject({ state: "PROPOSE_ESTABLISHMENT", maturesAt: m, qualificationYear: y });
  });
  test("unknown payment time is not replaced with processing time or assigned a year", () => {
    expect(decide(withPayment({ succeededAt: null }))).toMatchObject({ state: "REVIEW_REQUIRED", reason: "PAYMENT_TIME_UNKNOWN", qualificationYear: null, maturesAt: null });
  });
  test("a purported confirmed payment in the future requires review, not an age guess", () => {
    expect(decide(withPayment({ succeededAt: new Date("2028-01-01T00:00:00Z") }))).toMatchObject({ state: "REVIEW_REQUIRED", reason: "PAYMENT_TIME_IN_FUTURE" });
  });
  test.each(["PENDING", "FAILED"] as const)("%s payment gives no maturity or slot", status => {
    expect(decide(withPayment({ status }))).toMatchObject({ state: "WAITING_PAYMENT", qualificationYear: null, proposedReward: null });
  });
  test("no payment remains waiting rather than granting a free/promotion reward", () => {
    expect(decide(candidate("none", { firstPayment: null })).state).toBe("WAITING_PAYMENT");
  });
  test.each(["RENEWAL_OR_UPGRADE", "FREE_OR_GRANT"] as const)("%s cannot create another referral reward", kind => {
    expect(decide(withPayment({ kind }))).toMatchObject({ state: "INELIGIBLE", reason: "NOT_FIRST_PAID_PURCHASE", proposedReward: null });
  });
  test("zero is not an effective first paid purchase, without relying on current plan prices", () => {
    expect(decide(withPayment({ paidMinor: 0n })).reason).toBe("NOT_FIRST_PAID_PURCHASE");
    expect(decide(withPayment({ paidMinor: 1n })).state).toBe("PROPOSE_ESTABLISHMENT");
  });
});

describe("R06 registration and first-payment case boundaries", () => {
  test.each([
    ["PENDING_REVIEW", "REVIEW_REQUIRED", "RELATIONSHIP_REVIEW"],
    ["NO_REGISTRATION_EVIDENCE", "INELIGIBLE", "NO_REGISTRATION_EVIDENCE"],
    ["CONFIRMED_INVALID", "INELIGIBLE", "INVALID_RELATIONSHIP"],
  ] as const)("%s never silently becomes a verified registration", (relationship, state, reason) => {
    expect(decide(candidate("review", { relationship }))).toMatchObject({ state, reason, proposedReward: null });
  });
  test("self-referral is rejected even with otherwise verified facts", () => {
    expect(decide(candidate("self", { referredMemberId: "owner-1" }))).toMatchObject({ state: "INELIGIBLE", reason: "SELF_REFERRAL" });
  });
  test.each(["PENDING_FIRST_PAYMENT_CASE", "UNKNOWN"] as const)("%s keeps original M/Y but does not reserve a slot", paymentReview => {
    const output = propose([candidate("case", { paymentReview })]);
    expect(output.decisions[0]).toMatchObject({ state: "REVIEW_REQUIRED", reason: "FIRST_PAYMENT_CASE_PENDING", qualificationYear: 2026, maturesAt: "2026-12-15T02:00:00.000Z" });
    expect(output.annualUsage).toEqual([]);
  });
  test("approved service refund is ineligible before payout, including before the 14-day point", () => {
    expect(decide(candidate("refund", { paymentReview: "APPROVED_FIRST_PAYMENT_SERVICE_REFUND" }), { now: new Date("2026-12-05T02:00:00Z") }))
      .toMatchObject({ state: "INELIGIBLE", reason: "FIRST_PAYMENT_REFUNDED" });
  });
  test("an invalid original service/payment source cannot qualify", () => {
    expect(decide(candidate("invalid", { paymentReview: "FIRST_PAYMENT_INVALID" })).reason).toBe("FIRST_PAYMENT_INVALID");
  });
  test.each(["CLEAR", "INQUIRY_OR_RENEWAL_CANCEL_ONLY", "EXCESS_CORRECTION_OR_UNRELATED_REFUND"] as const)("%s does not penalize the original valid service", paymentReview => {
    expect(decide(candidate("keep", { paymentReview })).state).toBe("PROPOSE_ESTABLISHMENT");
  });
  test("withdrawn/resolved cases re-enter at original M/Y, without restarting 14 days", () => {
    const pending = candidate("withdraw", { paymentReview: "PENDING_FIRST_PAYMENT_CASE" });
    const before = decide(pending);
    const after = decide({ ...pending, paymentReview: "CLEAR" });
    expect(after).toMatchObject({ state: "PROPOSE_ESTABLISHMENT", qualificationYear: before.qualificationYear, maturesAt: before.maturesAt });
  });
  test("an incomplete ledger is not equivalent to zero previously established rewards", () => {
    const output = propose([candidate()], { historyComplete: false });
    expect(output.decisions[0]).toMatchObject({ state: "REVIEW_REQUIRED", reason: "INCOMPLETE_HISTORY" });
    expect(output.annualUsage).toEqual([]);
  });
});

describe("R06 stable original-year slot proposals", () => {
  const eleven = Array.from({ length: 11 }, (_, i) => established("existing-" + i));
  test("last slot goes by original maturity then immutable event ID, never input order", () => {
    const a = candidate("event-a"), z = candidate("event-z");
    const later = candidate("event-0", { firstPayment: { ...candidate().firstPayment!, paymentId: "payment-later", succeededAt: new Date("2026-12-02T02:00:00Z") } });
    const output = propose([later, z, a], { established: eleven });
    expect(output.decisions.map(x => [x.eventId, x.state])).toEqual([
      ["event-a", "PROPOSE_ESTABLISHMENT"], ["event-z", "ANNUAL_WAITLIST"], ["event-0", "ANNUAL_WAITLIST"],
    ]);
    expect(propose([z, a, later], { established: eleven })).toEqual(output);
    expect(output.annualUsage).toEqual([{ referrerId: "owner-1", qualificationYear: 2026, establishedCount: 11, proposedCount: 1 }]);
  });
  test("a late older candidate cannot displace 12 already established awards", () => {
    const output = propose([withPayment({ succeededAt: new Date("2026-01-01T00:00:00Z") })], { established: [...eleven, established("existing-11")] });
    expect(output.decisions[0]).toMatchObject({ state: "ANNUAL_WAITLIST", qualificationYear: 2026 });
    expect(output.annualUsage[0]).toMatchObject({ establishedCount: 12, proposedCount: 0 });
  });
  test("the thirteenth remains in its original year after New Year", () => {
    const output = propose([candidate()], { established: [...eleven, established("existing-11")] });
    expect(output.decisions[0]).toMatchObject({ state: "ANNUAL_WAITLIST", qualificationYear: 2026 });
    expect(output.annualUsage).not.toContainEqual(expect.objectContaining({ qualificationYear: 2027 }));
  });
  test("revocation frees only that original year's slot; histories are not deleted", () => {
    const ledger = [...eleven, established("revoked", { state: "REVOKED" })];
    const nextYear = candidate("next-year", { firstPayment: { ...candidate().firstPayment!, paymentId: "next-year-paid", succeededAt: new Date("2026-12-20T02:00:00Z") } });
    const output = propose([candidate("old-year"), nextYear], { established: ledger });
    expect(output.annualUsage).toEqual([
      { referrerId: "owner-1", qualificationYear: 2026, establishedCount: 11, proposedCount: 1 },
      { referrerId: "owner-1", qualificationYear: 2027, establishedCount: 0, proposedCount: 1 },
    ]);
    expect(decide(candidate("revoked"), { established: ledger }).state).toBe("REVOKED");
  });
  test("different referrers and original years do not consume each other's limits", () => {
    const output = propose([candidate("other", { referrerId: "owner-2" }), candidate("same")], { established: [...eleven, established("existing-11")] });
    expect(output.decisions.find(x => x.eventId === "same")?.state).toBe("ANNUAL_WAITLIST");
    expect(output.decisions.find(x => x.eventId === "other")?.state).toBe("PROPOSE_ESTABLISHMENT");
  });
  test("an exact repeated event proposes once, and replay after persistence proposes nothing", () => {
    const fact = candidate();
    const output = propose([fact, { ...fact }]);
    expect(output.decisions).toHaveLength(1);
    expect(output.annualUsage[0].proposedCount).toBe(1);
    const committed = established(fact.eventId);
    const replay = propose([fact, fact], { established: [committed, committed] });
    expect(replay.decisions[0]).toMatchObject({ state: "ALREADY_ESTABLISHED", proposedReward: null });
    expect(replay.annualUsage[0]).toMatchObject({ establishedCount: 1, proposedCount: 0 });
  });
  test.each(["PENDING_CLAIM", "CLAIMED", "SCHEDULED", "IN_USE", "USED"] as const)("%s occupies the original slot even after claim or New Year", state => {
    const output = propose([candidate()], { established: [established("r-100", { state })] });
    expect(output.decisions[0].state).toBe("ALREADY_ESTABLISHED");
    expect(output.annualUsage[0]).toMatchObject({ qualificationYear: 2026, establishedCount: 1, proposedCount: 0 });
  });
  test("normal post-establishment refund does not trigger automatic revocation or re-grant", () => {
    const output = propose([candidate("r-100", { paymentReview: "APPROVED_FIRST_PAYMENT_SERVICE_REFUND" })], { established: [established("r-100")] });
    expect(output.decisions[0]).toMatchObject({ state: "ALREADY_ESTABLISHED", reason: "EXISTING_EVENT", proposedReward: null });
    expect(output.annualUsage[0].establishedCount).toBe(1);
  });
  test("new event IDs cannot bypass referred-member or first-payment history", () => {
    expect(decide(candidate("changed-id", { referredMemberId: "member-old" }), { established: [established("old")] }).reason).toBe("MEMBER_HAS_REWARD_HISTORY");
    expect(decide(candidate("changed-id", { firstPayment: { ...candidate().firstPayment!, paymentId: "payment-old" } }), { established: [established("old")] }).reason).toBe("PAYMENT_HAS_REWARD_HISTORY");
  });
  test("ambiguous members/payment ownership require review rather than arbitrarily choosing a claimant", () => {
    const sameMember = propose([candidate("a", { referredMemberId: "shared" }), candidate("b", { referredMemberId: "shared", referrerId: "other" })]);
    expect(sameMember.decisions.every(x => x.reason === "CONFLICTING_MEMBER_CANDIDATES")).toBe(true);
    const samePayment = propose([candidate("a"), candidate("b", { firstPayment: candidate("a").firstPayment })]);
    expect(samePayment.decisions.every(x => x.reason === "CONFLICTING_PAYMENT_CANDIDATES")).toBe(true);
    expect(samePayment.annualUsage).toEqual([]);
  });
});

describe("invalid authoritative snapshots fail closed", () => {
  test("conflicting repeated event is not silently accepted based on array order", () => {
    expectFactError(() => propose([candidate(), candidate("r-100", { paymentReview: "UNKNOWN" })]), "CONFLICTING_EVENT_FACTS");
  });
  test("same committed event cannot change member/referrer/payment identity", () => {
    expectFactError(() => propose([candidate("r-100", { referrerId: "someone-else" })], { established: [established("r-100")] }), "EXISTING_EVENT_IDENTITY_CHANGED");
  });
  test("two active awards for one referred member cannot be treated as harmless duplicates", () => {
    expectFactError(() => propose([], { established: [established("a"), established("b", { referredMemberId: "member-a" })] }), "DUPLICATE_ACTIVE_REWARD");
  });
  test("an existing over-limit ledger is not repaired by silently revoking or moving an award", () => {
    expectFactError(() => propose([], { established: Array.from({ length: 13 }, (_, i) => established("too-many-" + i)) }), "EXISTING_ANNUAL_LIMIT_EXCEEDED");
  });
  test("wrong stored year and impossible established time are not silently rewritten", () => {
    expectFactError(() => propose([], { established: [established("bad-year", { qualificationYear: 2027 })] }), "INVALID_ESTABLISHED_FACT");
    expectFactError(() => propose([], { established: [established("too-early", { establishedAt: new Date("2026-12-01T00:00:00Z") })] }), "INVALID_ESTABLISHED_FACT");
    expectFactError(() => propose([], { established: [established("future", { establishedAt: new Date("2028-01-01T00:00:00Z") })] }), "INVALID_ESTABLISHED_FACT");
  });
  test("invalid dates, negative money, unknown case values and whitespace IDs are rejected", () => {
    expectFactError(() => decide(withPayment({ succeededAt: new Date("invalid") })), "INVALID_INSTANT");
    expectFactError(() => decide(withPayment({ paidMinor: -1n })), "INVALID_PAYMENT_FACT");
    expectFactError(() => decide(candidate("bad", { paymentReview: "UNTRUSTED" as ReferralPaymentReview })), "INVALID_QUALIFICATION_FACT");
    expectFactError(() => decide(candidate(" padded ")), "INVALID_ID");
  });
});
