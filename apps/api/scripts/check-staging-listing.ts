import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readFile } from "node:fs/promises";
import sharp, { type Metadata } from "sharp";
import { z } from "zod";
import { publicListingDetailSchema } from "../src/modules/listings/public-listing.schema.js";
import { publicSearchResponseSchema } from "../src/modules/listings/public-search.schema.js";
import { provisionalImageProfile } from "../src/modules/media/image-profile.js";

const readinessSchema = z.object({ data: z.object({
  database: z.literal("READY"), schema: z.literal("READY"),
  capabilities: z.object({ draftCommands: z.literal(true), imageUpload: z.boolean(), publication: z.boolean() }),
}) });
const namedRegionSchema = z.object({ code: z.string().trim().min(1), name: z.string().trim().min(1) });
const cityCatalogueSchema = namedRegionSchema.extend({ districts: z.array(namedRegionSchema) });
const regionSchema = cityCatalogueSchema.extend({ publicationPolicy: z.enum(["UNKNOWN", "NOT_OPEN", "OPEN", "STOP_NEW"]) });
const regionsSchema = z.object({ data: z.object({ regions: z.array(regionSchema) }) });
const publicDetailSchema = z.object({ data: z.object({ listing: publicListingDetailSchema }).strict() }).strict();
const contactModes = z.enum(["phone", "line", "both"]);
const diagnosticErrorSchema = z.object({ error: z.object({ code: z.enum([
  "STAGING_ACCESS_REQUIRED", "DEPENDENCIES_UNAVAILABLE", "PUBLICATION_EVIDENCE_UNAVAILABLE",
  "PUBLIC_PROJECTION_INVALID", "PUBLIC_SEARCH_RETRY_REQUIRED", "REGION_POLICY_UNAVAILABLE", "INTERNAL_SERVER_ERROR",
]) }) });
const healthSchema = z.object({ status: z.literal("ok"), service: z.literal("taiwan-rental-api") });
const unavailableStatus = new Set([502, 503, 504]);
type Arguments = { origin: string; publicId?: string; contact?: z.infer<typeof contactModes> };
type Check = { step: string; requestId?: string };
type Probe = Check & { status?: number; reason?: string; errorCode?: string; appRunning?: boolean; publicationAvailable?: boolean };
type Failure = Check & { reason: string; status?: number; diagnostics?: Probe[] };

class StagingCheckError extends Error {
  constructor(readonly details: Failure) { super(details.reason); }
}

function responseRequestId(response?: Response) {
  const parsed = z.uuid().safeParse(response?.headers.get("x-request-id"));
  return parsed.success ? parsed.data : undefined;
}

function responseType(response: Response) {
  return response.headers.get("content-type")?.toLowerCase().split(";", 1)[0];
}

function fail(step: string, reason: string, response?: Response): never {
  throw new StagingCheckError({ step, reason, status: response?.status, requestId: responseRequestId(response) });
}

