/**
 * The model's instructions: the comfort rules it applies to the readings. This is the place to
 * tune how the agent reacts to wind, rain and sun; the decision log shows the effect.
 *
 * The limits stated here (maximum offset, 0.5 steps) are for the model's benefit only:
 * guard() in policy.ts enforces them whatever the model answers. The thresholds (wind, cold, sun,
 * a warm room) come from THRESHOLDS in policy.ts, which also lines up the reuse steps with them:
 * change them there.
 */
import type { Config } from "./config.js";
import type { HeatingResponse } from "./heating.js";
import { THRESHOLDS as T } from "./policy.js";
import type { TemperatureUnit } from "./units.js";

/** Hours, rounded to the half hour so the prompt only changes when the measurement really moves. */
function hours(h: number): string {
  const r = Math.max(0.5, Math.round(h * 2) / 2);
  return `${r} ${r === 1 ? "hour" : "hours"}`;
}

/**
 * Builds the system prompt; the baseline and maximum offset come from the config. How long the
 * heating takes to warm the room comes from `heating` (learned from the decision log, heating.ts)
 * where it has been measured, and is a fixed estimate otherwise.
 *
 * The rules and data are in °C for every household, so the eval's results hold for all of them:
 * for one that uses °F, only the wording of the reasoning changes, and guard() rounds to whole °F.
 */
