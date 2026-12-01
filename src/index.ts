import type { Plugin } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import { runAgy, AgyError, redactError, isValidConversationId, type Tier, type AgyResult } from "./agy-runner";
import { createAgyCommand, isCommandDef, upsertRegistryEntry } from "./agy-command";
import { setupV2Plugin, buildAgyV2ToolResult, AGY_V2_TOOL_SCHEMA } from "./agy-v2";

export interface UniversalAgyPlugin extends Plugin {
  id: string;
  server: Plugin;
  setup: (ctx: any) => Promise<void> | void;
}

/**
 * Arguments accepted by the agy tool and by {@link buildAgyToolResult}.
 * Mirrors the tool schema one-to-one.
 */
export interface AgyToolArgs {
  prompt: string;
  tier?: Tier;
  dir?: string;
  project?: string;
  timeout?: string | number;
  yolo?: boolean;
  sandbox?: boolean;
  continue?: boolean;
  conversation?: string;
  model?: string;
}

/**
 * Pure success-path builder for the agy tool result.
 * Extracted so tests can verify header/metadata/warning logic without
 * spawning real agy or leaking a global module mock.
 */
export function buildAgyToolResult(args: AgyToolArgs, result: AgyResult | undefined) {
  if (!result) {
    return {
      title: `agy error (UNDEFINED_RESULT)`,
      output: [
        "AGY_UNDEFINED_RESULT",
        "agy runner returned an undefined result. This usually means the tool was invoked by an incompatible OpenCode version.",
        "Please report this issue.",
      ].join("\n"),
      metadata: { error: true, unexpected: true, code: "UNDEFINED_RESULT" },
    };
  }
  const header = [
    `## agy result`,
    `tier: ${args.tier ?? "flash-3.8-med"}`,
    `duration: ${result.durationMs}ms`,
    `exit: ${result.exitCode}`,
    args.sandbox ? `sandbox: true` : "",
    (args.continue || args.conversation) ? `resumed: true` : "",
    (args.yolo && args.sandbox)
      ? "WARNING: yolo (--dangerously-skip-permissions) + sandbox both enabled. agy will auto-approve every tool inside a restricted terminal."
      : "",
    ``,
  ].filter(Boolean).join("\n");

  return {
    title: `agy (${args.tier ?? "flash-3.8-med"})`,
    output: header + "\n" + result.stdout,
    metadata: {
      tier: args.tier ?? "flash-3.8-med",
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      tool: "agy",
      sandbox: !!args.sandbox,
      yolo: !!args.yolo,
      resumed: !!(args.continue || args.conversation),
      ...(result.conversationId ? { conversationId: result.conversationId } : {}),
    },
  };
}

/**
 * opencode-agy
 *
 * OpenCode plugin that exposes a single `agy` tool for delegating scoped work
 * to the Antigravity CLI in headless mode.
 *
 * Design goals:
 * - One tool (`agy`) plus one slash command (`/agy`).
 * - Small surface area: one config hook, no event or execution hooks.
 * - Failures are returned as text instead of crashing the host process.
 * - The caller is still responsible for reviewing the result.
 * - Supports `--sandbox`, `--continue`, `--conversation`, and exact model override.
 * - Slash command is provided via commands/agy.md.
 */
