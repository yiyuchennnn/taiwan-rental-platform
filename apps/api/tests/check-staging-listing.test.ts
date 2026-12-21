import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test, vi } from "vitest";
import { checkStagingListing } from "../scripts/check-staging-listing.js";
import { createApp } from "../src/app-factory.js";
import { ensureStagingAdministrativeData } from "../src/lib/administrative-data.js";
import { isolatedDatabase } from "./helpers/isolated-database.js";

test("staging homepage unavailability probes the failing service without exposing raw responses", async () => {
  const origin = "https://staging.example.invalid";
  const password = "synthetic-staging-gate";
  const requestId = "4cee290e-e5f7-485d-b6c4-a7ffcfe98ba7";
  const fetchProbe = vi.fn(async (input: URL, init: RequestInit) => {
    expect(input.origin).toBe(origin);
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    if (input.pathname === "/api/v1/health") {
      expect(init.headers).toBeUndefined();
      return Response.json({ status: "ok", service: "taiwan-rental-api" });
    }
    expect(init.headers).toEqual({ "X-Staging-Access": password });
    if (input.pathname === "/") return new Response("private homepage marker", { status: 503, headers: { "x-request-id": requestId } });
    if (input.pathname === "/api/v1/readiness") return Response.json({ data: { database: "READY", schema: "READY",
      capabilities: { draftCommands: true, imageUpload: true, publication: false } } });
    if (input.pathname === "/web/regions") return Response.json({ data: { regions: [] } });
    expect(input.pathname).toBe("/api/v1/listings");
    expect(input.search).toBe("?limit=6");
    return Response.json({ error: { code: "PUBLICATION_EVIDENCE_UNAVAILABLE", message: "private evidence marker" } },
      { status: 503, headers: { "x-request-id": requestId } });
  });
  vi.stubGlobal("fetch", fetchProbe);
  try {
    const failure = await checkStagingListing([origin], password).catch(error => error.details);
    expect(failure).toMatchObject({ step: "STAGING_HOME", status: 503, requestId, diagnostics: [
      { step: "API_HEALTH", status: 200, appRunning: true },
      { step: "API_READINESS", status: 200, publicationAvailable: false },
      { step: "REGION_CATALOGUE", status: 200 },
      { step: "HOME_PUBLIC_SEARCH", status: 503, errorCode: "PUBLICATION_EVIDENCE_UNAVAILABLE", requestId },
    ] });
    expect(JSON.stringify(failure)).not.toMatch(/private .* marker|synthetic-staging-gate/);
    expect(fetchProbe).toHaveBeenCalledTimes(5);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("staging preflight reports Taiwan catalogue coverage independently of open-city policy", async () => {
  const fixture = await isolatedDatabase();
  const server = createServer();
  const stagingAccessPassword = randomBytes(24).toString("base64url");
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback test port");
    const origin = `http://127.0.0.1:${address.port}`;
    server.on("request", createApp(fixture.db, undefined, undefined, {
      web: { origin, staging: true, stagingAccessPassword },
    }));
    const check = () => checkStagingListing([origin]);

    vi.stubEnv("XINAN_STAGING_CHECK_PASSWORD", undefined);
    await expect(check()).rejects.toMatchObject({ details: { step: "STAGING_HOME", status: 401 } });
    vi.stubEnv("XINAN_STAGING_CHECK_PASSWORD", stagingAccessPassword);
    expect((await check()).regionCatalogue).toEqual({
      metadata: "EMPTY", cities: 0, districts: 0, openCities: 0, openCitiesWithDistricts: 0,
    });

    await fixture.db.city.create({ data: { code: "ISOLATED_REGION", name: "隔離測試縣市", publicationPolicy: "OPEN" } });
    expect((await check()).regionCatalogue).toEqual({
      metadata: "PARTIAL", cities: 1, districts: 0, openCities: 1, openCitiesWithDistricts: 0,
    });

    const approvedCity = { code: "63000", name: "原有臺北市設定", isEnabled: true, publicationPolicy: "OPEN" };
    await fixture.db.city.create({ data: approvedCity });
    expect(await ensureStagingAdministrativeData(fixture.db)).toEqual({ addedCities: 21, addedDistricts: 368 });
    expect(await ensureStagingAdministrativeData(fixture.db)).toEqual({ addedCities: 0, addedDistricts: 0 });
    expect(await fixture.db.city.findUniqueOrThrow({ where: { code: approvedCity.code } })).toEqual(approvedCity);
    const district = await fixture.db.district.findFirstOrThrow({ where: { cityCode: approvedCity.code } });
    await fixture.db.district.delete({ where: { cityCode_code: { cityCode: district.cityCode, code: district.code } } });
    expect(await ensureStagingAdministrativeData(fixture.db)).toEqual({ addedCities: 0, addedDistricts: 1 });
    const ready = await check();
    expect(ready.regionCatalogue).toEqual({
      metadata: "READY", cities: 23, districts: 368, openCities: 2, openCitiesWithDistricts: 1,
    });
    expect(ready.checks).toContainEqual(expect.objectContaining({ step: "REGION_CATALOGUE" }));
    expect(ready.capabilities.publication).toBe(false);
    expect(JSON.stringify(ready)).not.toMatch(/ISOLATED_REGION|隔離測試縣市|"63000"/);
  } finally {
    vi.unstubAllEnvs();
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally { await fixture.close(); }
  }
}, 30_000);
