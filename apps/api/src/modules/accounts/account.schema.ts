import { z } from "zod";

export const recoveryCredentialsSchema = z.object({
  email: z.string().trim().email().max(254).transform(value => value.toLowerCase()),
  password: z.string().min(1).max(128),
}).strict();
export const recoveryStatusSchema = recoveryCredentialsSchema.extend({
  operationId: z.uuid().optional(),
  operationKey: z.uuidv4().transform(value => value.toLowerCase()).optional(),
  operationType: z.enum(["SELF_PAUSE", "SELF_RESUME"]).optional(),
}).superRefine((value, ctx) => {
  if ((value.operationId && value.operationKey) ||
      Boolean(value.operationKey) !== Boolean(value.operationType)) {
    ctx.addIssue({ code: "custom", message: "Use an operation ID or a scoped operation key" });
  }
});
export const pauseAccountSchema = z.object({
  expectedRevision: z.number().int().positive(),
  previewId: z.uuid(),
  password: z.string().min(1).max(128),
  confirmed: z.literal(true),
  renewalUnchanged: z.literal(true),
}).strict();
export const resumeAccountSchema = recoveryCredentialsSchema.extend({
  expectedRevision: z.number().int().positive(),
  confirmed: z.literal(true),
});
export const accountOperationKeySchema = z.uuidv4();

// Trusted, persisted server-side facts only. It must not perform network I/O
// while an account transaction is holding locks. There is no default reader.
export const accountPauseFactsSchema = z.object({
  sourceReference: z.string().min(1).max(256),
  version: z.string().min(1).max(256),
  validUntil: z.date(),
  currentPlan: z.enum(["FREE", "BASIC", "ADVANCED", "FLAGSHIP"]),
  currentPeriodEndsAt: z.date().nullable(),
  renewal: z.discriminatedUnion("state", [
    z.object({ state: z.literal("NONE") }).strict(),
    z.object({ state: z.literal("CANCELLED") }).strict(),
    z.object({
      state: z.literal("ACTIVE"),
      nextChargeAt: z.date(),
      amount: z.number().int().positive().safe(),
      currency: z.literal("TWD"),
      // A real, configured same-origin cancellation entry, never a client URL.
      cancellationPath: z.string().max(200).regex(/^\/[a-zA-Z0-9][a-zA-Z0-9/_-]*$/),
    }).strict(),
  ]),
}).strict();
export type AccountPauseFacts = z.infer<typeof accountPauseFactsSchema>;
