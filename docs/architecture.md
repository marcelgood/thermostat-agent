# Architecture

The agent's structure as [C4](https://c4model.com) diagrams, from the outside in: who and what it deals with (context), what runs and what is stored (containers), what is inside each of the two processes (components), and where it all runs (deployment). What happens during a tick, step by step, is in the README under [How a tick works](../README.md#how-a-tick-works).

Colors: dark blue is a person, blue is this project (lighter for the parts inside it), gray is somebody else's system. Cylinders are files. An arrow points from the one that starts the interaction to the one it uses.

## 1. System context

```mermaid
%%{init: {'flowchart': {'wrappingWidth': 400}}}%%
flowchart TB
	household["<b>Household</b><br/>[Person]<br/>Lives in the home; may change<br/>the setpoint by hand"]:::person
	operator["<b>Operator</b><br/>[Person]<br/>Configures and deploys the agent,<br/>reads its decisions"]:::person
	agent["<b>Smart Thermostat agent</b><br/>[Software system]<br/>Adjusts the heat setpoint to the weather,<br/>every 20 minutes"]:::system
	homebridge["<b>Homebridge</b><br/>[External system]<br/>Exposes the Nest (homebridge-nest)<br/>and the Home Occupied switch"]:::external
	nest["<b>Nest thermostat</b><br/>[External system]<br/>Controls the heating"]:::external
	claude["<b>Claude API</b><br/>[External system]<br/>Anthropic; proposes the offset"]:::external
	meteo["<b>Open-Meteo</b><br/>[External system]<br/>Weather, forecast, timezone,<br/>fallback geocoder"]:::external
	nominatim["<b>Nominatim</b><br/>[External system]<br/>OpenStreetMap's geocoder"]:::external

	operator -->|"Configures, reads the log"| agent
	household -->|"Changes the setpoint"| nest
	agent -->|"Reads the thermostat<br/>and occupancy, sets the<br/>setpoint, turns Eco off"| homebridge
	homebridge -->|"Reads and controls"| nest
	agent -->|"Asks for an offset"| claude
	agent -->|"Gets the weather"| meteo
	agent -->|"Looks up the<br/>postal code, once"| nominatim
	classDef person fill:#08427b,stroke:#052e56,color:#fff;
	classDef system fill:#1168bd,stroke:#0b4884,color:#fff;
	classDef container fill:#2f7fc1,stroke:#1f5f96,color:#fff;
	classDef component fill:#cfe3f7,stroke:#5d82a8,color:#000;
	classDef external fill:#6b6b6b,stroke:#4a4a4a,color:#fff;
```

