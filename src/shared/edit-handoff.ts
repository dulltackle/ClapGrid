import { z } from 'zod';

export const HANDOFF_MS = 16_000;

const draft = z.object({ id: z.uuid(), segmentId: z.uuid(), order: z.number().int().positive() }).strict();
export const textHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const handoffMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('probe'), id: z.uuid(), deadline: z.number() }).strict(),
  z.object({ kind: z.literal('handoff'), id: z.uuid(), draft, saveBy: z.number(), deadline: z.number() }).strict(),
  z.object({ kind: z.literal('cancel'), id: z.uuid() }).strict(),
]);
export type HandoffMessage = z.infer<typeof handoffMessageSchema>;
export const handoffResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('probe'), draft: draft.nullable() }).strict(),
  z.object({ kind: z.literal('finished'), savedHash: textHashSchema.optional() }).strict(),
  z.object({ kind: z.literal('failed'), message: z.string() }).strict(),
]);
export type HandoffResult = z.infer<typeof handoffResultSchema>;
