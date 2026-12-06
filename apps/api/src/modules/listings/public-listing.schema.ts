import { z } from "zod";

export const feeSummary = z
  .object({
    rent: z.number().int(),
    fixedMonthlyTotal: z.number().int().nullable(),
    approximate: z.boolean(),
    usageCharges: z.array(z.string()),
    optionalFeeIndexes: z.array(z.number().int()),
    oneTimeFees: z.array(
      z
        .object({
          index: z.number().int(),
          amount: z.number().nullable(),
          paymentTiming: z.string().nullable(),
          payee: z.string().nullable(),
        })
        .strict(),
    ),
    oneTimeUtilities: z.array(
      z.object({ kind: z.string(), amount: z.number() }).strict(),
    ),
    serviceFee: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("NONE"), amount: z.literal(0) }).strict(),
      z.object({ mode: z.literal("HALF_MONTH"), amount: z.number().int().positive(),
        paymentTiming: z.string().min(1), payee: z.string().min(1), index: z.number().int().nonnegative(), }).strict(),
    ]).optional().describe("Missing in historical snapshots without an explicit two-option service fee. A half-month fee also appears in oneTimeFees at the same fee item index."),
    depositAmount: z.number().nullable(),
    guaranteedMoveInTotal: z.null(),
  })
  .strict();
export const publicListingSchema = z
  .object({
    publicationHistory: z.enum(["KNOWN", "UNKNOWN"]),
    firstPublishedAt: z.string().nullable(),
    publicId: z.uuid(),
    revision: z.number().int(),
    title: z.string(),
    description: z.string(),
    rentalType: z.string(),
    buildingType: z.string(),
    rent: z.number().int(),
    feeSummary: feeSummary.nullable(),
    contactName: z.string(),
    contactPhone: z.string().nullable(),
    contactLine: z.string().nullable(),
    cityCode: z.string(),
    districtCode: z.string(),
    images: z.array(
      z
        .object({
          id: z.uuid(),
          isCover: z.boolean(),
          displayPath: z.string(),
          thumbnailPath: z.string(),
        })
        .strict(),
    ),
  })
  .strict();
