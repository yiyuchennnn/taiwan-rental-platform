import "dotenv/config";
import { app } from "./app.js";
import { ensureStagingAdministrativeData } from "./lib/administrative-data.js";
import { prisma } from "./lib/prisma.js";

const PORT = Number(process.env.PORT ?? 3000);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("Invalid PORT configuration");
}

if (process.env.WEB_STAGING === "1") {
  try {
    const { addedCities, addedDistricts } = await ensureStagingAdministrativeData(prisma);
    if (addedCities || addedDistricts) {
      console.log(`Staging address catalogue updated: ${addedCities} cities and ${addedDistricts} districts added`);
    }
  } catch (error) {
    await prisma.$disconnect();
    throw new Error("Staging address catalogue is unavailable. Verify the deployed catalogue and existing region codes.", { cause: error });
  }
}

app.listen(PORT, () => {
  console.log(
    `Taiwan Rental API running at http://localhost:${PORT}`
  );
});

