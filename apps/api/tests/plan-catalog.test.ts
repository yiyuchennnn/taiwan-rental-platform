import { expect, test } from "vitest";
import { planCatalog } from "../src/modules/entitlements/plan-catalog.js";

test("plan catalog preserves confirmed prices, separate quotas and finite flagship public listings", () => {
  expect(Object.values(planCatalog).map(plan => plan.price)).toEqual([
    { monthly: 0, quarterly: null, yearly: null }, { monthly: 699, quarterly: null, yearly: null },
    { monthly: 899, quarterly: null, yearly: null }, { monthly: 1099, quarterly: 2638, yearly: 9232 },
  ]);
  const { monthly, quarterly, yearly } = planCatalog.FLAGSHIP.price;
  expect(quarterly).toBe(Math.round(monthly * 3 * 0.8));
  expect(yearly).toBe(Math.round(monthly * 12 * 0.7));
  expect(planCatalog.FLAGSHIP.quotas).toEqual({ publicListings: 300, draftListings: 300, archivedListings: 1000, publicArticles: 100, draftArticles: 100, archivedArticles: 300 });
});
