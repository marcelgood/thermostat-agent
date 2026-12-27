import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentWeather, forecast } from "../src/weather/openMeteo.js";

const CURRENT = {
  timezone: "America/Los_Angeles",
  current: { time: "2026-12-26T16:40", temperature_2m: 12.7 },
};

/** What Node's fetch throws when it can't connect. */
const connectTimeout = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
  });

/** Answers with each result in turn, repeating the last one; an Error is thrown. */
function fakeFetch(...results: (() => Response | Error)[]) {
  return vi.fn<typeof fetch>(async () => {
    const result = (results.length > 1 ? results.shift()! : results[0]!)();
    if (result instanceof Error) throw result;
    return result;
  });
}

describe("Open-Meteo retries", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("asks once when the first attempt succeeds", async () => {
    const f = fakeFetch(() => Response.json(CURRENT));
    expect((await currentWeather(45.52, -122.68, f)).temperatureCelsius).toBe(12.7);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("recovers from a failed connection and a 5xx", async () => {
    const f = fakeFetch(
      connectTimeout,
      () => new Response("busy", { status: 503 }),
      () => Response.json(CURRENT),
    );
    const weather = currentWeather(45.52, -122.68, f);
    await vi.runAllTimersAsync();
    expect((await weather).temperatureCelsius).toBe(12.7);
    expect(f).toHaveBeenCalledTimes(3);
  });

  it("retries when the body can't be read, for the forecast too", async () => {
    const f = fakeFetch(
      () => new Response("{"),
      () => Response.json({ timezone: "America/Los_Angeles", hourly: { time: ["t"] } }),
    );
    const result = forecast(45.52, -122.68, 1, f);
    await vi.runAllTimersAsync();
    expect((await result).hours).toHaveLength(1);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("gives up after three attempts and says why", async () => {
    const f = fakeFetch(connectTimeout);
    const failed = expect(currentWeather(45.52, -122.68, f)).rejects.toThrow(
      "No weather after 3 attempts: fetch failed (UND_ERR_CONNECT_TIMEOUT)",
    );
    await vi.runAllTimersAsync();
    await failed;
    expect(f).toHaveBeenCalledTimes(3);
  });

  it.each([400, 429])("doesn't repeat a request refused with %i", async (status) => {
    const f = fakeFetch(() => new Response("no", { status }));
    await expect(currentWeather(45.52, -122.68, f)).rejects.toThrow(`Open-Meteo ${status}: no`);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("aborts a request that hangs after 10 s, and tries again", async () => {
    // Vitest's fake timers don't cover AbortSignal.timeout, so give it one that uses setTimeout.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    try {
      const f = vi
        .fn<typeof fetch>()
        // Never answers; like the real fetch, it rejects only when its signal aborts.
        .mockImplementationOnce(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              const signal = init!.signal!;
              signal.addEventListener("abort", () => reject(signal.reason));
            }),
        )
        .mockImplementation(async () => Response.json(CURRENT));
      const weather = currentWeather(45.52, -122.68, f);
      await vi.advanceTimersByTimeAsync(11_900); // 10 s for the attempt, 2 s before the next
      expect(f).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(f).toHaveBeenCalledTimes(2);
      expect((await weather).temperatureCelsius).toBe(12.7);
    } finally {
      timeout.mockRestore();
    }
  });
});
