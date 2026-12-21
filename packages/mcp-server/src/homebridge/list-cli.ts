/**
 * Setup check: `npm run accessories`. Signs in to the Homebridge UI, lists the thermostats and
 * switches, and shows what the agent would read.
 */
import { loadEnv } from "../paths.js";
import { HomebridgeClient, readHomebridgeSettings, toStatus, findEcoSwitch } from "./client.js";

async function main(): Promise<void> {
  loadEnv();
  const settings = readHomebridgeSettings();
  const client = new HomebridgeClient(settings);
  const services = await client.accessories();
  const relevant = services.filter((s) => s.type === "Thermostat" || s.type === "Switch");
  console.log(`Homebridge at ${settings.url}: ${services.length} services, of them:`);
  for (const s of relevant) console.log(`  ${s.type.padEnd(10)} "${s.serviceName}"  (aid ${s.aid}, ${s.uniqueId})`);
  const { thermostat, eco } = await client.thermostat();
  console.log(`\nThermostat: "${thermostat.serviceName}"`);
  console.log(`Eco switch: ${eco ? `"${eco.serviceName}"` : "not found (set HOMEBRIDGE_ECO_SWITCH_NAME)"}`);
  console.log("\nThe agent would read:");
  console.log(JSON.stringify(toStatus(thermostat, findEcoSwitch(services, thermostat, settings)), null, 2));
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
