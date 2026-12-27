import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressKey, AddressSchema, resolveLocation } from "../src/weather/location.js";

// Shaped like the live services' responses (trimmed).
const NOMINATIM_HIT = [
  {
    lat: "45.5188879",
    lon: "-122.6751772",
    display_name: "97204, Downtown, Portland, Multnomah County, Oregon, United States",
    address: {
      postcode: "97204",
      suburb: "Downtown",
      city: "Portland",
      county: "Multnomah County",
      state: "Oregon",
      country: "United States",
    },
  },
];
const FORECAST_TZ = {
  latitude: 45.52,
  longitude: -122.68,
  timezone: "America/Los_Angeles",
  current: { time: "2026-12-20T21:30", is_day: 0 },
};
const OPEN_METEO_GEOCODING = {
  results: [
    {
      name: "Portland",
      latitude: 45.52345,
      longitude: -122.67621,
      timezone: "America/Los_Angeles",
      admin1: "Oregon",
      country: "United States",
    },
  ],
};

const address = { postalCode: "97204", country: "US" };

function fakeFetch(opts: { nominatim: unknown }) {
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    headers.push((init?.headers as Record<string, string>) ?? {});
    if (url.startsWith("https://nominatim.openstreetmap.org/"))
      return Response.json(opts.nominatim);
    if (url.startsWith("https://api.open-meteo.com/v1/forecast")) return Response.json(FORECAST_TZ);
    if (url.startsWith("https://geocoding-api.open-meteo.com/"))
      return Response.json(OPEN_METEO_GEOCODING);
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

  it("geocodes the postal code and takes the timezone from Open-Meteo", async () => {
    const f = fakeFetch({ nominatim: NOMINATIM_HIT });
    const loc = await resolveLocation(address, { fetchFn: f.fetchFn, cacheFile });
    expect(loc).toEqual({
      latitude: 45.52,
      longitude: -122.68,
      timezone: "America/Los_Angeles",
      displayName: "Portland, Oregon, United States",
      source: "nominatim",
      cached: false,
    });
    const q = new URL(f.urls[0]!).searchParams;
    expect(Object.fromEntries(q)).toEqual({
      format: "jsonv2",
      addressdetails: "1",
      limit: "1",
      postalcode: "97204",
      countrycodes: "us",
    });
    expect(f.headers[0]!["User-Agent"]).toMatch(/^SmartThermostat\//);
  });

  it("sends no street or exact coordinates anywhere, even when given a street", async () => {
    const f = fakeFetch({ nominatim: NOMINATIM_HIT });
    await resolveLocation(
      AddressSchema.parse({ ...address, street: "100 Example St", city: "Portland" }),
      { fetchFn: f.fetchFn, cacheFile },
    );
    expect(f.urls).toHaveLength(2);
    expect(f.urls.join(" ")).not.toMatch(/Example|45\.518|122\.675/);
    expect(readFileSync(cacheFile, "utf8")).not.toMatch(/Example|45\.518|122\.675/);
  });

  it("names a place that isn't a city", async () => {
    const f = fakeFetch({
      nominatim: [
        {
          lat: "46.1",
          lon: "7.1",
          address: { village: "Dorf", state: "Wallis", country: "Schweiz" },
        },
      ],
    });
    expect(await resolveLocation(address, { fetchFn: f.fetchFn, cacheFile })).toMatchObject({
      displayName: "Dorf, Wallis, Schweiz",
    });
  });

  it("falls back to Open-Meteo's geocoding when Nominatim finds nothing", async () => {
    const f = fakeFetch({ nominatim: [] });
    const loc = await resolveLocation(address, { fetchFn: f.fetchFn, cacheFile });
    expect(loc).toMatchObject({
      latitude: 45.52,
      longitude: -122.68,
      source: "open-meteo-geocoding",
      timezone: "America/Los_Angeles",
      displayName: "Portland, Oregon, United States",
    });
  });

  describe("when a service fails", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      // Vitest's fake timers don't cover AbortSignal.timeout, so give it one that uses setTimeout.
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
        return controller.signal;
      });
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    /** fakeFetch, except that requests to these hosts never answer: they end when aborted. */
    function hangingFetch(...hosts: string[]) {
      const f = fakeFetch({ nominatim: NOMINATIM_HIT });
      return (async (input: string | URL | Request, init?: RequestInit) => {
        if (!hosts.includes(new URL(String(input)).host)) return f.fetchFn(input, init);
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason));
        });
      }) as typeof fetch;
    }

    it("falls back when Nominatim hangs, after 10 s", async () => {
      const fetchFn = hangingFetch("nominatim.openstreetmap.org");
      const loc = resolveLocation(address, { fetchFn, cacheFile });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await loc).toMatchObject({ source: "open-meteo-geocoding" });
    });

    it("falls back when the timezone lookup fails", async () => {
      const fetchFn = hangingFetch("api.open-meteo.com");
      const loc = resolveLocation(address, { fetchFn, cacheFile });
      await vi.advanceTimersByTimeAsync(37_000);
      expect(await loc).toMatchObject({
        source: "open-meteo-geocoding",
        timezone: "America/Los_Angeles",
      });
    });

    it("gives up when both geocoders hang, says why, and caches nothing", async () => {
      const fetchFn = hangingFetch("nominatim.openstreetmap.org", "geocoding-api.open-meteo.com");
      const failed = expect(resolveLocation(address, { fetchFn, cacheFile })).rejects.toThrow(
        "Could not find a location for postal code 97204 (US): with Nominatim: timed out; " +
          "with Open-Meteo's geocoder: timed out.",
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await failed;
      expect(existsSync(cacheFile)).toBe(false);
    });
  });

  it("caches per address", async () => {
    const f = fakeFetch({ nominatim: NOMINATIM_HIT });
    await resolveLocation(address, { fetchFn: f.fetchFn, cacheFile });
    const n = f.urls.length;
    const again = await resolveLocation(address, { fetchFn: f.fetchFn, cacheFile });
    expect(again.cached).toBe(true);
    expect(f.urls.length).toBe(n);
    await resolveLocation({ ...address, postalCode: "97205" }, { fetchFn: f.fetchFn, cacheFile });
    expect(f.urls.length).toBeGreaterThan(n);
  });

  it("keys the cache case- and whitespace-insensitively", () => {
    expect(addressKey({ postalCode: " 97204 ", country: "us" })).toBe(addressKey(address));
  });
});
