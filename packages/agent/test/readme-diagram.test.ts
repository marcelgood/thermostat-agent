/**
 * Keeps the Mermaid diagram in README.md ("How a tick works") in step with the real graph.
 * The README's copy is LangGraph's drawMermaid() output with edge labels and a node caption
 * added by hand, so this compares the nodes and edges (solid or dotted), not the text.
 * If it fails, regenerate with `(await graph.getGraphAsync()).drawMermaid()` and re-add the labels.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { buildGraph } from "../src/graph.js";

/** The node ids and edges of a Mermaid flowchart, as sorted strings like "a --> b" or "a -.-> b". */
function shape(mermaid: string) {
  const nodes = new Set<string>();
  const edges = new Set<string>();
  for (const raw of mermaid.split("\n")) {
    const line = raw.trim().replace(/;$/, "");
    // Solid "a --> b", dotted "a -.-> b", dotted with a label "a -. text .-> b".
    const edge = line.match(/^(\w+)\s+(-->|-\.->|-\.\s.*?\s\.->)\s+(\w+)$/);
    if (edge) {
      edges.add(`${edge[1]} ${edge[2] === "-->" ? "-->" : "-.->"} ${edge[3]}`);
      continue;
    }
    const node = line.match(/^(\w+)[([]/);
    if (node) nodes.add(node[1]);
  }
  return { nodes: [...nodes].sort(), edges: [...edges].sort() };
}

describe("README diagram", () => {
  it("has the same nodes and edges as the graph", async () => {
    const config = ConfigSchema.parse({ address: { postalCode: "97204", country: "US" } });
    const location = { latitude: 0, longitude: 0, timezone: "UTC", displayName: "x" };
    const graph = buildGraph({
      config,
      location,
      tools: { call: async () => ({}) as never },
      decide: async () => ({}) as never,
    });
    const actual = (await graph.getGraphAsync()).drawMermaid();

    const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
    const block = readme.match(/```mermaid\n([\s\S]*?)```/);
    expect(block, "README.md has no ```mermaid block").not.toBeNull();

    expect(shape(block![1])).toEqual(shape(actual));
  });
});
