#!/usr/bin/env node
/**
 * pi-agent-cli — Run a pi subagent from the command line.
 *
 * Usage:
 *   pi-agent-cli "your prompt here"
 *   pi-agent-cli -t Explore "your prompt here"
 *   echo "your prompt" | pi-agent-cli
 *
 * Model is fixed to zai/glm-5.1. Only -t is configurable.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { buildAgentPrompt } from "./prompts.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import type { SubagentType } from "./types.js";

// ---- Constants ----

const FIXED_MODEL = "zai/glm-5.1";

// ---- Argument parsing ----

interface CliArgs {
  prompt: string;
  type: SubagentType;
}

function parseArgs(argv: string[]): CliArgs {
  let type: SubagentType = "general-purpose";
  const positional: string[] = [];

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--type":
      case "-t":
        type = argv[++i] as SubagentType;
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
      default:
        positional.push(arg);
    }
  }

  let prompt = positional.join(" ").trim();
  if (!prompt && !process.stdin.isTTY) {
    prompt = readFileSync("/dev/stdin", "utf-8").trim();
  }

  if (!prompt) {
    console.error("Error: No prompt provided. Pass a positional argument or pipe to stdin.");
    printHelp();
    process.exit(1);
  }

  return { prompt, type };
}

function printHelp() {
  const types = [...DEFAULT_AGENTS.keys()].join(", ");
  console.log(`
pi-agent-cli — Run a pi subagent from the command line.

Usage:
  pi-agent-cli [options] "your prompt here"
  echo "your prompt" | pi-agent-cli [options]

Options:
  -t, --type <type>  Agent type: ${types} (default: general-purpose)
  -h, --help         Show this help

Model: ${FIXED_MODEL}
`);
}

// ---- Standalone env detection ----

interface EnvInfo {
  isGitRepo: boolean;
  branch: string;
  platform: string;
}

async function detectEnvCli(cwd: string): Promise<EnvInfo> {
  let isGitRepo = false;
  let branch = "";

  try {
    const { execSync } = await import("node:child_process");
    const result = execSync("git rev-parse --is-inside-work-tree", {
      encoding: "utf-8", cwd, timeout: 5000,
    }).trim();
    isGitRepo = result === "true";
  } catch { /* not a git repo */ }

  if (isGitRepo) {
    try {
      const { execSync } = await import("node:child_process");
      branch = execSync("git branch --show-current", {
        encoding: "utf-8", cwd, timeout: 5000,
      }).trim() || "unknown";
    } catch { branch = "unknown"; }
  }

  return { isGitRepo, branch, platform: process.platform };
}

// ---- Main ----

async function main() {
  const args = parseArgs(process.argv);
  const cwd = resolve(process.cwd());

  const agentConfig = DEFAULT_AGENTS.get(args.type);
  if (!agentConfig) {
    console.error(`Error: Unknown agent type "${args.type}". Available: ${[...DEFAULT_AGENTS.keys()].join(", ")}`);
    process.exit(1);
  }

  const authStorage = AuthStorage.create();
  const modelRegistry = ModelRegistry.create(authStorage);

  const slashIdx = FIXED_MODEL.indexOf("/");
  const provider = FIXED_MODEL.slice(0, slashIdx);
  const modelId = FIXED_MODEL.slice(slashIdx + 1);
  const model = modelRegistry.find(provider, modelId);
  if (!model) {
    console.error(`Error: Model not found: "${FIXED_MODEL}"`);
    process.exit(1);
  }

  const tools = agentConfig.builtinToolNames
    ? [...agentConfig.builtinToolNames]
    : ["read", "bash", "edit", "write", "grep", "find", "ls"];

  const env = await detectEnvCli(cwd);
  const systemPrompt = buildAgentPrompt(
    { ...agentConfig, name: agentConfig.name },
    cwd,
    env,
  );

  const agentDir = getAgentDir();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model,
    authStorage,
    tools,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
    modelRegistry,
    resourceLoader: loader,
  });

  let currentAssistantText = "";
  const assistantTurnTexts: string[] = [];

  const flushAssistantTurn = () => {
    if (currentAssistantText.trim()) {
      assistantTurnTexts.push(currentAssistantText);
    }
    currentAssistantText = "";
  };

  session.subscribe((event: any) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      currentAssistantText += event.assistantMessageEvent.delta;
    }
    if (event.type === "turn_end") {
      flushAssistantTurn();
    }
  });

  try {
    await session.prompt(args.prompt);
  } catch (err) {
    console.error("Error:", err);
    process.exit(1);
  } finally {
    session.dispose();
  }

  flushAssistantTurn();
  let finalMessage: string | undefined;
  for (let i = assistantTurnTexts.length - 1; i >= 0; i--) {
    if (assistantTurnTexts[i].trim()) {
      finalMessage = assistantTurnTexts[i];
      break;
    }
  }
  if (finalMessage) {
    process.stdout.write(finalMessage.endsWith("\n") ? finalMessage : `${finalMessage}\n`);
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
