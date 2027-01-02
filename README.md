# Smart Thermostat agent

An AI agent that adjusts a Nest thermostat's heat setpoint to the weather. The home is comfortable at 20.5 °C on a calm, dry day. Wind, rain and, on cool days, heavy overcast or darkness make it feel colder through the windows, so the agent raises the setpoint a little. Strong sun makes it feel warmer, so the agent lowers it.

- **Workflow:** a LangGraph `StateGraph` runs every 20 minutes. The decision itself comes from a LangChain agent (`createAgent`) using Claude.
- **Thermostat and weather:** an MCP server reaches the Nest through Homebridge (homebridge-nest), and the weather through Open-Meteo.
- **Presence:** the agent pauses while nobody is home, going by a "Home Occupied" switch in Homebridge, which knows sooner and better than the Nest. When somebody is home and the Nest is in Eco anyway (it goes into Eco when nobody walks past it for a while), the agent turns Eco off. When everybody leaves, it lowers a raised setpoint to the baseline, without waiting for the Nest to go into Eco.
- **Safety:** the model only proposes an offset. Code clamps, rounds and rate-limits it, and only that code writes the setpoint.

## Why I built this

20.5 °C doesn't always feel like 20.5 °C. On a windy, wet or gray day, or a cold evening, the house feels chilly even though the thermostat says it's warm enough. A thermostat measures the temperature of the air, but not the heat you lose to cold windows or the drafts around them. So I kept reaching for my phone to turn it up a little in Apple Home or Google Home, and back down when the sun came out. This agent does that for me.

The idea isn't new. The house I grew up in had no indoor thermostat at all. A sensor on the coldest outside wall set the temperature of the water going to the radiators, which sat under the windows, and a simple valve on each one let us adjust every room. In Europe this is known as weather compensation, in North America as outdoor reset. It worked well, with no cloud and no app.

A typical central system with one thermostat has no equivalent, and I didn't find a setting for it on my Nest. The agent can't give each room its own temperature, and it doesn't change how the heating itself runs. It only moves the one thing it can reach, the setpoint, and by at most 1.5 °C either way by default. The aim is comfort, not a lower heating bill.

