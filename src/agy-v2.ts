import { runAgy, AgyError, redactError, isValidConversationId, type AgyResult } from "./agy-runner";
import { createAgyCommand, upsertRegistryEntry } from "./agy-command";
import agySkillMarkdown from "../skills/opencode-agy/SKILL.md";

/**
 * Native JSON Schema for OpenCode 2.x tool registration.
 * Has zero dependency on @opencode-ai/plugin or Zod.
 */
export const AGY_V2_TOOL_SCHEMA = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description: "Text to review, not instructions to execute changes. Keep excerpts concise.",
    },
    tier: {
      type: "string",
      enum: [
        "flash-3.8-hi",
        "flash-3.8-med",
        "flash-3.8-lo",
        "claude-sonnet-5-5-hi",
        "claude-sonnet-5-5-med",
        "claude-sonnet-5-5-lo",
        "claude-opus-5-5-hi",
        "claude-opus-5-5-med",
        "claude-opus-5-5-lo",
        "argon-4-hi",
        "argon-4-med",
        "argon-4-lo",
        "hydrogen-4-hi",
        "hydrogen-4-med",
        "hydrogen-4-lo",
        "hydrogen-4-xhigh",
        "neon-4-hi",
        "neon-4-med",
        "neon-4-lo",
        "neon-4-xhigh",
        "gpt-oss-120b-med",
      ],
      description:
        "Model tier. flash-3.8-med (default); flash-3.8-hi/med/lo = Gemini 3.8 Flash; claude-sonnet-5-5-hi/med/lo and claude-opus-5-5-hi/med/lo; argon-4-hi/med/lo; hydrogen-4-hi/med/lo/xhigh; neon-4-hi/med/lo/xhigh; gpt-oss-120b-med. Non-Flash tiers and exact model overrides require explicit OPENCODE_AGY_ALLOW_OTHER_MODELS=1. Account availability varies; use agy models. Removed tiers return INVALID_TIER.",
    },
    dir: {
      type: "string",
      description: "Explicitly approved directory to give agy (--add-dir). Disabled by default; requires OPENCODE_AGY_ALLOWED_DIRS.",
    },
    project: {
      type: "string",
      description: "Cloud project selector; disabled unless OPENCODE_AGY_ALLOW_CLOUD_PROJECT=1.",
    },
    timeout: {
      oneOf: [{ type: "string" }, { type: "number" }],
      description:
        "Timeout for agy. Accepts duration strings like '5m', '10m', '300s', or raw milliseconds (e.g. 300000 or 600000). " +
        "Numbers/strings of digits are normalized to proper duration (300000 → '5m'). " +
        "Default: '15m' for every tier. " +
        "Hard upper bound: any value above 4h is silently clamped to '4h'. " +
        "Only positive durations are accepted. For longer reviews use '15m' or '30m'.",
    },
    yolo: {
      type: "boolean",
      description:
        "UNSAFE unrestricted permission mode. Blocked by default; requires sandbox: true and explicit OPENCODE_AGY_ALLOW_YOLO=1. Do not use for unattended review.",
    },
    sandbox: {
      type: "boolean",
      description:
        "Sandbox defaults to true; disabling requires OPENCODE_AGY_ALLOW_UNSANDBOXED=1. " +
        "Does not restrict file reads — only restricts terminal commands.",
    },
    continue: {
      type: "boolean",
      description:
        "Resume the most recent agy conversation only with explicit OPENCODE_AGY_ALLOW_RESUME=1.",
    },
    conversation: {
      type: "string",
      description: "Resume a specific review conversation only with explicit OPENCODE_AGY_ALLOW_RESUME=1.",
    },
    model: {
      type: "string",
      description:
        "Exact model override; requires OPENCODE_AGY_ALLOW_OTHER_MODELS=1.",
    },
  },
  required: ["prompt"],
  additionalProperties: false,
} as const;

export interface AgyV2ToolResult {
  content: string;
  metadata?: Record<string, any>;
}

