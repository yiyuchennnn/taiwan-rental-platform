import { Router, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { ZodError } from "zod";
import { DraftError } from "./draft.service.js";
import type { PublicationEvidenceReader } from "./publication-evidence.js";
import { createPublicSearchService } from "./public-search.service.js";
import { createPublicMapService } from "./public-map.service.js";
import type { PublicMapSourceSelection } from "./public-map.schema.js";

/** Mount before the public detail router so /map is not treated as a publicId. */
export function createPublicSearchRouter(db: PrismaClient, evidence?: PublicationEvidenceReader, cursorSecret?: Buffer, mapSource?: PublicMapSourceSelection) {
  const router = Router();
  const service = createPublicSearchService(db, evidence, cursorSecret);
  const map = createPublicMapService(db, evidence, mapSource);
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  const endpoint = (handler: RequestHandler): RequestHandler => async (req, res, next) => {
    try { await handler(req, res, next); }
    catch (error) {
      if (error instanceof DraftError) res.status(error.status).json({ error: { code: error.code, message: error.message } });
      else if (error instanceof ZodError) res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "搜尋條件格式不正確" } });
      else next(error);
    }
  };
  router.get("/", endpoint(async (req, res) => { res.json({ data: await service.search(req.query) }); }));
  router.get("/map", endpoint(async (req, res) => { res.json({ data: await map(req.query) }); }));
  return router;
}