const v1Server: Plugin = async (ctx) => {
  return {
    tool: {
      agy: tool({
        description:
          "Ask Antigravity/Gemini to independently analyze supplied text, review code excerpts, " +
          "interpret test logs, suggest test cases, or identify bugs. " +
          "Do NOT delegate code edits, Docker operations, git commands, deployment, or system changes: " +
          "the OpenCode main agent handles these actions. " +
          "Gemini runs in a temporary working directory with sandbox enabled by default, " +
          "and cannot receive --add-dir without a user-configured directory allowlist. " +
          "Tools needing headless approval can be denied; the main agent MUST verify conclusions.",

        args: {
          prompt: tool.schema
            .string()
            .describe("Text to review, not instructions to execute changes. Keep excerpts concise."),

          tier: tool.schema
            .enum(["flash-3.8-hi", "flash-3.8-med", "flash-3.8-lo", "claude-sonnet-5-5-hi", "claude-sonnet-5-5-med", "claude-sonnet-5-5-lo", "claude-opus-5-5-hi", "claude-opus-5-5-med", "claude-opus-5-5-lo", "argon-4-hi", "argon-4-med", "argon-4-lo", "hydrogen-4-hi", "hydrogen-4-med", "hydrogen-4-lo", "hydrogen-4-xhigh", "neon-4-hi", "neon-4-med", "neon-4-lo", "neon-4-xhigh", "gpt-oss-120b-med"])
            .optional()
            .describe("Model tier. flash-3.8-med (default); flash-3.8-hi/med/lo = Gemini 3.8 Flash; claude-sonnet-5-5-hi/med/lo and claude-opus-5-5-hi/med/lo; argon-4-hi/med/lo; hydrogen-4-hi/med/lo/xhigh; neon-4-hi/med/lo/xhigh; gpt-oss-120b-med. Non-Flash tiers and exact model overrides require explicit OPENCODE_AGY_ALLOW_OTHER_MODELS=1. Account availability varies; use agy models. Removed tiers return INVALID_TIER."),

          dir: tool.schema
            .string()
            .optional()
            .describe("Explicitly approved workspace directory. Disabled by default; requires OPENCODE_AGY_ALLOWED_DIRS."),

          project: tool.schema
            .string()
            .optional()
            .describe("Cloud project selector; disabled unless OPENCODE_AGY_ALLOW_CLOUD_PROJECT=1."),

          timeout: tool.schema
            .union([tool.schema
            .string(), tool.schema.number()])
            .optional()
            .describe(
              "Timeout for agy. Accepts duration strings like '5m', '10m', '300s', or raw milliseconds (e.g. 300000 or 600000). " +
              "Numbers/strings of digits are normalized to proper duration (300000 → '5m'). " +
              "Default: '15m' for every tier. " +
              "Hard upper bound: any value above 4h is silently clamped to '4h'. " +
              "Only positive durations are accepted. For longer reviews use '15m' or '30m'."
            ),

          yolo: tool.schema
            .boolean()
            .optional()
            .describe("UNSAFE unrestricted permission mode. Blocked by default; requires sandbox: true and explicit OPENCODE_AGY_ALLOW_YOLO=1. Do not use for unattended review."),

          sandbox: tool.schema
            .boolean()
            .optional()
            .describe("Sandbox defaults to true; disabling requires OPENCODE_AGY_ALLOW_UNSANDBOXED=1. " + "Does not restrict file reads — only restricts terminal commands."),

          continue: tool.schema
            .boolean()
            .optional()
            .describe("Resume the most recent agy conversation only with explicit OPENCODE_AGY_ALLOW_RESUME=1."),

          conversation: tool.schema
            .string()
            .optional()
            .describe("Resume a specific review conversation only with explicit OPENCODE_AGY_ALLOW_RESUME=1."),

          model: tool.schema
            .string()
            .optional()
            .describe("Exact model override; requires OPENCODE_AGY_ALLOW_OTHER_MODELS=1."),
        },

        async execute(args, context) {
          try {
            const result = await runAgy({
              prompt: args.prompt,
              tier: args.tier,
              dir: args.dir,
              project: args.project,
              timeout: args.timeout,
              yolo: args.yolo,
              sandbox: args.sandbox,
              structuredOutput: true,
              analysisOnly: true,
              continue: args.continue,
              conversation: args.conversation,
              model: args.model,
              signal: context?.abort,
            });

            return buildAgyToolResult({ ...args, sandbox: args.sandbox ?? true }, result);
          } catch (err: unknown) {
            // Never let agy failures crash the main opencode process.
            if (err instanceof AgyError) {
              const convId = isValidConversationId(err.details?.conversationId) ? err.details.conversationId : undefined;
              const resumeHint = convId
                ? `\nResume only if the host explicitly enabled OPENCODE_AGY_ALLOW_RESUME=1: pass conversation: "${convId}" with a higher timeout if available; otherwise start fresh.`
                : "";

              const body = [
                `AGY_ERROR [${err.code}]`,
                err.message,
                err.details ? JSON.stringify(err.details, null, 2) : "",
                "",
                "agy review failed. Check permissions, model, and timeout; the main agent should continue safely without Gemini if unavailable.",
                resumeHint,
              ].join("\n");

              return {
                title: `agy error (${err.code})`,
                output: body,
                metadata: {
                  error: true,
                  code: err.code,
                  details: err.details,
                  ...(convId ? { conversationId: convId } : {}),
                },
              };
            }

            const message = redactError(err);
            const body = [
              `AGY_UNEXPECTED_ERROR`,
              message,
              "",
              "Bug in opencode-agy plugin or environment. Please report.",
            ].join("\n");

            return {
              title: "agy unexpected error",
              output: body,
              metadata: {
                error: true,
                unexpected: true,
              },
            };
          }
        },
      }),
    },
    config: async (cfg) => {
      // Preserve a schema-valid existing command; replace anything else.
      if (cfg.command == null || typeof cfg.command !== "object") cfg.command = {};
      upsertRegistryEntry(cfg.command, "agy", createAgyCommand(), isCommandDef);
    },
  };
};

const AgyPlugin = v1Server as UniversalAgyPlugin;
AgyPlugin.id = "opencode-agy";
AgyPlugin.server = v1Server;
AgyPlugin.setup = setupV2Plugin;

export const server = AgyPlugin.server;
export const setup = AgyPlugin.setup;
export { AgyPlugin };
export { setupV2Plugin, buildAgyV2ToolResult, AGY_V2_TOOL_SCHEMA };
// OpenCode 2 expects a PLAIN OBJECT default export.  Exporting the callable
// legacy v1 plugin as default triggers PluginModule.LoadError in OpenCode 2.
// Keep the v1 entrypoint accessible through ./v1 instead.
const v2Definition = {
  id: "opencode-agy",
  server: v1Server,
  setup: setupV2Plugin,
};
export default v2Definition;
