import { z } from "zod";
import { currentWorkPatchSchema } from "./content-command.schema.js";
import { equipmentItemSchema, feeItemSchema, utilityChargeSchema } from "./input-rules.js";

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

export const publicListingDetailScalars = currentWorkPatchSchema.pick({
  areaPings: true,
  areaSource: true,
  bedrooms: true,
  livingRooms: true,
  bathrooms: true,
  balconies: true,
  totalFloors: true,
  balconyMode: true,
  sharedSpaces: true,
  elevatorStatus: true,
  petPolicy: true,
  cookingPolicy: true,
  laundryStatus: true,
  dryingStatus: true,
  garbageStatus: true,
  subsidyPolicy: true,
  minimumLeaseMonths: true,
  occupancyMode: true,
  availableFrom: true,
  carParkingStatus: true,
  motorcycleParkingStatus: true,
  carParkingType: true,
  motorcycleParkingType: true,
});
export const publicUtilityChargeSchema = z.object({
  kind: utilityChargeSchema.shape.kind,
  mode: utilityChargeSchema.shape.mode,
  amount: utilityChargeSchema.shape.amount,
  frequency: utilityChargeSchema.shape.frequency,
  rate: utilityChargeSchema.shape.rate,
  unit: z.enum(["度", "公升", "噸", "公噸", "立方公尺", "m³", "kWh", "千瓦時"]).optional(),
  variableRate: utilityChargeSchema.shape.variableRate,
}).strict();
export const publicFeeItemSchema = z.object({
  index: z.number().int().nonnegative(),
  kind: feeItemSchema.shape.kind.exclude(["SERVICE"]),
  mode: feeItemSchema.shape.mode.exclude(["PERCENT"]),
  amount: feeItemSchema.shape.amount,
  frequency: feeItemSchema.shape.frequency,
  required: feeItemSchema.shape.required,
}).strict();
export const publicListingDetailsSchema = publicListingDetailScalars.extend({
  equipmentItems: z.array(equipmentItemSchema).optional(),
  utilityCharges: z.array(publicUtilityChargeSchema).optional(),
  feeItems: z.array(publicFeeItemSchema).optional(),
}).strict();
export const publicListingDetailSchema = publicListingSchema.extend({
  details: publicListingDetailsSchema,
}).strict();
