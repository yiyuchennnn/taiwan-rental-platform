import { EntitlementSource, PaidPlan, Prisma, type PrismaClient } from "@prisma/client";

export interface ConfirmEntitlementPeriod {
  userId: string;
  plan: PaidPlan;
  source: EntitlementSource;
  sourceReference: string;
  startsAt: Date;
  endsAt: Date;
  confirmedAt: Date;
}

export interface RevokeEntitlementPeriod {
  userId: string;
  periodId: string;
  source: EntitlementSource;
  sourceReference: string;
  revokedAt: Date;
  revocationReference: string;
}

type PeriodBinding = Readonly<{
  id: string | null;
  userId: string;
  plan: PaidPlan;
  source: EntitlementSource;
  sourceReference: string;
  startsAt: string;
  endsAt: string;
  confirmedAt: string;
}>;

/** Adapters authorize against their already reconciled records. A successful
 * request or client-supplied source ID alone is insufficient evidence. */
export type EntitlementFactPolicy = (
  tx: Prisma.TransactionClient,
  fact: Readonly<{
    account: Readonly<{ userId: string; verifiedAt: string; provenance: string }>;
    period: PeriodBinding;
    at: string;
  } & (
    { action: "CONFIRM" } |
    { action: "REVOKE"; revokedAt: string; revocationReference: string }
  )>,
) => Promise<boolean>;

type ErrorCode = "INVALID_ENTITLEMENT_FACT" | "ENTITLEMENT_ACCOUNT_NOT_RECONCILED"
  | "ENTITLEMENT_SOURCE_NOT_APPROVED" | "ENTITLEMENT_SOURCE_CONFLICT"
  | "ENTITLEMENT_PERIOD_OVERLAP" | "ENTITLEMENT_PERIOD_NOT_FOUND";

export class EntitlementFactError extends Error {
  constructor(public readonly code: ErrorCode) { super(code); }
}

function fail(code: ErrorCode): never {
  throw new EntitlementFactError(code);
}

const validText = (text: string) => typeof text === "string" && text.length > 0 && text.length <= 255
  && text.trim() === text && !/[\u0000-\u001f\u007f]/.test(text);
const validInstant = (time: Date) => time instanceof Date && Number.isFinite(time.getTime());

function binding(period: ConfirmEntitlementPeriod, id: string | null): PeriodBinding {
  return {
    id,
    userId: period.userId,
    plan: period.plan,
    source: period.source,
    sourceReference: period.sourceReference,
    startsAt: period.startsAt.toISOString(),
    endsAt: period.endsAt.toISOString(),
    confirmedAt: period.confirmedAt.toISOString(),
  };
}

/** Private adapter boundary for confirmed entitlement facts. Pricing, collecting
 * money, granting gifts and reconciling a previously unknown account are owned
 * by their respective workflows. */
