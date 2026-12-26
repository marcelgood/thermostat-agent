/**
 * The agent's settings: config/config.json, checked with zod. Every setting except the address
 * has a default; README.md has a table describing each one. Secrets don't go here: they come
 * from .env (environment variables).
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { fromFahrenheit } from "./units.js";

/** A local time of day, "HH:MM" in 24-hour format. "24:00" is allowed as the end of the day. */
const Time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'Use "HH:MM" (24-hour), e.g. "08:00"');

/** A time window when the agent may adjust the thermostat. See schedule.ts for how it's read. */
export const WindowSchema = z.object({ start: Time, end: Time });
export type Window = z.infer<typeof WindowSchema>;

/**
 * Weekday names as used in schedule overrides, Sunday first. schedule.ts relies on the order to
 * find yesterday.
 */
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const ScheduleSchema = z.object({
  /** Windows that apply every day, unless the weekday has an override. */
  default: z.array(WindowSchema).default([{ start: "08:00", end: "23:45" }]),
  /** Per-weekday windows that replace the default; an empty list means "no optimizing that day". */
  overrides: z.partialRecord(z.enum(WEEKDAYS), z.array(WindowSchema)).default({}),
});
export type Schedule = z.infer<typeof ScheduleSchema>;

/**
 * Where the home is, geocoded once by the MCP server's resolve_location tool. Only the postal code
 * and country: the weather needs no more. Other fields (a street or city in an older config) are
 * dropped here, so they never leave the agent.
 */
export const AddressSchema = z.object({
  postalCode: z.string().min(1),
  country: z.string().length(2, "Use the two-letter country code, e.g. US"),
});

/** The temperature settings, by the name they have when given in °F, with how to convert them. */
const FAHRENHEIT_SETTINGS: Record<string, { celsius: string; convert: (f: number) => number }> = {
  baselineFahrenheit: { celsius: "baselineCelsius", convert: fromFahrenheit },
  minFahrenheit: { celsius: "minCelsius", convert: fromFahrenheit },
  maxFahrenheit: { celsius: "maxCelsius", convert: fromFahrenheit },
  // A difference, not a temperature.
  maxOffsetFahrenheit: {
    celsius: "maxOffsetCelsius",
    convert: (f) => Math.round((f / 1.8) * 100) / 100,
  },
};

/** Turns the ...Fahrenheit settings into the ...Celsius ones the agent uses. */
function convertFahrenheit(raw: unknown, ctx: z.RefinementCtx): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const out: Record<string, unknown> = { ...raw };
  for (const [name, { celsius, convert }] of Object.entries(FAHRENHEIT_SETTINGS)) {
    const value = out[name];
    if (value === undefined) continue;
    delete out[name];
    if (typeof value !== "number")
      ctx.addIssue({ code: "custom", path: [name], message: "Expected a number" });
    else if (out[celsius] !== undefined)
      ctx.addIssue({
        code: "custom",
        path: [name],
        message: `Set ${name} or ${celsius}, not both`,
      });
    else out[celsius] = convert(value);
  }
  return out;
}

const SettingsSchema = z
  .object({
    address: AddressSchema,
    /** Skips geocoding, for postal codes the geocoders get wrong. Rounded to about 1 km when used. */
    locationOverride: z
      .object({ latitude: z.number(), longitude: z.number(), timezone: z.string() })
      .optional(),
    /** The comfortable setpoint on a calm, dry day; the agent's offsets are relative to it. */
    baselineCelsius: z.number().default(20.5),
    /** The furthest the agent moves the setpoint from the baseline, either way. */
    maxOffsetCelsius: z.number().positive().default(1.5),
    /** Hard limits for any setpoint the agent writes. */
    minCelsius: z.number().default(18),
    maxCelsius: z.number().default(22.5),
    /** When the agent may adjust the thermostat, in the home's local time. */
    schedule: ScheduleSchema.default({
      default: [{ start: "08:00", end: "23:45" }],
      overrides: {},
    }),
    /** How often a tick runs. */
    intervalMinutes: z.number().int().min(5).max(120).default(20),
    /** The shortest time between two setpoint changes. */
    minChangeIntervalMinutes: z.number().int().min(0).default(40),
    /** How long a manual change is left alone. */
    manualOverrideHoldMinutes: z.number().int().min(0).default(180),
    /** Ask the model again after this long even if the weather hasn't changed. */
    maxDecisionAgeMinutes: z.number().int().min(0).default(120),
    /**
     * How many hours of forecast each decision gets. The heating takes hours to warm the house, so
     * the model needs to see that far ahead.
     */
    forecastHours: z.number().int().min(1).max(12).default(6),
    /**
     * The kind of heating, in a few words, for the model, e.g. "a gas furnace with forced air" or
     * "hydronic forced air (hot water through a fan coil), and the house warms slowly". It goes
     * into the prompt's sentence about how fast the heating warms the house ("The heating is ...:
     * after a cold night it takes about ..."). The wording moves borderline answers: run the eval
     * after changing it.
     */
    heatingSystem: z.string().min(1).max(200).optional(),
    /**
     * The date (YYYY-MM-DD) the heating equipment last changed, e.g. a new water heater. How fast
     * the heating warms the house is learned from the decision log (heating.ts); runs before this
     * date are ignored.
     */
    heatingChangedOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use "YYYY-MM-DD", e.g. "2025-08-15"')
      .optional(),
    /** Log what the agent would do, without changing the thermostat. --live / --dry-run override it. */
    dryRun: z.boolean().default(true),
    /** The Claude model that makes the decisions. */
    model: z.string().default("claude-opus-5-5"),
    /** How much the model thinks; "low" is enough for this small, repeated decision. */
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),
  })
  .refine((c) => c.minCelsius <= c.baselineCelsius && c.baselineCelsius <= c.maxCelsius, {
    message: "baselineCelsius must lie between minCelsius and maxCelsius",
  });
export const ConfigSchema = z.preprocess(convertFahrenheit, SettingsSchema);
export type Config = z.infer<typeof SettingsSchema>;

/** Reads and checks the config file; the error names the file and the setting that's wrong. */
export function loadConfig(file: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(
      `Can't read ${file}: ${(e as Error).message}. Copy config/config.example.json to config/config.json.`,
    );
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${file}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
