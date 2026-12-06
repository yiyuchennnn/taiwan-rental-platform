import { prisma } from "./lib/prisma.js";
import { configuredMedia } from "./modules/media/media-runtime.js";
import { createApp } from "./app-factory.js";

const searchCursorSecret = process.env.SEARCH_CURSOR_SECRET;
const staging = process.env.WEB_STAGING === "1";
const renderStaging = staging && process.env.RENDER === "true";
const webOrigin = process.env.WEB_ORIGIN ?? (renderStaging ? process.env.RENDER_EXTERNAL_URL : undefined);
const stagingAccessPassword = process.env.WEB_STAGING_ACCESS_PASSWORD;
if (renderStaging && (!webOrigin || !stagingAccessPassword)) {
  throw new Error("Render staging requires an external origin and WEB_STAGING_ACCESS_PASSWORD");
}
if (stagingAccessPassword !== undefined && (!staging || !webOrigin)) {
  throw new Error("WEB_STAGING_ACCESS_PASSWORD requires WEB_STAGING=1 and a web origin");
}
export const app = createApp(prisma, configuredMedia(), undefined, {
  searchCursorSecret: searchCursorSecret === undefined ? undefined : Buffer.from(searchCursorSecret, "utf8"),
  web: webOrigin ? { origin: webOrigin, staging, stagingAccessPassword } : undefined,
});
