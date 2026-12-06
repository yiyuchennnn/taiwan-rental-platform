import { createHash } from "node:crypto";

export interface AccountRecoveryLimits {
  maxAttempts: number;
  windowMs: number;
  maxKeys: number;
  previewTtlMs: number;
}

/** Bounded, process-local guard for this early slice. Explicit configuration is
 * required; multi-instance/shared rate limiting is a separate release gate. */
export function createAccountRecoveryLimiter(policy: AccountRecoveryLimits, clock: () => Date) {
  for (const value of [policy.maxAttempts, policy.windowMs, policy.maxKeys, policy.previewTtlMs]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid account recovery limits");
  }
  if (policy.maxKeys < 2) throw new Error("Account recovery limiter requires two scopes");
  const entries = new Map<string, { count: number; until: number }>();
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  return {
    consume(ip: string, email: string) {
      const now = clock().getTime();
      if (!Number.isFinite(now)) throw new Error("Invalid account recovery clock");
      for (const [key, value] of entries) if (value.until <= now) entries.delete(key);
      const keys = [`ip:${hash(ip)}`, `account:${hash(email.trim().toLowerCase())}`];
      // Never evict a live bucket to make room: that would reset its protection.
      const additions = keys.filter(key => !entries.has(key)).length;
      if (entries.size + additions > policy.maxKeys) return false;
      const allowed = keys.every(key => (entries.get(key)?.count ?? 0) < policy.maxAttempts);
      for (const key of keys) {
        const old = entries.get(key);
        entries.set(key, { count: Math.min(policy.maxAttempts, (old?.count ?? 0) + 1), until: old?.until ?? now + policy.windowMs });
      }
      return allowed;
    },
  };
}
