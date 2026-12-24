/**
 * Turns the home's address into coordinates (for the weather) and a timezone (for the
 * schedule): the resolve_location tool.
 *
 * Geocoding uses OpenStreetMap's Nominatim, which understands street addresses, and falls back
 * to Open-Meteo's geocoder, which only knows place names and postal codes. The timezone comes
 * from Open-Meteo for the coordinates found. The result is cached per address in
 * data/location.json, so the lookup runs once, not on every start.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { ensureDirFor, locationCacheFile } from "../paths.js";
import { timezoneAt, type Fetch } from "./openMeteo.js";

/** The address, as resolve_location takes it (the agent's config.ts has the same schema). */
export const AddressSchema = z.object({
  street: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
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
  /** The place the geocoder matched, logged at startup so a wrong match is easy to spot. */
  displayName: string;
  /** Which geocoder found it. */
  source: "nominatim" | "open-meteo-geocoding";
}

// Nominatim's usage policy asks for a User-Agent that identifies the application: its name and
// repository, nothing about the user.
const USER_AGENT = "SmartThermostat/0.1 (+https://github.com/marcelgood/thermostat-agent)";

/**
 * The cache key for an address: a hash of its normalized parts, so differences in case or
 * spacing don't cause a new lookup, and the cache file doesn't repeat the address in its key.
 */
export function addressKey(a: Address): string {
  const norm = [a.street, a.city, a.state, a.postalCode, a.country].map((s) => (s ?? "").trim().toLowerCase()).join("|");
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

/**
 * Nominatim's structured search: postal code and country always, street, city and state when
 * given. Returns the best match, or undefined if there is none. Nominatim has no timezones.
 */
async function nominatim(a: Address, fetchFn: Fetch): Promise<Omit<ResolvedLocation, "timezone"> | undefined> {
  const params = new URLSearchParams({ format: "jsonv2", limit: "1", postalcode: a.postalCode, countrycodes: a.country.toLowerCase() });
  if (a.street) params.set("street", a.street);
  if (a.city) params.set("city", a.city);
  if (a.state) params.set("state", a.state);
  const res = await fetchFn(`https://nominatim.openstreetmap.org/search?${params}`, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Nominatim ${res.status}: ${await res.text()}`);
  const hits = (await res.json()) as { lat: string; lon: string; display_name: string }[];
  const hit = hits[0];
  if (!hit) return undefined;
  return { latitude: Number(hit.lat), longitude: Number(hit.lon), displayName: hit.display_name, source: "nominatim" };
}

/**
 * The fallback: Open-Meteo's geocoder, searched by postal code within the country. Less precise
 * (the postal code's area, not the street), but it returns the timezone as well.
 */
async function openMeteoGeocoding(a: Address, fetchFn: Fetch): Promise<ResolvedLocation | undefined> {
  const params = new URLSearchParams({ name: a.postalCode, countryCode: a.country.toUpperCase(), count: "1", format: "json" });
  const res = await fetchFn(`https://geocoding-api.open-meteo.com/v1/search?${params}`);
  if (!res.ok) throw new Error(`Open-Meteo geocoding ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as {
    results?: { latitude: number; longitude: number; timezone: string; name: string; admin1?: string; country?: string }[];
  };
  const r = body.results?.[0];
  if (!r) return undefined;
  return {
    latitude: r.latitude,
    longitude: r.longitude,
    timezone: r.timezone,
    displayName: [r.name, r.admin1, r.country].filter(Boolean).join(", "),
    source: "open-meteo-geocoding",
  };
}

/** Geocodes an address; tries the street address with Nominatim, then the postal code with Open-Meteo. */
export async function geocode(a: Address, fetchFn: Fetch = fetch): Promise<ResolvedLocation> {
  let viaNominatim: Omit<ResolvedLocation, "timezone"> | undefined;
  try {
    viaNominatim = await nominatim(a, fetchFn);
  } catch {
    viaNominatim = undefined; // fall through to the fallback
  }
  if (viaNominatim) {
    return { ...viaNominatim, timezone: await timezoneAt(viaNominatim.latitude, viaNominatim.longitude, fetchFn) };
  }
  const fallback = await openMeteoGeocoding(a, fetchFn);
  if (!fallback) throw new Error(`Could not find a location for postal code ${a.postalCode} (${a.country}).`);
  return fallback;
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
