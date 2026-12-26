/**
 * The household's temperature unit, which is whatever the thermostat is set to. Everything inside
 * the agent is in °C, as in HomeKit; the unit matters in two places: the steps the thermostat
 * moves in (0.5 °C, or whole °F), and what people read (the log, the model's reasoning).
 */
export type TemperatureUnit = "CELSIUS" | "FAHRENHEIT";

export const toFahrenheit = (celsius: number) => (celsius * 9) / 5 + 32;
/** To 0.1 °C, the precision Homebridge takes; it is enough to tell whole °F apart. */
export const fromFahrenheit = (fahrenheit: number) =>
  Math.round((((fahrenheit - 32) * 5) / 9) * 10) / 10;

/**
 * A change smaller than this isn't a whole step (°C). For °F it is well below 1 °F (0.56 °C),
 * because two whole °F, each rounded to 0.1 °C, can be only 0.5 °C apart.
 */
export const MIN_CHANGE: Record<TemperatureUnit, number> = { CELSIUS: 0.5, FAHRENHEIT: 0.4 };

/** The nearest setpoint the thermostat can show, in °C: a multiple of 0.5 °C, or a whole °F. */
export function roundToStep(celsius: number, unit: TemperatureUnit): number {
  return unit === "FAHRENHEIT"
    ? fromFahrenheit(Math.round(toFahrenheit(celsius)))
    : Math.round(celsius * 2) / 2;
}

/**
 * The baseline plus an offset, both °C. In °F, both are first rounded to whole degrees, so every
 * 0.5 °C (0.9 °F) of offset is exactly one 1 °F step, whatever the baseline.
 */
export function addOffset(baseline: number, offset: number, unit: TemperatureUnit): number {
  return unit === "FAHRENHEIT"
    ? fromFahrenheit(Math.round(toFahrenheit(baseline)) + difference(offset, unit))
    : baseline + offset;
}

/** Like roundToStep, but never outside [min, max] (°C), when rounding would just cross a limit. */
export function roundWithin(
  celsius: number,
  min: number,
  max: number,
  unit: TemperatureUnit,
): number {
  const step = unit === "FAHRENHEIT" ? 5 / 9 : 0.5;
  // 0.05 °C of slack: a limit given in °F was itself rounded to 0.1 °C.
  const t = roundToStep(celsius, unit);
  if (t > max + 0.05) return roundToStep(t - step, unit);
  if (t < min - 0.05) return roundToStep(t + step, unit);
  return t;
}

/** A temperature for people, e.g. "21.5 °C" or "71 °F". */
export function formatTemperature(celsius: number, unit: TemperatureUnit): string {
  return unit === "FAHRENHEIT" ? `${Math.round(toFahrenheit(celsius))} °F` : `${celsius} °C`;
}

/** A difference in °C as a number in the unit; 0.5 °C is one step, 1 °F. */
export function difference(celsius: number, unit: TemperatureUnit): number {
  // "+ 0" turns -0 into 0.
  return unit === "FAHRENHEIT" ? Math.round((celsius * 9) / 5) + 0 : celsius;
}
