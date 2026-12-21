import { expect, test } from "vitest";
import { flagshipStarLimit, pilotRecommendationOrder, pilotWeight } from "../src/modules/listings/recommendation-order.js";

const ordinary = { publicId: "a", priority: 0, plan: "FREE", hasActiveStar: false } as const;
const starred = { ...ordinary, publicId: "b", plan: "FLAGSHIP", hasActiveStar: true } as const;

test("pilot does not stack weights or honor stale stars on lower tiers", () => {
  expect(flagshipStarLimit).toBe(3);
  for (const tier of ["FREE", "BASIC", "ADVANCED"] as const) {
    expect(pilotWeight(tier, false)).toBe(1);
    expect(pilotWeight(tier, true)).toBe(1);
  }
  expect(pilotWeight("FLAGSHIP", false)).toBe(1.2);
  expect(pilotWeight("FLAGSHIP", true)).toBe(1.5);
});

test("one list, no reserved positions, no crossing relevance bands or leaking internal fields", () => {
  const lessRelevant = { ...starred, publicId: "c", priority: 1 };
  const rows = [lessRelevant, starred, ordinary];
  const draws = new Map([["a", 0.5], ["b", 0.4], ["c", 0.999]]);
  const sample = (id: string) => draws.get(id)!;
  expect(pilotRecommendationOrder(rows, sample)).toEqual(["b", "a", "c"]);
  expect(pilotRecommendationOrder([...rows].reverse(), sample)).toEqual(["b", "a", "c"]);
  draws.set("a", 0.9);
  expect(pilotRecommendationOrder(rows, sample)).toEqual(["a", "b", "c"]);
  expect(pilotRecommendationOrder([], sample)).toEqual([]);
  expect(() => pilotRecommendationOrder([ordinary, ordinary], sample)).toThrow(/Duplicate/);
  expect(() => pilotRecommendationOrder(rows, () => 0)).toThrow(RangeError);
});

test("ten comparable listings: ranks match the pilot probabilities, not guaranteed impressions", () => {
  // Reproducible synthetic sessions. The other nine listings have weight one.
  let seed = 20261219;
  function sample() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed + 0.5) / 2 ** 32;
  }
  const others = Array.from({ length: 9 }, (_, i) => ({ ...ordinary, publicId: String(i) }));
  const sessions = 20000;
  for (const [target, expected] of [
    [ordinary, [0.1, 0.3, 0.6]],
    [{ ...starred, hasActiveStar: false }, [0.1176, 0.3450, 0.6614]],
    [starred, [0.1429, 0.4056, 0.7340]],
  ] as const) {
    const rows = [target, ...others];
    const counts = [0, 0, 0];
    for (let i = 0; i < sessions; i++) {
      const rank = pilotRecommendationOrder(rows, sample).indexOf(target.publicId) + 1;
      if (rank < 1) throw new Error("Missing listing");
      [1, 3, 6].forEach((k, j) => { if (rank <= k) counts[j]++; });
    }
    counts.forEach((count, j) => expect(Math.abs(count / sessions - expected[j])).toBeLessThan(0.015));
  }
});
