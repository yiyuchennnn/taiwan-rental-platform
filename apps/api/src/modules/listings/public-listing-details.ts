import type { Listing, Prisma } from "@prisma/client";
import type { z } from "zod";
import { equipmentItemSchema } from "./input-rules.js";
import {
  publicFeeItemSchema,
  publicListingDetailsSchema,
  publicListingDetailScalars,
  publicUtilityChargeSchema,
} from "./public-listing.schema.js";

export async function readPublicListingDetails(tx: Prisma.TransactionClient, row: Listing) {
  const scalarValues = {
    ...row,
    areaPings: row.areaPings?.toNumber(),
    availableFrom: row.occupancyMode === "DATE" ? row.availableFrom?.toISOString().slice(0, 10) : undefined,
    carParkingType: row.carParkingStatus === "YES" ? row.carParkingType : undefined,
    motorcycleParkingType: row.motorcycleParkingStatus === "YES" ? row.motorcycleParkingType : undefined,
  };
  const fields: z.infer<typeof publicListingDetailsSchema> = {};
  for (const [name, schema] of Object.entries(publicListingDetailScalars.shape)) {
    const value = scalarValues[name as keyof typeof publicListingDetailScalars.shape];
    if (value == null) continue;
    const result = schema.safeParse(value);
    if (result.success) Object.assign(fields, { [name]: result.data });
  }

  const where = { listingId: row.id };
  const equipment = await tx.listingEquipmentItem.findMany({
    where, orderBy: { code: "asc" }, select: { code: true, status: true },
  });
  const utilities = await tx.listingUtilityCharge.findMany({
    where, orderBy: { kind: "asc" },
    select: { kind: true, mode: true, amount: true, frequency: true, rate: true, unit: true, variableRate: true },
  });
  const fees = await tx.listingFeeItem.findMany({
    where, orderBy: { id: "asc" },
    select: { kind: true, mode: true, amount: true, frequency: true, required: true },
  });

  const equipmentItems = equipment.flatMap(item => {
    const result = equipmentItemSchema.safeParse(item);
    return result.success ? [result.data] : [];
  });
  const utilityCharges = utilities.flatMap(item => {
    const unit = publicUtilityChargeSchema.shape.unit.safeParse(item.unit);
    const result = publicUtilityChargeSchema.safeParse({
      kind: item.kind,
      mode: item.mode,
      ...(item.mode === "FIXED" ? { amount: item.amount ?? undefined, frequency: item.frequency ?? undefined } : {}),
      ...(item.mode === "METERED" && item.variableRate ? { variableRate: true } : {}),
      ...(item.mode === "METERED" && !item.variableRate && item.rate && unit.success && unit.data
        ? { rate: item.rate.toNumber(), unit: unit.data } : {}),
    });
    return result.success ? [result.data] : [];
  });
  // The public fee summary indexes this same id order before any rows are omitted.
  const feeItems = fees.flatMap((item, index) => {
    const result = publicFeeItemSchema.safeParse({
      index,
      kind: item.kind,
      mode: item.mode,
      required: item.required,
      ...(item.mode === "FIXED" ? { amount: item.amount ?? undefined, frequency: item.frequency ?? undefined } : {}),
    });
    return result.success ? [result.data] : [];
  });
  if (equipmentItems.length) fields.equipmentItems = equipmentItems;
  if (utilityCharges.length) fields.utilityCharges = utilityCharges;
  if (feeItems.length) fields.feeItems = feeItems;
  return fields;
}