function parseArguments(values: string[]): Arguments {
  const [originValue, publicId, contactValue] = values;
  if (!originValue || values.length > 3 || Boolean(publicId) !== Boolean(contactValue))
    fail("INPUT", "EXPECTED_ORIGIN_AND_OPTIONAL_LISTING_ID_WITH_CONTACT_MODE");
  let url: URL;
  try { url = new URL(originValue); }
  catch { fail("INPUT", "INVALID_ORIGIN"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.origin !== originValue)
    fail("INPUT", "HTTPS_ORIGIN_REQUIRED");
  if (publicId && !z.uuid().safeParse(publicId).success) fail("INPUT", "INVALID_PUBLIC_LISTING_ID");
  const contact = contactValue ? contactModes.safeParse(contactValue) : undefined;
  if (contact && !contact.success) fail("INPUT", "INVALID_EXPECTED_CONTACT_MODE");
  return { origin: url.origin, publicId, contact: contact?.data };
}

async function summarizeRegions(regions: z.infer<typeof regionSchema>[]) {
  const bundle = new URL("../prisma/data/taiwan-districts.json", import.meta.url);
  const requiredCities = z.array(cityCatalogueSchema).nonempty().parse(JSON.parse(await readFile(bundle, "utf8")));
  const codes = new Map(regions.map(city => [city.code, new Set(city.districts.map(district => district.code))]));
  const complete = requiredCities.every(city => {
    const districts = codes.get(city.code);
    return districts && city.districts.every(district => districts.has(district.code));
  });
  const openCities = regions.filter(city => city.publicationPolicy === "OPEN");
  return {
    metadata: regions.length === 0 ? "EMPTY" : complete ? "READY" : "PARTIAL",
    cities: regions.length,
    districts: regions.reduce((total, city) => total + city.districts.length, 0),
    openCities: openCities.length,
    openCitiesWithDistricts: openCities.filter(city => city.districts.length > 0).length,
  } as const;
}

/** Read-only guest checks. The application must already be isolated and the operator must have permission to view the case. */
export async function checkStagingListing(args: string[], stagingPassword = process.env.XINAN_STAGING_CHECK_PASSWORD) {
  const { origin, publicId, contact } = parseArguments(args);
  const checks: Check[] = [];
  const headers = stagingPassword ? { "X-Staging-Access": stagingPassword } : undefined;
  async function request(step: string, path: string, gated = true) {
    const url = new URL(path, origin);
    if (url.origin !== origin) fail(step, "ORIGIN_MISMATCH");
    try {
      return await fetch(url, { method: "GET", headers: gated ? headers : undefined,
        redirect: "manual", signal: AbortSignal.timeout(15_000) });
    }
    catch { fail(step, "CONNECTION_UNAVAILABLE"); }
  }

  async function get(step: string, path: string, expectedType: string | string[], noStore = true) {
    const response = await request(step, path);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      fail(step, "UNEXPECTED_HTTP_STATUS", response);
    }
    const contentType = responseType(response);
    if (!contentType || ![expectedType].flat().includes(contentType)) fail(step, "UNEXPECTED_CONTENT_TYPE", response);
    if (noStore && !response.headers.get("cache-control")?.toLowerCase().split(/\s*,\s*/).includes("no-store"))
      fail(step, "NO_STORE_REQUIRED", response);
    const requestId = responseRequestId(response);
    checks.push({ step, ...(requestId ? { requestId } : {}) });
    return response;
  }

  async function diagnosticProbe(step: string, path: string, gated: boolean): Promise<Probe> {
    let response: Response;
    try { response = await request(step, path, gated); }
    catch { return { step, reason: "CONNECTION_UNAVAILABLE" }; }

    const result: Probe = { step, status: response.status, requestId: responseRequestId(response) };
    const inspectSuccess = step === "API_HEALTH" || step === "API_READINESS";
    if (responseType(response) !== "application/json" || (response.ok && !inspectSuccess)) {
      await response.body?.cancel().catch(() => {});
      return result;
    }
    let payload: unknown;
    try { payload = await response.json(); }
    catch { return { ...result, reason: "INVALID_JSON" }; }
    if (!response.ok) {
      const parsed = diagnosticErrorSchema.safeParse(payload);
      return parsed.success ? { ...result, errorCode: parsed.data.error.code } : result;
    }
    if (step === "API_HEALTH") return { ...result, appRunning: healthSchema.safeParse(payload).success };
    const ready = readinessSchema.safeParse(payload);
    return ready.success ? { ...result, publicationAvailable: ready.data.data.capabilities.publication }
      : { ...result, reason: "READINESS_CONTRACT_MISMATCH" };
  }

  async function json(step: string, response: Response) {
    try { return await response.json() as unknown; }
    catch { fail(step, "INVALID_JSON", response); }
  }

  function stageShell(step: string, html: string, response: Response) {
    if (!html.includes('class="site-stage"') || !html.includes('<meta name="robots" content="noindex,nofollow">'))
      fail(step, "STAGING_MARKER_MISSING", response);
  }

  let home: Response;
  try { home = await get("STAGING_HOME", "/", "text/html"); }
  catch (error) {
    if (!(error instanceof StagingCheckError) || !unavailableStatus.has(error.details.status ?? 0)) throw error;
    const diagnostics = await Promise.all([
      diagnosticProbe("API_HEALTH", "/api/v1/health", false),
      diagnosticProbe("API_READINESS", "/api/v1/readiness", true),
      diagnosticProbe("REGION_CATALOGUE", "/web/regions", true),
      diagnosticProbe("HOME_PUBLIC_SEARCH", "/api/v1/listings?limit=6", true),
    ]);
    throw new StagingCheckError({ ...error.details, diagnostics });
  }
  stageShell("STAGING_HOME", await home.text(), home);
  const publisher = await get("PUBLISHER_SHELL", "/publisher", "text/html");
  const publisherHtml = await publisher.text();
  stageShell("PUBLISHER_SHELL", publisherHtml, publisher);
  if (!publisherHtml.includes('id="publisher-root"')) fail("PUBLISHER_SHELL", "WORKSPACE_ENTRY_MISSING", publisher);
  const asset = await get("PUBLISHER_ASSET", "/assets/site.js", ["text/javascript", "application/javascript"], false);
  await asset.body?.cancel();
  const readinessResponse = await get("API_READINESS", "/api/v1/readiness", "application/json");
  const readiness = readinessSchema.safeParse(await json("API_READINESS", readinessResponse));
  if (!readiness.success) fail("API_READINESS", "READINESS_CONTRACT_MISMATCH", readinessResponse);
  const capabilities = readiness.data.data.capabilities;
  const regionsResponse = await get("REGION_CATALOGUE", "/web/regions", "application/json");
  const regions = regionsSchema.safeParse(await json("REGION_CATALOGUE", regionsResponse));
  if (!regions.success) fail("REGION_CATALOGUE", "REGION_CATALOGUE_CONTRACT_MISMATCH", regionsResponse);
  const regionCatalogue = await summarizeRegions(regions.data.data.regions);

  if (!publicId) return { scope: "STAGING_READINESS_ONLY", checks, capabilities, regionCatalogue,
    operatorGates: ["RESOURCE_ISOLATION", "REVIEWER_AND_AUTHORIZED_CASE", "R2_UPLOAD_AND_CLEANUP", "PUBLICATION_AND_WITHDRAWAL"] };

  const detailPath = `/api/v1/listings/${publicId}`;
  async function currentDetail(step: string) {
    const response = await get(step, detailPath, "application/json");
    const parsed = publicDetailSchema.safeParse(await json(step, response));
    if (!parsed.success || parsed.data.data.listing.publicId !== publicId) fail(step, "PUBLIC_DETAIL_CONTRACT_MISMATCH", response);
    return parsed.data.data.listing;
  }

  const listing = await currentDetail("PUBLIC_DETAIL");
  const { details: _details, ...listingSummary } = listing;
  const expectedPhone = contact === "phone" || contact === "both";
  const expectedLine = contact === "line" || contact === "both";
  if (Boolean(listing.contactPhone) !== expectedPhone || Boolean(listing.contactLine) !== expectedLine)
    fail("PUBLIC_DETAIL", "CONTACT_VISIBILITY_MISMATCH");
  if (!listing.feeSummary?.serviceFee || listing.feeSummary.rent !== listing.rent ||
      listing.feeSummary.serviceFee.amount !== (listing.feeSummary.serviceFee.mode === "NONE" ? 0 : Math.round(listing.rent / 2)))
    fail("PUBLIC_DETAIL", "CURRENT_FEE_SUMMARY_MISMATCH");
  if (listing.images.length < 3 || listing.images.length > 30 || listing.images.filter(image => image.isCover).length !== 1 ||
      new Set(listing.images.map(image => image.id)).size !== listing.images.length)
    fail("PUBLIC_DETAIL", "PUBLISHED_IMAGE_SET_MISMATCH");

  const filters = new URLSearchParams({ cityCode: listing.cityCode, districtCode: listing.districtCode,
    rentMin: String(listing.rent), rentMax: String(listing.rent), limit: "100" });
  let found = false;
  for (let page = 0; page < 5 && !found; page++) {
    const step = "FILTERED_SEARCH";
    const response = await get(step, `/api/v1/listings?${filters}`, "application/json");
    const parsed = publicSearchResponseSchema.safeParse(await json(step, response));
    if (!parsed.success) fail(step, "PUBLIC_SEARCH_CONTRACT_MISMATCH", response);
    const { items, nextCursor } = parsed.data.data;
    const match = items.find(item => item.publicId === publicId);
    if (match && !isDeepStrictEqual(match, listingSummary)) fail(step, "SEARCH_AND_DETAIL_DISAGREE", response);
    found = match !== undefined;
    if (!nextCursor || nextCursor === filters.get("cursor")) break;
    filters.set("cursor", nextCursor);
  }
  if (!found) fail("FILTERED_SEARCH", "LISTING_REVISION_NOT_FOUND_WITHIN_CHECK_WINDOW");

  const viewStep = "RENTER_LISTING_SHELL";
  const view = await get(viewStep, `/listings/${publicId}`, "text/html");
  const viewHtml = await view.text();
  stageShell(viewStep, viewHtml, view);
  const expectedGallery = [...listing.images]
    .sort((first, second) => Number(second.isCover) - Number(first.isCover))
    .map(image => image.displayPath);
  const renderedGallery = Array.from(viewHtml.matchAll(/ data-photo-src="([^"]+)"/g), match => match[1]);
  if (!viewHtml.includes('data-testid="photo-dialog"') || !isDeepStrictEqual(renderedGallery, expectedGallery))
    fail(viewStep, "RENTER_GALLERY_MISMATCH", view);
  if (typeof listing.details.areaPings === "number" && !viewHtml.includes("<dt>面積</dt>"))
    fail(viewStep, "RENTER_AREA_MISSING", view);
  for (const image of listing.images) {
    for (const [variant, path, maxEdge] of [["display", image.displayPath, provisionalImageProfile.displayMaxEdge],
      ["thumbnail", image.thumbnailPath, provisionalImageProfile.thumbnailMaxEdge]] as const) {
      const step = `PUBLIC_IMAGE_${variant.toUpperCase()}`;
      if (path !== `${detailPath}/images/${image.id}/${variant}`) fail(step, "IMAGE_PATH_SCOPE_MISMATCH");
      const response = await get(step, path, "image/webp");
      const reader = response.body?.getReader();
      if (!reader) fail(step, "IMAGE_BODY_MISSING", response);
      const chunks: Uint8Array[] = [];
      let received = 0;
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        received += result.value.length;
        if (received > provisionalImageProfile.maxInputBytes) {
          await reader.cancel();
          fail(step, "IMAGE_BYTES_EXCEED_CHECK_LIMIT", response);
        }
        chunks.push(result.value);
      }
      const picture = sharp(Buffer.concat(chunks), { limitInputPixels: maxEdge * maxEdge });
      let metadata: Metadata;
      try { metadata = await picture.metadata(); }
      catch { fail(step, "IMAGE_WEBP_UNREADABLE", response); }
      if (metadata.format !== "webp" || !metadata.width || !metadata.height || Math.max(metadata.width, metadata.height) > maxEdge)
        fail(step, "IMAGE_PROFILE_MISMATCH", response);
      try { await picture.stats(); }
      catch { fail(step, "IMAGE_WEBP_UNREADABLE", response); }
    }
  }
  const refreshed = await currentDetail("PUBLIC_DETAIL_RECHECK");
  if (!isDeepStrictEqual(refreshed, listing))
    fail("PUBLIC_DETAIL_RECHECK", "LISTING_OR_CONTACT_CHANGED_DURING_CHECK");

  return { scope: "STAGING_PUBLIC_READBACK", checks, capabilities, regionCatalogue, revision: listing.revision,
    images: listing.images.length, verifiedContactChannels: contact,
    operatorGates: ["EVIDENCE_AUTHORITY_AND_RIGHTS", "R2_UPLOAD_AND_CLEANUP", "BROWSER_CONTACT_ACTION_AND_WITHDRAWAL"] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await checkStagingListing(process.argv.slice(2)), null, 2)); }
  catch (error) {
    // CLI output may be saved as an acceptance record. Never include HTTP payloads, URLs or contact data.
    const details: Failure = error instanceof StagingCheckError ? error.details
      : { step: "STAGING_CHECK", reason: "RESPONSE_UNREADABLE" };
    console.error(JSON.stringify({ result: "INCOMPLETE", ...details }));
    process.exitCode = 1;
  }
}
