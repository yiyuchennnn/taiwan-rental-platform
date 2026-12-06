import argon2 from "argon2";
import { createHash, randomUUID } from "node:crypto";
import type { AccountLifecycleEvent, Prisma, PrismaClient, User } from "@prisma/client";
import type { AuthenticatedSession } from "../auth/require-auth.js";
import { createAccountRecoveryLimiter, type AccountRecoveryLimits } from "./recovery-limiter.js";
import {
  accountOperationKeySchema,
  accountPauseFactsSchema,
  pauseAccountSchema,
  recoveryStatusSchema,
  resumeAccountSchema,
  type AccountPauseFacts,
} from "./account.schema.js";

export class AccountError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}
const fail = (status: number, code: string, message: string): never => { throw new AccountError(status, code, message); };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Unknown-account recovery still performs a password verification. No credential
// material or password-derived request digest is retained in the audit trail.
const dummyHash = argon2.hash("AccountRecoveryDummyNotACredential", { type: argon2.argon2id });

export type AccountPauseFactsReader = (
  tx: Prisma.TransactionClient, userId: string, at: Date,
) => Promise<AccountPauseFacts | null>;
export interface AccountOptions {
  readPauseFacts?: AccountPauseFactsReader;
  recoveryLimits?: AccountRecoveryLimits;
  clock?: () => Date;
}

function effectiveState(user: Pick<User, "accountState" | "isActive" | "selfPausedAt">) {
  if (user.accountState === "ACTIVE" && user.isActive) return "ACTIVE" as const;
  if (user.accountState === "SELF_PAUSED" && !user.isActive && user.selfPausedAt) return "SELF_PAUSED" as const;
  return "RESTRICTED" as const;
}
const accountDto = (user: Pick<User, "accountState" | "accountRevision" | "isActive" | "selfPausedAt">) => ({
  state: effectiveState(user), revision: user.accountRevision,
});
const nextAction = (user: User) => effectiveState(user) === "ACTIVE" ? "SIGN_IN" as const
  : effectiveState(user) === "SELF_PAUSED" ? "CONFIRM_SELF_RESUME" as const : "ACCOUNT_SUPPORT_REQUIRED" as const;
const receipt = (event: AccountLifecycleEvent, current: User) => ({
  operation: {
    id: event.id, type: event.action, state: "COMPLETED" as const,
    resultState: event.toState, accountRevision: event.revision,
    archivedListings: event.affectedListingIds.length,
    archivedArticles: event.affectedArticleIds.length,
    revokedSessions: event.revokedSessions,
  },
  account: accountDto(current),
  renewalChanged: false,
  contentAutomaticallyPublished: false,
});

