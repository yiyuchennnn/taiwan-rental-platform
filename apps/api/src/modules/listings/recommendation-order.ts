import type { Plan } from "../entitlements/plan-catalog.js";

// 02-08 / R10 pilot only. Never accept plan, star eligibility or draws from a public query.
export const flagshipStarLimit = 3;
export function pilotWeight(plan: Plan, hasActiveStar: boolean): number {
  if (plan !== "FLAGSHIP") return 1;
  return hasActiveStar ? 1.5 : 1.2;
}

type Candidate = {
  publicId: string;
  priority: number; // lower bands first, e.g. closer matches
  plan: Plan;
  hasActiveStar: boolean;
};

/**
 * One representative per eligible public group after filtering. Return only IDs.
 * The caller supplies a stable independent draw per ID and search session, before
 * pagination. Explicit sorts must bypass this function entirely.
 */
export function pilotRecommendationOrder(
  candidates: readonly Candidate[],
  drawForId: (publicId: string) => number,
): string[] {
  const seen = new Set<string>();
  return candidates.map(({ publicId, priority, plan, hasActiveStar }) => {
    if (seen.has(publicId)) throw new Error("Duplicate recommendation candidate");
    seen.add(publicId);
    const draw = drawForId(publicId);
    if (!(draw > 0 && draw < 1) || !Number.isFinite(priority)) {
      throw new RangeError("Invalid recommendation draw or priority");
    }
    // Independent exponential clocks give weighted sampling without replacement.
    const key = -Math.log(draw) / pilotWeight(plan, hasActiveStar);
    return { publicId, priority, key };
  }).sort((a, b) => a.priority - b.priority || a.key - b.key ||
    (a.publicId < b.publicId ? -1 : 1)).map(row => row.publicId);
}
