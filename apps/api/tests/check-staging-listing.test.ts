import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test, vi } from "vitest";
import { checkStagingListing } from "../scripts/check-staging-listing.js";
import { createApp } from "../src/app-factory.js";
import { ensureStagingAdministrativeData } from "../src/lib/administrative-data.js";
import { isolatedDatabase } from "./helpers/isolated-database.js";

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
