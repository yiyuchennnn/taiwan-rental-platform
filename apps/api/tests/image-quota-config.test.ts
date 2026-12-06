import { expect, test } from "vitest";
import type { Prisma } from "@prisma/client";
import { createEffectiveImageQuotaReader, parseApprovedImageQuotaConfig } from "../src/modules/entitlements/image-quota.js";

// Technical fixture bytes only. They are not production plan GB or product caps.
const config = () => ({ version: "test-approval-v1", approvedAt: "2026-12-01T00:00:00.000Z",
  approvalReference: "isolated-test-approval", limits: { FREE: "100", BASIC: "1000", ADVANCED: "2000", FLAGSHIP: "3000" } });
const parse = (value: unknown) => parseApprovedImageQuotaConfig(JSON.stringify(value));

test("missing approved config stays unavailable without reading account data", async () => {
  expect(parseApprovedImageQuotaConfig(undefined)).toBeNull();
  const reader = createEffectiveImageQuotaReader(null);
  expect(await reader({} as Prisma.TransactionClient, "user")).toBeNull();
});

test("approved exact byte strings and immutable approval metadata are preserved", () => {
  const source = config(); source.limits.FLAGSHIP = "9007199254740993";
  const approved = parse(source)!;
  expect(approved).toEqual(source);
  expect(Object.isFrozen(approved)).toBe(true);
  expect(Object.isFrozen(approved.limits)).toBe(true);
  expect(approved.limits.FLAGSHIP).toBe("9007199254740993");
});

test("zero is only an explicitly approved cap and a partial catalog has no defaults", () => {
  expect(parse({ ...config(), limits: { FREE: "0" } })?.limits).toEqual({ FREE: "0" });
  expect(parse({ ...config(), limits: {} })?.limits).toEqual({});
});

test.each([
  "", " ", "null", "[]", "{", '{"version":"only"}',
])("malformed or incomplete deployment configuration rejects: %s", raw => {
  expect(() => parseApprovedImageQuotaConfig(raw)).toThrow("Invalid approved image quota configuration");
});

test.each([0, -1, 1.5, 9007199254740992, null, true, "-1", "+1", "01", "1.5", "1e3", "", " ", "1 ", "9".repeat(129)])(
  "ambiguous or inexact byte values never become a cap: %s", bytes => {
    expect(() => parse({ ...config(), limits: { FREE: bytes } })).toThrow("Invalid approved image quota configuration");
  },
);

test.each([
  { ...config(), version: "" },
  { ...config(), version: " approval " },
  { ...config(), approvalReference: "" },
  { ...config(), approvedAt: "2026-12-01" },
  { ...config(), approvedAt: "2026-02-30T00:00:00.000Z" },
  { ...config(), approvedAt: "2026-12-01T08:00:00.000+08:00" },
  { ...config(), approvedAt: "not-a-date" },
  { ...config(), approvedAt: "2026-12-01T00:00:00.000Z\n" },
  { ...config(), limits: { free: "100" } },
  { ...config(), limits: { UNLIMITED: "100" } },
  { ...config(), limits: { BONUS: "100" } },
  { ...config(), limits: [] },
  { ...config(), allowUnlimited: true },
])("approval fields and catalog keys are explicit, not silently ignored", value => {
  expect(() => parse(value)).toThrow("Invalid approved image quota configuration");
});

test("prototype keys, oversized configs and untrusted direct factory values reject", () => {
  const value = JSON.stringify(config()).replace('"FREE":"100"', '"__proto__":"100"');
  expect(() => parseApprovedImageQuotaConfig(value)).toThrow();
  expect(() => parseApprovedImageQuotaConfig(" ".repeat(8193))).toThrow();
  expect(() => createEffectiveImageQuotaReader({ ...config(), limits: { FREE: "-1" } })).toThrow();
});

test("future approval and invalid evaluation time cannot fall back to a plan", async () => {
  const reader = createEffectiveImageQuotaReader(parse(config()), () => new Date("2026-11-30T23:59:59.999Z"));
  expect(await reader({} as Prisma.TransactionClient, "user")).toBeNull();
  const invalidTime = createEffectiveImageQuotaReader(parse(config()), () => new Date(NaN));
  expect(await invalidTime({} as Prisma.TransactionClient, "user")).toBeNull();
});
