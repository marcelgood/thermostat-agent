export type Fetch = typeof fetch;

const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";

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

export interface CurrentWeather {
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

interface ForecastResponse {
  timezone: string;
  current?: Record<string, number | string>;
  hourly?: Record<string, (number | string)[]>;
}

async function getForecast(params: Record<string, string>, fetchFn: Fetch): Promise<ForecastResponse> {
  const url = `${FORECAST_URL}?${new URLSearchParams({
    timezone: "auto",
    wind_speed_unit: "kmh",
    temperature_unit: "celsius",
    precipitation_unit: "mm",
    ...params,
  })}`;
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`Open-Meteo ${res.status}: ${await res.text()}`);
  return (await res.json()) as ForecastResponse;
}

export async function currentWeather(latitude: number, longitude: number, fetchFn: Fetch = fetch): Promise<CurrentWeather> {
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
export async function timezoneAt(latitude: number, longitude: number, fetchFn: Fetch = fetch): Promise<string> {
  const r = await getForecast(
    { latitude: String(latitude), longitude: String(longitude), current: "is_day" },
    fetchFn,
  );
  return r.timezone;
}
