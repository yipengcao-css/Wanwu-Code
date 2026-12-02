#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const clustersPath = join(here, "clusters.json");
const clusters = JSON.parse(readFileSync(clustersPath, "utf8"));
console.log("clusters.json entries:", clusters.length);
if (process.argv.includes("--list")) {
  for (const c of clusters.slice(0, 5)) console.log(c.KUSTO_CLUSTER_URL);
}
