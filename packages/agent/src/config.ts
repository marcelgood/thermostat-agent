import { readFileSync } from "node:fs";
import { z } from "zod";

const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'Use "HH:MM" (24-hour), e.g. "08:00"');
export const WindowSchema = z.object({ start: Time, end: Time });
export type Window = z.infer<typeof WindowSchema>;

export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const ScheduleSchema = z.object({
  /** Windows that apply every day, unless the weekday has an override. */
  default: z.array(WindowSchema).default([{ start: "08:00", end: "23:45" }]),
  /** Per-weekday windows that replace the default; an empty list means "no optimizing that day". */
  overrides: z.partialRecord(z.enum(WEEKDAYS), z.array(WindowSchema)).default({}),
});
export type Schedule = z.infer<typeof ScheduleSchema>;

export const AddressSchema = z.object({
  street: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().min(1),
  country: z.string().length(2, "Use the two-letter country code, e.g. US"),
});

export const ConfigSchema = z
  .object({
    address: AddressSchema,
    /** Skips geocoding, for addresses the geocoders get wrong. */
    locationOverride: z
      .object({ latitude: z.number(), longitude: z.number(), timezone: z.string() })
      .optional(),
    baselineCelsius: z.number().default(20.5),
    maxOffsetCelsius: z.number().positive().default(1.5),
    minCelsius: z.number().default(18),
    maxCelsius: z.number().default(22.5),
    schedule: ScheduleSchema.default({ default: [{ start: "08:00", end: "23:45" }], overrides: {} }),
    intervalMinutes: z.number().int().min(5).max(120).default(20),
    minChangeIntervalMinutes: z.number().int().min(0).default(40),
    manualOverrideHoldMinutes: z.number().int().min(0).default(180),
    /** Ask the model again after this long even if the weather hasn't changed. */
    maxDecisionAgeMinutes: z.number().int().min(0).default(120),
    forecastHours: z.number().int().min(1).max(12).default(3),
    dryRun: z.boolean().default(true),
    model: z.string().default("claude-opus-5-5"),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),
  })
  .refine((c) => c.minCelsius <= c.baselineCelsius && c.baselineCelsius <= c.maxCelsius, {
    message: "baselineCelsius must lie between minCelsius and maxCelsius",
  });
export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(file: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`Can't read ${file}: ${(e as Error).message}. Copy config/config.example.json to config/config.json.`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${file}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
