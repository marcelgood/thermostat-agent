/**
 * Weather from Open-Meteo (open-meteo.com): free, no API key. One forecast endpoint gives the
 * current conditions, the hourly forecast, and (with timezone=auto) the IANA timezone of the
 * coordinates, which is how the home's timezone is found.
 *
 * Units are requested explicitly (°C, km/h, mm) so they don't depend on Open-Meteo's defaults.
 */
export type Fetch = typeof fetch;

const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";

/**
 * The current-conditions variables. The ones that matter for how warm the room feels: wind and
 * gusts (heat loss through the windows), rain, cloud cover and solar radiation (sun through
 * the windows), and is_day.
 */
const CURRENT_VARS = [
  "temperature_2m",
  "apparent_temperature",
  "relative_humidity_2m",
  "precipitation",
  "rain",
  "showers",
  "snowfall",
  "weather_code",
  "cloud_cover",
  "wind_speed_10m",
  "wind_direction_10m",
  "wind_gusts_10m",
  "shortwave_radiation",
  "is_day",
] as const;

/** The hourly forecast variables: the same conditions, plus the chance of rain. */
const HOURLY_VARS = [
  "temperature_2m",
  "apparent_temperature",
  "precipitation_probability",
  "precipitation",
  "cloud_cover",
  "wind_speed_10m",
  "wind_gusts_10m",
  "shortwave_radiation",
] as const;

/** Current conditions, as get_current_weather returns them. */
export interface CurrentWeather {
  /** Local time of the reading at the location, e.g. "2026-12-20T21:30". */
  time: string;
  timezone: string;
  temperatureCelsius: number;
  apparentTemperatureCelsius: number;
  relativeHumidityPercent: number;
  precipitationMm: number;
  rainMm: number;
  showersMm: number;
  snowfallCm: number;
  weatherCode: number;
  cloudCoverPercent: number;
  windSpeedKmh: number;
  windDirectionDegrees: number;
  windGustsKmh: number;
  /** Solar radiation on a horizontal surface, W/m². Sun through the windows. */
  shortwaveRadiationWm2: number;
  isDay: boolean;
}

/** One hour of the forecast, as get_weather_forecast returns it. */
export interface ForecastHour {
  time: string;
  temperatureCelsius: number;
  apparentTemperatureCelsius: number;
  precipitationProbabilityPercent: number;
  precipitationMm: number;
  cloudCoverPercent: number;
  windSpeedKmh: number;
  windGustsKmh: number;
  shortwaveRadiationWm2: number;
}

/** The parts of Open-Meteo's response used here. Hourly values come as one array per variable. */
interface ForecastResponse {
  timezone: string;
  current?: Record<string, number | string>;
  hourly?: Record<string, (number | string)[]>;
}

/**
 * Waits before the second and third attempts. With ATTEMPT_TIMEOUT_MS, all the attempts together
 * take at most 37 s, within the 60 s an MCP client waits for a tool by default.
 */
const RETRY_DELAYS_MS = [2_000, 5_000];
export const ATTEMPT_TIMEOUT_MS = 10_000;

/** Open-Meteo refused the request (4xx, including its rate limit). Asking again won't help. */
class RequestRefused extends Error {}

/** One attempt: the request and its body, within ATTEMPT_TIMEOUT_MS. */
async function getJson(url: string, fetchFn: Fetch): Promise<unknown> {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS) });
  if (!res.ok) {
    const message = `Open-Meteo ${res.status}: ${await res.text()}`;
    throw res.status < 500 ? new RequestRefused(message) : new Error(message);
  }
  return await res.json();
}

/** The error's message, with the reason behind Node's bare "fetch failed" (e.g. a timeout). */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause as { code?: string; message?: string } | undefined;
  const reason = cause?.code ?? cause?.message;
  return reason ? `${e.message} (${reason})` : e.message;
}

