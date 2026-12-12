import { createHash, randomBytes, randomUUID } from "node:crypto";
import sharp from "sharp";
import { createApp } from "../../src/app-factory.js";
import { resolveCurrentEntitlement } from "../../src/modules/entitlements/entitlement.service.js";
import { equipmentCodes } from "../../src/modules/listings/input-rules.js";
import {
  createListingVerificationEvidenceReader,
  createListingVerificationService,
  type ListingVerificationSourcePolicy,
} from "../../src/modules/listings/listing-verification.service.js";
import { createPublicationEvidenceReader, type PublicationSafetyReader } from "../../src/modules/listings/publication-evidence.js";
import type { MediaDependencies, RecoverableImageStore } from "../../src/modules/media/draft-media.service.js";
import { createListingImageCapacityAuthorizer, readListingImageStorageUsage, type ReadEffectiveLimit } from "../../src/modules/media/listing-image-capacity.js";
import type { ImageVariantName } from "../../src/modules/media/private-image-store.js";
import { isolatedDatabase } from "./isolated-database.js";

const emailDomain = "staging-publication.invalid";
const address = {
  cityCode: "STAGE", districtCode: "01", addressLine: "演練用地址－測試街 1 號",
  roomNumber: "演練 A 室", roomIdentifierSource: "CUSTOM", addressKind: "STANDARD",
} as const;
const title = "信安隔離演練房源";
const description = "合成房源，供隔離驗收。";
const contactName = "測試刊登者";
const phone = "0000000000";
const line = "staging_fixture";
const imageLimit = 1_000_000n;
const syntheticEmail = (email: string | undefined) => email?.endsWith(`@${emailDomain}`) === true;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function testStore() {
  const objects = new Map<string, { nonce: string; variants: Map<ImageVariantName, Buffer> }>();
  const createStore = (): RecoverableImageStore => {
    const proof = new Map<string, string>();
    function owned(id: string) {
      const object = objects.get(id);
      if (object && object.nonce !== proof.get(id)) throw new Error("Unexpected staging image owner");
      return object;
    }
    return {
      async reserve(id, nonce) {
        if (!nonce || objects.has(id)) throw new Error("Invalid staging image reservation");
        proof.set(id, nonce);
        objects.set(id, { nonce, variants: new Map() });
      },
      restoreReservation(id, nonce) { proof.set(id, nonce); },
      async reconcileReservation(id) { return owned(id) ? "OWNED" : "ABSENT"; },
      async put(id, variant, data) {
        const image = owned(id);
        if (!image || image.variants.has(variant)) throw new Error("Invalid staging image write");
        image.variants.set(variant, Buffer.from(data));
      },
      async remove(id) { if (owned(id)) objects.delete(id); },
      async read(id, variant) {
        const data = objects.get(id)?.variants.get(variant);
        if (!data) throw new Error("Missing staging image");
        return Buffer.from(data);
      },
    };
  };
  return { createStore, objects };
}

