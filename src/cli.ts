#!/usr/bin/env node
/**
 * pi-agent-cli — Run a pi subagent from the command line.
 *
 * Usage:
 *   npx tsx src/cli.ts "List all TypeScript files in src/"
 *   npx tsx src/cli.ts --type Explore "Find where the agent runner is defined"
 *   npx tsx src/cli.ts --model haiku --max-turns 10 "Summarize this project"
 *   echo "What does this project do?" | npx tsx src/cli.ts
 *
 * This wraps pi's createAgentSession API into a standalone CLI tool.
 * It does NOT depend on pi's extension/tool runtime — it uses the SDK directly.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getModels, getProviders, type KnownProvider } from "@earendil-works/pi-ai";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { buildAgentPrompt, type PromptExtras } from "./prompts.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { loadCustomAgents } from "./custom-agents.js";
import { preloadSkills } from "./skill-loader.js";
import type { AgentConfig, SubagentType, ThinkingLevel } from "./types.js";

// ---- Argument parsing ----

interface CliArgs {
  prompt: string;
  type: SubagentType;
  model?: string;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  cwd?: string;
  readOnly: boolean;
  noTool: boolean;
  noExtensions: boolean;
  systemPrompt?: string;
  verbose: boolean;
  stream: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: Partial<CliArgs> = {
    type: "general-purpose",
    readOnly: false,
    noTool: false,
    noExtensions: false,
    verbose: false,
    stream: false,
  };

  const positional: string[] = [];

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--type":
      case "-t":
        args.type = argv[++i] as SubagentType;
        break;
      case "--model":
      case "-m":
        args.model = argv[++i];
        break;
      case "--thinking":
        args.thinking = argv[++i] as ThinkingLevel;
        break;
      case "--max-turns": {
        const raw = argv[++i];
        if (raw === undefined || !/^\d+$/.test(raw)) {
          console.error(`Error: --max-turns requires a positive integer, got "${raw ?? ""}"`);
          process.exit(1);
        }
        args.maxTurns = Number.parseInt(raw, 10);
        break;
      }
      case "--cwd":
        args.cwd = argv[++i];
        break;
      case "--read-only":
      case "-r":
        args.readOnly = true;
        break;
      case "--no-tool":
        args.noTool = true;
        break;
      case "--no-extensions":
        args.noExtensions = true;
        break;
      case "--system-prompt":
        args.systemPrompt = argv[++i];
        break;
      case "--verbose":
      case "-v":
        args.verbose = true;
        break;
      case "--stream":
        args.stream = true;
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
      default:
        positional.push(arg);
    }
  }

  // Prompt: positional arg or stdin
  let prompt = positional.join(" ").trim();
  if (!prompt) {
    if (!process.stdin.isTTY) {
      prompt = readFileSync("/dev/stdin", "utf-8").trim();
    }
  }

  if (!prompt) {
    console.error("Error: No prompt provided. Pass a positional argument or pipe to stdin.");
    printHelp();
    process.exit(1);
  }

  return { ...args, prompt } as CliArgs;
}

function printHelp() {
  console.log(`
pi-agent-cli — Run a pi subagent from the command line.

Usage:
  pi-agent-cli [options] "your prompt here"
  echo "your prompt" | pi-agent-cli [options]

Options:
  -t, --type <type>       Agent type: general-purpose, Explore, Plan, or .pi/agents/<name>.md (default: general-purpose)
  -m, --model <model>     Model: sonnet, haiku, or provider/model-id (default: agent config)
      --thinking <level>  Thinking level: off, minimal, low, medium, high, xhigh
      --max-turns <n>     Maximum agentic turns (default: unlimited)
      --cwd <path>        Working directory (default: process.cwd())
  -r, --read-only         No edit/write tools (bash is still enabled and can modify files)
      --no-tool           Run without any tools
      --no-extensions     Don't load pi extensions
      --system-prompt <s> Override system prompt
      --stream            Stream all assistant text instead of printing only the final reply
  -v, --verbose           Show tool usage and turn info
  -h, --help              Show this help
`);
}

// ---- Model resolution ----

function resolveModelArg(
  modelArg: string | undefined,
  modelRegistry: ModelRegistry,
  options: { required: boolean; label: string; requireConfiguredAuth?: boolean } = {
    required: true,
    label: "Model",
  },
) {
  if (!modelArg) return undefined;

  // Fuzzy match: common aliases
  const aliases: Record<string, string> = {
    haiku: "anthropic/claude-haiku-4-5-20251001",
    sonnet: "anthropic/claude-sonnet-4-6",
    opus: "anthropic/claude-opus-4-8",
  };
  const resolved = aliases[modelArg] ?? modelArg;
  let model;

  const slashIdx = resolved.indexOf("/");
  if (slashIdx !== -1) {
    const provider = resolved.slice(0, slashIdx);
    const modelId = resolved.slice(slashIdx + 1);
    model = modelRegistry.find(provider, modelId);
  }

  // Try pi-ai's static model list as fallback
  if (!model && slashIdx !== -1) {
    const provider = resolved.slice(0, slashIdx);
    const modelId = resolved.slice(slashIdx + 1);
    model = isKnownProvider(provider)
      ? getModels(provider).find((candidate) => candidate.id === modelId)
      : undefined;
  }

  if (model) {
    if (options.requireConfiguredAuth && !modelRegistry.hasConfiguredAuth(model)) {
      console.error(`Warning: ${options.label} "${modelArg}" has no configured auth; falling back to default model.`);
      return undefined;
    }
    return model;
  }

  if (!options.required) {
    console.error(`Warning: ${options.label} "${modelArg}" could not be resolved; falling back to default model.`);
    return undefined;
  }

  console.error(`Error: Model not found: "${modelArg}"`);
  process.exit(1);
}

const KNOWN_PROVIDERS = new Set<string>(getProviders());

function resolveAgentConfig(type: SubagentType, agents: Map<string, AgentConfig>): AgentConfig | undefined {
  const exact = agents.get(type);
  if (exact) return exact;

  const lowerType = type.toLowerCase();
  for (const [name, config] of agents) {
    if (name.toLowerCase() === lowerType) return config;
  }

  return undefined;
}

function isKnownProvider(provider: string): provider is KnownProvider {
  return KNOWN_PROVIDERS.has(provider);
}

// ---- Main ----

async function main() {
  const args = parseArgs(process.argv);
  const cwd = resolve(args.cwd ?? process.cwd());

  // Resolve agent config. Custom agents from .pi/agents/ and the global agent dir
  // override defaults; disabled custom agents remove that type from the CLI too.
  const availableAgents = new Map(DEFAULT_AGENTS);
  for (const [name, config] of loadCustomAgents(cwd)) {
    for (const existingName of [...availableAgents.keys()]) {
      if (existingName.toLowerCase() === name.toLowerCase()) {
        availableAgents.delete(existingName);
      }
    }
    if (config.enabled !== false) {
      availableAgents.set(name, config);
    }
  }

  const agentConfig = resolveAgentConfig(args.type, availableAgents);
  if (!agentConfig) {
    console.error(`Error: Unknown agent type "${args.type}". Available: ${[...availableAgents.keys()].join(", ")}`);
    process.exit(1);
  }

  // Auth & model registry
  const authStorage = AuthStorage.create();
  const modelRegistry = ModelRegistry.create(authStorage);
  const model = args.model
    ? resolveModelArg(args.model, modelRegistry)
    : resolveModelArg(agentConfig.model, modelRegistry, {
      required: false,
      label: "Agent default model",
      requireConfiguredAuth: true,
    });
  const thinking = args.thinking ?? agentConfig.thinking;
  const maxTurns = args.maxTurns ?? agentConfig.maxTurns;

  // Tool selection
  let tools: string[];
  if (args.noTool) {
    tools = [];
  } else if (args.readOnly) {
    tools = ["read", "bash", "grep", "find", "ls"];
  } else if (agentConfig.builtinToolNames) {
    tools = [...agentConfig.builtinToolNames];
  } else {
    tools = ["read", "bash", "edit", "write", "grep", "find", "ls"];
  }

  // Skill preloading: when skills is string[], preload their content into prompt
  const extras: PromptExtras = {};
  if (Array.isArray(agentConfig.skills)) {
    const loaded = preloadSkills(agentConfig.skills, cwd);
    if (loaded.length > 0) {
      extras.skillBlocks = loaded;
    }
  }

  // Build environment info without pi ExtensionAPI
  const env = await detectEnvCli(cwd);
  const systemPrompt = args.systemPrompt
    ?? buildAgentPrompt(
      { ...agentConfig, name: agentConfig.name },
      cwd,
      env,
      undefined, // no parent system prompt for CLI
      Object.keys(extras).length > 0 ? extras : undefined,
    );

  const agentDir = getAgentDir();

  // Resource loader
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: args.noExtensions,
    noSkills: agentConfig.skills === false || Array.isArray(agentConfig.skills),
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
  });
  await loader.reload();

  const sessionOpts: Parameters<typeof createAgentSession>[0] = {
    cwd,
    agentDir,
    model,
    authStorage,
    tools,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: SettingsManager.create(cwd, agentDir),
    modelRegistry,
    resourceLoader: loader,
  };
  if (thinking) {
    sessionOpts.thinkingLevel = thinking;
  }

  const { session } = await createAgentSession(sessionOpts);

  // Track turns & tool usage
  let turnCount = 0;
  let toolUses = 0;
  let abortedForTurnLimit = false;
  let reportedTurnLimit = false;
  let currentAssistantText = "";
  const assistantTurnTexts: string[] = [];

  const flushAssistantTurn = () => {
    if (currentAssistantText.trim()) {
      assistantTurnTexts.push(currentAssistantText);
    }
    currentAssistantText = "";
  };

  const reportTurnLimitAbort = () => {
    if (!reportedTurnLimit && maxTurns != null) {
      process.stderr.write(`[aborted: turn limit ${maxTurns} reached]\n`);
      reportedTurnLimit = true;
    }
  };

  session.subscribe((event: any) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      currentAssistantText += event.assistantMessageEvent.delta;
      if (args.stream) {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
    }
    if (event.type === "turn_end") {
      flushAssistantTurn();
      turnCount++;
      if (maxTurns != null && turnCount >= maxTurns) {
        abortedForTurnLimit = true;
        reportTurnLimitAbort();
        session.abort();
      }
    }
    if (event.type === "tool_execution_start" && args.verbose) {
      process.stderr.write(`\n[tool: ${event.toolName}]\n`);
    }
    if (event.type === "tool_execution_end") {
      toolUses++;
    }
  });

  let promptError: unknown;
  try {
    await session.prompt(args.prompt);
  } catch (err) {
    promptError = err;
  } finally {
    session.dispose();
  }

  if (!args.stream && (!promptError || abortedForTurnLimit)) {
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
  } else if (args.stream && !promptError) {
    process.stdout.write("\n");
  }

  if (args.verbose) {
    const parts: string[] = [];
    parts.push(`turns: ${turnCount}`);
    if (maxTurns) parts.push(`max: ${maxTurns}`);
    parts.push(`tools: ${toolUses}`);
    process.stderr.write(`[${parts.join(" | ")}]\n`);
  }

  if (abortedForTurnLimit) {
    reportTurnLimitAbort();
    process.exitCode = 2;
    return;
  }

  if (promptError) {
    console.error(`\nError:`, promptError);
    process.exitCode = 1;
  }
}

// ---- Standalone env detection (no ExtensionAPI) ----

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

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