/**
 * getJson, tried again after a network error, a timeout or a 5xx. Without this, a connection that
 * fails for a moment costs the agent the whole tick, and the next one is 20 minutes away.
 */
async function getJsonWithRetry(url: string, fetchFn: Fetch): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getJson(url, fetchFn);
    } catch (e) {
      if (e instanceof RequestRefused) throw e;
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined)
        throw new Error(`No weather after ${attempt + 1} attempts: ${describeError(e)}`, {
          cause: e,
        });
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** Calls the forecast endpoint with the fixed units, plus the given parameters. */
async function getForecast(
  params: Record<string, string>,
  fetchFn: Fetch,
): Promise<ForecastResponse> {
  const url = `${FORECAST_URL}?${new URLSearchParams({
    timezone: "auto",
    wind_speed_unit: "kmh",
    temperature_unit: "celsius",
    precipitation_unit: "mm",
    ...params,
  })}`;
  return (await getJsonWithRetry(url, fetchFn)) as ForecastResponse;
}

/** Current conditions at the coordinates. A variable missing from the response counts as 0. */
export async function currentWeather(
  latitude: number,
  longitude: number,
  fetchFn: Fetch = fetch,
): Promise<CurrentWeather> {
  const r = await getForecast(
    { latitude: String(latitude), longitude: String(longitude), current: CURRENT_VARS.join(",") },
    fetchFn,
  );
  const c = r.current ?? {};
  const n = (k: string) => Number(c[k] ?? 0);
  return {
    time: String(c.time),
    timezone: r.timezone,
    temperatureCelsius: n("temperature_2m"),
    apparentTemperatureCelsius: n("apparent_temperature"),
    relativeHumidityPercent: n("relative_humidity_2m"),
    precipitationMm: n("precipitation"),
    rainMm: n("rain"),
    showersMm: n("showers"),
    snowfallCm: n("snowfall"),
    weatherCode: n("weather_code"),
    cloudCoverPercent: n("cloud_cover"),
    windSpeedKmh: n("wind_speed_10m"),
    windDirectionDegrees: n("wind_direction_10m"),
    windGustsKmh: n("wind_gusts_10m"),
    shortwaveRadiationWm2: n("shortwave_radiation"),
    isDay: n("is_day") === 1,
  };
}

/**
 * The hourly forecast for the next `hours` hours, starting with the current hour. Open-Meteo
 * returns one array per variable; this turns them into one object per hour.
 */
export async function forecast(
  latitude: number,
  longitude: number,
  hours: number,
  fetchFn: Fetch = fetch,
): Promise<{ timezone: string; hours: ForecastHour[] }> {
  const r = await getForecast(
    {
      latitude: String(latitude),
      longitude: String(longitude),
      hourly: HOURLY_VARS.join(","),
      forecast_hours: String(hours),
    },
    fetchFn,
  );
  const h = r.hourly ?? {};
  const times = (h.time ?? []) as string[];
  const at = (k: string, i: number) => Number(h[k]?.[i] ?? 0);
  return {
    timezone: r.timezone,
    hours: times.map((time, i) => ({
      time,
      temperatureCelsius: at("temperature_2m", i),
      apparentTemperatureCelsius: at("apparent_temperature", i),
      precipitationProbabilityPercent: at("precipitation_probability", i),
      precipitationMm: at("precipitation", i),
      cloudCoverPercent: at("cloud_cover", i),
      windSpeedKmh: at("wind_speed_10m", i),
      windGustsKmh: at("wind_gusts_10m", i),
      shortwaveRadiationWm2: at("shortwave_radiation", i),
    })),
  };
}

/** The IANA timezone Open-Meteo reports for these coordinates (timezone=auto). */
export async function timezoneAt(
  latitude: number,
  longitude: number,
  fetchFn: Fetch = fetch,
): Promise<string> {
  const r = await getForecast(
    { latitude: String(latitude), longitude: String(longitude), current: "is_day" },
    fetchFn,
  );
  return r.timezone;
}