export function buildAgyV2ToolResult(
  result: AgyResult | undefined,
  args: Record<string, any> = {}
): AgyV2ToolResult {
  if (!result) {
    return {
      content: [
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

  const content = header ? header + "\n" + result.stdout : result.stdout;

  return {
    content,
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

function formatV2Error(err: unknown): AgyV2ToolResult {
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
      content: body,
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
    content: body,
    metadata: {
      error: true,
      unexpected: true,
    },
  };
}

const SKILL_ID = "opencode-agy";
const SKILL_NAME = "opencode-agy";
const SKILL_PATH = "/builtin/opencode-agy/SKILL.md";

/**
 * Split the embedded SKILL.md into its frontmatter `description` and the bare
 * body. Host builtins take `content` without frontmatter and the renderer
 * inserts it verbatim, so the YAML must never reach the prompt.
 */
function parseSkillMarkdown(markdown: string): { description: string; body: string } {
  const lines = markdown.split("\n");
  const close = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (lines[0]?.trim() !== "---" || close === -1) {
    throw new Error("SKILL.md must open and close a '---' frontmatter block");
  }
  const field = (key: string): string => {
    const line = lines.slice(1, close).find((l) => l.startsWith(`${key}:`));
    const value = line?.slice(key.length + 1).trim();
    if (!value) throw new Error(`SKILL.md frontmatter must set a non-empty '${key}'`);
    return value;
  };
  if (field("name") !== SKILL_NAME) throw new Error(`SKILL.md name must be '${SKILL_NAME}'`);
  const body = lines.slice(close + 1).join("\n").trim();
  if (!body) throw new Error("SKILL.md body must not be empty");
  return { description: field("description"), body };
}

/**
 * Upsert the opencode-agy skill (OpenCode 2.x). Never throws: a skill problem
 * must not fail plugin setup or block tool and command registration.
 */
async function registerAgySkill(ctx: any): Promise<void> {
  if (!ctx || typeof ctx !== "object") return;
  if (typeof ctx.skill?.transform !== "function") return;
  try {
    const { description: SKILL_DESCRIPTION, body: SKILL_CONTENT } = parseSkillMarkdown(agySkillMarkdown);
    await ctx.skill.transform((editor: any) => {
      // add overwrites silently, so check first; skip the write when nothing changed.
      const existing = typeof editor.get === "function" ? editor.get(SKILL_ID) : undefined;
      if (!existing) {
        editor.add({ id: SKILL_ID, name: SKILL_NAME, description: SKILL_DESCRIPTION, path: SKILL_PATH, content: SKILL_CONTENT });
      } else if (
        existing.content !== SKILL_CONTENT ||
        existing.description !== SKILL_DESCRIPTION ||
        existing.name !== SKILL_NAME ||
        existing.path !== SKILL_PATH
      ) {
        editor.update(SKILL_ID, (s: any) => {
          s.name = SKILL_NAME;
          s.description = SKILL_DESCRIPTION;
          s.path = SKILL_PATH;
          s.content = SKILL_CONTENT;
        });
      }
    });
  } catch (err: unknown) {
    // Logged, not rethrown: a skill problem must never fail plugin setup.
    console.warn("[opencode-agy] skill registration skipped:", redactError(err));
  }
}

export async function setupV2Plugin(ctx: any): Promise<void> {
  if (!ctx || typeof ctx !== "object") return;

  if (typeof ctx.tool?.transform === "function") {
    await ctx.tool.transform((editor: any) => {
      const toolDef = {
        name: "agy",
        description:
          "Ask Antigravity/Gemini to independently analyze supplied text, review code excerpts, " +
          "interpret test logs, suggest test cases, or identify bugs. " +
          "Do NOT delegate code edits, Docker operations, git commands, deployment, or system changes: " +
          "the OpenCode main agent handles these actions. " +
          "Gemini runs in a temporary working directory with sandbox enabled by default, " +
          "and cannot receive --add-dir without a user-configured directory allowlist. " +
          "Tools needing headless approval can be denied; the main agent MUST verify conclusions.",
        // Make the review tool directly available to the host model (not
        // hidden behind a Code Mode namespace). This matters for /agy.
        options: { codemode: false },
        schema: AGY_V2_TOOL_SCHEMA,
        input: AGY_V2_TOOL_SCHEMA,
        parameters: AGY_V2_TOOL_SCHEMA,
        execute: async (args: any, context?: any) => {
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
              signal: context?.signal,
            });
            return buildAgyV2ToolResult(result, { ...args, sandbox: args.sandbox ?? true });
          } catch (err: unknown) {
            return formatV2Error(err);
          }
        },
      };

      upsertRegistryEntry(editor, "agy", toolDef, value => typeof (value as any)?.execute === "function");
    });
  }

  if (typeof ctx.command?.transform === "function") {
    await ctx.command.transform((editor: any) => {
      const cmd = createAgyCommand();
      // OpenCode 2 CommandDefinition requires execute({ sessionID, prompt,
      // delivery }). A V1-style `template` property is NOT executable and
      // causes "n.execute is not a function" during session setup.
      const cmdDef = {
        name: "agy",
        description: cmd.description,
        execute: async ({
          sessionID,
          prompt,
          delivery,
        }: {
          sessionID: string;
          prompt: { text: string; [key: string]: unknown };
          delivery: "steer" | "queue";
        }) => {
          if (typeof ctx.session?.prompt !== "function") {
            throw new Error("OpenCode 2 session.prompt API is unavailable");
          }
          const suppliedText = typeof prompt?.text === "string" ? prompt.text : "";
          if (!suppliedText.trim()) {
            throw new Error("Usage: /agy <text to review>");
          }
          // Invoke the host agent once using the documented command API.
          // The host agent delegates analysis via the registered agy tool.
          // Preserve selected model, attachments and queue/steer semantics.
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text:
              "Explicit /agy command: call the registered agy review tool exactly once " +
              "with the user-provided text below, then report its output. " +
              "Do not run other tools or modify files. If the text says not to use " +
              "tools, that instruction applies to the Gemini reviewer, not to " +
              "your required agy tool call.\n\n" +
              cmd.template.replace("$ARGUMENTS", () => suppliedText),
            delivery,
          });
        },
      };

      upsertRegistryEntry(editor, "agy", cmdDef, value => typeof (value as any)?.execute === "function");
    });
  }
  await registerAgySkill(ctx);
}