export function createAccountService(db: PrismaClient, options: AccountOptions = {}) {
  const clock = options.clock ?? (() => new Date());
  const limiter = options.recoveryLimits ? createAccountRecoveryLimiter(options.recoveryLimits, clock) : undefined;
  function requireRecovery() {
    if (!limiter) fail(503, "ACCOUNT_RECOVERY_UNAVAILABLE", "帳戶安全恢復方式尚未就緒，暫不可變更狀態");
  }
  function rate(peer: string, email: string) {
    requireRecovery();
    if (!limiter!.consume(peer, email)) fail(429, "ACCOUNT_RECOVERY_RATE_LIMITED", "請稍後再試安全驗身");
  }
  async function locked(tx: Prisma.TransactionClient, userId: string) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=${userId} FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: userId } });
    if (!user) return fail(401, "UNAUTHENTICATED", "請先登入");
    return user;
  }
  async function authenticated(tx: Prisma.TransactionClient, auth: AuthenticatedSession) {
    const user = await locked(tx, auth.user.id);
    const session = await tx.authSession.findFirst({ where: {
      id: auth.sessionId, userId: user.id, revokedAt: null, expiresAt: { gt: clock() },
    } });
    if (!session || effectiveState(user) !== "ACTIVE") return fail(401, "UNAUTHENTICATED", "請先登入");
    return user;
  }
  async function verified(email: string, password: string, peer: string) {
    rate(peer, email);
    const user = await db.user.findUnique({ where: { email } });
    let good = false;
    try { good = await argon2.verify(user?.passwordHash ?? await dummyHash, password); } catch { /* Uniform credential failure. */ }
    if (!user?.passwordHash || !good) return fail(401, "INVALID_CREDENTIALS", "無法確認本人，請檢查登入資料");
    return user;
  }
  function sameCredential(current: User, checked: User) {
    if (current.email !== checked.email || current.passwordHash !== checked.passwordHash)
      fail(401, "INVALID_CREDENTIALS", "無法確認本人，請檢查登入資料");
  }
  async function facts(tx: Prisma.TransactionClient, id: string, at: Date) {
    let value: unknown;
    try { value = await options.readPauseFacts?.(tx, id, at); } catch { value = null; }
    const parsed = accountPauseFactsSchema.safeParse(value);
    if (!parsed.success) return fail(503, "ACCOUNT_BILLING_UNAVAILABLE", "目前資格與續扣安排需核對，尚不能確認暫停");
    const f = parsed.data;
    if (f.validUntil <= at ||
        (f.currentPlan === "FREE" ? f.currentPeriodEndsAt !== null : !f.currentPeriodEndsAt || f.currentPeriodEndsAt <= at) ||
        (f.renewal.state === "ACTIVE" && f.renewal.nextChargeAt <= at))
      return fail(503, "ACCOUNT_BILLING_UNAVAILABLE", "目前資格與續扣安排需核對，尚不能確認暫停");
    return f;
  }
  async function publicRows(tx: Prisma.TransactionClient, id: string) {
    const listings = await tx.listing.findMany({ where: { publisherId: id, status: "PUBLISHED" }, orderBy: { id: "asc" }, select: { id: true, revision: true } });
    const articles = await tx.articleDraft.findMany({ where: { ownerId: id, status: "PUBLISHED" }, orderBy: { id: "asc" }, select: { id: true, revision: true } });
    return { listings, articles };
  }
  function context(user: User, f: AccountPauseFacts, { listings, articles }: Awaited<ReturnType<typeof publicRows>>) {
    return hash({ userId: user.id, revision: user.accountRevision, facts: f, listings, ...(articles.length ? { articles } : {}) });
  }
  async function previous(tx: Prisma.TransactionClient, userId: string, action: "SELF_PAUSE" | "SELF_RESUME", requestKey: string, requestDigest: string) {
    const event = await tx.accountLifecycleEvent.findUnique({ where: { userId_action_requestKey: { userId, action, requestKey } } });
    if (event && event.requestDigest !== requestDigest) fail(409, "IDEMPOTENCY_KEY_REUSED", "操作識別碼已用於不同確認");
    return event;
  }
  return {
    async status(auth: AuthenticatedSession) {
      return db.$transaction(async tx => {
        const user = await authenticated(tx, auth);
        return { account: accountDto(user), capabilities: {
          pausePreview: Boolean(limiter && options.readPauseFacts && user.passwordHash),
          passwordRecovery: Boolean(limiter && user.passwordHash),
          deletion: false, renewalCancellation: false, refunds: false, appeals: false,
        } };
      });
    },
    async preview(auth: AuthenticatedSession, peer: string) {
      requireRecovery();
      return db.$transaction(async tx => {
        const user = await authenticated(tx, auth);
        rate(peer, user.email);
        if (!user.passwordHash) return fail(409, "ACCOUNT_RECOVERY_METHOD_UNAVAILABLE", "尚無可用的本人恢復方式，暫不可暫停");
        const at = clock(), f = await facts(tx, user.id, at), rows = await publicRows(tx, user.id);
        const preview = await tx.accountLifecycleEvent.create({ data: {
          userId: user.id, action: "PAUSE_PREVIEW", fromState: "ACTIVE", toState: "ACTIVE", revision: user.accountRevision,
          actorSessionId: auth.sessionId, contextDigest: context(user, f, rows),
          expiresAt: new Date(Math.min(at.getTime() + options.recoveryLimits!.previewTtlMs, f.validUntil.getTime())), createdAt: at,
        } });
        return { preview: {
          id: preview.id, accountRevision: user.accountRevision, expiresAt: preview.expiresAt,
          publicListingsToArchive: rows.listings.length, publicArticlesToArchive: rows.articles.length,
          currentRights: { plan: f.currentPlan, endsAt: f.currentPeriodEndsAt, timeContinues: true },
          renewal: f.renewal, renewalWillBeCancelled: false,
          recoveryMethod: "CURRENT_EMAIL_PASSWORD", resumePublishesContent: false,
        } };
      });
    },
    async pause(auth: AuthenticatedSession, rawKey: string, input: unknown, peer: string) {
      const value = pauseAccountSchema.parse(input), key = accountOperationKeySchema.parse(rawKey).toLowerCase();
      requireRecovery();
      const identity = await db.user.findUnique({ where: { id: auth.user.id } });
      if (!identity) return fail(401, "UNAUTHENTICATED", "請先登入");
      const checked = await verified(identity.email, value.password, peer);
      if (checked.id !== auth.user.id) return fail(401, "INVALID_CREDENTIALS", "無法確認本人，請檢查登入資料");
      const requestDigest = hash({ expectedRevision: value.expectedRevision, previewId: value.previewId, confirmed: true, renewalUnchanged: true });
      return db.$transaction(async tx => {
        const user = await authenticated(tx, auth);
        sameCredential(user, checked);
        const old = await previous(tx, user.id, "SELF_PAUSE", key, requestDigest);
        if (old) return receipt(old, user);
        if (user.accountRevision !== value.expectedRevision) return fail(409, "ACCOUNT_REVISION_CONFLICT", "帳戶狀態已變更，請重新檢視");
        const preview = await tx.accountLifecycleEvent.findFirst({ where: {
          id: value.previewId, userId: user.id, action: "PAUSE_PREVIEW", revision: user.accountRevision,
          actorSessionId: auth.sessionId,
        } });
        const at = clock();
        if (!preview?.expiresAt || preview.expiresAt <= at) return fail(409, "ACCOUNT_PREVIEW_STALE", "暫停預覽已失效，請重新檢視");
        const f = await facts(tx, user.id, at), rows = await publicRows(tx, user.id);
        if (preview.contextDigest !== context(user, f, rows)) return fail(409, "ACCOUNT_PREVIEW_STALE", "資格、續扣或公開內容已變更，請重新確認");
        // Same user lock as content/media/session issuance. Each published row
        // becomes non-public before recovery can ever make isActive true again.
        const ids = rows.listings.map(row => row.id), articleIds = rows.articles.map(row => row.id), operationId = randomUUID();
        if (ids.length) {
          await tx.$queryRaw`SELECT id FROM "Listing" WHERE "publisherId"=${user.id} AND status='PUBLISHED' ORDER BY id FOR UPDATE`;
          await tx.listing.updateMany({ where: { id: { in: ids }, publisherId: user.id, status: "PUBLISHED" }, data: {
            status: "ARCHIVED", archiveReason: "MANUAL", revision: { increment: 1 },
          } });
          await tx.listingPublication.deleteMany({ where: { listingId: { in: ids } } });
          // ContentEvent is unique by (operationId,type), so each listing gets
          // its own child operation. The lifecycle receipt retains all IDs.
          await tx.contentEvent.createMany({ data: rows.listings.map(row => ({ operationId: randomUUID(), listingId: row.id, type: "ACCOUNT_SELF_PAUSE", revision: row.revision + 1, createdAt: at })) });
        }
        if (articleIds.length) {
          // This withdrawal is necessary even when the archive is full.
          await tx.articleDraft.updateMany({ where: { id: { in: articleIds }, ownerId: user.id, status: "PUBLISHED" }, data: {
            status: "ARCHIVED", archiveReason: "ACCOUNT_SELF_PAUSE", revision: { increment: 1 },
          } });
          await tx.articlePublication.deleteMany({ where: { articleId: { in: articleIds } } });
        }
        await tx.listingPreview.deleteMany({ where: { ownerId: user.id } });
        const revoked = await tx.authSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: at } });
        const updated = await tx.user.update({ where: { id: user.id }, data: {
          accountState: "SELF_PAUSED", accountRevision: { increment: 1 }, selfPausedAt: at, isActive: false,
        } });
        const event = await tx.accountLifecycleEvent.create({ data: {
          id: operationId, userId: user.id, action: "SELF_PAUSE", fromState: "ACTIVE", toState: "SELF_PAUSED", revision: updated.accountRevision,
          actorSessionId: auth.sessionId, requestKey: key, requestDigest, contextDigest: preview.contextDigest,
          affectedListingIds: ids, affectedArticleIds: articleIds, revokedSessions: revoked.count, createdAt: at,
        } });
        return { ...receipt(event, updated), nextAction: "REAUTHENTICATE_FOR_ACCOUNT_RECOVERY" };
      });
    },
    async recoveryStatus(input: unknown, peer: string) {
      const value = recoveryStatusSchema.parse(input), checked = await verified(value.email, value.password, peer);
      return db.$transaction(async tx => {
        const user = await locked(tx, checked.id);
        sameCredential(user, checked);
        // A pause revokes every session. Reauthentication plus the original
        // caller-held key can recover a receipt even if its response was lost.
        const lookup = value.operationId || value.operationKey;
        const event = lookup ? await tx.accountLifecycleEvent.findFirst({ where: {
          userId: user.id,
          ...(value.operationId ? { id: value.operationId, action: { in: ["SELF_PAUSE", "SELF_RESUME"] } }
            : { requestKey: value.operationKey!, action: value.operationType! }),
        } }) : null;
        if (lookup && !event) return fail(404, "NOT_FOUND", "找不到操作");
        return {
          account: accountDto(user), canResume: effectiveState(user) === "SELF_PAUSED",
          ...(event ? receipt(event, user) : {}),
          nextAction: nextAction(user),
          financialResults: "NOT_DETERMINED_BY_THIS_OPERATION",
        };
      });
    },
    async resume(rawKey: string, input: unknown, peer: string) {
      const value = resumeAccountSchema.parse(input), key = accountOperationKeySchema.parse(rawKey).toLowerCase();
      const checked = await verified(value.email, value.password, peer);
      const requestDigest = hash({ expectedRevision: value.expectedRevision, confirmed: true });
      return db.$transaction(async tx => {
        const user = await locked(tx, checked.id);
        sameCredential(user, checked);
        const old = await previous(tx, user.id, "SELF_RESUME", key, requestDigest);
        if (old) return { ...receipt(old, user), nextAction: nextAction(user) };
        if (effectiveState(user) !== "SELF_PAUSED") return fail(409, "ACCOUNT_RECOVERY_NOT_ALLOWED", "目前狀態不能由此恢復，請查看帳戶支援");
        if (user.accountRevision !== value.expectedRevision) return fail(409, "ACCOUNT_REVISION_CONFLICT", "帳戶狀態已變更，請重新檢視");
        const pause = await tx.accountLifecycleEvent.findFirst({ where: {
          userId: user.id, action: "SELF_PAUSE", toState: "SELF_PAUSED", revision: user.accountRevision, createdAt: user.selfPausedAt!,
        } });
        if (!pause) return fail(409, "ACCOUNT_RECOVERY_NOT_ALLOWED", "暫停來源需核對，不能自動恢復");
        // Even inconsistent/stale projections must never become public on resume.
        const published = await publicRows(tx, user.id);
        if (published.listings.length || published.articles.length)
          return fail(409, "ACCOUNT_RECOVERY_REVIEW_REQUIRED", "公開內容狀態需核對，不能自動恢復");
        const at = clock();
        const revoked = await tx.authSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: at } });
        const updated = await tx.user.update({ where: { id: user.id }, data: {
          accountState: "ACTIVE", accountRevision: { increment: 1 }, selfPausedAt: null, isActive: true,
        } });
        const event = await tx.accountLifecycleEvent.create({ data: {
          userId: user.id, action: "SELF_RESUME", fromState: "SELF_PAUSED", toState: "ACTIVE", revision: updated.accountRevision,
          requestKey: key, requestDigest, revokedSessions: revoked.count, createdAt: at,
        } });
        return { ...receipt(event, updated), nextAction: "SIGN_IN" };
      });
    },
  };
}