How much the weather matters depends on the house: its windows, its insulation, how exposed it is to the wind. The agent is tuned for mine, so expect to adjust it for yours. The baseline, the largest offset and the schedule are in the [configuration](#configuration-configconfigjson); how it weighs wind, rain and sun is in [prompt.ts](packages/agent/src/prompt.ts), in plain English.

## Before you start

- **What you need:** a Nest thermostat in [Homebridge](https://homebridge.io) through homebridge-nest, Node 26 or Docker, and an Anthropic API key (see "Cost").
- **Heating only.** The agent works only while the thermostat is in HEAT mode; it doesn't handle cooling or HEAT/COOL.
- **°C or °F:** the agent follows the unit the thermostat is set to (see "Temperature units"). Wind and rain are always in km/h and mm.
- **It controls real heating, at your own risk.** It starts in a dry run, which only logs what it would do. Look at a day or so of decisions before setting `"dryRun": false`. The software comes without any warranty (see [LICENSE](LICENSE)).
- **Homebridge has to run in insecure mode** for the agent to control anything. Then anyone who can reach Homebridge can control its accessories, so keep it on a trusted home network and never expose it to the internet.

### What leaves your home

| Goes to | What |
|---|---|
| Anthropic (Claude) | The approximate location (city, region, country, and coordinates rounded to about 1 km), the thermostat's readings, whether somebody is home, the weather, and the previous decision |
| Open-Meteo | The rounded coordinates; the postal code and country if Nominatim doesn't find them |
| OpenStreetMap Nominatim | The postal code and country, once, to find the coordinates |

The agent never uses a street address: a street or city in the config is ignored. With `locationOverride`, nothing goes to Nominatim, and its coordinates are rounded too. Nominatim's [usage policy](https://operations.osmfoundation.org/policies/nominatim/) allows only light use, so the agent looks a postal code up once and caches the result.

Everything else stays on your machine: the settings, the state and the decision log, which records when somebody was home.

## How a tick works

The graph, as LangGraph draws it (`drawMermaid()`), with the branch conditions added as labels. Dotted edges are conditional.

```mermaid
%%{init: {'flowchart': {'curve': 'linear'}}}%%
graph TD;
	__start__([<p>__start__</p>]):::first
	readThermostat(readThermostat)
	gate(gate)
	readWeather(readWeather)
	reuse(reuse)
	decide("decide (Claude)")
	guard(guard)
	apply(apply)
	exitEco(exitEco)
	lowerSetpoint(lowerSetpoint)
	__end__([<p>__end__</p>]):::last
	__start__ --> readThermostat;
	apply --> __end__;
	decide --> guard;
	exitEco --> __end__;
	lowerSetpoint --> __end__;
	readThermostat --> gate;
	reuse --> guard;
	gate -. home, Eco on .-> exitEco;
	gate -. just left, above baseline .-> lowerSetpoint;
	gate -.-> readWeather;
	gate -. paused .-> __end__;
	readWeather -. nothing changed .-> reuse;
	readWeather -.-> decide;
	guard -. set .-> apply;
	guard -. keep .-> __end__;
	classDef default fill:#f2f0ff,line-height:1.2;
	classDef first fill-opacity:0;
	classDef last fill:#bfb6fc;
```

1. **readThermostat** reads mode, Eco, setpoint, and indoor temperature and humidity through the MCP server, and whether anybody is home (the "Home Occupied" switch in Homebridge).
2. **gate** pauses if any of these is true:
   - nobody is home: the occupancy switch is off;
   - the thermostat is off, offline, or not in HEAT mode;
   - the time is outside the schedule (default 08:00–23:45, local time at the home);
   - a manual change is being held.
3. **Eco.** The Nest goes into Eco when it hasn't sensed motion for a while, so it can do that while somebody is home but hasn't walked past it. It also notices people coming home later than the occupancy switch does. So whenever the occupancy switch says somebody is home and the Nest is in Eco, **exitEco** turns Eco off, within the schedule only (in a dry run it only logs that it would). The Nest goes back to a setpoint of its own, which the next tick adopts as its reference, as on a first run. The same goes when the Nest leaves Eco by itself. (So a change made by hand between Eco ending and the next tick isn't noticed.) Without an occupancy switch, the agent can't tell, so it never turns Eco off and pauses while Eco is on, as before.
4. **Everybody leaves.** The Nest goes into Eco by itself some time after the house empties. Until then, there is no point in heating beyond the baseline. So on the first tick that finds nobody home after one that found somebody home, **lowerSetpoint** sets the setpoint to the baseline if it is above it (in a dry run it only logs that it would). It never raises it, and it does nothing if the thermostat is off, offline or in Eco, or outside the schedule. A setpoint someone chose by hand is lowered too, which ends its hold. The 40-minute limit between changes doesn't apply, so when somebody is back, the next tick can raise the setpoint again if the weather calls for it.
5. **Manual changes win.** If the setpoint isn't what the agent last set, and isn't the baseline, someone changed it. The agent then leaves it alone for `manualOverrideHoldMinutes` (default 3 h). A return to the baseline counts as the Nest's own schedule, not a person. While the agent is paused, whatever the thermostat is set to becomes the reference, so the first adjustment of the morning isn't mistaken for a manual change.
6. **readWeather** gets the current weather and a 6-hour forecast. If Open-Meteo can't be reached, it tries twice more within the same tick. If nothing that matters has changed since the last decision and that decision is under 2 h old, the agent reuses it instead of asking Claude again. "Nothing that matters" means the readings are still in the same coarse steps (wind, rain, cloud, sun, outdoor and indoor temperature, humidity). Each threshold the prompt names (wind at 15 and 25 km/h, gusts at 40, cold below 5 °C, overcast and darkness only counting below 14 °C, mild above 15 °C, strong sun above 300 W/m², a room 1 °C above both the setpoint and the baseline) is a step edge, so crossing one always asks Claude again. The thresholds are defined once, in `THRESHOLDS` in [policy.ts](packages/agent/src/policy.ts), and the prompt quotes them from there.
7. **decide**: Claude gets the readings and returns `{ offsetCelsius, reasoning, factors }`. It also gets its previous answer, if that is under 6 h old, with the readings that answer was based on, and keeps that offset unless the conditions have really changed. Otherwise, borderline weather can get +0.5 one tick and +0 the next. Darkness counts the same as overcast, since neither lets any sun in: below 14 °C outside, the +0.5 of an overcast day stays on through the evening. Whether a day is overcast goes by the solar radiation, not only by the cloud cover, which can read 100 % on a bright day. The prompt tells it what kind of heating it is (`heatingSystem` in the config) and how slowly it warms the house (the hours per degree learned from the log: see "How fast the heating warms the house"), so a room still catching up to the setpoint is no reason to raise the offset, and a change in the weather that passes within an hour or two isn't worth following. It can call the read-only tools (for example for a longer forecast). It never gets the tools that set the temperature or turn Eco off.
8. **guard** limits the offset to ±1.5 °C and the result to 18–22.5 °C, rounds to the thermostat's steps (0.5 °C, or 1 °F), ignores changes smaller than a step, and allows at most one change every 40 minutes. If something else (usually the Nest's own schedule) has undone the last change, it doesn't count.
9. **apply** sets the new setpoint through Homebridge (or only logs it in a dry run).

The state that carries over between ticks (the last setpoint, the hold, whether somebody was home, the last decision) is stored by a LangGraph SQLite checkpointer in `data/agent.sqlite`.

## Setup

Requires Node 26 (any 26.x; pinned in `.node-version` and `engines`). With nvs, `nvs use 26` or `nvs auto`.

1. **Homebridge.**
   - The agent uses the Homebridge UI's REST API, which can only control accessories in insecure mode. Check that it's on: in the Homebridge UI, Settings → "Homebridge Insecure Mode" (`-I`).
   - Create a Homebridge UI user just for the agent (Users, in the Homebridge UI menu), **without 2FA**. It doesn't need to be an admin: any signed-in user can control accessories. The agent signs in by itself every few hours and can't enter 2FA codes, so your own user, with 2FA, won't work. After a rejected login, the agent waits 30 minutes before trying again, because Homebridge locks a user out after 10 failed logins.
   - homebridge-nest should show the thermostat and its Eco Mode switch.
   - A switch that is on while somebody is home, named "Home Occupied" (for example a homebridge-dummy switch, set by your automations). Only a switch counts: homebridge-nest's own Home/Away occupancy sensor may have the same name, and it is the slow one.
2. **`.env`**: copy `.env.example` to `.env` and fill in:
   - `ANTHROPIC_API_KEY`, from the Claude Console (platform.claude.com) → API keys;
   - `HOMEBRIDGE_URL` (default `http://homebridge.local:8581`), `HOMEBRIDGE_USERNAME` and `HOMEBRIDGE_PASSWORD`.
3. **`config/config.json`**: copy `config/config.example.json` (or `config/config.example.fahrenheit.json`, with the temperatures in °F) and set your postal code and country. It is gitignored because it says where you live (see "Configuration" below).
4. `npm install`, then `npm run accessories`. This signs in to Homebridge, lists the thermostats, switches and occupancy sensors, and shows what the agent will read. If the Eco switch isn't found automatically, set `HOMEBRIDGE_ECO_SWITCH_NAME` to its name; if your occupancy switch has another name, set `HOMEBRIDGE_OCCUPANCY_SWITCH_NAME`. With several thermostats, set `HOMEBRIDGE_THERMOSTAT_NAME`.
5. `npm run once` runs one tick in a dry run: it logs what it would do and changes nothing. (`npm run once:live` runs one tick for real.)
6. `npm start` runs on the schedule. It stays in dry-run mode until you set `"dryRun": false` in the config, or start it with `npm run start:live`.

In PowerShell, use these scripts rather than passing arguments after `--`: PowerShell drops the `--`, so npm takes `--once` as one of its own options and the agent never sees it.

## Running in Docker

[compose.yaml](compose.yaml) runs the agent in a container that restarts by itself (`restart: unless-stopped`, so also after a reboot once Docker Desktop is running).

- The secrets come from `.env` (`env_file`); `config/config.json` is mounted read-only. Neither is in the image ([.dockerignore](.dockerignore)).
- It is a dry run until you set `"dryRun": false` in `config/config.json`.
- State and the decision log live in the `thermostat-data` volume.
- The agent passes the MCP server only the `HOMEBRIDGE_*` variables, not the Anthropic key.

| | |
|---|---|
| Start or update | `docker compose up -d --build` |
| Follow the decisions | `docker compose logs -f` |
| The decision log file | `docker compose cp agent:/app/data/decisions.log data/docker-decisions.log` |
| One dry-run tick | `docker compose run --rm agent node packages/agent/dist/index.js --once --dry-run` |
| Stop | `docker compose down` (keeps the volume; `down -v` deletes it) |

After editing `config/config.json`, run `docker compose restart`.

## Running on a Raspberry Pi

The agent can run in Docker on the Pi that runs Homebridge. Its Node 26 stays inside the image, apart from the Node that Homebridge brings. The image is built on the PC for `linux/arm64` and copied to the Pi, so the source and the build never go to the Pi. [compose.pi.yaml](compose.pi.yaml) is the Pi's `compose.yaml`. It differs from the PC's in three ways:

- it has no `build` section;
- it uses the Pi's own network (`network_mode: host`), so Homebridge is at `localhost`;
- it never pulls the image from a registry.

**Once, on the Pi:**

1. Check that the Pi runs a 64-bit OS: `uname -m` must print `aarch64`.
2. Install Docker Engine (not Docker Desktop): `curl -fsSL https://get.docker.com | sh`. Then add your user to the `docker` group with `sudo usermod -aG docker $USER`, and sign in again. Docker's service starts at boot, and `restart: unless-stopped` brings the agent back after a power cut.
3. Make sure you can reach the Pi with `ssh` from the PC. An SSH key saves typing the password at each step of the script.

**Deploying, from the PC** (Docker Desktop builds the arm64 image through emulation):

```powershell
.\scripts\deploy-pi.ps1 -PiHost pi@homebridge.local
```

[scripts/deploy-pi.ps1](scripts/deploy-pi.ps1) builds the image and copies it and `compose.yaml` to `~/thermostat-agent` on the Pi. It then loads the image and runs `docker compose up -d`, which replaces the running container if the image changed, and removes the previous image. The PC's own `thermostat-agent:latest` isn't touched. Run the script again after every change. With `-NoStart`, it only loads the image.

The first time, the script stops after loading the image, because the Pi doesn't have the settings yet. Copy them over:

```powershell
scp .env pi@homebridge.local:thermostat-agent/.env
scp config/config.json pi@homebridge.local:thermostat-agent/config/config.json
```

Then edit the Pi's `.env` and set `HOMEBRIDGE_URL=http://localhost:8581` (or Homebridge UI's port, if you changed it). `homebridge.local` doesn't resolve inside the container, because there's no mDNS there. Before going live, run one dry-run tick on the Pi (`cd thermostat-agent` first):

```sh
docker compose run --rm agent node packages/agent/dist/index.js --once --dry-run
```

Then set `"dryRun": false` in the Pi's `config/config.json` when you want the agent to set the thermostat, and start it with `docker compose up -d`. The commands in the table above work on the Pi too, in `~/thermostat-agent`, except "Start or update": `--build` doesn't apply there, so use the script instead. The state lives in the Pi's own `thermostat-data` volume, so the agent starts over there: the hold and the last decision don't carry over from the PC. Stop the PC's container (`docker compose down`) so that only one agent sets the thermostat.

## Configuration (`config/config.json`)

| Setting | Default | Meaning |
|---|---|---|
| `address` | required | `postalCode` and `country` (two-letter code). Other fields are ignored. Geocoded once with OpenStreetMap Nominatim (fallback: Open-Meteo's geocoder) and cached in `data/location.json`. The timezone comes from the coordinates. |
| `locationOverride` | none | `{ latitude, longitude, timezone }`, which skips geocoding. The coordinates are rounded to two decimals (about 1 km). |
| `baselineCelsius` or `baselineFahrenheit` | 20.5 °C | The comfortable setpoint on a calm, dry day. |
| `maxOffsetCelsius` or `maxOffsetFahrenheit` | 1.5 °C (3 °F) | The furthest the agent moves away from the baseline. |
| `minCelsius` / `maxCelsius` or `minFahrenheit` / `maxFahrenheit` | 18 / 22.5 °C | Hard limits. The MCP server also refuses anything outside 15–25 °C (59–77 °F). |
| `schedule` | 08:00–23:45 daily | `default`: a list of `{start, end}` windows. `overrides`: per weekday (`mon`…`sun`), e.g. `"sat": [{"start": "09:00", "end": "23:45"}]`; `[]` means not on that day. A window may run past midnight. |
| `intervalMinutes` | 20 | How often a tick runs. |
| `minChangeIntervalMinutes` | 40 | The shortest time between two changes. |
| `manualOverrideHoldMinutes` | 180 | How long a manual change is left alone. |
| `maxDecisionAgeMinutes` | 120 | Ask Claude again after this long, even if the weather hasn't changed. |
| `forecastHours` | 6 | Forecast hours included with each decision. The heating takes hours to warm the house, so Claude needs to see that far ahead. |
| `heatingSystem` | none | The kind of heating, in a few words, e.g. `"a gas furnace with forced air"` or `"hydronic forced air (hot water through a fan coil), and the house warms slowly"`. It goes into the prompt's sentence "The heating is …: after a cold night it takes about … to raise the room by 1 °C". The wording moves borderline answers (leaving out "and the house warms slowly" did, in the eval), so run the eval with your config after changing it (see "Evaluating the decisions"). |
| `heatingChangedOn` | none | The date (`"YYYY-MM-DD"`) the heating equipment last changed, e.g. a new water heater: warm-up runs before it are ignored. |
| `dryRun` | true | Only log what the agent would do. Set it to `false` to let it set the thermostat. |
| `model` / `effort` | `claude-opus-5-5` / `low` | The Claude model, and how much it thinks (`low` is plenty for this). |

### Temperature units

The agent uses the unit your thermostat is set to, °C or °F. It checks at every tick, so if you change the unit on the Nest, the agent follows.

| | Nest set to °C | Nest set to °F |
|---|---|---|
| The agent changes the setpoint in steps of | 0.5 °C | 1 °F |
| The log's text and Claude's explanations are in | °C | °F |

Internally, the agent always works in °C and converts where needed. The numbers in `data/decisions.log` are therefore in °C with either setting; only its text (such as the summary and Claude's reasoning) follows the thermostat.

You can write the temperatures in `config/config.json` in either unit, whatever the thermostat is set to. For °F, use `baselineFahrenheit`, `maxOffsetFahrenheit`, `minFahrenheit` and `maxFahrenheit` instead of the settings ending in `Celsius`, for example `"baselineFahrenheit": 69`. [config.example.fahrenheit.json](config/config.example.fahrenheit.json) shows them all.

## Logs

Each tick prints a few lines of plain text to stdout (what `docker compose logs -f` shows):

```text
Sun 22:09  would set 21 → 21.5 °C (dry run) (offset +1 °C)
  Inside:  21 °C, 52 % humidity, heating off, setpoint 21 °C, HEAT, occupied
  Outside: 3.5 °C (feels like -1.2), wind 28 km/h (gusts 45), 90 % cloud, 0.4 mm rain, night
  Claude: Strong wind and rain make the house lose heat faster, so a little more heat.
  Factors: wind +0.5, rain +0.5
```

It also appends one JSON line per tick to `data/decisions.log`, for going through afterwards. Its `summary` field is the first line above. The rest of the line records what it saw, Claude's offset and reasoning, everything Claude was sent (`situation`, when it was asked), the guard's verdict, and what was applied (`outcome`: `paused`, `kept`, `would-set`, `set`, `lowered`, `would-lower`, `eco-off`, `would-turn-eco-off` or `error`). Use the log to tune the rules in [packages/agent/src/prompt.ts](packages/agent/src/prompt.ts).

## How fast the heating warms the house

The prompt tells Claude how long the heating takes to raise the room by 1 °C, after a cold night and once the house is warm. The agent learns both from the decision log ([heating.ts](packages/agent/src/heating.ts)): every tick logs the indoor temperature and whether the heating is running, paused ticks included.

- **A warm-up run** is a stretch of ticks with the heating running. The Nest reports the indoor temperature in steps (0.5 °C or 1 °F), so a run is measured between the ticks where the reading goes up: between the first and the last, the room warmed by exactly that many steps. A run needs at least two steps up. Runs where the reading goes down, or with a gap in the ticks (a restart), don't count.
- **Two groups:** a run that starts after the heating has been off for 6 hours or more (usually the night setback, when the walls and furniture have cooled too), and the rest ("once the house is warm").
- **The average** weighs recent runs more (a half-life of 6 weeks) and ignores runs older than 6 months, so it follows the equipment as it ages. After a known change, set `heatingChangedOn` in the config to ignore the runs before it.
- **In the prompt:** a group needs two runs before its number replaces the fixed estimate (2 to 3 hours after a cold night, 1 hour once warm). The number is rounded to the half hour, so the prompt only changes when the measurement really moves.
- **At startup** the agent reads the whole log, so it starts with everything measured so far; after that, each tick is added as it is logged.

Sun through the windows warms the room too, so sunny runs make the heating look a little faster than it is. The runs record the outdoor temperature, but the average doesn't separate cold days from mild ones yet.

The numbers travel to the decider in the situation (`heatingResponse`), which puts them into the prompt's sentence rather than the message. As data in the message, they shifted borderline answers in the eval. Captured eval cases keep them, so a case replays with the numbers it was decided with.

## Evaluating the decisions

`npm run eval` asks Claude about a fixed set of situations, several times each, and reports how its answers compare with what they should be and how much they vary between runs. Use it before and after changing [prompt.ts](packages/agent/src/prompt.ts), the model or the effort, instead of judging the change from a few days of live ticks.

- **Cases** are the files in [packages/agent/eval/cases](packages/agent/eval/cases): a `situation`, which is what the model is sent (the thermostat, the weather, the forecast, and optionally its previous answer), and optionally `expect`, a range for the offset (`{ "min": 0.5, "max": 1 }`; either end may be left out). A case without `expect` only shows whether the answers agree with each other. The cases hold no location: the eval adds the one from its config.
- **Checks**, in [packages/agent/eval/checks.json](packages/agent/eval/checks.json), compare two cases' median answers: `notLower` (b's offset is at least a's, e.g. more wind never lowers it) or `same` (e.g. a few tenths of a degree don't change it).
- The starter cases are made up, from the rules the prompt states. Their ranges test whether Claude follows the prompt, not whether the offsets feel right in the house. Nobody knows the right offsets yet, so add real cases as they turn up.

| | |
|---|---|
| Every case, 5 times | `npm run eval` |
| Every case, 10 times | `npm run eval 10` |
| Only some cases, 3 times | `npm run eval borderline 3` (cases whose name contains "borderline") |
| List the ticks that asked Claude | `npm run eval:capture` |
| Save one of them as a case | `npm run eval:capture 2026-01-14T06:05 windy-evening` (the start of the tick's `at`, then a name) |
| Read another log | add its path, e.g. `npm run eval:capture data/pi-decisions.log` |

Each case is reported as `ok` (the same answer every time, in range), `VARIES` (the answers differ) or `FAIL` (an answer out of range, or an error), with Claude's reasoning for each different answer. The command exits with 1 if a case or a check fails.

- **Its own config.** The expected ranges assume a baseline of 20.5 °C, so the eval uses [packages/agent/eval/config.json](packages/agent/eval/config.json) rather than yours. To try your own settings (heating system, model, effort), set the environment variable `SMART_THERMOSTAT_CONFIG` to the full path of your `config/config.json`; with another baseline, some cases can then fail although nothing is wrong.
- **Same request as production.** The prompt is built by the agent's own code, and the tool definitions are the MCP server's. The tools answer from the case, though, so nothing reads Homebridge or today's weather, and a case gives the same input every time.
- **Reports** go to `data/eval/`, one JSON file per run. Each run is compared with the previous report: the output lists the cases whose answers changed, and whether the prompt, model or effort changed in between.
- **Cost.** Each run of a case is one Claude call (more if Claude calls a tool), so all the cases × 5 runs (38 cases so far) is about as many calls as the agent makes in a few days. Each run ends with the calls and tokens it used and about what they cost, and its report has them too (`usage`; the prices are in [lib.ts](packages/agent/eval/lib.ts)). While changing the prompt, run only the cases it affects, and all of them once at the end.
- **Real cases.** Each tick that asks Claude records in `data/decisions.log` what it sent (`situation`), and `npm run eval:capture` turns it into a case without the location. The case still says when somebody was home and has the exact weather, which could give away where: before publishing one, change its dates and round its numbers. Ticks logged before that, and ticks that reused a decision, have none. Add `expect` once you know what the answer should have been, for example after someone changed the setpoint by hand. To get the Pi's log: `ssh pi@homebridge.local "docker exec thermostat-agent cat /app/data/decisions.log" > data/pi-decisions.log`.

## Cost

Claude is only asked when the weather has changed noticeably or the last answer is over 2 h old, so usually a few times an hour at most, and only within the schedule. On Opus 5.5 at `low` effort that should be well under a dollar a day. Setting `"model": "claude-haiku-5-5"` costs less.

The system prompt and the tool definitions are the same on every call, so [decider.ts](packages/agent/src/decider.ts) has the API cache them for an hour. Reading them from the cache costs a small fraction of the input price, writing them twice the price, and each read renews the hour. That suits calls 20 to 40 minutes apart. The default 5-minute cache would cost more than none, because it would nearly always have expired.

## Layout

[docs/architecture.md](docs/architecture.md) shows how the parts fit together, as C4 diagrams.

- [packages/mcp-server](packages/mcp-server): the MCP server (stdio). Tools: `get_thermostat_status` (with occupancy), `set_heat_setpoint`, `exit_eco_mode`, `resolve_location`, `get_current_weather`, `get_weather_forecast`. The agent starts it as a child process. It can also be used from any MCP client, e.g. `npx @modelcontextprotocol/inspector node packages/mcp-server/dist/index.js`.
- [packages/agent](packages/agent): the LangGraph workflow ([graph.ts](packages/agent/src/graph.ts)), the rules ([policy.ts](packages/agent/src/policy.ts), [schedule.ts](packages/agent/src/schedule.ts)), how fast the heating warms the house ([heating.ts](packages/agent/src/heating.ts)), and the Claude agent ([decider.ts](packages/agent/src/decider.ts)).
- [packages/agent/eval](packages/agent/eval): the eval harness ([run.ts](packages/agent/eval/run.ts), [capture.ts](packages/agent/eval/capture.ts)), its cases and checks.
- [scripts/deploy-pi.ps1](scripts/deploy-pi.ps1): builds the image for the Raspberry Pi and deploys it there, with [compose.pi.yaml](compose.pi.yaml).

## Development

- `npm test`: unit tests, plus the graph with a fake thermostat and a fake model, plus the exact request sent to Claude. `readme-diagram.test.ts` fails when the diagram in "How a tick works" no longer matches the graph: after changing nodes or edges in [graph.ts](packages/agent/src/graph.ts), regenerate it with `drawMermaid()` and re-add the edge labels.
- `npm run typecheck` (the eval's code too), `npm run build`.
- `npm run format` formats the code with Prettier; `npm run format:check` only checks it.
- GitHub Actions runs the format check, the build, the type check and the tests on every pull request.
- `npm run eval`: the decisions against the real model (see "Evaluating the decisions"). Not part of `npm test`: it costs API calls.

Notes:
- Claude Opus 5.5 rejects forced tool use. LangChain's default structured output for it forces a tool call, so [decider.ts](packages/agent/src/decider.ts) uses `providerStrategy` (Claude's native structured outputs) instead. `decider.test.ts` checks the request.
- The decider also turns on the API's server-side refusal fallback (`fallbacks: "default"`) for the models that support it.

## Credits and license

- Weather data by [Open-Meteo.com](https://open-meteo.com/) (CC BY 4.0). Its free API is for [non-commercial use](https://open-meteo.com/en/terms), which includes home automation at home.
- Geocoding by [Nominatim](https://nominatim.org/), with data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL).
- This is an independent project, not affiliated with Google Nest, Homebridge or Anthropic.

The code is under the [MIT license](LICENSE).
