import { readGuardedPublicListing, readPublicListingDetail } from "./public-listing.service.js";
import { Router, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { z, ZodError } from "zod";
import { DraftError } from "./draft.service.js";
import type { PublicationEvidenceReader } from "./content-command.service.js";
import type { MediaDependencies } from "../media/draft-media.service.js";
/** No list/search/map claim: guarded detail and image delivery only. */
export function createPublicListingRouter(
  db: PrismaClient,
  media?: MediaDependencies,
  evidence?: PublicationEvidenceReader,
) {
  const router = Router();
  const endpoint =
    (handler: RequestHandler): RequestHandler =>
    async (req, res, next) => {
      try {
        await handler(req, res, next);
      } catch (error) {
        if (error instanceof DraftError)
          res
            .status(error.status)
            .json({ error: { code: error.code, message: error.message } });
        else if (error instanceof ZodError)
          res.status(400).json({
            error: { code: "VALIDATION_ERROR", message: "請求格式不正確" },
          });
        else next(error);
      }
    };
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  router.get(
    "/:publicId",
    endpoint(async (req, res) => {
      const listing = await readPublicListingDetail(db, z.uuid().parse(req.params.publicId), evidence);
      res.json({ data: { listing } });
    }),
  );
  router.get(
    "/:publicId/images/:mediaId/:variant",
    endpoint(async (req, res) => {
      const publicId = z.uuid().parse(req.params.publicId),
        mediaId = z.uuid().parse(req.params.mediaId),
        variant = z.enum(["display", "thumbnail"]).parse(req.params.variant);
      const projection = await readGuardedPublicListing(db, publicId, evidence);
      if (!projection.snapshot.images.some((image) => image.id === mediaId))
        throw new DraftError(404, "NOT_FOUND", "目前未提供此圖片");
      if (!media)
        throw new DraftError(
          503,
          "IMAGE_DELIVERY_UNAVAILABLE",
          "圖片服務尚未就緒",
        );
      const reference = await db.listingMedia.findFirst({
        where: { id: mediaId, listingId: projection.listingId },
      });
      const job = reference?.assetId
        ? await db.mediaUpload.findUnique({ where: { id: reference.assetId } })
        : null;
      if (!job || job.state !== "ATTACHED" || job.namespace !== media.namespace)
        throw new DraftError(404, "NOT_FOUND", "目前未提供此圖片");
      let data: Buffer;
      try {
        data = await media.createStore().read(job.id, variant);
      } catch {
        throw new DraftError(503, "IMAGE_READ_FAILED", "圖片暫時無法讀取");
      }
      const current = await readGuardedPublicListing(db, publicId, evidence);
      if (current.revision !== projection.revision)
        throw new DraftError(
          409,
          "PUBLIC_VERSION_CHANGED",
          "房源內容已更新，請重新載入",
        );
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.type("image/webp").send(data);
    }),
  );
  return router;
}
