import { z } from "zod";

export const roomIdParamsSchema = z.object({
  id: z.string().regex(/^\d+$/, "id must be numeric"),
});

export const roomGroupParamsSchema = z.object({
  id: z.string().regex(/^\d+$/, "id must be numeric"),
  groupId: z.string().regex(/^\d+$/, "groupId must be numeric"),
});

const roomSensorSchema = z.object({
  entityId: z.string().trim().min(1, "entityId is required"),
  attribute: z
    .string()
    .trim()
    .nullish()
    .transform((value) => value || null),
});

export const roomInputSchema = z.object({
  name: z.string().trim().min(1, "name is required").max(100),
  sortOrder: z.number().int().optional(),
  valves: z.array(z.string().trim().min(1)).default([]),
  sensors: z.array(roomSensorSchema).default([]),
});

export const journalQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});

/** The chart's window, in hours: 30 min up to the 7 days kept. */
export const samplesQuerySchema = z.object({
  hours: z.coerce.number().min(0.5).max(168).default(24),
});

/** A valve's Home Assistant entity id, as in the path of a default position. */
export const valveDefaultParamsSchema = z.object({
  entityId: z
    .string()
    .regex(/^[a-z0-9_]+\.[a-z0-9_]+$/, "entityId must be a Home Assistant entity id"),
});

/** A default position in degrees: 0 open, 90 closed. */
export const valveDefaultInputSchema = z.object({
  position: z.number().int().min(0).max(90),
});

export type RoomIdParams = z.infer<typeof roomIdParamsSchema>;
export type RoomGroupParams = z.infer<typeof roomGroupParamsSchema>;
export type RoomInputBody = z.infer<typeof roomInputSchema>;
export type ValveDefaultParams = z.infer<typeof valveDefaultParamsSchema>;
export type ValveDefaultInputBody = z.infer<typeof valveDefaultInputSchema>;