What each outside service is sent is listed in the README under [What leaves your home](../README.md#what-leaves-your-home).

## 2. Containers

In C4, a container is something that runs or stores data, not a Docker container. Both processes here run in the same Docker container.

```mermaid
%%{init: {'flowchart': {'wrappingWidth': 400}}}%%
flowchart TB
	operator["<b>Operator</b><br/>[Person]"]:::person

	subgraph system["Smart Thermostat agent"]
		config[("<b>Settings</b><br/>[config/config.json]<br/>Postal code, baseline, limits,<br/>schedule, dry run, model")]:::container
		agent["<b>Agent</b><br/>[Node.js, LangGraph, LangChain]<br/>Runs the ticks, asks Claude,<br/>applies the safety limits"]:::container
		log[("<b>Decision log</b><br/>[data/decisions.log, JSON lines]<br/>One line per tick")]:::container
		state[("<b>State</b><br/>[data/agent.sqlite]<br/>Last setpoint, hold, occupancy,<br/>last decision")]:::container
		mcp["<b>MCP server</b><br/>[Node.js, MCP SDK]<br/>Tools for the thermostat,<br/>the weather and the location"]:::container
		cache[("<b>Location cache</b><br/>[data/location.json]")]:::container
	end

	claude["<b>Claude API</b><br/>[External system]"]:::external
	homebridge["<b>Homebridge</b><br/>[External system]"]:::external
	meteo["<b>Open-Meteo</b><br/>[External system]"]:::external
	nominatim["<b>Nominatim</b><br/>[External system]"]:::external

	operator -->|"Edits"| config
	operator -->|"Reads"| log
	agent -->|"Reads at startup"| config
	agent -->|"Appends each tick;<br/>reads at startup"| log
	agent -->|"Loads and saves<br/>[LangGraph checkpointer]"| state
	agent --->|"Starts it, calls its tools<br/>[MCP over stdio]"| mcp
	agent ----->|"Asks for an offset<br/>[HTTPS]"| claude
	mcp -->|"Reads and writes"| cache
	mcp --->|"Reads and sets accessories<br/>[REST over HTTP]"| homebridge
	mcp --->|"Gets weather, timezone<br/>[HTTPS]"| meteo
	mcp --->|"Geocodes<br/>[HTTPS]"| nominatim
	style system fill:none,stroke:#888,stroke-dasharray:5 5;
	classDef person fill:#08427b,stroke:#052e56,color:#fff;
	classDef system fill:#1168bd,stroke:#0b4884,color:#fff;
	classDef container fill:#2f7fc1,stroke:#1f5f96,color:#fff;
	classDef component fill:#cfe3f7,stroke:#5d82a8,color:#000;
	classDef external fill:#6b6b6b,stroke:#4a4a4a,color:#fff;
```

- **The secrets are split.** The agent passes the MCP server only the `HOMEBRIDGE_*` variables from `.env`, never the Anthropic key.
- **The limits are checked twice.** The agent keeps the setpoint within its configured range (18–22.5 °C by default), and the MCP server refuses anything outside 15–25 °C, whoever calls it.

## 3. Components of the agent

The modules in [packages/agent/src](../packages/agent/src). Left out: `units.ts` (°C and °F) and `paths.ts` (file locations), which most of the others use.

```mermaid
%%{init: {'flowchart': {'wrappingWidth': 400}}}%%
flowchart TB
	subgraph agent["Agent"]
		index["<b>Entry point</b><br/>[index.ts, node-cron]<br/>Starts everything, runs a tick<br/>every 20 minutes"]:::component
		config["<b>Configuration</b><br/>[config.ts, Zod]<br/>Checks the settings"]:::component
		logger["<b>Logging</b><br/>[log.ts]<br/>Describes each tick"]:::component
		graph_["<b>Tick workflow</b><br/>[graph.ts, LangGraph]<br/>The steps of a tick and<br/>the state between ticks"]:::component
		heating["<b>Heating history</b><br/>[heating.ts]<br/>Learns how fast the<br/>heating warms the house"]:::component
		policy["<b>Rules</b><br/>[policy.ts, schedule.ts]<br/>When to pause, when to reuse<br/>a decision, the limits"]:::component
		decider["<b>Decider</b><br/>[decider.ts, LangChain]<br/>Asks Claude for an offset"]:::component
		prompt["<b>System prompt</b><br/>[prompt.ts]<br/>How to weigh the weather"]:::component
		tools["<b>Tool port</b><br/>[tools.ts, MCP adapter]<br/>Calls the MCP tools; gives the<br/>model only the read-only ones"]:::component
	end

	settings[("<b>Settings</b><br/>[config/config.json]")]:::container
	log[("<b>Decision log</b><br/>[data/decisions.log]")]:::container
	state[("<b>State</b><br/>[data/agent.sqlite]")]:::container
	mcp["<b>MCP server</b><br/>[Node.js]"]:::container
	claude["<b>Claude API</b><br/>[External system]"]:::external

	index -->|"Loads"| config
	index -->|"Runs each tick"| graph_
	index -->|"Logs each tick"| logger
	index -->|"Adds each tick"| heating
	index -->|"Connects, finds<br/>the location"| tools
	config ----->|"Reads"| settings
	logger ---->|"Appends"| log
	heating ---->|"Reads at startup"| log
	graph_ ----->|"Loads and saves"| state
	graph_ -->|"Applies"| policy
	graph_ -->|"Asks for an offset"| decider
	graph_ -->|"Gets hours per °C"| heating
	graph_ -->|"Reads and sets<br/>the thermostat,<br/>reads the weather"| tools
	decider -->|"Builds"| prompt
	decider -->|"Gets the<br/>read-only tools"| tools
	decider ---->|"HTTPS"| claude
	prompt -->|"Quotes the thresholds"| policy
	tools --->|"MCP over stdio"| mcp
	style agent fill:none,stroke:#888,stroke-dasharray:5 5;
	classDef person fill:#08427b,stroke:#052e56,color:#fff;
	classDef system fill:#1168bd,stroke:#0b4884,color:#fff;
	classDef container fill:#2f7fc1,stroke:#1f5f96,color:#fff;
	classDef component fill:#cfe3f7,stroke:#5d82a8,color:#000;
	classDef external fill:#6b6b6b,stroke:#4a4a4a,color:#fff;
```

Claude only proposes an offset. The rules decide what is set, and only the workflow calls the two tools that change anything (`set_heat_setpoint` and `exit_eco_mode`).

The [eval harness](../packages/agent/eval) isn't part of the running agent. It uses the same decider, prompt and tool definitions, with recorded situations instead of live readings.

## 4. Components of the MCP server

The modules in [packages/mcp-server/src](../packages/mcp-server/src).

```mermaid
%%{init: {'flowchart': {'wrappingWidth': 400}}}%%
flowchart TB
	agent["<b>Agent</b><br/>[Node.js]"]:::container

	subgraph mcp["MCP server"]
		index["<b>Tools</b><br/>[index.ts, MCP SDK]<br/>Defines the six tools; refuses<br/>unsafe changes"]:::component
		client["<b>Homebridge client</b><br/>[homebridge/client.ts]<br/>Signs in; finds the thermostat,<br/>Eco and occupancy switches"]:::component
		location["<b>Location</b><br/>[weather/location.ts]<br/>Postal code to rounded<br/>coordinates and timezone"]:::component
		weather["<b>Weather</b><br/>[weather/openMeteo.ts]<br/>Current weather, forecast,<br/>timezone; retries"]:::component
	end

	homebridge["<b>Homebridge</b><br/>[External system]"]:::external
	cache[("<b>Location cache</b><br/>[data/location.json]")]:::container
	nominatim["<b>Nominatim</b><br/>[External system]"]:::external
	meteo["<b>Open-Meteo</b><br/>[External system]"]:::external

	agent -->|"Calls tools<br/>[MCP over stdio]"| index
	index -->|"get_thermostat_status<br/>set_heat_setpoint<br/>exit_eco_mode"| client
	index -->|"resolve_location"| location
	index -->|"get_current_weather<br/>get_weather_forecast"| weather
	client ---->|"REST over HTTP"| homebridge
	location ---->|"Reads and writes"| cache
	location ---->|"Geocodes"| nominatim
	location -->|"Geocodes if<br/>Nominatim can't"| meteo
	location -->|"Gets the timezone"| weather
	weather -->|"HTTPS"| meteo
	style mcp fill:none,stroke:#888,stroke-dasharray:5 5;
	classDef person fill:#08427b,stroke:#052e56,color:#fff;
	classDef system fill:#1168bd,stroke:#0b4884,color:#fff;
	classDef container fill:#2f7fc1,stroke:#1f5f96,color:#fff;
	classDef component fill:#cfe3f7,stroke:#5d82a8,color:#000;
	classDef external fill:#6b6b6b,stroke:#4a4a4a,color:#fff;
```

`npm run accessories` ([list-cli.ts](../packages/mcp-server/src/homebridge/list-cli.ts)) is a separate command that uses the same Homebridge client to show what the agent will read.

## 5. Deployment on a Raspberry Pi

The agent on the Pi that runs Homebridge, as in the README under [Running on a Raspberry Pi](../README.md#running-on-a-raspberry-pi).

```mermaid
%%{init: {'flowchart': {'wrappingWidth': 400}}}%%
flowchart TB
	subgraph pc["PC [Windows, Docker Desktop]"]
		deploy["<b>deploy-pi.ps1</b><br/>[PowerShell]<br/>Builds the linux/arm64 image"]:::component
	end

	subgraph pi["Raspberry Pi [64-bit Linux, Docker Engine]"]
		subgraph docker["Docker container thermostat-agent [Node 26, host network]"]
			agent["<b>Agent</b><br/>[Node.js process]"]:::container
			mcp["<b>MCP server</b><br/>[Node.js child process]"]:::container
		end
		files["<b>~/thermostat-agent</b><br/>[Folder]<br/>compose.yaml, .env,<br/>config/config.json"]:::component
		volume[("<b>thermostat-data</b><br/>[Docker volume, /app/data]<br/>State, decision log,<br/>location cache")]:::container
		homebridge["<b>Homebridge</b><br/>[localhost:8581]"]:::external
	end

	nest["<b>Nest thermostat</b><br/>[External system]"]:::external
	claude["<b>Claude API</b><br/>[Internet]"]:::external
	weather["<b>Open-Meteo, Nominatim</b><br/>[Internet]"]:::external

	deploy -->|"Copies and loads<br/>the image, starts the<br/>container [SSH]"| docker
	deploy -->|"Copies compose.yaml [SSH]"| files
	agent -->|"stdio"| mcp
	agent -->|"Settings (read-only),<br/>secrets"| files
	agent -->|"Reads and writes"| volume
	mcp -->|"Location cache"| volume
	mcp -->|"HTTP"| homebridge
	homebridge -->|"homebridge-nest"| nest
	agent ----->|"HTTPS"| claude
	mcp ---->|"HTTPS"| weather
	style pc fill:none,stroke:#888,stroke-dasharray:5 5;
	style pi fill:none,stroke:#888,stroke-dasharray:5 5;
	style docker fill:none,stroke:#888,stroke-dasharray:5 5;
	classDef person fill:#08427b,stroke:#052e56,color:#fff;
	classDef system fill:#1168bd,stroke:#0b4884,color:#fff;
	classDef container fill:#2f7fc1,stroke:#1f5f96,color:#fff;
	classDef component fill:#cfe3f7,stroke:#5d82a8,color:#000;
	classDef external fill:#6b6b6b,stroke:#4a4a4a,color:#fff;
```

Only one agent may run against a thermostat at a time. On a PC, [compose.yaml](../compose.yaml) runs the same container, but reaches Homebridge over the network and builds the image itself.
