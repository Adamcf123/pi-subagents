#!/usr/bin/env node
/**
 * pi-agent-cli — Thin wrapper over cli.ts with fixed model and minimal surface.
 *
 * Exposes only -t (agent type). Model is hardcoded to zai/glm-5.1.
 * All other args are passed through to cli.ts as-is.
 */

import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(__dirname, "cli.ts");
const tsxBinName = process.platform === "win32" ? "tsx.cmd" : "tsx";
const tsxBin = resolve(__dirname, "..", "node_modules", ".bin", tsxBinName);

// Rebuild argv: inject --model zai/glm-5.1, forward everything else
const argv = process.argv.slice(2);

// Check for help
if (argv.includes("-h") || argv.includes("--help")) {
  console.log(`
pi-agent-cli — Run a pi subagent from the command line.

Usage:
  pi-agent-cli [options] "your prompt here"
  echo "your prompt" | pi-agent-cli [options]

Options:
  -t, --type <type>  Agent type: general-purpose, Explore, Plan, or .pi/agents/<name>.md (default: general-purpose)
      --no-tool      Run without any tools
  -h, --help         Show this help

Model: zai/glm-5.1
`);
  process.exit(0);
}

// Model is fixed: reject any user-supplied -m/--model
if (argv.some((arg) => arg === "-m" || arg === "--model")) {
  console.error("Error: -m/--model is not allowed; pi-agent-cli always uses zai/glm-5.1");
  process.exit(1);
}

// Inject fixed model
argv.push("--model", "zai/glm-5.1");

try {
  const result = execFileSync(tsxBin, [cliPath, ...argv], {
    stdio: "inherit",
    encoding: "utf-8",
  });
} catch (err: any) {
  process.exitCode = err.status ?? 1;
}
