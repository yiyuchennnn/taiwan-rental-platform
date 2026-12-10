import { randomUUID } from "node:crypto";
import argon2 from "argon2";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createSessionService } from "../src/modules/auth/session.service.js";
import { createStagingReviewService, createStagingReviewVerificationReader, readStagingReviewConfig } from "../src/modules/listings/staging-review.service.js";
import { isolatedDatabase } from "./helpers/isolated-database.js";

let fixture: Awaited<ReturnType<typeof isolatedDatabase>>;
const password = "isolated-reviewer-password";
let passwordHash: string;

beforeAll(async () => {
  fixture = await isolatedDatabase();
  passwordHash = await argon2.hash(password);
  await fixture.db.city.create({ data: { code: "STAGING_REVIEW_TEST", name: "隔離縣市" } });
  await fixture.db.district.create({ data: { code: "01", cityCode: "STAGING_REVIEW_TEST", name: "隔離區" } });
}, 30_000);
afterAll(async () => { await fixture?.close(); });

async function scenario() {
  const db = fixture.db;
  const sessions = createSessionService(db, 3600);
  async function account() {
    const user = await db.user.create({ data: { email: `${randomUUID()}@staging-review.invalid`, passwordHash } });
    const session = await sessions.create(user.id);
    return (await sessions.authenticate(session.token))!;
  }
  const reviewer = await account(), owner = await account();
  const makeListing = () => db.listing.create({ data: {
    publisherId: owner.user.id, publisherType: "LANDLORD", contactPhone: "+886912345678", rentalType: "ENTIRE_HOME",
    draftAddress: { create: { cityCode: "STAGING_REVIEW_TEST", districtCode: "01", addressLine: "隔離路 84 號" } },
  } });
  const listing = await makeListing();
  let at = new Date();
  const config = { caseReference: `case-${randomUUID()}`, policyReference: "isolated-review-policy", reviewerUserId: reviewer.user.id,
    listingId: listing.id, expiresAt: new Date(at.getTime() + 600_000).toISOString() };
  const service = createStagingReviewService(db, config, () => at);
  return { db, reviewer, owner, makeListing, listing, config, service, sessions, setAt: (value: Date) => { at = value; } };
}

const approval = { expectedRevision: 1, action: "APPROVE", reference: "record-001", confirmed: true, password };

test("the one-case configuration is strict and never includes input values in errors", () => {
  expect(readStagingReviewConfig()).toBeUndefined();
  const config = { caseReference: "case-1", policyReference: "policy-1", listingId: randomUUID(), reviewerUserId: randomUUID(),
    expiresAt: "2026-12-07T04:00:00.000Z" };
  expect(readStagingReviewConfig(JSON.stringify(config))).toEqual(config);
  expect(() => readStagingReviewConfig(JSON.stringify({ ...config, reviewerPassword: "should-not-appear" })))
    .toThrow(/^Invalid staging review case configuration$/);
  expect(() => readStagingReviewConfig(JSON.stringify({ ...config, expiresAt: "2026-12-07T12:00:00+08:00" }))).toThrow();
});

