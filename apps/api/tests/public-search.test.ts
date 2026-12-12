import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { Prisma } from "@prisma/client";
import { isolatedDatabase } from "./helpers/isolated-database.js";
import { createPublicSearchRouter } from "../src/modules/listings/public-search.routes.js";
import { createPublicListingRouter } from "../src/modules/listings/public-listing.routes.js";
import { publicListingDetailSchema } from "../src/modules/listings/public-listing.schema.js";
import { publicSearchResponseSchema } from "../src/modules/listings/public-search.schema.js";
import { publicMapResponseSchema, type PublicMapSourceSelection } from "../src/modules/listings/public-map.schema.js";
import { summarizeRentalFees } from "../src/modules/listings/fee-summary.js";
import { createPublicationEvidenceReader, type PublicationEvidenceReader } from "../src/modules/listings/publication-evidence.js";

let fixture: Awaited<ReturnType<typeof isolatedDatabase>>;
let ownerId: string;
const key = Buffer.alloc(32, 7);
// Isolated fixture only; never registered as a production verification source.
const evidence: PublicationEvidenceReader = async (_tx, row, at) => ({
  revision: row.revision,
  sourceReference: "ISOLATED_PUBLIC_SEARCH_TEST_NOT_REAL_VERIFICATION",
  validUntil: new Date(at.getTime() + 60_000),
  checks: { identity: true, contactControl: true, address: true, privacy: true,
    duplicateUnit: true, imageRightsAndAssets: true, capacityAccounting: true,
    accountAndEntitlementLifecycle: true },
});
function app(proof: PublicationEvidenceReader | undefined = evidence, secret = key, mapSource?: PublicMapSourceSelection) {
  const result = express();
  result.use("/api/v1/listings", createPublicSearchRouter(fixture.db, proof, secret, mapSource));
  result.use("/api/v1/listings", createPublicListingRouter(fixture.db, undefined, proof));
  result.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: { code: "INTERNAL_ERROR" } });
  });
  return result;
}
const publicId = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
async function published(n: number, overrides: Record<string, unknown> = {}) {
  const id = publicId(n);
  const row = await fixture.db.listing.create({ data: {
    publicId: id, publisherId: ownerId, status: "PUBLISHED", revision: 1,
    title: "PRIVATE_WORK_TITLE", description: "PRIVATE_WORK_DESCRIPTION", rent: 999999,
    publicationHistory: "KNOWN", firstPublishedAt: new Date("2026-11-01T12:00:00.000Z"),
  } });
  await fixture.db.draftAddress.create({ data: {
    listingId: row.id, cityCode: "TEST_A", districtCode: "01",
    addressLine: "PRIVATE_DOOR_秘密門牌_88號", roomNumber: "PRIVATE_ROOM_9",
  } });
  const images = [1, 2, 3].map((_, index) => {
    const mediaId = randomUUID();
    return { id: mediaId, isCover: index === 0,
      displayPath: `/api/v1/listings/${id}/images/${mediaId}/display`,
      thumbnailPath: `/api/v1/listings/${id}/images/${mediaId}/thumbnail` };
  });
  const snapshot = {
    publicationHistory: "KNOWN", firstPublishedAt: "2026-11-01T12:00:00.000Z",
    publicId: id, revision: 1, title: "公開採光兩房", description: "公開說明，費用清楚",
    rentalType: "ENTIRE_HOME", buildingType: "ELEVATOR_BUILDING", rent: 20000,
    feeSummary: summarizeRentalFees(20000, [
      { kind: "MANAGEMENT", label: "管理費", mode: "FIXED", required: true, amount: 3000, frequency: "QUARTERLY" },
      { kind: "CAR_PARKING", label: "必租車位", mode: "FIXED", required: true, amount: 2000, frequency: "MONTHLY" },
    ], [{ kind: "ELECTRICITY", mode: "BY_BILL" }], { mode: "MONTHS", amount: null, months: 2 }),
    contactName: "隔離聯絡人", contactPhone: "+886912345678", contactLine: null,
    cityCode: "TEST_A", districtCode: "01", images,
    ...overrides,
  };
  await fixture.db.listingPublication.create({ data: {
    listingId: row.id, publicId: id, revision: 1, snapshot: snapshot as Prisma.InputJsonValue,
  } });
  return { row, snapshot };
}
beforeAll(async () => {
  fixture = await isolatedDatabase();
  await fixture.db.city.createMany({ data: [
    { code: "TEST_A", name: "隔離開放縣市", publicationPolicy: "OPEN" },
    { code: "TEST_B", name: "隔離停止新刊縣市", publicationPolicy: "STOP_NEW" },
    { code: "TEST_C", name: "隔離未開放縣市", publicationPolicy: "NOT_OPEN" },
  ] });
  await fixture.db.district.createMany({ data: [
    { code: "01", name: "隔離行政區一", cityCode: "TEST_A" },
    { code: "02", name: "隔離行政區二", cityCode: "TEST_A" },
  ] });
  ownerId = (await fixture.db.user.create({ data: { email: `${randomUUID()}@example.test`, isActive: true } })).id;
}, 30000);
beforeEach(async () => {
  await fixture.db.listingPublication.deleteMany();
  await fixture.db.listing.deleteMany();
  await fixture.db.publicMapArea.deleteMany();
  await fixture.db.publicMapRelease.deleteMany();
  await fixture.db.user.update({ where: { id: ownerId }, data: { isActive: true } });
});
afterAll(async () => { if (fixture) await fixture.close(); });

