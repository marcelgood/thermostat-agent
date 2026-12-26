import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { ConfigSchema, loadConfig } from "../src/config.js";
import { fromFahrenheit, roundToStep, roundWithin, toFahrenheit } from "../src/units.js";

describe("roundToStep", () => {
  it("rounds to 0.5 °C", () => {
    expect(roundToStep(20.74, "CELSIUS")).toBe(20.5);
    expect(roundToStep(20.75, "CELSIUS")).toBe(21);
    expect(roundToStep(21.2, "CELSIUS")).toBe(21);
  });
  it("rounds to whole °F, as °C to one decimal", () => {
    expect(roundToStep(21.2, "FAHRENHEIT")).toBe(21.1); // 70 °F
    // Every whole °F survives the trip through 0.1 °C.
    for (let f = 50; f <= 90; f++) expect(Math.round(toFahrenheit(fromFahrenheit(f)))).toBe(f);
  });
  it("stays within the limits", () => {
    expect(roundWithin(22.5, 18, 22.5, "FAHRENHEIT")).toBe(22.2); // 72 °F; 73 °F would be 22.8
    expect(roundWithin(18, 18, 22.5, "FAHRENHEIT")).toBe(18.3); // 65 °F; 64 °F would be 17.8
    expect(roundWithin(fromFahrenheit(72), 18, fromFahrenheit(72), "FAHRENHEIT")).toBe(22.2);
    expect(roundWithin(22.5, 18, 22.5, "CELSIUS")).toBe(22.5);
  });
});

describe("settings in °F", () => {
  const address = { postalCode: "97204", country: "US" };
  it("are converted to °C", () => {
    expect(
      ConfigSchema.parse({
        address,
        baselineFahrenheit: 69,
        minFahrenheit: 64,
        maxFahrenheit: 73,
        maxOffsetFahrenheit: 3,
      }),
    ).toMatchObject({
      baselineCelsius: 20.6,
      minCelsius: 17.8,
      maxCelsius: 22.8,
      maxOffsetCelsius: 1.67,
    });
  });
  it("are the same settings in both example files, within a step", () => {
    const example = (name: string) =>
      loadConfig(fileURLToPath(new URL(`../../../config/${name}`, import.meta.url)));
    const c = example("config.example.json");
    const f = example("config.example.fahrenheit.json");
    for (const k of ["baselineCelsius", "maxOffsetCelsius", "minCelsius", "maxCelsius"] as const)
      expect(Math.abs(f[k] - c[k]), k).toBeLessThan(0.5);
    expect(f.dryRun).toBe(true);
  });
  it("can't be combined with the same setting in °C, or be text", () => {
    expect(() =>
      ConfigSchema.parse({ address, baselineFahrenheit: 69, baselineCelsius: 20.5 }),
    ).toThrow("not both");
    expect(() => ConfigSchema.parse({ address, baselineFahrenheit: "69" })).toThrow(
      "Expected a number",
    );
  });
});