test("only the designated active reviewer can read a minimal case and explicitly approve a checked subject", async () => {
  const { db, service, reviewer, owner, listing, config, sessions } = await scenario();
  await expect(service.canOpen(reviewer)).resolves.toBe(true);
  await expect(service.canOpen(owner)).resolves.toBe(false);
  const preview = await service.read(reviewer);
  expect(preview).toEqual({ caseReference: config.caseReference, listingRevision: 1, listingState: "DRAFT", expiresAt: config.expiresAt,
    review: { email: "PENDING", publisher: "PENDING", phone: "PENDING", line: "MISSING_INPUT", address: "PENDING" } });
  expect(JSON.stringify(preview)).not.toContain(owner.user.email);
  expect(JSON.stringify(preview)).not.toContain(listing.contactPhone);
  await expect(service.read(owner)).rejects.toMatchObject({ code: "STAGING_REVIEW_NOT_FOUND" });
  await expect(createStagingReviewService(db, { ...config, reviewerUserId: owner.user.id }).read(owner))
    .rejects.toMatchObject({ code: "STAGING_REVIEW_NOT_FOUND" });
  await expect(service.decide(reviewer, { ...approval, kind: "PHONE", password: "wrong-password" }))
    .rejects.toMatchObject({ code: "STAGING_REVIEW_PASSWORD_INVALID" });
  expect(await db.listingVerificationDecision.count({ where: { ownerId: owner.user.id } })).toBe(0);
  expect((await service.decide(reviewer, { ...approval, kind: "PHONE" })).review.phone).toBe("VERIFIED");
  await sessions.revoke(reviewer.sessionId);
  await expect(service.canOpen(reviewer)).resolves.toBe(false);
  await expect(service.decide(reviewer, { ...approval, kind: "EMAIL" })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  const saved = await db.listingVerificationDecision.findFirstOrThrow({ where: { ownerId: owner.user.id } });
  expect(saved).toMatchObject({ sourceActorReference: reviewer.user.id, kind: "PHONE", scopeId: listing.id, revokesId: null });
  expect(saved.expiresAt?.toISOString()).toBe(config.expiresAt);
});

test("guarded duplicate approval and revocation leave one receipt each and do not cross case boundaries", async () => {
  const { db, service, reviewer, owner, config, listing, makeListing } = await scenario();
  const input = { ...approval, kind: "EMAIL" };
  const results = await Promise.all([service.decide(reviewer, input), service.decide(reviewer, input)]);
  expect(results.map(result => result.review.email)).toEqual(["VERIFIED", "VERIFIED"]);
  expect((await service.decide(reviewer, { ...input, action: "REVOKE" })).review.email).toBe("REVOKED");
  expect((await service.decide(reviewer, { ...input, action: "REVOKE" })).review.email).toBe("REVOKED");
  expect(await db.listingVerificationDecision.count({ where: { ownerId: owner.user.id } })).toBe(2);
  const another = await makeListing();
  const secondCase = createStagingReviewService(db, { ...config, listingId: another.id });
  expect((await secondCase.read(reviewer)).review.email).toBe("PENDING");
  expect((await db.listing.findUniqueOrThrow({ where: { id: listing.id } })).status).toBe("DRAFT");
});

test("changing the listing revision, contact value or case deadline blocks stale decisions", async () => {
  const { db, service, reviewer, listing, config, setAt } = await scenario();
  await service.decide(reviewer, { ...approval, kind: "PHONE" });
  await db.listing.update({ where: { id: listing.id }, data: { revision: 2, contactPhone: "+886987654321" } });
  expect((await service.read(reviewer)).review.phone).toBe("PENDING");
  await expect(service.decide(reviewer, { ...approval, kind: "PHONE", action: "REVOKE" }))
    .rejects.toMatchObject({ code: "STAGING_REVIEW_CONFLICT" });
  const second = { ...approval, kind: "PHONE", expectedRevision: 2, reference: "record-002" };
  expect((await service.decide(reviewer, second)).review.phone).toBe("VERIFIED");
  setAt(new Date(config.expiresAt));
  await expect(service.canOpen(reviewer)).resolves.toBe(false);
  expect((await service.read(reviewer)).review.phone).toBe("EXPIRED");
  await expect(service.decide(reviewer, { ...second, kind: "ADDRESS" })).rejects.toMatchObject({ code: "STAGING_REVIEW_EXPIRED" });
});

test("publication review starts a new case scope and binds decisions to the reviewed revision", async () => {
  const { db, service, reviewer, listing, config } = await scenario();
  await service.decide(reviewer, { ...approval, kind: "EMAIL" });
  const privacy = { ...approval, kind: "PUBLICATION_PRIVACY" };
  await expect(service.decide(reviewer, privacy)).rejects.toMatchObject({ code: "STAGING_REVIEW_INVALID_STATE" });

  const releaseReview = createStagingReviewService(db, { ...config, publicationReview: true });
  expect((await releaseReview.read(reviewer)).review.email).toBe("PENDING");
  expect((await releaseReview.decide(reviewer, privacy)).publicationReview?.privacy).toBe("VERIFIED");
  await db.listing.update({ where: { id: listing.id }, data: { revision: 2, title: "更新後的房源標題" } });
  expect((await releaseReview.read(reviewer)).publicationReview?.privacy).toBe("PENDING");
  await expect(releaseReview.decide(reviewer, privacy)).rejects.toMatchObject({ code: "STAGING_REVIEW_CONFLICT" });
});

test("staging verification reads only current decisions for the assigned case and active reviewer", async () => {
  const { db, service, reviewer, listing, config, makeListing } = await scenario();
  const at = new Date(new Date(config.expiresAt).getTime() - 600_000);
  const read = (settings = config, row = listing, instant = at) =>
    db.$transaction(tx => createStagingReviewVerificationReader(settings)(tx, row, instant));

  await expect(read()).resolves.toBeNull();
  for (const kind of ["EMAIL", "PUBLISHER", "ADDRESS", "PHONE"]) {
    await service.decide(reviewer, { ...approval, kind });
  }
  await expect(read()).resolves.toMatchObject({
    verifiedChannels: { phone: true, line: false },
    validUntil: new Date(config.expiresAt),
    checks: { identity: true, contactControl: true, address: true },
  });
  await expect(read(config, await makeListing())).resolves.toBeNull();
  await expect(read({ ...config, policyReference: "another-policy" })).resolves.toBeNull();
  await expect(read(config, listing, new Date(config.expiresAt))).resolves.toBeNull();
  await db.user.update({ where: { id: reviewer.user.id }, data: { isActive: false, accountState: "RESTRICTED" } });
  await expect(read()).resolves.toBeNull();
});