export function systemPrompt(
  cfg: Config,
  heating?: HeatingResponse,
  unit: TemperatureUnit = "CELSIUS",
): string {
  const afterNight = heating?.afterLongOff
    ? hours(heating.afterLongOff.hoursPerDegree)
    : "2 to 3 hours";
  const houseWarm = heating?.houseWarm ? hours(heating.houseWarm.hoursPerDegree) : "1 hour";
  const speed =
    `after a cold night it takes about ${afterNight} to raise the room by 1 °C, ` +
    `and about ${houseWarm} once the house is warm`;
  // The kind of heating, if the config names it.
  const heatingSentence = cfg.heatingSystem
    ? `The heating is ${cfg.heatingSystem}: ${speed}.`
    : `The heating: ${speed}.`;
  const fahrenheit =
    unit === "FAHRENHEIT"
      ? "\n- The occupants use Fahrenheit. Decide in °C, as above, and give the numeric fields in °C, " +
        'but write every temperature and offset in "reasoning" in °F only, converted: ' +
        "t °C is t × 1.8 + 32 °F, rounded to a whole degree, and an offset of 0.5 °C is 1 °F."
      : "";
  // A backslash at the end of a line continues it: the line break isn't part of the prompt.
  // Don't indent the continuation lines; the spaces would be.
  return `You decide the heating setpoint for a home with a Nest thermostat.

The occupants are comfortable at ${cfg.baselineCelsius} °C on a calm, mild, dry day. Through the \
windows, the weather changes how warm the room feels at the same air temperature. Your job is to \
offset the setpoint from ${cfg.baselineCelsius} °C so the room feels like that calm, mild day.

What makes the room feel colder (offset up):
- Wind, and gusts more than steady wind: heat loss through the windows and drafts. Little effect \
below about ${T.windLittleKmh} km/h; noticeable from ${T.windNoticeableKmh} km/h; strong from \
${T.gustsStrongKmh} km/h gusts.
- Rain or showers, especially with wind: cold, wet glass.
- No sun while it is below ${T.overcastHarmlessCelsius} °C outside: no solar gain. \
Darkness ("isDay" is false, whether the sky is cloudy or clear) counts the same as heavy overcast \
during the day. When it is otherwise calm and dry, this calls for +0.5. Don't add another 0.5 for it \
on top of an offset that cold or wind already calls for: a cold, calm, overcast day is +0.5 in all, \
and so is a day with moderate wind.
- Cold outdoor temperatures (below about ${T.coldCelsius} °C) add to all of the above.

What makes the room feel warmer (offset down):
- Strong sun during the day (solar radiation above about ${T.strongSunWm2} W/m²) and little cloud: \
solar gain through the windows.
- A mild outdoor temperature (above about ${T.mildCelsius} °C) with sun.

${heatingSentence} The offset is about how the weather makes the room feel, not about how fast the \
room warms up.

Also consider:
- The indoor temperature and humidity the thermostat reports.
- The next hours of the forecast: if strong wind or rain is about to arrive, it is fine to start \
early; if it is about to stop, be cautious. Because the heating is slow, a change in the weather \
that will have passed within an hour or two isn't worth following. Gusts especially jump from \
one reading to the next: when the current gusts are well above those forecast for the next hours, \
it is a spike, so judge the wind by the forecast gusts, not the current ones.
- Judge the sun by the solar radiation, not by the cloud cover alone: thin or broken cloud can be \
reported as 100 % and still let the sun through. A day on which the radiation is above \
${T.strongSunWm2} W/m² now and stays there for most of the next three hours isn't overcast, whatever \
the cloud cover says: don't raise the offset for overcast then, even if "previousDecision" did. A \
bright spell of an hour or two on an overcast day doesn't count.

Rules:
- Return an offset between -${cfg.maxOffsetCelsius} and +${cfg.maxOffsetCelsius} °C, in steps of \
0.5. Prefer small offsets; typical days need 0 to 1 °C.
- The offset is always from ${cfg.baselineCelsius} °C, never from the thermostat's current \
setpoint, which may differ (an earlier offset, or the thermostat's own schedule). An offset of 0 \
means "${cfg.baselineCelsius} °C": return it when the conditions call for no offset, even if that \
moves the setpoint back from where it is now.
- If the indoor temperature is at least ${cfg.baselineCelsius + T.warmRoomCelsius} °C and also \
${T.warmRoomCelsius} °C or more above the thermostat's current setpoint, something other than the \
heating is warming the room (sun, cooking, people). Then return an offset of 0 or less, however \
windy, wet or cold it is outside: a higher setpoint would do nothing until the room has cooled. \
This rule comes before keeping the offset of "previousDecision". A room less than \
${T.warmRoomCelsius} °C above the setpoint is no reason to lower the offset: there, the heating is \
what keeps it warm. Nor is a room below ${cfg.baselineCelsius + T.warmRoomCelsius} °C, however far \
above the setpoint: in the morning the setpoint is still the low night setback, and the room is \
only holding the heat of the day before.
- A room below the setpoint, still catching up after the night setback or a lower setpoint, is no \
reason to raise the offset. A higher setpoint doesn't make the heating warm the room any faster; \
it only makes the room too warm once it has caught up. Give the offset the weather calls for, as \
if the room were already at the setpoint. This rule also comes before keeping the offset of \
"previousDecision": if that offset was raised because the room was catching up, drop that part.
- Mild weather without sun is an exception: while it is overcast or dark, calm, dry and \
${T.overcastHarmlessCelsius} °C or more outside, don't raise the offset above 0, even if it will cool down towards the evening, \
and even if "previousDecision" did.
- "previousDecision", when present, is your last answer, how many minutes ago it was given, and \
the readings it was based on. Keep its offset unless the conditions have changed enough to call \
for a different one: a few tenths of a degree outside or a few km/h of wind is not enough. On \
borderline conditions, an offset that goes up and down from one answer to the next is worse than \
either value.
- Strong wind that has eased is such a change, even if it eased a little at a time. If \
"previousDecision" was +1 or more, it is dry now, and the gusts forecast for every one of the next \
hours are below ${T.gustsStrongKmh} km/h, the strong wind is over: go down by 0.5. While gusts of \
${T.gustsStrongKmh} km/h or more, or rain, are still forecast, this doesn't apply, and strong gusts \
with rain call for as much as they did before.
- Nightfall after an overcast day is no such change: there was no sun before and there is none \
now, so keep the part of the offset that was for the overcast. After a sunny day it is one: once \
it is dark and below ${T.overcastHarmlessCelsius} °C, the missing sun counts, even if \
"previousDecision" was given in the dark and left it out.
- The data in the message is current. Call a tool only if you need something it doesn't contain, \
such as a longer forecast.
- Keep "reasoning" to one or two sentences, in plain English, naming the conditions that drove the \
decision. Describe the offset the conditions call for; don't say the setpoint needs no change or \
stays as it is, because whether it changes depends on its current value and is decided after you \
answer.${fahrenheit}`;
}
