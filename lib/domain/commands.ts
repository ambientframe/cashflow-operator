import { z } from "zod";

export const humanActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("halt"), note: z.string() }),
  z.object({ type: z.literal("escalate"), note: z.string() }),
  z.object({ type: z.literal("mark_dispute"), note: z.string() }),
  z.object({ type: z.literal("record_call"), note: z.string() }),
]);

export const commandSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("reset") }),
  z.object({ op: z.literal("seed") }),
  z.object({ op: z.literal("pay"), invoiceId: z.string(), amountCents: z.number().int().positive().optional() }),
  z.object({ op: z.literal("dispute"), invoiceId: z.string() }),
  z.object({ op: z.literal("duplicate"), invoiceId: z.string() }),
  z.object({ op: z.literal("advanceDays"), days: z.number().int().positive() }),
  z.object({ op: z.literal("toggleDownstream") }),
  z.object({ op: z.literal("human"), invoiceId: z.string(), action: humanActionSchema }),
  z.object({ op: z.literal("inboundReply"), invoiceId: z.string(), text: z.string() }),
  z.object({ op: z.literal("invalidReply"), invoiceId: z.string() }),
]);

export type Command = z.infer<typeof commandSchema>;
