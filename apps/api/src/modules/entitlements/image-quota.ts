import type { Prisma } from "@prisma/client";
import { resolveCurrentEntitlement } from "./entitlement.service.js";
import type { Plan } from "./plan-catalog.js";

/** Deployment-owned approval facts, never a request body or a member override.
 * Limits are exact decimal bytes so JSON cannot round a large integer.
 * No plan capacity is supplied by this module: E02 approval remains external.
 */
export interface ApprovedImageQuotaConfig {
  readonly version: string;
  readonly approvedAt: string;
  readonly approvalReference: string;
  readonly limits: Readonly<Partial<Record<Plan, string>>>;
}

const planKeys: ReadonlySet<string> = new Set(["FREE", "BASIC", "ADVANCED", "FLAGSHIP"]);
const configKeys: ReadonlySet<string> = new Set(["version", "approvedAt", "approvalReference", "limits"]);

function invalidConfig(): never {
  // Do not include environment contents or approval details in an error.
  throw new Error("Invalid approved image quota configuration");
}

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function approvalText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function snapshotConfig(value: unknown): ApprovedImageQuotaConfig {
  if (!record(value) || Object.keys(value).length !== configKeys.size ||
      Object.keys(value).some(key => !configKeys.has(key)) ||
      !approvalText(value.version, 200) || !approvalText(value.approvalReference, 500) ||
      typeof value.approvedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value.approvedAt) ||
      !record(value.limits)) return invalidConfig();
  const approvedAt = Date.parse(value.approvedAt);
  if (!Number.isFinite(approvedAt) || new Date(approvedAt).toISOString() !== value.approvedAt) return invalidConfig();
  const limits: Partial<Record<Plan, string>> = {};
  for (const [plan, bytes] of Object.entries(value.limits)) {
    if (!planKeys.has(plan) || typeof bytes !== "string" || bytes.length > 128 ||
        !/^(0|[1-9]\d*)$/u.test(bytes)) return invalidConfig();
    limits[plan as Plan] = bytes;
  }
  return Object.freeze({
    version: value.version,
    approvedAt: value.approvedAt,
    approvalReference: value.approvalReference,
    limits: Object.freeze(limits),
  });
}

/** Missing config is unavailable. Malformed config rejects startup, never falls
 * back to zero, FREE, an unlimited cap, or a formerly valid configuration.
 */
export function parseApprovedImageQuotaConfig(raw: string | undefined): ApprovedImageQuotaConfig | null {
  if (raw === undefined) return null;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 8192) return invalidConfig();
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return invalidConfig(); }
  return snapshotConfig(value);
}

/** Reuses the same reconciled account/period resolver as listing entitlements.
 * Caller must hold the shared account transaction lock; no entitlement or
 * payment is written here. Called again before attachment so expiry, revocation,
 * confirmed gifts and downgrades apply immediately, with no 48-hour cap grace.
 * The frozen configuration snapshot is server-owned and cannot be mutated by
 * later changes to the caller's original object.
 */
export function createEffectiveImageQuotaReader(
  config: ApprovedImageQuotaConfig | null | undefined,
  clock: () => Date = () => new Date(),
): (tx: Prisma.TransactionClient, userId: string) => Promise<bigint | null> {
  const approved = config == null ? null : snapshotConfig(config);
  const approvedAt = approved ? Date.parse(approved.approvedAt) : null;
  const limits = new Map<Plan, bigint>();
  if (approved) {
    for (const [plan, bytes] of Object.entries(approved.limits)) limits.set(plan as Plan, BigInt(bytes));
  }
  return async (tx, userId) => {
    const at = clock();
    if (!approved || approvedAt === null || !(at instanceof Date) ||
        !Number.isFinite(at.getTime()) || at.getTime() < approvedAt) return null;
    const entitlement = await resolveCurrentEntitlement(tx, userId, at);
    if (entitlement.status !== "READY") return null;
    // Missing the effective plan's approved cap is unknown, not a FREE fallback.
    return limits.get(entitlement.plan) ?? null;
  };
}