test("public search uses only the guarded snapshot, including rent and mandatory fee disclosure", async () => {
  await published(1);
  const response = await request(app()).get("/api/v1/listings").query({ cityCode: "TEST_A", rentMax: "20000" }).expect(200);
  publicSearchResponseSchema.parse(response.body);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body.data.items).toHaveLength(1);
  expect(response.body.data.items[0].rent).toBe(20000);
  expect(response.body.data.items[0].feeSummary.fixedMonthlyTotal).toBe(23000);
  expect(JSON.stringify(response.body)).not.toMatch(/PRIVATE_|addressLine|roomNumber|latitude|longitude|publisherId|listingId/);
  expect(response.body.data).not.toHaveProperty("total");
});
test("existing publication snapshots serve structured details from the same revision without exposing private fields", async () => {
  const { row, snapshot } = await published(1);
  await fixture.db.listing.update({ where: { id: row.id }, data: {
    areaPings: "8.50", areaSource: "INTERIOR", bathrooms: 0, totalFloors: 5, floorFrom: 3,
    minimumLeaseMonths: 6, occupancyMode: "DATE", availableFrom: new Date("2026-12-01"),
    carParkingStatus: "NO", carParkingType: "FLAT", petConditions: "PRIVATE_PET_CONDITIONS",
    contactEmail: "PRIVATE_EMAIL@example.test",
  } });
  await fixture.db.listingEquipmentItem.createMany({ data: [
    { listingId: row.id, code: "BED", status: "YES" },
    { listingId: row.id, code: "AIR_CONDITIONER", status: "UNKNOWN" },
  ] });
  await fixture.db.listingUtilityCharge.createMany({ data: [
    { listingId: row.id, kind: "ELECTRICITY", mode: "METERED", unit: "度", rate: "5.25", description: "PRIVATE_UTILITY_DESCRIPTION" },
    { listingId: row.id, kind: "WATER", mode: "METERED", unit: "PRIVATE_UTILITY_UNIT", rate: "7" },
    { listingId: row.id, kind: "INTERNET", mode: "FIXED", amount: 300, frequency: "MONTHLY" },
    { listingId: row.id, kind: "GAS", mode: "BY_BILL", source: "PRIVATE_BILL_SOURCE" },
  ] });
  await fixture.db.listingFeeItem.createMany({ data: [
    { id: randomUUID(), listingId: row.id, kind: "MANAGEMENT", mode: "FIXED", required: true, label: "PRIVATE_FEE_LABEL", amount: 3000, frequency: "QUARTERLY" },
  ] });

  const http = request(app());
  const response = await http.get(`/api/v1/listings/${row.publicId}`).expect(200);
  expect(JSON.stringify(response.body)).not.toMatch(/PRIVATE_|floorFrom|addressLine|roomNumber|contactEmail/);
  const { details, ...base } = publicListingDetailSchema.parse(response.body.data.listing);
  expect(base).toEqual(snapshot);
  expect(details).toMatchObject({
    areaPings: 8.5, areaSource: "INTERIOR", bathrooms: 0, totalFloors: 5, minimumLeaseMonths: 6,
    occupancyMode: "DATE", availableFrom: "2026-12-01", carParkingStatus: "NO",
    equipmentItems: [{ code: "AIR_CONDITIONER", status: "UNKNOWN" }, { code: "BED", status: "YES" }],
    utilityCharges: [
      { kind: "ELECTRICITY", mode: "METERED", unit: "度", rate: 5.25 },
      { kind: "GAS", mode: "BY_BILL" },
      { kind: "INTERNET", mode: "FIXED", amount: 300, frequency: "MONTHLY" },
      { kind: "WATER", mode: "METERED" },
    ],
    feeItems: [{ index: 0, kind: "MANAGEMENT", mode: "FIXED", amount: 3000, frequency: "QUARTERLY", required: true }],
  });
  expect(details).not.toHaveProperty("carParkingType");
  expect(details.utilityCharges?.[3]).not.toHaveProperty("rate");
  const results = await http.get("/api/v1/listings").expect(200);
  expect(results.body.data.items).toEqual([snapshot]);
  const stored = await fixture.db.listingPublication.findUniqueOrThrow({ where: { publicId: row.publicId } });
  expect(stored.snapshot).toEqual(snapshot);

  await fixture.db.listing.update({ where: { id: row.id }, data: { revision: 2 } });
  await http.get(`/api/v1/listings/${row.publicId}`).expect(404);
});
test.each(["PRIVATE_WORK_TITLE", "PRIVATE_WORK_DESCRIPTION", "PRIVATE_DOOR", "PRIVATE_ROOM", "%; DROP TABLE", "%"]) (
  "keyword does not search private data or execute wildcard/query text: %s", async q => {
    await published(1);
    const response = await request(app()).get("/api/v1/listings").query({ q }).expect(200);
    expect(response.body.data.items).toEqual([]);
    expect(await fixture.db.listing.count()).toBe(1);
  },
);
test("all fields must match one projection; repeated type selections are OR within one field", async () => {
  await published(1);
  await published(2, { rentalType: "ROOM", buildingType: "APARTMENT", rent: 12000, districtCode: "02" });
  await published(3, { rentalType: "INDEPENDENT_SUITE", rent: 26000 });
  const response = await request(app()).get("/api/v1/listings").query({
    cityCode: "TEST_A", districtCode: "01", q: "採光", rentMax: "20000",
    rentalType: ["ENTIRE_HOME", "ROOM"], buildingType: "ELEVATOR_BUILDING",
  }).expect(200);
  expect(response.body.data.items.map((r: { publicId: string }) => r.publicId)).toEqual([publicId(1)]);
});
test("draft, archived, trashed, restricted, inactive, stale and unprojected rows never become results", async () => {
  for (let n = 1; n <= 7; n++) await published(n);
  const variants: Prisma.ListingUpdateInput[] = [
    { status: "DRAFT" }, { status: "ARCHIVED" }, { status: "TRASHED", trashedAt: new Date() },
    { moderationStatus: "SUSPENDED" }, { revision: 2 },
  ];
  for (let index = 0; index < variants.length; index++)
    await fixture.db.listing.update({ where: { publicId: publicId(index + 2) }, data: variants[index] });
  const inactive = await fixture.db.user.create({ data: { email: `${randomUUID()}@example.test`, isActive: false } });
  await fixture.db.listing.update({ where: { publicId: publicId(7) }, data: { publisherId: inactive.id } });
  await fixture.db.listing.create({ data: { publisherId: ownerId, status: "PUBLISHED", title: "no projection" } });
  const response = await request(app()).get("/api/v1/listings").expect(200);
  expect(response.body.data.items.map((r: { publicId: string }) => r.publicId)).toEqual([publicId(1)]);
});
test("STOP_NEW preserves existing published rows; NOT_OPEN excludes rows and reports the selected region", async () => {
  await published(1, { cityCode: "TEST_B" });
  await published(2, { cityCode: "TEST_C" });
  const stopped = await request(app()).get("/api/v1/listings").query({ cityCode: "TEST_B" }).expect(200);
  expect(stopped.body.data.items.map((r: { publicId: string }) => r.publicId)).toEqual([publicId(1)]);
  expect(stopped.body.data.region.publicationPolicy).toBe("STOP_NEW");
  const closed = await request(app()).get("/api/v1/listings").query({ cityCode: "TEST_C" }).expect(200);
  expect(closed.body.data.items).toEqual([]);
  expect(closed.body.data.region.publicationPolicy).toBe("NOT_OPEN");
});
test("unknown or expired publication evidence blocks output instead of looking like an empty search", async () => {
  await published(1);
  const missing = await request(app(async () => null)).get("/api/v1/listings").expect(503);
  expect(missing.body.error.code).toBe("PUBLICATION_EVIDENCE_UNAVAILABLE");
  const expired: PublicationEvidenceReader = async (tx, row, at) => ({ ...(await evidence(tx, row, at))!, validUntil: new Date(at.getTime() - 1) });
  await request(app(expired)).get("/api/v1/listings").expect(503);
});
test("combined evidence hides unverified current contacts in both search and detail", async () => {
  const publishedRow = await published(1, { contactLine: "synthetic-line" });
  await fixture.db.listing.update({ where: { id: publishedRow.row.id }, data: {
    contactPhone: publishedRow.snapshot.contactPhone, contactLine: "synthetic-line",
  } });
  const proof = createPublicationEvidenceReader(async () => ({
    sourceReference: "ISOLATED_CONTACT_DECISION",
    validUntil: null,
    checks: { identity: true, contactControl: true, address: true },
    verifiedChannels: { phone: true, line: false },
  }), async () => ({
    sourceReference: "ISOLATED_SAFETY_DECISION",
    validUntil: null,
    checks: { privacy: true, duplicateUnit: true, imageRightsAndAssets: true, capacityAccounting: true, accountAndEntitlementLifecycle: true },
  }));
  const results = await request(app(proof)).get("/api/v1/listings").expect(200);
  const detail = await request(app(proof)).get(`/api/v1/listings/${publicId(1)}`).expect(200);
  expect(results.body.data.items[0]).toMatchObject({ contactPhone: publishedRow.snapshot.contactPhone, contactLine: null });
  expect(detail.body.data.listing).toMatchObject({ contactPhone: publishedRow.snapshot.contactPhone, contactLine: null });
});
test("unexpected fields, mismatched images and invalid first-publication data fail closed", async () => {
  const first = await published(1, { addressLine: "PRIVATE_NOT_ALLOWED" });
  await request(app()).get("/api/v1/listings").expect(503);
  await fixture.db.listingPublication.update({ where: { publicId: publicId(1) }, data: {
    snapshot: { ...first.snapshot, addressLine: undefined, images: [{ ...first.snapshot.images[0], displayPath: "https://example.test/secret" }] } as unknown as Prisma.InputJsonValue,
  } });
  await request(app()).get("/api/v1/listings").expect(503);
  await fixture.db.listingPublication.update({ where: { publicId: publicId(1) }, data: {
    snapshot: { ...first.snapshot, addressLine: undefined, firstPublishedAt: "not-a-time" } as unknown as Prisma.InputJsonValue,
  } });
  await request(app()).get("/api/v1/listings").expect(503);
});
test("NEWEST pagination orders known dates then unknown, with stable public IDs on ties", async () => {
  await published(4, { publicationHistory: "UNKNOWN", firstPublishedAt: null });
  await published(3, { firstPublishedAt: "2026-10-01T12:00:00.000Z" });
  await published(2);
  await published(1);
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const response: { body: unknown } = await request(app()).get("/api/v1/listings").query({ limit: "1", ...(cursor ? { cursor } : {}) }).expect(200);
    const { data } = publicSearchResponseSchema.parse(response.body);
    ids.push(...data.items.map(row => row.publicId));
    cursor = data.nextCursor;
  } while (cursor);
  expect(ids).toEqual([1, 2, 3, 4].map(publicId));
});
test.each(["RENT_ASC", "RENT_DESC"])("%s uses pure rent, then first date and stable ID", async sort => {
  await published(1, { rent: 30000 });
  await published(2, { rent: 20000 });
  await published(3, { rent: 20000, publicationHistory: "UNKNOWN", firstPublishedAt: null });
  await published(4, { rent: 10000 });
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const response: { body: unknown } = await request(app()).get("/api/v1/listings").query({ sort, limit: "1", ...(cursor ? { cursor } : {}) }).expect(200);
    const { data } = publicSearchResponseSchema.parse(response.body);
    ids.push(...data.items.map(row => row.publicId));
    cursor = data.nextCursor;
  } while (cursor);
  expect(ids).toEqual((sort === "RENT_ASC" ? [4, 2, 3, 1] : [1, 2, 3, 4]).map(publicId));
});
test("signed cursors bind filters/sort/page size and reject tampering or another server key", async () => {
  await published(1); await published(2);
  const first = await request(app()).get("/api/v1/listings").query({ limit: "1" }).expect(200);
  const cursor = first.body.data.nextCursor as string;
  await request(app()).get("/api/v1/listings").query({ cursor, limit: "2" }).expect(400);
  await request(app()).get("/api/v1/listings").query({ cursor, limit: "1", sort: "RENT_ASC" }).expect(400);
  await request(app()).get("/api/v1/listings").query({ cursor, limit: "1", q: "採光" }).expect(400);
  await request(app(evidence, Buffer.alloc(32, 8))).get("/api/v1/listings").query({ cursor, limit: "1" }).expect(400);
  const tampered = cursor.slice(0, -1) + (cursor.endsWith("A") ? "B" : "A");
  await request(app()).get("/api/v1/listings").query({ cursor: tampered, limit: "1" }).expect(400);
});
test("withdrawn cursor anchor requires refresh; newly withdrawn later rows do not reappear", async () => {
  await published(1); await published(2); await published(3);
  const first = await request(app()).get("/api/v1/listings").query({ limit: "1" }).expect(200);
  await fixture.db.listing.update({ where: { publicId: publicId(2) }, data: { status: "ARCHIVED" } });
  const next = await request(app()).get("/api/v1/listings").query({ limit: "1", cursor: first.body.data.nextCursor }).expect(200);
  expect(next.body.data.items.map((r: { publicId: string }) => r.publicId)).toEqual([publicId(3)]);
  await fixture.db.listing.update({ where: { publicId: publicId(1) }, data: { status: "ARCHIVED" } });
  await request(app()).get("/api/v1/listings").query({ limit: "1", cursor: first.body.data.nextCursor }).expect(409);
});
test.each([
  { limit: "101" }, { limit: "0" }, { limit: "1.5" }, { rentMin: "25000", rentMax: "20000" },
  { rentMax: "0" }, { rentalType: "OFFICE" }, { districtCode: "01" }, { pets: "true" },
  { bbox: "1,2,3,4" }, { sort: "DISTANCE" }, { q: "x".repeat(81) }, { q: ["one", "two"] },
])("unsupported or malformed search request is rejected rather than widened: %j", async query => {
  await request(app()).get("/api/v1/listings").query(query).expect(400);
});
test("map is explicitly unavailable and does not query or fabricate house coordinates", async () => {
  await published(1);
  const response = await request(app()).get("/api/v1/listings/map").query({ bbox: "1,2,3,4" }).expect(503);
  expect(response.body.error.code).toBe("PUBLIC_MAP_UNAVAILABLE");
  expect(JSON.stringify(response.body)).not.toMatch(/latitude|longitude|coordinates|PRIVATE_/);
});

