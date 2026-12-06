import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { isolatedDatabase } from "./helpers/isolated-database.js";
import {
  createListingVerificationEvidenceReader,
  createListingVerificationService,
  type ListingVerificationSourcePolicy,
} from "../src/modules/listings/listing-verification.service.js";

let fixture: Awaited<ReturnType<typeof isolatedDatabase>>;
const now = new Date("2026-11-30T02:00:00Z");
const accepted: ListingVerificationSourcePolicy = async (_tx, fact) =>
  fact.source.authority === "isolated-review" && fact.source.actorReference === "reviewer-fixture";
const source = () => ({
  type: "REVIEWER" as const,
  authority: "isolated-review",
  actorReference: "reviewer-fixture",
  decisionReference: randomUUID(),
});

beforeAll(async () => {
  fixture = await isolatedDatabase();
  await fixture.db.city.create({ data: { code: "TEST", name: "隔離縣市" } });
  await fixture.db.district.create({ data: { code: "01", cityCode: "TEST", name: "隔離區" } });
}, 30_000);
afterAll(async () => { await fixture?.close(); });

async function listing(publisherId?: string) {
  const db = fixture.db;
  const ownerId = publisherId ?? (await db.user.create({ data: {
    email: `${randomUUID()}@example.test`, emailVerifiedAt: now, contactVerifiedAt: now, publisherVerifiedAt: now,
  } })).id;
  return db.listing.create({ data: {
    publisherId: ownerId,
    publisherType: "AGENT",
    companyName: "隔離房仲",
    contactName: "林小姐",
    contactPhone: "+886912345678",
    contactLine: "demo_line",
    rentalType: "ENTIRE_HOME",
    floors: [2],
    totalFloors: 3,
    draftAddress: { create: { cityCode: "TEST", districtCode: "01", addressLine: "隔離路1號", addressKind: "STANDARD" } },
  } });
}

function verification(policy = accepted) {
  const db = fixture.db;
  const writer = createListingVerificationService(db, policy, () => now);
  const reader = createListingVerificationEvidenceReader(policy);
  return {
    ...writer,
    async claims(id: string, at = now) {
      return db.$transaction(async tx => reader(tx, await tx.listing.findUniqueOrThrow({ where: { id } }), at));
    },
    async approveKind(id: string, kind: Parameters<typeof writer.getSubject>[1], expiresAt: Date | null = null) {
      const subject = await writer.getSubject(id, kind);
      if (!subject) throw new Error(`Missing fixture subject: ${kind}`);
      return writer.approve(subject, { source: source(), decidedAt: now, expiresAt });
    },
  };
}

test("existing timestamps grant no evidence and unapproved sources cannot issue decisions", async () => {
  const row = await listing();
  const service = verification();
  expect(await service.claims(row.id)).toBeNull();
  const subject = (await service.getSubject(row.id, "EMAIL"))!;
  await expect(service.approve(subject, { source: { ...source(), authority: "unapproved" }, decidedAt: now, expiresAt: null }))
    .rejects.toMatchObject({ code: "SOURCE_NOT_APPROVED" });
  expect(await fixture.db.listingVerificationDecision.count({ where: { ownerId: row.publisherId } })).toBe(0);

  for (const kind of ["EMAIL", "PUBLISHER", "ADDRESS"] as const) await service.approveKind(row.id, kind);
  expect(await service.claims(row.id)).toBeNull();
  await service.approveKind(row.id, "PHONE");
  expect(await service.claims(row.id)).toMatchObject({
    validUntil: null, checks: { identity: true, contactControl: true, address: true }, verifiedChannels: { phone: true, line: false },
  });
  expect(await verification(async () => false).claims(row.id)).toBeNull();
});

test("an address approval requires the matching draft revision and survives only the publication increment", async () => {
  const row = await listing();
  const db = fixture.db;
  const service = verification();
  for (const kind of ["EMAIL", "PUBLISHER", "PHONE", "ADDRESS"] as const) await service.approveKind(row.id, kind);
  const stale = (await service.getSubject(row.id, "ADDRESS"))!;
  await db.listing.update({ where: { id: row.id }, data: { revision: { increment: 1 } } });
  await expect(service.approve(stale, { source: source(), decidedAt: now, expiresAt: null })).rejects.toMatchObject({ code: "SUBJECT_CHANGED" });
  expect(await service.claims(row.id)).toBeNull();

  await service.approveKind(row.id, "ADDRESS");
  await db.listing.update({ where: { id: row.id }, data: { status: "PUBLISHED", revision: { increment: 1 } } });
  expect(await service.claims(row.id)).not.toBeNull();
  await db.draftAddress.update({ where: { listingId: row.id }, data: { addressLine: "隔離路2號" } });
  expect(await service.claims(row.id)).toBeNull();
});

test("channel revocation removes only that channel and expiry of the last valid one blocks publication", async () => {
  const row = await listing();
  const service = verification();
  for (const kind of ["EMAIL", "PUBLISHER", "ADDRESS"] as const) await service.approveKind(row.id, kind);
  await service.approveKind(row.id, "PHONE");
  const latestPhone = await service.approveKind(row.id, "PHONE");
  const expires = new Date(now.getTime() + 1000);
  await service.approveKind(row.id, "LINE", expires);
  expect(await service.claims(row.id)).toMatchObject({ validUntil: expires, verifiedChannels: { phone: true, line: true } });

  await service.revoke(latestPhone.decisionId, { source: source(), decidedAt: now });
  expect(await service.claims(row.id)).toMatchObject({ validUntil: expires, verifiedChannels: { phone: false, line: true } });
  expect(await service.claims(row.id, expires)).toBeNull();
});

test("account email, company and private contact edits cannot reuse approvals for different values or listings", async () => {
  const row = await listing();
  const db = fixture.db;
  const service = verification();
  for (const kind of ["EMAIL", "PUBLISHER", "PHONE", "ADDRESS"] as const) await service.approveKind(row.id, kind);
  const other = await listing(row.publisherId);
  await service.approveKind(other.id, "ADDRESS");
  expect(await service.claims(other.id)).toBeNull();
  await service.approveKind(other.id, "PHONE");
  expect(await service.claims(other.id)).not.toBeNull();

  await db.listing.update({ where: { id: other.id }, data: { contactPhone: "+886922345678" } });
  expect(await service.claims(other.id)).toBeNull();
  await db.listing.update({ where: { id: row.id }, data: { companyName: "另一房仲" } });
  expect(await service.claims(row.id)).toBeNull();
  await service.approveKind(row.id, "PUBLISHER");
  await db.user.update({ where: { id: row.publisherId }, data: { email: `${randomUUID()}@example.test` } });
  expect(await service.claims(row.id)).toBeNull();
});

test("a repeated verified source decision is idempotent and cannot be reused for a different subject", async () => {
  const a = await listing();
  const b = await listing();
  const service = verification();
  const original = (await service.getSubject(a.id, "EMAIL"))!;
  const different = (await service.getSubject(b.id, "EMAIL"))!;
  const input = { source: source(), decidedAt: now, expiresAt: null };
  const saved = await service.approve(original, input);
  await expect(service.approve(original, input)).resolves.toEqual(saved);
  await expect(service.approve(different, input)).rejects.toMatchObject({ code: "DECISION_CONFLICT" });
  expect(await fixture.db.listingVerificationDecision.count({ where: { sourceDecisionReference: input.source.decisionReference } })).toBe(1);
});
