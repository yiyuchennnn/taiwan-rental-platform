import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createStagingPublicationFixture } from "./helpers/staging-publication.js";
import { publicListingDetailSchema } from "../src/modules/listings/public-listing.schema.js";

let fixture: Awaited<ReturnType<typeof createStagingPublicationFixture>>;

beforeAll(async () => { fixture = await createStagingPublicationFixture(); }, 30_000);
afterAll(async () => { await fixture?.close(); });

test("synthetic owner publishes only after private verification and receives filtered public data", async () => {
  const http = request(fixture.app);
  const ready = await http.get("/api/v1/readiness").expect(200);
  expect(ready.body.data.capabilities.publication).toBe(false);
  const credentials = { email: `${randomUUID()}@${fixture.emailDomain}`, password: "SyntheticOnlyPassword123!" };
  await http.post("/api/v1/auth/register").send(credentials).expect(201);
  const signedIn = await http.post("/api/v1/auth/login").send(credentials).expect(200);
  const bearer = `Bearer ${signedIn.body.data.accessToken}`;
  const created = await http.post("/api/v1/me/listings").set("Authorization", bearer)
    .set("Idempotency-Key", randomUUID()).send({ draft: fixture.draft }).expect(201);
  const id = created.body.data.operation.resourceId;
  const path = `/api/v1/me/listings/${id}`;
  const mediaPath = `/api/v1/drafts/${id}/images`;
  let cover: string | undefined;
  for (const [index, image] of fixture.images.entries()) {
    const saved = await http.post(mediaPath).set("Authorization", bearer).set("Idempotency-Key", randomUUID())
      .set("If-Match", `"${index + 1}"`).set("X-Image-Rights-Confirmed", "true")
      .set("Content-Type", "image/png").send(image).expect(201);
    cover ??= saved.body.data.images[0].id;
  }
  await http.put(`${mediaPath}/${cover}/cover`).set("Authorization", bearer).send({ expectedRevision: 4 }).expect(200);
  const preview = () => http.post(`${path}/preview`).set("Authorization", bearer).send({ expectedRevision: 5 }).expect(200);
  const publish = (previewId: string) => http.post(`${path}/publish`).set("Authorization", bearer).set("Idempotency-Key", randomUUID())
    .send({ expectedRevision: 5, previewId, confirmed: true });

  const first = (await preview()).body.data.preview;
  expect(first.validation.confirmedRulesPassed).toBe(true);
  expect(first.publicationEvidenceStatus).toBe("UNAVAILABLE");
  expect(first).not.toHaveProperty("sourceReference");
  const unavailable = await publish(first.id).expect(503);
  expect(unavailable.body.error.code).toBe("PUBLICATION_EVIDENCE_UNAVAILABLE");

  const decisions = await fixture.approveListing(id);
  expect(decisions.size).toBe(4);
  expect(await fixture.db.listingVerificationDecision.count()).toBe(4);
  await publish(first.id).expect(409);
  const refreshed = (await preview()).body.data.preview;
  expect(refreshed.publicationEvidenceStatus).toBe("AVAILABLE");
  const published = await publish(refreshed.id).expect(200);
  expect(published.body.data.operation.resultStatus).toBe("PUBLISHED");

  const listing = await fixture.db.listing.findUniqueOrThrow({ where: { id } });
  const publicPath = `/api/v1/listings/${listing.publicId}`;
  const { details, ...publicListing } = publicListingDetailSchema.parse((await http.get(publicPath).expect(200)).body.data.listing);
  expect(publicListing).toMatchObject({
    cityCode: "STAGE", districtCode: "01", contactPhone: fixture.draft.contactPhone, contactLine: null,
    feeSummary: { rent: 20_001, fixedMonthlyTotal: 20_001, oneTimeFees: [{ amount: 10_001 }] },
  });
  expect(details).toMatchObject({
    areaPings: 8.5, areaSource: "INTERIOR", bathrooms: 1, totalFloors: 4, minimumLeaseMonths: 1,
    equipmentItems: expect.arrayContaining([{ code: "BED", status: "YES" }]),
    utilityCharges: expect.arrayContaining([{ kind: "ELECTRICITY", mode: "INCLUDED" }]),
    feeItems: [{ index: expect.any(Number), kind: "MANAGEMENT", mode: "NONE", required: true }],
  });
  expect(details).not.toHaveProperty("floorFrom");
  expect(JSON.stringify(publicListing)).not.toContain(fixture.draft.address.addressLine);
  expect(JSON.stringify(publicListing)).not.toContain("synthetic-fixture");
  await http.get(publicListing.images[0].thumbnailPath).expect("Content-Type", /image\/webp/).expect(200);
  const results = await http.get(fixture.paths.search).query({ cityCode: fixture.draft.address.cityCode }).expect(200);
  expect(results.body.data.items).toEqual([publicListing]);

  await fixture.revokeApproval(decisions.get("PHONE")!);
  await http.get(publicPath).expect(503);
  await http.get(publicListing.images[0].thumbnailPath).expect(503);
  const revoked = await http.get(fixture.paths.search).query({ cityCode: fixture.draft.address.cityCode }).expect(503);
  expect(revoked.body.error.code).toBe("PUBLICATION_EVIDENCE_UNAVAILABLE");
}, 20_000);