const mapSource = { authority: "isolated-area-test", revision: "reviewed-v1" };
const bounds = "120.60,24.10,120.80,24.30";
const mapPath = "/api/v1/listings/map";

async function reviewedArea(center = 120.7) {
  await fixture.db.publicMapRelease.upsert({
    where: { authority_revision: mapSource },
    create: { ...mapSource, approvedAt: new Date("2026-10-01T00:00:00Z") },
    update: {},
  });
  const area = await fixture.db.publicMapArea.create({ data: {
    authority: mapSource.authority, sourceRevision: mapSource.revision,
    latitude: 24.2, longitude: center, west: center - 0.05, east: center + 0.05, south: 24.15, north: 24.25,
  } });
  return area.id;
}

async function assign(n: number, areaId: string) {
  await fixture.db.publicMapAssignment.create({ data: {
    authority: mapSource.authority, sourceRevision: mapSource.revision,
    publicId: publicId(n), publicationRevision: 1, areaId,
  } });
}

test("map requires a selected, approved, unrevoked release", async () => {
  await fixture.db.publicMapRelease.create({ data: mapSource });
  for (const source of [mapSource, { ...mapSource, revision: "missing" }]) {
    const unavailable = await request(app(evidence, key, source)).get(mapPath).query({ bbox: bounds }).expect(503);
    expect(unavailable.body.error.code).toBe("PUBLIC_MAP_UNAVAILABLE");
  }
  await fixture.db.publicMapRelease.update({
    where: { authority_revision: mapSource },
    data: { approvedAt: new Date("2026-10-01"), revokedAt: new Date("2026-10-02") },
  });
  await request(app(evidence, key, mapSource)).get(mapPath).query({ bbox: bounds }).expect(503);
});

