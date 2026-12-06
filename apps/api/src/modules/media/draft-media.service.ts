import { createHash, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { AuthenticatedSession } from "../auth/require-auth.js";
import { processImage, type ImageProcessingOptions } from "./process-image.js";
import { StorageWriteOutcomeUnknownError, type ImageVariantName } from "./private-image-store.js";
import { readVerifiedListingImageCapacity, type ReadEffectiveLimit } from "./listing-image-capacity.js";
import { MediaError } from "./media-error.js";
import { assessStorageCapacity } from "./storage-capacity.js";

export { MediaError } from "./media-error.js";
export interface RecoverableImageStore {
  reserve(id: string, nonce?: string): Promise<void>;
  put(id: string, variant: ImageVariantName, data: Buffer): Promise<void>;
  restoreReservation(id: string, nonce: string): void;
  reconcileReservation(id: string): Promise<"OWNED" | "ABSENT">;
  remove(id: string): Promise<void>;
  read(id: string, variant: ImageVariantName): Promise<Buffer>;
}
export interface MediaDependencies {
  namespace: string;
  createStore(): RecoverableImageStore;
  options: ImageProcessingOptions;
  // Operational upload lease; not a product retention policy.
  leaseMs: number;
  // Must include existing assets, pending reservations and plan entitlements.
  // Undefined is unavailable, never unlimited. Called under the account lock.
  authorizeCapacity?: (tx: Prisma.TransactionClient, userId: string, incomingBytes: bigint) => Promise<void>;
  readEffectiveLimit?: ReadEffectiveLimit;
  replacement?: { temporaryLimitBytes: bigint };
}

function requireImageIntent(rightsConfirmed: boolean, requestKey: string) {
  if (rightsConfirmed !== true) throw new MediaError(400, "IMAGE_RIGHTS_REQUIRED", "請確認你有權使用此圖片");
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestKey)) {
    throw new MediaError(400, "INVALID_UPLOAD_KEY", "請提供有效的上傳識別碼");
  }
}

