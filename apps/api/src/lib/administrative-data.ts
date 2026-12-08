import { readFile } from "node:fs/promises";
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";

const administrativeData = z.array(z.object({
  code: z.string().min(1), name: z.string().min(1),
  districts: z.array(z.object({ code: z.string().min(1), name: z.string().min(1) })).min(1),
})).length(22);

function validateAdministrativeData(input: unknown) {
  const cities = administrativeData.parse(input);
  if (new Set(cities.map(x => x.code)).size !== cities.length || new Set(cities.map(x => x.name)).size !== cities.length
    || cities.some(city => new Set(city.districts.map(x => x.code)).size !== city.districts.length
      || new Set(city.districts.map(x => x.name)).size !== city.districts.length)) throw new Error("Duplicate administrative data");
  return cities;
}

/** Administrative data import must not choose/reset the operational launch area. */
export async function seedAdministrativeData(db: PrismaClient, input: unknown) {
  const cities = validateAdministrativeData(input);
  await db.$transaction(async tx => {
    for (const city of cities) {
      await tx.city.upsert({ where: { code: city.code }, update: { name: city.name }, create: { code: city.code, name: city.name } });
      for (const district of city.districts) {
        await tx.district.upsert({ where: { cityCode_code: { cityCode: city.code, code: district.code } },
          update: { name: district.name }, create: { cityCode: city.code, code: district.code, name: district.name } });
      }
    }
  }, { timeout: 30000 });
  return { cities: cities.length, districts: cities.reduce((sum, city) => sum + city.districts.length, 0) };
}

/** Make the bundled address choices available on staging, preserving existing rows and launch settings. */
export async function ensureStagingAdministrativeData(db: PrismaClient) {
  const bundle = new URL("../../prisma/data/taiwan-districts.json", import.meta.url);
  const cities = validateAdministrativeData(JSON.parse(await readFile(bundle, "utf8")));
  const districts = cities.flatMap(city => city.districts.map(district => ({ ...district, cityCode: city.code })));
  const districtKey = (cityCode: string, code: string) => `${cityCode}/${code}`;

  return db.$transaction(async tx => {
    const readExisting = () => tx.city.findMany({
      where: { code: { in: cities.map(city => city.code) } },
      select: { code: true, districts: { select: { code: true } } },
    });
    const readDistrictCodes = (rows: Awaited<ReturnType<typeof readExisting>>) =>
      new Set(rows.flatMap(city => city.districts.map(district => districtKey(city.code, district.code))));
    const existing = await readExisting();
    const districtCodes = readDistrictCodes(existing);
    const missingCities = cities.filter(city => !existing.some(row => row.code === city.code));
    const missingDistricts = districts.filter(district => !districtCodes.has(districtKey(district.cityCode, district.code)));
    if (!missingCities.length && !missingDistricts.length) return { addedCities: 0, addedDistricts: 0 };

    const addedCities = await tx.city.createMany({
      data: missingCities.map(({ code, name }) => ({ code, name })), skipDuplicates: true,
    });
    const addedDistricts = await tx.district.createMany({ data: missingDistricts, skipDuplicates: true });
    const saved = await readExisting();
    const savedDistrictCodes = readDistrictCodes(saved);
    if (saved.length !== cities.length || districts.some(row => !savedDistrictCodes.has(districtKey(row.cityCode, row.code)))) {
      throw new Error("Staging administrative data conflicts with the bundled region codes");
    }
    return { addedCities: addedCities.count, addedDistricts: addedDistricts.count };
  }, { timeout: 30000 });
}