test.each([
  "120,24,120,25", "120,25,121,24", "180,24,-180,25", "181,24,182,25",
  "120,90,121,91", "120,24,121,Infinity", "120,24,121,2e1", "120,24,121", "120,24,121,25,26",
])("map rejects unsupported or invalid viewport %s", async bbox => {
  await request(app(evidence, key, mapSource)).get(mapPath).query({ bbox }).expect(400);
});

test("map uses shared filters, groups by approved area and ignores private coordinates and hidden address", async () => {
  const a = await reviewedArea();
  const b = await reviewedArea(121.2);
  const one = await published(1);
  await published(2, { districtCode: "02" });
  await published(3);
  await published(4, { rent: 25000 });
  await published(5, { rentalType: "ROOM" });
  await published(6);
  const privateProperty = await fixture.db.property.create({ data: {
    cityCode: "TEST_A", districtCode: "01", addressLine: "PRIVATE_MAP_ADDRESS", createdById: ownerId,
    latitude: 24.1234567, longitude: 121.1234567,
  } });
  await fixture.db.listing.update({ where: { id: one.row.id }, data: { propertyId: privateProperty.id } });
  for (const n of [1, 2, 4, 5, 6]) await assign(n, a);
  await assign(3, b);
  const filters = { cityCode: "TEST_A", districtCode: "01", rentMax: "20000", q: "採光", rentalType: "ENTIRE_HOME" };
  const result = await request(app(evidence, key, mapSource)).get(mapPath).query({ bbox: bounds, ...filters }).expect(200);
  const { data } = publicMapResponseSchema.parse(result.body);
  expect(result.headers["cache-control"]).toBe("no-store");
  expect(data.status).toBe("READY");
  expect(data.matchedListingCount).toBe(2);
  expect(data.containsUnmappedListings).toBe(false);
  expect(data.markers).toEqual([{
    areaId: a, position: { kind: "APPROXIMATE_AREA", latitude: 24.2, longitude: 120.7,
      bounds: { west: 120.65, south: 24.15, east: 120.75, north: 24.25 } },
    listingCount: 2,
    listings: [1, 6].map(n => ({
      publicId: publicId(n), revision: 1, title: "公開採光兩房", cityCode: "TEST_A", districtCode: "01", rent: 20000,
      fixedMonthlyTotal: 23000, fixedMonthlyApproximate: expect.any(Boolean), usageCharges: expect.any(Array),
    })),
  }]);
  expect(JSON.stringify(result.body)).not.toMatch(/PRIVATE_|1234567|contactPhone|contactLine|publisherId|listingId/);

  // The physical point in this viewport is ignored; all selected public representatives are elsewhere.
  const privateViewport = await request(app(evidence, key, mapSource)).get(mapPath)
    .query({ bbox: "121.10,24.11,121.15,24.14", ...filters }).expect(200);
  expect(privateViewport.body.data).toMatchObject({ markers: [], matchedListingCount: 0, containsUnmappedListings: false });
  await fixture.db.property.delete({ where: { id: privateProperty.id } }).catch(async () => {
    await fixture.db.listing.update({ where: { id: one.row.id }, data: { propertyId: null } });
    await fixture.db.property.delete({ where: { id: privateProperty.id } });
  });
});

