/**
 * Setup check: `npm run accessories`. Signs in to the Homebridge UI, lists the thermostats,
 * switches and occupancy sensors, and shows what the agent would read.
 */
import { loadEnv } from "../paths.js";
import {
  HomebridgeClient,
  occupancySwitchName,
  readHomebridgeSettings,
  toStatus,
} from "./client.js";

async function main(): Promise<void> {
  loadEnv();
  const settings = readHomebridgeSettings();
  const client = new HomebridgeClient(settings);
  const services = await client.accessories();
  const relevant = services.filter((s) =>
    ["Thermostat", "Switch", "OccupancySensor"].includes(s.type),
  );
  console.log(`Homebridge at ${settings.url}: ${services.length} services, of them:`);
  for (const s of relevant)
    console.log(`  ${s.type.padEnd(15)} "${s.serviceName}"  (aid ${s.aid}, ${s.uniqueId})`);
  const home = await client.home();
  console.log(`\nThermostat:       "${home.thermostat.serviceName}"`);
  console.log(
    `Eco switch:       ${home.eco ? `"${home.eco.serviceName}"` : "not found (set HOMEBRIDGE_ECO_SWITCH_NAME)"}`,
  );
  const occupancy = home.occupancy
    ? `"${home.occupancy.serviceName}"`
    : `no Switch named "${occupancySwitchName(settings)}" (set HOMEBRIDGE_OCCUPANCY_SWITCH_NAME)`;
  console.log(`Occupancy switch: ${occupancy}`);
  console.log("\nThe agent would read:");
  console.log(JSON.stringify(toStatus(home), null, 2));
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