/** The fixture always owns its disposable Unix-socket DB and memory store. No source or override is accepted from HTTP. */
export async function createStagingPublicationFixture({ photoCount = 3 } = {}) {
  const colors = ["#a9b5af", "#c4bcb1", "#839aa1", "#e3c1a4", "#bfd0de", "#db9996", "#91b99c"];
  const images = await Promise.all(colors.slice(0, photoCount).map(background =>
    sharp({ create: { width: 30, height: 24, channels: 3, background } }).png().toBuffer()));
  const imageDigests = new Set(images.map(hash));
  const fixture = await isolatedDatabase();
  const { db } = fixture;
  const { createStore, objects } = testStore();
  const namespace = `STAGING_ONLY_${randomUUID()}`;
  const decisionScope = new Map<string, string>();
  const bindingKey = ({ ownerId, scopeId, kind, subjectDigest, boundRevision }: {
    ownerId: string; scopeId: string; kind: string; subjectDigest: string; boundRevision: number | null;
  }) => JSON.stringify([ownerId, scopeId, kind, subjectDigest, boundRevision]);

  const source = () => ({ type: "REVIEWER" as const, authority: namespace, actorReference: "synthetic-fixture", decisionReference: randomUUID() });
  const authorizeSource: ListingVerificationSourcePolicy = async (_tx, fact) =>
    fact.source.type === "REVIEWER" && fact.source.authority === namespace && fact.source.actorReference === "synthetic-fixture" &&
    decisionScope.get(fact.source.decisionReference) === bindingKey(fact);
  const writer = createListingVerificationService(db, authorizeSource);
  const readLimit: ReadEffectiveLimit = async (tx, ownerId) => {
    const owner = await tx.user.findUnique({ where: { id: ownerId }, select: { email: true, isActive: true, accountState: true } });
    if (!owner?.isActive || owner.accountState !== "ACTIVE" || !syntheticEmail(owner.email)) return null;
    const entitlement = await resolveCurrentEntitlement(tx, ownerId);
    return entitlement.status === "READY" ? imageLimit : null;
  };
  const media: MediaDependencies = {
    namespace, createStore, readEffectiveLimit: readLimit,
    authorizeCapacity: createListingImageCapacityAuthorizer(readLimit),
    leaseMs: 60_000,
    options: { maxInputBytes: 10_000, maxInputPixels: 10_000, displayMaxEdge: 32, thumbnailMaxEdge: 16, quality: 82, timeoutSeconds: 5 },
  };
  const readSafety: PublicationSafetyReader = async (tx, row) => {
    if (row.title !== title || row.description !== description || row.contactName !== contactName || row.contactPhone !== phone || row.contactLine !== line ||
        row.exactAddressConsentAt !== null || row.moderationStatus !== "NONE") return null;
    const privateAddress = await tx.draftAddress.findUnique({ where: { listingId: row.id } });
    if (!privateAddress || Object.entries(address).some(([key, value]) => privateAddress[key as keyof typeof address] !== value) ||
        privateAddress.buildingNumber !== null || privateAddress.communityName !== null) return null;
    const duplicate = await tx.listing.count({ where: {
      id: { not: row.id }, publisherId: row.publisherId, status: { not: "DELETED" },
      draftAddress: { is: { cityCode: address.cityCode, districtCode: address.districtCode, addressLine: address.addressLine, roomNumber: address.roomNumber } },
    } });
    const limit = await readLimit(tx, row.publisherId);
    const usage = await readListingImageStorageUsage(tx, row.publisherId);
    if (duplicate || limit === null || usage.status !== "KNOWN" || usage.usedBytes + usage.reservedBytes > limit) return null;

    const references = await tx.listingMedia.findMany({ where: { listingId: row.id }, include: { asset: true } });
    const assets = references.map(reference => reference.asset);
    if (assets.length !== images.length || assets.some(asset => !asset?.gpsRemovedAt)) return null;
    const jobs = await tx.mediaUpload.findMany({ where: {
      id: { in: assets.flatMap(asset => asset ? [asset.id] : []) }, namespace,
      ownerId: row.publisherId, listingId: row.id, state: "ATTACHED",
    }, orderBy: { id: "asc" } });
    if (jobs.length !== assets.length || jobs.some(job => !imageDigests.has(job.inputDigest) || !job.rightsConfirmedAt)) return null;
    for (const asset of assets) {
      if (!asset) return null;
      const object = objects.get(asset.id);
      const job = jobs.find(value => value.id === asset.id);
      const display = object?.variants.get("display"), thumbnail = object?.variants.get("thumbnail");
      if (!job || object?.nonce !== job.nonce || !display || !thumbnail ||
          BigInt(display.length) !== asset.displayBytes || BigInt(thumbnail.length) !== asset.thumbnailBytes) return null;
    }
    return {
      sourceReference: `${namespace}:${jobs.map(job => job.id).join(",")}`,
      validUntil: null,
      checks: { privacy: true, duplicateUnit: true, imageRightsAndAssets: true, capacityAccounting: true, accountAndEntitlementLifecycle: true },
    };
  };

  try {
    await db.city.create({ data: { code: address.cityCode, name: "隔離縣市", isEnabled: true, publicationPolicy: "OPEN" } });
    await db.district.create({ data: { code: address.districtCode, cityCode: address.cityCode, name: "隔離區" } });
    const searchCursorSecret = randomBytes(32);
    const createApplication = (options: NonNullable<Parameters<typeof createApp>[3]> = {}) => {
      const appOptions = { ...options, searchCursorSecret };
      if (options.web?.stagingReview) {
        return createApp(db, media, undefined, appOptions);
      }
      const verification = createListingVerificationEvidenceReader(authorizeSource);
      return createApp(db, media, createPublicationEvidenceReader(verification, readSafety), appOptions);
    };
    const app = createApplication();
    const draft = {
      title, description, rentalType: "INDEPENDENT_SUITE", buildingType: "TOWNHOUSE", areaPings: 8.5,
      areaSource: "INTERIOR", address, totalFloors: 4, floorMode: "SINGLE", floorFrom: 2,
      bathrooms: 1, sharedSpaces: [], rent: 20_001, depositMode: "MONTHS", depositMonths: 2,
      elevatorStatus: "UNKNOWN", petPolicy: "NOT_ALLOWED", cookingPolicy: "DISCUSS", laundryStatus: "SHARED",
      dryingStatus: "NONE", garbageStatus: "SELF", subsidyPolicy: "UNKNOWN", minimumLeaseMonths: 1,
      occupancyMode: "NEGOTIABLE", publisherType: "LANDLORD", contactName, contactPhone: phone, contactLine: line,
      carParkingStatus: "NO", motorcycleParkingStatus: "UNKNOWN",
      equipmentItems: equipmentCodes.map(code => ({ code, status: code === "BED" ? "YES" : "UNKNOWN" })),
      utilityCharges: ["WATER", "ELECTRICITY", "GAS", "INTERNET"].map(kind => ({ kind, mode: "INCLUDED" })),
      feeItems: [
        { kind: "MANAGEMENT", label: "管理費", mode: "NONE", required: true },
        { kind: "SERVICE", label: "服務費", mode: "PERCENT", percentage: 50, frequency: "ONCE", required: true, paymentTiming: "簽約時", payee: contactName },
      ],
    };
    return {
      app, createApplication, db, draft, images, emailDomain,
      paths: {
        register: "/api/v1/auth/register", login: "/api/v1/auth/login", listings: "/api/v1/me/listings",
        search: "/api/v1/listings", listing: (id: string) => `/api/v1/me/listings/${id}`,
        media: (id: string) => `/api/v1/drafts/${id}/images`, publicListing: (publicId: string) => `/api/v1/listings/${publicId}`,
      },
      async approveListing(listingId: string) {
        const row = await db.listing.findUnique({ where: { id: listingId }, include: { publisher: { select: { email: true } } } });
        if (!row || row.status !== "DRAFT" || !syntheticEmail(row.publisher.email) || row.title !== title ||
            row.contactPhone !== phone || row.contactLine !== line) throw new Error("This listing is outside the synthetic fixture");
        const decisions = new Map<string, string>();
        for (const kind of ["EMAIL", "PUBLISHER", "PHONE", "ADDRESS"] as const) {
          const subject = await writer.getSubject(listingId, kind);
          if (!subject || subject.revision !== row.revision) throw new Error(`Fixture approval subject unavailable: ${kind}`);
          const issued = source();
          decisionScope.set(issued.decisionReference, bindingKey(subject));
          const { decisionId } = await writer.approve(subject, { source: issued, decidedAt: new Date(), expiresAt: null });
          decisions.set(kind, decisionId);
        }
        return decisions;
      },
      async revokeApproval(decisionId: string) {
        const decision = await db.listingVerificationDecision.findUniqueOrThrow({ where: { id: decisionId } });
        if (decision.sourceAuthority !== namespace) throw new Error("This decision is outside the synthetic fixture");
        const issued = source();
        decisionScope.set(issued.decisionReference, bindingKey(decision));
        await writer.revoke(decisionId, { source: issued, decidedAt: new Date() });
      },
      async close() {
        try { await fixture.close(); }
        finally { objects.clear(); decisionScope.clear(); }
      },
    };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}