export function createDraftMediaService(db: PrismaClient, deps: MediaDependencies) {
  if (!deps.namespace || !Number.isSafeInteger(deps.leaseMs) || deps.leaseMs <= 0) throw new Error("Invalid media dependencies");
  async function owned(tx: Prisma.TransactionClient, auth: AuthenticatedSession, listingId: string, expectedRevision?: number, allowOtherStates = false) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${auth.user.id} FOR UPDATE`;
    const session = await tx.authSession.findFirst({ where: { id: auth.sessionId, userId: auth.user.id, revokedAt: null,
      expiresAt: { gt: new Date() }, user: { isActive: true } } });
    if (!session) throw new MediaError(401, "UNAUTHENTICATED", "請先登入");
    await tx.$queryRaw`SELECT id FROM "Listing" WHERE id = ${listingId} AND "publisherId" = ${auth.user.id} FOR UPDATE`;
    const listing = await tx.listing.findFirst({ where: { id: listingId, publisherId: auth.user.id } });
    if (!listing) throw new MediaError(404, "NOT_FOUND", "找不到草稿");
    if (!allowOtherStates && listing.status !== "DRAFT") throw new MediaError(409, "DRAFT_REQUIRED", "僅可編輯草稿圖片");
    if(expectedRevision!==undefined && listing.revision!==expectedRevision) throw new MediaError(409,"REVISION_CONFLICT","內容已更新，請重新載入");
    return listing;
  }
  const rows = (tx: Prisma.TransactionClient, listingId: string) => tx.listingMedia.findMany({ where: { listingId }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    select: { id: true, assetId: true, sortOrder: true, isCover: true, asset: { select: { displayBytes: true, thumbnailBytes: true } } } });
  const dto = (items: Awaited<ReturnType<typeof rows>>) => items.map(({ asset, ...item }) => ({ ...item,
    displayBytes: asset?.displayBytes?.toString() ?? null, thumbnailBytes: asset?.thumbnailBytes?.toString() ?? null }));
  const replacementJob = (tx: Prisma.TransactionClient, ownerId: string, requestKey: string) =>
    tx.mediaUpload.findUnique({ where: { ownerId_requestKey: { ownerId, requestKey } }, include: { replacement: true } });
  const replacementReceipt = (requestKey: string, state: string) => ({ requestKey, state });


  // Only CLEANUP jobs can delete objects. Persistent proof is verified remotely.
  async function cleanup(id: string) {
    const job = await db.mediaUpload.findUnique({ where: { id } });
    if (!job || job.state !== "CLEANUP" || job.namespace !== deps.namespace) return false;
    if (await db.listingMedia.count({ where: { assetId: id } })) return false;
    const store = deps.createStore();
    try {
      store.restoreReservation(id, job.nonce);
      if (await store.reconcileReservation(id) === "OWNED") await store.remove(id);
      return await db.$transaction(async tx => {
        // An owner may have no account row after deletion. The stored job
        // still survives and can be reconciled independently.
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${job.ownerId} FOR UPDATE`;
        const settled = await tx.mediaUpload.updateMany({ where: { id, state: "CLEANUP", namespace: deps.namespace, nonce: job.nonce }, data: { state: "DELETED" } });
        if (settled.count !== 1) return false;
        const replacement = await tx.mediaReplacement.findUnique({ where: { retiredUploadId: id }, include: { upload: true } });
        if (replacement?.state === "AWAITING_CLEANUP") {
          const next = replacement.upload;
          if (next.ownerId !== job.ownerId || next.namespace !== job.namespace || next.state === "PENDING") throw new Error("Invalid replacement settlement");
          if (next.state === "ATTACHED" && next.formalBytes === 0n) {
            await tx.mediaUpload.update({ where: { id: next.id }, data: { formalBytes: next.reservedBytes } });
          }
          await tx.mediaReplacement.update({ where: { uploadId: next.id }, data: { state: "COMPLETE" } });
        }
        return true;
      });
    } catch { return false; } // Retain durable job for explicit retry; never expose storage errors.
  }
  return {
    async list(auth: AuthenticatedSession, listingId: string) {
      return db.$transaction(async tx => { await owned(tx, auth, listingId); return dto(await rows(tx, listingId)); });
    },
    async capacity(auth: AuthenticatedSession, listingId: string) {
      return db.$transaction(async tx => {
        await owned(tx, auth, listingId, undefined, true);
        const facts = await readVerifiedListingImageCapacity(tx, auth.user.id, deps.readEffectiveLimit);
        const capacity = assessStorageCapacity({ ...facts, incomingBytes: 0n });
        return { scope: "LISTING_IMAGES" as const, limitBytes: facts.limitBytes.toString(), usedBytes: facts.usedBytes.toString(),
          reservedBytes: facts.reservedBytes.toString(), pendingCleanupBytes: facts.pendingCleanupBytes.toString(),
          warning: capacity.warning, full: capacity.state === "KNOWN" && capacity.full };
      });
    },
    async upload(auth: AuthenticatedSession, listingId: string, input: Buffer, rightsConfirmed: boolean, requestKey: string = randomUUID(), expectedRevision?: number) {
      requireImageIntent(rightsConfirmed, requestKey);
      const inputDigest = createHash("sha256").update(input).digest("hex");
      // Successful replay precedes version/capacity checks and expensive decoding.
      const original = await db.$transaction(async tx => {
        await owned(tx,auth,listingId);
        const previous=await replacementJob(tx, auth.user.id, requestKey);
        if(previous){
          if(previous.replacement || previous.listingId!==listingId || previous.inputDigest!==inputDigest)throw new MediaError(409,"UPLOAD_KEY_CONFLICT","上傳識別碼已用於其他圖片");
          if(previous.state==='ATTACHED')return dto(await rows(tx,listingId));
          throw new MediaError(409,"UPLOAD_REQUIRES_REVIEW","此上傳處理中或已移除，請重新載入清單");
        }
        await owned(tx,auth,listingId,expectedRevision);
        return null;
      });
      if(original)return original;
      if (!deps.authorizeCapacity) throw new MediaError(503, "IMAGE_CAPACITY_UNAVAILABLE", "圖片容量資格尚未接妥");
      const image = await processImage(input, deps.options);
      // Count the processed buffers actually written, not the original input or
      // a sum performed in JavaScript number precision.
      const displayBytes = BigInt(image.display.data.length);
      const thumbnailBytes = BigInt(image.thumbnail.data.length);
      const measuredBytes = displayBytes + thumbnailBytes;
      const id = randomUUID(), nonce = randomUUID();
      const replay = await db.$transaction(async tx => {
        await owned(tx, auth, listingId);
        const previous = await replacementJob(tx, auth.user.id, requestKey);
        if (previous) {
          if (previous.replacement || previous.listingId !== listingId || previous.inputDigest !== inputDigest) throw new MediaError(409, "UPLOAD_KEY_CONFLICT", "上傳識別碼已用於其他圖片");
          if (previous.state === "ATTACHED") return dto(await rows(tx, listingId));
          throw new MediaError(409, "UPLOAD_REQUIRES_REVIEW", "此上傳處理中或已移除，請重新載入圖片清單後再試");
        }
        await owned(tx,auth,listingId,expectedRevision);
        const count = await tx.listingMedia.count({ where: { listingId } });
        const pending = await tx.mediaUpload.count({ where: { listingId, state: "PENDING", replacement: null } });
        if (count + pending >= 30) throw new MediaError(409, "IMAGE_LIMIT_REACHED", "每筆刊登最多 30 張圖片");
        await deps.authorizeCapacity!(tx, auth.user.id, measuredBytes);
        await tx.mediaUpload.create({ data: { id, ownerId: auth.user.id, requestKey, inputDigest, listingId, nonce, namespace: deps.namespace,
          state: "PENDING", reservedBytes: measuredBytes, formalBytes: 0n, leaseUntil: new Date(Date.now() + deps.leaseMs), rightsConfirmedAt: new Date() } });
        return null;
      });
      if (replay) return replay;
      try {
        const store = deps.createStore();
        await store.reserve(id, nonce);
        await store.put(id, "display", image.display.data);
        await store.put(id, "thumbnail", image.thumbnail.data);
        return await db.$transaction(async tx => {
          await owned(tx, auth, listingId, expectedRevision);
          // Same lock order as recovery. Never attach a job already claimed for cleanup.
          await tx.$queryRaw`SELECT id FROM "MediaUpload" WHERE id = ${id} FOR UPDATE`;
          const job = await tx.mediaUpload.findUniqueOrThrow({ where: { id } });
          if (job.state !== "PENDING") throw new MediaError(409, "UPLOAD_EXPIRED", "上傳已過期，請重新上傳");
          // The durable reservation must still describe this exact writer and
          // payload before any formal asset/reference can be attached.
          if (job.ownerId !== auth.user.id || job.listingId !== listingId ||
              job.requestKey !== requestKey || job.inputDigest !== inputDigest ||
              job.nonce !== nonce || job.namespace !== deps.namespace ||
              job.reservedBytes !== measuredBytes || job.formalBytes !== 0n) {
            throw new MediaError(409, "UPLOAD_REQUIRES_REVIEW", "此上傳資料已變更，請重新載入圖片清單");
          }
          // Reservation is already counted; recheck current entitlements without
          // double-counting its bytes if a plan changed during remote writes.
          await deps.authorizeCapacity!(tx, auth.user.id, 0n);
          const count = await tx.listingMedia.count({ where: { listingId } });
          if (count >= 30) throw new MediaError(409, "IMAGE_LIMIT_REACHED", "每筆刊登最多 30 張圖片");
          const max = await tx.listingMedia.aggregate({ where: { listingId }, _max: { sortOrder: true } });
          await tx.mediaAsset.create({ data: { id, displayUrl: `private:${id}/display`, thumbnailUrl: `private:${id}/thumbnail`,
            displayBytes, thumbnailBytes, gpsRemovedAt: image.metadataStrippedAt } });
          await tx.listingMedia.create({ data: { listingId, assetId: id, url: `private:${id}/display`, sortOrder: (max._max.sortOrder ?? -1) + 1 } });
          await tx.mediaUpload.update({ where: { id }, data: { state: "ATTACHED", formalBytes: measuredBytes } });
          await tx.listing.update({where:{id:listingId},data:{revision:{increment:1}}});
          return dto(await rows(tx, listingId));
        });
      } catch (error) {
        if (error instanceof StorageWriteOutcomeUnknownError) {
          throw new MediaError(503, "UPLOAD_OUTCOME_UNKNOWN", "儲存結果需核對，請保留原操作識別碼");
        }
        // If commit acknowledgement was lost, ATTACHED protects valid images.
        await db.mediaUpload.updateMany({ where: { id, state: "PENDING" }, data: { state: "CLEANUP" } });
        await cleanup(id);
        if (error instanceof MediaError) throw error;
        throw new MediaError(503, "IMAGE_UPLOAD_FAILED", "圖片上傳未完成，請稍後再試");
      }
    },
    async replacementStatus(auth: AuthenticatedSession, listingId: string, requestKey: string) {
      return db.$transaction(async tx => {
        await owned(tx, auth, listingId, undefined, true);
        const job = await replacementJob(tx, auth.user.id, requestKey);
        if (!job?.replacement || job.listingId !== listingId) throw new MediaError(404, "NOT_FOUND", "找不到換圖紀錄");
        return replacementReceipt(requestKey, job.replacement.state);
      });
    },
    async previewReplacement(auth: AuthenticatedSession, listingId: string, mediaId: string) {
      return db.$transaction(async tx => {
        const listing = await owned(tx, auth, listingId);
        const target = await tx.listingMedia.findFirst({ where: { id: mediaId, listingId }, select: { assetId: true } });
        if (!target) throw new MediaError(404, "NOT_FOUND", "找不到圖片");
        if (!deps.replacement) throw new MediaError(503, "IMAGE_REPLACEMENT_UNAVAILABLE", "換圖暫時無法使用");
        await readVerifiedListingImageCapacity(tx, auth.user.id, deps.readEffectiveLimit);
        const job = target.assetId ? await tx.mediaUpload.findUnique({ where: { id: target.assetId } }) : null;
        if (job?.ownerId !== auth.user.id || job.state !== "ATTACHED" || !job.formalBytes) {
          throw new MediaError(503, "IMAGE_CAPACITY_UNAVAILABLE", "暫時無法確認原圖容量");
        }
        const referencedElsewhere = await tx.listingMedia.count({ where: { assetId: job.id } }) > 1;
        const estimatedReclaimableBytes = !referencedElsewhere && job.namespace === deps.namespace ? job.formalBytes : 0n;
        return { revision: listing.revision, referencedElsewhere, estimatedReclaimableBytes: estimatedReclaimableBytes.toString() };
      });
    },
    async replace(auth: AuthenticatedSession, listingId: string, mediaId: string, input: Buffer, rightsConfirmed: boolean, requestKey: string, expectedRevision: number) {
      requireImageIntent(rightsConfirmed, requestKey);
      const ownerId = auth.user.id;
      const inputDigest = createHash("sha256").update(input).digest("hex");
      async function replay(tx: Prisma.TransactionClient) {
        const job = await replacementJob(tx, ownerId, requestKey);
        if (!job) return null;
        if (job.replacement?.mediaId !== mediaId || job.listingId !== listingId || job.inputDigest !== inputDigest) {
          throw new MediaError(409, "UPLOAD_KEY_CONFLICT", "上傳識別碼已用於其他圖片");
        }
        return replacementReceipt(requestKey, job.replacement.state);
      }
      const original = await db.$transaction(async tx => {
        await owned(tx, auth, listingId, undefined, true);
        return replay(tx);
      });
      if (original) return original;
      const config = deps.replacement, readLimit = deps.readEffectiveLimit;
      if (!readLimit || !config || config.temporaryLimitBytes <= 0n) throw new MediaError(503, "IMAGE_REPLACEMENT_UNAVAILABLE", "換圖暫時無法使用");
      const image = await processImage(input, deps.options);
      const displayBytes = BigInt(image.display.data.length), thumbnailBytes = BigInt(image.thumbnail.data.length);
      const measuredBytes = displayBytes + thumbnailBytes;
      const id = randomUUID(), nonce = randomUUID();
      const started = await db.$transaction(async tx => {
        await owned(tx, auth, listingId, undefined, true);
        const previous = await replay(tx);
        if (previous) return previous;
        await owned(tx, auth, listingId, expectedRevision);
        const target = await tx.listingMedia.findFirst({ where: { id: mediaId, listingId }, select: { assetId: true } });
        if (!target) throw new MediaError(404, "NOT_FOUND", "找不到圖片");
        const active = await tx.mediaReplacement.findFirst({ where: {
          upload: { ownerId },
          OR: [{ state: "PREPARING" }, { state: "AWAITING_CLEANUP", upload: { state: "ATTACHED", formalBytes: 0n } }],
        }, select: { uploadId: true } });
        if (active) throw new MediaError(409, "IMAGE_REPLACEMENT_PENDING", "前一筆換圖尚未結算");
        const facts = await readVerifiedListingImageCapacity(tx, ownerId, readLimit);
        // Bound the namespace's persisted replacement copies across API replicas.
        // Only reservations take this lock; cleanup/settlement can only reduce the total.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`image-replacement:${deps.namespace}`}, 0))::text`;
        const [temporary] = await tx.$queryRaw<{ bytes: string }[]>`
          SELECT COALESCE(SUM(job."reservedBytes"), 0)::text AS bytes
          FROM "MediaReplacement" replacement JOIN "MediaUpload" job ON job.id = replacement."uploadId"
          WHERE job.namespace = ${deps.namespace} AND job."formalBytes" = 0
            AND job.state IN ('PENDING', 'ATTACHED', 'CLEANUP')
        `;
        if (!temporary || BigInt(temporary.bytes) + measuredBytes > config.temporaryLimitBytes) {
          throw new MediaError(503, "IMAGE_REPLACEMENT_TEMP_FULL", "換圖暫存空間暫滿，請稍後再試");
        }
        await tx.mediaUpload.create({ data: { id, ownerId, requestKey, inputDigest, listingId, nonce, namespace: deps.namespace,
          state: "PENDING", reservedBytes: measuredBytes, formalBytes: 0n, leaseUntil: new Date(Date.now() + deps.leaseMs), rightsConfirmedAt: new Date(),
          replacement: { create: { mediaId, baselineUsedBytes: facts.usedBytes, state: "PREPARING" } } } });
        return null;
      });
      if (started) return started;
      try {
        const store = deps.createStore();
        await store.reserve(id, nonce);
        await store.put(id, "display", image.display.data);
        await store.put(id, "thumbnail", image.thumbnail.data);
        const display = await store.read(id, "display");
        const thumbnail = await store.read(id, "thumbnail");
        if (!display.equals(image.display.data) || !thumbnail.equals(image.thumbnail.data)) throw new Error("Replacement integrity check failed");
        return await db.$transaction(async tx => {
          await owned(tx, auth, listingId, expectedRevision);
          const next = await replacementJob(tx, ownerId, requestKey);
          if (next?.id !== id || next.nonce !== nonce || next.namespace !== deps.namespace || next.state !== "PENDING" ||
              next.reservedBytes !== measuredBytes || next.formalBytes !== 0n || next.replacement?.state !== "PREPARING") {
            throw new MediaError(409, "UPLOAD_REQUIRES_REVIEW", "換圖預留已變更，請重新整理");
          }
          const current = await tx.listingMedia.findFirst({ where: { id: mediaId, listingId }, select: { assetId: true } });
          if (!current?.assetId) throw new MediaError(409, "IMAGE_SET_CHANGED", "圖片來源已變更，請重新載入");
          const oldId = current.assetId;
          await tx.$queryRaw`SELECT id FROM "MediaAsset" WHERE id = ${oldId} FOR UPDATE`;
          const old = await tx.mediaUpload.findUnique({ where: { id: oldId } });
          if (!old || old.ownerId !== ownerId || old.state !== "ATTACHED" || !old.formalBytes) {
            throw new MediaError(503, "IMAGE_CAPACITY_UNAVAILABLE", "暫時無法確認原圖容量");
          }
          const retire = old.namespace === deps.namespace && await tx.listingMedia.count({ where: { assetId: oldId } }) === 1;
          const facts = await readVerifiedListingImageCapacity(tx, ownerId, readLimit);
          const withinQuota = facts.usedBytes + facts.reservedBytes + measuredBytes <= facts.limitBytes;
          const expectedUsed = facts.usedBytes - (retire ? old.formalBytes : 0n) + measuredBytes;
          const qualifies = facts.usedBytes >= facts.limitBytes
            ? expectedUsed <= facts.usedBytes
            : expectedUsed + facts.reservedBytes <= facts.limitBytes;
          if (!withinQuota && (!retire || !qualifies)) {
            throw new MediaError(409, "IMAGE_CAPACITY_EXCEEDED", "此圖換新後會超過可用容量");
          }

          await tx.mediaAsset.create({ data: { id, displayUrl: `private:${id}/display`, thumbnailUrl: `private:${id}/thumbnail`,
            displayBytes, thumbnailBytes, gpsRemovedAt: image.metadataStrippedAt } });
          // Preserve the target row, including order and cover, in the same commit.
          await tx.listingMedia.update({ where: { id: mediaId }, data: { assetId: id, url: `private:${id}/display` } });
          if (retire) {
            // The FK prevents new references to an asset once retirement is committed.
            await tx.mediaAsset.delete({ where: { id: oldId } });
            await tx.mediaUpload.update({ where: { id: oldId }, data: { state: "CLEANUP" } });
          }
          const state = retire ? "AWAITING_CLEANUP" : "COMPLETE";
          await tx.mediaUpload.update({ where: { id }, data: { state: "ATTACHED", formalBytes: withinQuota ? measuredBytes : 0n } });
          await tx.mediaReplacement.update({ where: { uploadId: id }, data: { state, retiredUploadId: retire ? oldId : null } });
          await tx.listing.update({ where: { id: listingId }, data: { revision: { increment: 1 } } });
          return replacementReceipt(requestKey, state);
        });
      } catch (error) {
        if (error instanceof StorageWriteOutcomeUnknownError) {
          throw new MediaError(503, "UPLOAD_OUTCOME_UNKNOWN", "儲存結果需核對，請查看原換圖操作");
        }
        const marked = await db.$transaction(async tx => {
          const updated = await tx.mediaUpload.updateMany({ where: { id, state: "PENDING", nonce }, data: { state: "CLEANUP" } });
          if (updated.count === 1) await tx.mediaReplacement.update({ where: { uploadId: id }, data: { state: "FAILED" } });
          return updated.count === 1;
        });
        if (marked) await cleanup(id);
        if (error instanceof MediaError) throw error;
        throw new MediaError(503, "IMAGE_REPLACEMENT_FAILED", "換圖結果未確認，請查看原操作");
      }
    },
    async reorder(auth: AuthenticatedSession, listingId: string, ids: string[], expectedRevision?: number) {
      return db.$transaction(async tx => {
        await owned(tx, auth, listingId, expectedRevision);
        const current = await rows(tx, listingId);
        if (new Set(ids).size !== ids.length || ids.length !== current.length || current.some(item => !ids.includes(item.id))) {
          throw new MediaError(409, "IMAGE_SET_CHANGED", "圖片清單已變更，請重新載入");
        }
        if (current.every((item,index)=>item.id===ids[index])) return dto(current);
        for (const [sortOrder, id] of ids.entries()) await tx.listingMedia.update({ where: { id }, data: { sortOrder } });
        await tx.listing.update({where:{id:listingId},data:{revision:{increment:1}}});
        return dto(await rows(tx, listingId));
      });
    },
    async cover(auth: AuthenticatedSession, listingId: string, mediaId: string, expectedRevision?: number) {
      return db.$transaction(async tx => {
        await owned(tx, auth, listingId, expectedRevision);
        const selected=await tx.listingMedia.findFirst({ where: { id: mediaId, listingId } });
        if (!selected) throw new MediaError(404, "NOT_FOUND", "找不到圖片");
        if(selected.isCover) return dto(await rows(tx,listingId));
        await tx.listingMedia.updateMany({ where: { listingId, isCover: true }, data: { isCover: false } });
        await tx.listingMedia.update({ where: { id: mediaId }, data: { isCover: true } });
        await tx.listing.update({where:{id:listingId},data:{revision:{increment:1}}});
        return dto(await rows(tx, listingId));
      });
    },
    async remove(auth: AuthenticatedSession, listingId: string, mediaId: string, expectedRevision?: number) {
      const result = await db.$transaction(async tx => {
        await owned(tx, auth, listingId, expectedRevision);
        const media = await tx.listingMedia.findFirst({ where: { id: mediaId, listingId } });
        if (!media) throw new MediaError(404, "NOT_FOUND", "找不到圖片");
        // Different accounts/listings can share an asset. Serialize the final
        // reference check, otherwise two removals may each see the other's link
        // and both leave the unreferenced asset behind.
        if (media.assetId) await tx.$queryRaw`SELECT id FROM "MediaAsset" WHERE id = ${media.assetId} FOR UPDATE`;
        await tx.listingMedia.delete({ where: { id: mediaId } });
        await tx.listing.update({where:{id:listingId},data:{revision:{increment:1}}});
        let cleanupId: string | null = null;
        if (media.assetId && !await tx.listingMedia.count({ where: { assetId: media.assetId } })) {
          const job = await tx.mediaUpload.findUnique({ where: { id: media.assetId } });
          if (job?.state === "ATTACHED" && job.namespace === deps.namespace) {
            await tx.mediaAsset.delete({ where: { id: media.assetId } });
            await tx.mediaUpload.update({ where: { id: job.id }, data: { state: "CLEANUP" } });
            cleanupId = job.id;
          }
        }
        // Removing a cover leaves a draft without one; user selects the replacement.
        return { images: dto(await rows(tx, listingId)), cleanupId };
      });
      const cleanupPending = result.cleanupId ? !await cleanup(result.cleanupId) : false;
      return { images: result.images, cleanupPending };
    },
    async read(auth: AuthenticatedSession, listingId: string, mediaId: string, variant: ImageVariantName) {
      const id = await db.$transaction(async tx => {
        await owned(tx, auth, listingId);
        const media = await tx.listingMedia.findFirst({ where: { id: mediaId, listingId } });
        const job = media?.assetId ? await tx.mediaUpload.findUnique({ where: { id: media.assetId } }) : null;
        if (!job || job.state !== "ATTACHED" || job.namespace !== deps.namespace) throw new MediaError(404, "NOT_FOUND", "找不到圖片");
        return job.id;
      });
      try { return await deps.createStore().read(id, variant); }
      catch { throw new MediaError(503, "IMAGE_READ_FAILED", "圖片暫時無法讀取"); }
    },
    async recoverCleanupPage({ afterId, limit, signal }: { afterId: string | null; limit: number; signal: AbortSignal }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid cleanup page size");
      const jobs = await db.mediaUpload.findMany({ where: { state: "CLEANUP", namespace: deps.namespace,
        ...(afterId && { id: { gt: afterId } }) }, select: { id: true }, orderBy: { id: "asc" }, take: limit });
      let examined = 0, cleaned = 0;
      for (const job of jobs) {
        if (signal.aborted) break;
        examined++;
        if (await cleanup(job.id)) cleaned++;
      }
      return { examined, cleaned, nextCursor: examined && (jobs.length === limit || examined < jobs.length) ? jobs[examined - 1]!.id : null };
    },
    async recoverExpired() {
      // Administrative worker only, never exposed as a public HTTP route.
      const candidates = await db.mediaUpload.findMany({ where: { namespace: deps.namespace,
        OR: [{ state: "CLEANUP" }, { state: "PENDING", leaseUntil: { lt: new Date() } }] }, take: 100,
        orderBy: [{ state: "asc" }, { createdAt: "asc" }] });
      let cleaned = 0;
      for (const job of candidates) {
        // A clock expiry alone cannot prove a writer has stopped. Never delete
        // PENDING objects while a suspended upload might still resume writing.
        if (job.state === "PENDING") continue;
        if (await cleanup(job.id)) cleaned++;
      }
      return { examined: candidates.length, cleaned, pendingReview: candidates.filter(job => job.state === "PENDING").map(job => job.id) };
    },
  };
}
