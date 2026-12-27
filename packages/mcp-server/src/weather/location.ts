/**
 * Turns the home's postal code into coordinates (for the weather) and a timezone (for the
 * schedule): the resolve_location tool.
 *
 * Deliberately coarse, because the location goes to outside services and to the model, and the
 * weather doesn't need better: only the postal code and country are looked up, the coordinates
 * are rounded to about 1 km, and the name is the city, not the street.
 *
 * Geocoding uses OpenStreetMap's Nominatim, and falls back to Open-Meteo's geocoder. The timezone
 * comes from Open-Meteo for the coordinates found. The result is cached per postal code in
 * data/location.json, so the lookup runs once, not on every start.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { ensureDirFor, locationCacheFile } from "../paths.js";
import { ATTEMPT_TIMEOUT_MS, describeError, timezoneAt, type Fetch } from "./openMeteo.js";

/**
 * The address, as resolve_location takes it (the agent's config.ts has the same schema). Other
 * fields, such as a street, are dropped.
 */
export const AddressSchema = z.object({
  postalCode: z.string().min(1),
  /** ISO 3166-1 alpha-2 code, e.g. "US". */
  country: z.string().length(2),
});
export type Address = z.infer<typeof AddressSchema>;

export interface ResolvedLocation {
  latitude: number;
  longitude: number;
  /** IANA timezone, e.g. "America/Los_Angeles". */
  timezone: string;
  /** City, region and country of the match, logged at startup so a wrong match is easy to spot. */
  displayName: string;
  /** Which geocoder found it. */
  source: "nominatim" | "open-meteo-geocoding";
}

// Nominatim's usage policy asks for a User-Agent that identifies the application: its name and
// repository, nothing about the user.
const USER_AGENT = "SmartThermostat/0.1 (+https://github.com/marcelgood/thermostat-agent)";

/** Two decimals: about 1 km, finer than the weather model's grid and too coarse to find a house. */
export function coarse(degrees: number): number {
  return Math.round(degrees * 100) / 100;
}

/**
 * The cache key for an address: a hash of its normalized parts, so differences in case or
 * spacing don't cause a new lookup, and the cache file doesn't repeat the address in its key.
 */
export function addressKey(a: Address): string {
  const norm = [a.postalCode, a.country].map((s) => s.trim().toLowerCase()).join("|");
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

/**
 * Nominatim's structured search, by postal code and country. Returns the best match, or undefined
 * if there is none. Nominatim has no timezones.
 */
async function nominatim(
  a: Address,
  fetchFn: Fetch,
): Promise<Omit<ResolvedLocation, "timezone"> | undefined> {
  const params = new URLSearchParams({
    format: "jsonv2",
    addressdetails: "1",
    limit: "1",
    postalcode: a.postalCode,
    countrycodes: a.country.toLowerCase(),
  });
  const res = await fetchFn(`https://nominatim.openstreetmap.org/search?${params}`, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Nominatim ${res.status}: ${await res.text()}`);
  const hits = (await res.json()) as {
    lat: string;
    lon: string;
    address?: Record<string, string>;
  }[];
  const hit = hits[0];
  if (!hit) return undefined;
  // Which field holds the place depends on its size.
  const p = hit.address ?? {};
  const place = p.city ?? p.town ?? p.village ?? p.municipality ?? p.county;
  return {
    latitude: coarse(Number(hit.lat)),
    longitude: coarse(Number(hit.lon)),
    displayName: [place, p.state, p.country].filter(Boolean).join(", "),
    source: "nominatim",
  };
}

/**
 * The fallback: Open-Meteo's geocoder, searched by postal code within the country. It returns
 * the timezone as well.
 */
async function openMeteoGeocoding(
  a: Address,
  fetchFn: Fetch,
): Promise<ResolvedLocation | undefined> {
  const params = new URLSearchParams({
    name: a.postalCode,
    countryCode: a.country.toUpperCase(),
    count: "1",
    format: "json",
  });
  const res = await fetchFn(`https://geocoding-api.open-meteo.com/v1/search?${params}`, {
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Open-Meteo geocoding ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as {
    results?: {
      latitude: number;
      longitude: number;
      timezone: string;
      name: string;
      admin1?: string;
      country?: string;
    }[];
  };
  const r = body.results?.[0];
  if (!r) return undefined;
  return {
    latitude: coarse(r.latitude),
    longitude: coarse(r.longitude),
    timezone: r.timezone,
    displayName: [r.name, r.admin1, r.country].filter(Boolean).join(", "),
    source: "open-meteo-geocoding",
  };
}

/**
 * Geocodes a postal code: with Nominatim and the timezone for its coordinates, or, if either fails
 * or Nominatim finds nothing, with Open-Meteo's geocoder, which returns the timezone as well.
 *
 * All of it takes at most 57 s (10 s for each geocoder, 37 s for the timezone with its retries),
 * within the 60 s an MCP client waits for a tool by default. So the geocoders aren't retried.
 */
export async function geocode(a: Address, fetchFn: Fetch = fetch): Promise<ResolvedLocation> {
  let nominatimProblem = "Nominatim found nothing";
  try {
    const hit = await nominatim(a, fetchFn);
    if (hit) return { ...hit, timezone: await timezoneAt(hit.latitude, hit.longitude, fetchFn) };
  } catch (e) {
    nominatimProblem = `with Nominatim: ${describeError(e)}`;
  }

  let fallbackProblem = "Open-Meteo's geocoder found nothing";
  try {
    const fallback = await openMeteoGeocoding(a, fetchFn);
    if (fallback) return fallback;
  } catch (e) {
    fallbackProblem = `with Open-Meteo's geocoder: ${describeError(e)}`;
  }
  throw new Error(
    `Could not find a location for postal code ${a.postalCode} (${a.country}): ${nominatimProblem}; ${fallbackProblem}.`,
  );
}

/** data/location.json: the last address looked up (as its key) and what it resolved to. */
interface CacheFile {
  key: string;
  location: ResolvedLocation;
}

/** Geocodes once per address; the result is cached in data/location.json. */
export async function resolveLocation(
  a: Address,
  opts: { fetchFn?: Fetch; cacheFile?: string } = {},
): Promise<ResolvedLocation & { cached: boolean }> {
  const file = opts.cacheFile ?? locationCacheFile;
  const key = addressKey(a);
  if (existsSync(file)) {
    const cache = JSON.parse(readFileSync(file, "utf8")) as CacheFile;
    if (cache.key === key) return { ...cache.location, cached: true };
  }
  const location = await geocode(a, opts.fetchFn ?? fetch);
  ensureDirFor(file);
  writeFileSync(file, JSON.stringify({ key, location } satisfies CacheFile, null, 2), "utf8");
  return { ...location, cached: false };
}
