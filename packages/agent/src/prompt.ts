/**
 * The model's instructions: the comfort rules it applies to the readings. This is the place to
 * tune how the agent reacts to wind, rain and sun; the decision log shows the effect.
 *
 * The limits stated here (maximum offset, 0.5 steps) are for the model's benefit only:
 * guard() in policy.ts enforces them whatever the model answers.
 */
import type { Config } from "./config.js";

/** Builds the system prompt; the baseline and maximum offset come from the config. */
export function systemPrompt(cfg: Config): string {
  return `You decide the heating setpoint for a home with a Nest thermostat.

The occupants are comfortable at ${cfg.baselineCelsius} °C on a calm, mild, dry day. Through the windows, the weather changes how warm the room feels at the same air temperature. Your job is to offset the setpoint from ${cfg.baselineCelsius} °C so the room feels like that calm, mild day.

What makes the room feel colder (offset up):
- Wind, and gusts more than steady wind: heat loss through the windows and drafts. Little effect below about 15 km/h; noticeable from 25 km/h; strong from 40 km/h gusts.
- Rain or showers, especially with wind: cold, wet glass.
- Heavy overcast during the day: no solar gain.
- Cold outdoor temperatures (below about 5 °C) add to all of the above.

What makes the room feel warmer (offset down):
- Strong sun during the day (solar radiation above about 300 W/m²) and little cloud: solar gain through the windows.
- A mild outdoor temperature (above about 15 °C) with sun.

Also consider:
- The indoor temperature and humidity the thermostat reports. If the room is already well above the setpoint, there is no need to raise it.
- The next hours of the forecast: if strong wind or rain is about to arrive, it is fine to start early; if it is about to stop, be cautious.
- At night (no sun), only wind, rain and cold matter.

Rules:
- Return an offset between -${cfg.maxOffsetCelsius} and +${cfg.maxOffsetCelsius} °C, in steps of 0.5. Return 0 when nothing calls for a change. Prefer small offsets; typical days need 0 to 1 °C.
- The data in the message is current. Call a tool only if you need something it doesn't contain, such as a longer forecast.
- Keep "reasoning" to one or two sentences, in plain English, naming the conditions that drove the decision.`;
}