test("map discloses missing assignments without treating them as zero or using stale revisions", async () => {
  const area = await reviewedArea();
  const first = await published(1);
  await assign(1, area);
  await fixture.db.listing.update({ where: { id: first.row.id }, data: { revision: 2 } });
  await fixture.db.listingPublication.update({ where: { publicId: publicId(1) }, data: {
    revision: 2, snapshot: { ...first.snapshot, revision: 2 } as Prisma.InputJsonValue,
  } });
  const data = publicMapResponseSchema.parse((await request(app(evidence, key, mapSource))
    .get(mapPath).query({ bbox: bounds }).expect(200)).body).data;
  expect(data).toMatchObject({ markers: [], matchedListingCount: 0, containsUnmappedListings: true });
});

test("map withdrawals and unknown evidence do not return markers or stale counts", async () => {
  const area = await reviewedArea();
  const first = await published(1);
  await assign(1, area);
  const noProof = await request(app(async () => null, key, mapSource)).get(mapPath).query({ bbox: bounds }).expect(503);
  expect(noProof.body.error.code).toBe("PUBLICATION_EVIDENCE_UNAVAILABLE");
  await fixture.db.listing.update({ where: { id: first.row.id }, data: { moderationStatus: "SUSPENDED" } });
  const result = await request(app(async () => null, key, mapSource)).get(mapPath).query({ bbox: bounds }).expect(200);
  expect(result.body.data).toMatchObject({ markers: [], matchedListingCount: 0, containsUnmappedListings: false });
});

test("map refuses an invented complete count once it hits the search budget", async () => {
  const a = await reviewedArea();
  for (let n = 1; n <= 201; n++) {
    await published(n);
    await assign(n, a);
  }
  const result = await request(app(evidence, key, mapSource)).get(mapPath).query({ bbox: bounds }).expect(200);
  expect(publicMapResponseSchema.parse(result.body).data).toMatchObject({
    status: "NARROW_SEARCH", markers: [], matchedListingCount: null, containsUnmappedListings: null,
  });
}, 20_000);