export function createEntitlementFactsService(db: PrismaClient, policy: EntitlementFactPolicy, clock = () => new Date()) {
  async function underAccountLock<T>(
    userId: string,
    write: (
      tx: Prisma.TransactionClient,
      context: Pick<Parameters<EntitlementFactPolicy>[1], "account" | "at">,
      at: Date,
    ) => Promise<T>,
  ) {
    return db.$transaction(async tx => {
      const users = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
      const at = clock();
      if (!validInstant(at)) fail("INVALID_ENTITLEMENT_FACT");
      if (!users.length) fail("ENTITLEMENT_ACCOUNT_NOT_RECONCILED");
      const account = await tx.entitlementAccount.findUnique({ where: { userId } });
      if (!account?.verifiedAt || account.verifiedAt > at || !account.provenance.trim()) {
        fail("ENTITLEMENT_ACCOUNT_NOT_RECONCILED");
      }
      return write(tx, {
        account: { userId, verifiedAt: account.verifiedAt.toISOString(), provenance: account.provenance },
        at: at.toISOString(),
      }, at);
    });
  }

  return {
    async confirmPeriod(input: ConfirmEntitlementPeriod) {
      if (!validText(input.userId) || !validText(input.sourceReference)
          || !Object.values(EntitlementSource).includes(input.source) || !Object.values(PaidPlan).includes(input.plan)
          || !validInstant(input.startsAt) || !validInstant(input.endsAt) || !validInstant(input.confirmedAt)
          || input.startsAt >= input.endsAt || input.confirmedAt > input.startsAt) {
        fail("INVALID_ENTITLEMENT_FACT");
      }
      const period = {
        userId: input.userId, plan: input.plan, source: input.source, sourceReference: input.sourceReference,
        startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt), confirmedAt: new Date(input.confirmedAt),
      };
      return underAccountLock(period.userId, async (tx, context, at) => {
        if (period.confirmedAt > at) fail("INVALID_ENTITLEMENT_FACT");
        const existing = await tx.entitlementPeriod.findUnique({
          where: { source_sourceReference: { source: period.source, sourceReference: period.sourceReference } },
        });
        if (existing && (
          existing.userId !== period.userId || existing.plan !== period.plan
          || existing.startsAt.getTime() !== period.startsAt.getTime()
          || existing.endsAt.getTime() !== period.endsAt.getTime()
          || existing.confirmedAt?.getTime() !== period.confirmedAt.getTime()
        )) fail("ENTITLEMENT_SOURCE_CONFLICT");
        if (await policy(tx, { ...context, period: binding(period, existing?.id ?? null), action: "CONFIRM" }) !== true) {
          fail("ENTITLEMENT_SOURCE_NOT_APPROVED");
        }
        if (existing) return { period: existing, replayed: true };

        const overlapping = await tx.entitlementPeriod.findFirst({
          where: {
            userId: period.userId, startsAt: { lt: period.endsAt }, endsAt: { gt: period.startsAt },
            OR: [{ revokedAt: null }, { AND: [
              { revokedAt: { gt: period.startsAt } },
              { revokedAt: { gt: tx.entitlementPeriod.fields.startsAt } },
            ] }],
          },
          select: { id: true },
        });
        if (overlapping) fail("ENTITLEMENT_PERIOD_OVERLAP");
        try {
          return { period: await tx.entitlementPeriod.create({ data: period }), replayed: false };
        } catch (error) {
          // Different owner locks can race for the same globally unique source.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
            fail("ENTITLEMENT_SOURCE_CONFLICT");
          }
          throw error;
        }
      });
    },
    async revokePeriod(input: RevokeEntitlementPeriod) {
      if (!validText(input.userId) || !validText(input.periodId) || !validText(input.sourceReference)
          || !validText(input.revocationReference) || !Object.values(EntitlementSource).includes(input.source)
          || !validInstant(input.revokedAt)) {
        fail("INVALID_ENTITLEMENT_FACT");
      }
      const { userId, periodId, source, sourceReference, revocationReference } = input;
      const revokedAt = new Date(input.revokedAt);
      return underAccountLock(userId, async (tx, context, at) => {
        const period = await tx.entitlementPeriod.findFirst({ where: { id: periodId, userId, source, sourceReference } });
        if (!period) fail("ENTITLEMENT_PERIOD_NOT_FOUND");
        const confirmedAt = period.confirmedAt;
        if (!confirmedAt || revokedAt < confirmedAt || revokedAt > at) fail("INVALID_ENTITLEMENT_FACT");
        if (period.revokedAt && period.revokedAt.getTime() !== revokedAt.getTime()) fail("ENTITLEMENT_SOURCE_CONFLICT");
        if (await policy(tx, {
          ...context,
          period: binding({ ...period, confirmedAt }, period.id),
          action: "REVOKE",
          revokedAt: revokedAt.toISOString(),
          revocationReference,
        }) !== true) {
          fail("ENTITLEMENT_SOURCE_NOT_APPROVED");
        }
        if (period.revokedAt) return { period, replayed: true };
        return { period: await tx.entitlementPeriod.update({ where: { id: period.id }, data: { revokedAt } }), replayed: false };
      });
    },
  };
}
