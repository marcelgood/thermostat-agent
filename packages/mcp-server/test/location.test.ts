import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addressKey, resolveLocation } from "../src/weather/location.js";

// Shaped like the live services' responses (trimmed; the address is made up).
const NOMINATIM_HIT = [{ lat: "45.5100000", lon: "-122.6800000", display_name: "Example Street, Portland, Multnomah County, Oregon, 97204, United States" }];
const FORECAST_TZ = { latitude: 45.52, longitude: -122.68, timezone: "America/Los_Angeles", current: { time: "2026-12-20T21:30", is_day: 0 } };
const OPEN_METEO_GEOCODING = { results: [{ name: "Portland", latitude: 45.52345, longitude: -122.67621, timezone: "America/Los_Angeles", admin1: "Oregon", country: "United States" }] };

const address = { street: "100 Example St", city: "Portland", state: "OR", postalCode: "97204", country: "US" };

function fakeFetch(opts: { nominatim: unknown }) {
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    headers.push((init?.headers as Record<string, string>) ?? {});
    if (url.startsWith("https://nominatim.openstreetmap.org/")) return Response.json(opts.nominatim);
    if (url.startsWith("https://api.open-meteo.com/v1/forecast")) return Response.json(FORECAST_TZ);
    if (url.startsWith("https://geocoding-api.open-meteo.com/")) return Response.json(OPEN_METEO_GEOCODING);
    return new Response("?", { status: 404 });
  }) as typeof fetch;
  return { fetchFn, urls, headers };
}

describe("resolveLocation", () => {
  let dir: string;
  let cacheFile: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "loc-"));
    cacheFile = join(dir, "location.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("geocodes the street address and takes the timezone from Open-Meteo", async () => {
    const f = fakeFetch({ nominatim: NOMINATIM_HIT });
    const loc = await resolveLocation(address, { fetchFn: f.fetchFn, cacheFile });
    expect(loc).toMatchObject({ latitude: 45.51, longitude: -122.68, timezone: "America/Los_Angeles", source: "nominatim", cached: false });
    const q = new URL(f.urls[0]!).searchParams;
    expect(Object.fromEntries(q)).toMatchObject({ street: "100 Example St", city: "Portland", state: "OR", postalcode: "97204", countrycodes: "us" });
    expect(f.headers[0]!["User-Agent"]).toMatch(/^SmartThermostat\//);
  });

  it("works with only a postal code", async () => {
    const f = fakeFetch({ nominatim: NOMINATIM_HIT });
    await resolveLocation({ postalCode: "97204", country: "US" }, { fetchFn: f.fetchFn, cacheFile });
    const q = new URL(f.urls[0]!).searchParams;
    expect(q.has("street")).toBe(false);
    expect(q.get("postalcode")).toBe("97204");
  });

  it("falls back to Open-Meteo's geocoding when Nominatim finds nothing", async () => {
    const f = fakeFetch({ nominatim: [] });
    const loc = await resolveLocation(address, { fetchFn: f.fetchFn, cacheFile });
    expect(loc).toMatchObject({ source: "open-meteo-geocoding", timezone: "America/Los_Angeles", displayName: "Portland, Oregon, United States" });
  });

  it("caches per address", async () => {
    const f = fakeFetch({ nominatim: NOMINATIM_HIT });
    await resolveLocation(address, { fetchFn: f.fetchFn, cacheFile });
    const n = f.urls.length;
    const again = await resolveLocation(address, { fetchFn: f.fetchFn, cacheFile });
    expect(again.cached).toBe(true);
    expect(f.urls.length).toBe(n);
    await resolveLocation({ ...address, street: "1 Other St" }, { fetchFn: f.fetchFn, cacheFile });
    expect(f.urls.length).toBeGreaterThan(n);
  });

  it("keys the cache case- and whitespace-insensitively", () => {
    expect(addressKey({ ...address, city: " portland " })).toBe(addressKey(address));
  });
});
