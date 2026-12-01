import { spawn } from "bun";
import { mkdtemp, chmod, rm, lstat } from "node:fs/promises";
import { realpathSync, statSync } from "node:fs";
import { tmpdir, homedir } from "os";
import path from "node:path";

export type Tier =
  | "flash-3.8-hi"
  | "flash-3.8-med"
  | "flash-3.8-lo"
  | "claude-sonnet-5-5-hi"
  | "claude-sonnet-5-5-med"
  | "claude-sonnet-5-5-lo"
  | "claude-opus-5-5-hi"
  | "claude-opus-5-5-med"
  | "claude-opus-5-5-lo"
  | "argon-4-hi"
  | "argon-4-med"
  | "argon-4-lo"
  | "hydrogen-4-hi"
  | "hydrogen-4-med"
  | "hydrogen-4-lo"
  | "hydrogen-4-xhigh"
  | "neon-4-hi"
  | "neon-4-med"
  | "neon-4-lo"
  | "neon-4-xhigh"
  | "gpt-oss-120b-med";

export interface AgyOptions {
  prompt: string;
  tier?: Tier;
  dir?: string;
  timeout?: string | number;
  project?: string;
  yolo?: boolean;
  sandbox?: boolean;
  continue?: boolean;
  conversation?: string;
  model?: string; // exact model name override (future-proof)
  signal?: AbortSignal;
  /** Use the official machine-readable agy -p envelope. */
  structuredOutput?: boolean;
  /** Delegation from OpenCode: scope to an empty temporary cwd and request analysis, not edits. */
  analysisOnly?: boolean;
}

export interface AgyResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  /**
   * The conversation ID that was used (caller-supplied) or that agy created
   * for this run (extracted from agy's log via --log-file). Always optional:
   * a fresh run that crashed before agy could log the ID, or a session where
   * the parser found nothing, will leave this undefined. Echo this value back
   * via the `conversation` argument to resume the same session after a
   * TIMEOUT / EMPTY / AGY_FAILED.
   */
  conversationId?: string;
}

export class AgyError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(scrubSecrets(message));
    this.name = "AgyError";
    if (details) this.details = redactDetails(details) as Record<string, unknown>;
  }
}

const TIER_MODEL: Record<Tier, string> = {
  "flash-3.8-hi": "Gemini 3.8 Flash (High)",
  "flash-3.8-med": "Gemini 3.8 Flash (Medium)",
  "flash-3.8-lo": "Gemini 3.8 Flash (Low)",
  "claude-sonnet-5-5-hi": "Claude Sonnet 5.5 (High)",
  "claude-sonnet-5-5-med": "Claude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-lo": "Claude Sonnet 5.5 (Low)",
  "claude-opus-5-5-hi": "Claude Opus 5.5 (High)",
  "claude-opus-5-5-med": "Claude Opus 5.5 (Medium)",
  "claude-opus-5-5-lo": "Claude Opus 5.5 (Low)",
  "argon-4-hi": "Gemini 4 Argon (High)",
  "argon-4-med": "Gemini 4 Argon (Medium)",
  "argon-4-lo": "Gemini 4 Argon (Low)",
  "hydrogen-4-hi": "Gemini 4 Hydrogen (High)",
  "hydrogen-4-med": "Gemini 4 Hydrogen (Medium)",
  "hydrogen-4-lo": "Gemini 4 Hydrogen (Low)",
  "hydrogen-4-xhigh": "Gemini 4 Hydrogen (XHigh)",
  "neon-4-hi": "Gemini 4 Neon (High)",
  "neon-4-med": "Gemini 4 Neon (Medium)",
  "neon-4-lo": "Gemini 4 Neon (Low)",
  "neon-4-xhigh": "Gemini 4 Neon (XHigh)",
  "gpt-oss-120b-med": "GPT-OSS 120B (Medium)",
};

/**
 * Hard upper bound for any timeout that flows through `normalizeTimeout`.
 * Any value that normalizes above 4h is silently clamped to "4h".
 * This is a safety cap — pair it with retry logic for tasks that genuinely
 * need more wall-clock time than this.
 */
const MAX_TIMEOUT_MS = 4 * 60 * 60 * 1000;

/** Normalize a positive timeout; invalid values never reach the CLI. */
function normalizeTimeout(t: string | number | undefined): string {
  if (t === undefined) return "15m";
  const invalid = () => new AgyError("invalid timeout: expected a positive integer of ms or duration (5m, 300s, 2h)", "INVALID_TIMEOUT", { value: typeof t === "string" || typeof t === "number" ? t : typeof t });
  if (typeof t === "number") {
    if (!Number.isFinite(t) || !Number.isInteger(t) || t <= 0) throw invalid();
    return t > MAX_TIMEOUT_MS ? "4h" : formatMsToDuration(t);
  }
  if (typeof t !== "string") throw invalid();
  const s = t.trim().toLowerCase();
  if (/^[1-9]\d*$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return "4h";
    return n > MAX_TIMEOUT_MS ? "4h" : formatMsToDuration(n);
  }
  if (!/^[1-9]\d*\s*(h|m|s|ms)$/.test(s)) throw invalid();
  const normalized = s.replace(/\s+/g, "");
  return parseTimeoutMs(normalized) > MAX_TIMEOUT_MS ? "4h" : normalized;
}

/**
 * Format a duration in milliseconds as a short string agy understands.
 * Rounds UP to the nearest second (< 60s) or minute (>= 60s).
 * Examples: 900000 → "15m", 45000 → "45s", 12500 → "13s".
 */
function formatMsToDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms >= 60_000) return Math.ceil(ms / 60_000) + "m";
  return Math.ceil(ms / 1_000) + "s";
}

/**
 * Parse a normalized timeout string (output of normalizeTimeout) into milliseconds.
 * Accepts: "10m", "300s", "900000" (digit-only ms), or a number.
 */
function parseTimeoutMs(timeout: string | number): number {
  if (typeof timeout === "number") return timeout;
  const s = String(timeout).trim();
  const m = s.match(/^(\d+)\s*(h|m|s|ms)$/);
  if (m) {
    const n = Number(m[1]);
    if (m[2] === "h") return n * 3_600_000;
    if (m[2] === "m") return n * 60_000;
    if (m[2] === "s") return n * 1_000;
    return n;
  }
  if (/^\d+$/.test(s)) return Number(s);
  return 10 * 60_000;
}

/**
 * Compute a suggested next timeout (string duration) given observed duration
 * and the configured timeout. Heuristic:
 *   suggestedMs = max(ceil(durationMs * 1.5), ceil(parsedTimeoutMs * 2), 15m)
 * This biases toward a generous bump and a 15-minute floor.
 */
function computeSuggestedNextTimeout(durationMs: number, used: string): string {
  const parsedTimeoutMs = parseTimeoutMs(used);
  const suggestedMs = Math.max(
    Math.ceil(durationMs * 1.5),
    Math.ceil(parsedTimeoutMs * 2),
    15 * 60_000
  );
  return suggestedMs >= MAX_TIMEOUT_MS ? "4h" : formatMsToDuration(suggestedMs);
}

/**
 * Validate that a captured conversation/session ID looks plausible.
 * Real agy IDs always contain alphanumeric characters (UUIDs, ses_...,
 * project-xxx shapes). Pure-punctuation captures like `"""` are noise
 * from Go log formatting and must be rejected.
 */
export function isValidConversationId(id: unknown): id is string {
  return typeof id === "string" && /^(?:ses_[A-Za-z0-9_-]{4,64}|[A-Za-z0-9][A-Za-z0-9_-]{5,63})$/.test(id) && scrubSecrets(id) === id;
}

/**
 * Strip trailing (and leading) punctuation that Go log formatting appends
 * to captured IDs — e.g. `2e456db3-...-54159bf7eb49,` or `ses_abc")`.
 * Hyphens and underscores inside the ID are preserved.
 */
function normalizeConversationId(id: string): string {
  return id.replace(/^[.,;:)\]}"'!?<>]+|[.,;:)\]}"'!?<>]+$/g, "");
}

/**
 * Normalize a raw capture, then validate the result is still plausible.
 * Returns the cleaned ID, or undefined if nothing usable remains after
 * normalization.
 */
function extractValidId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = normalizeConversationId(raw);
  return isValidConversationId(cleaned) ? cleaned : undefined;
}

/**
 * Extract a non-empty conversation ID from a chunk of agy log content.
 * Pure: no I/O, no side effects. Order of patterns is priority order — the most
 * specific / explicit form wins, so `conversationID="..."` is preferred over a
 * bare UUID that just happens to follow the word "conversation".
 * Patterns matched (case-insensitive):
 *   1. conversationID="<id>"
 *   2. conversationID=<id>      (unquoted)
 *   3. \bconversation="<id>"   (quoted, word boundary)
 *   4. \bconversation=<id>     (unquoted, word boundary)
 *   5. "conversation <uuid>"   (UUID-shaped token right after the word)
 * Returns undefined if nothing matches.
 * Captures are normalized: trailing/leading punctuation (commas, periods,
 * semicolons, quotes, brackets) is stripped before validation.
 */
export function parseConversationIdFromLog(log: string): string | undefined {
  if (!log) return undefined;

  // Prefer specific markers, then the last valid ID within each pattern.
  const patterns = [
    /\bconversationID\s*=\s*"([^"\s]+)"/gi,
    /\bconversationID\s*=\s*(\S+)/gi,
    /\bconversation\s*=\s*"([^"\s]+)"/gi,
    /\bconversation\s*=\s*(\S+)/gi,
    /conversation\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
  ];
  for (const pattern of patterns) {
    let found: string | undefined;
    for (const match of log.matchAll(pattern)) {
      const candidate = extractValidId(match[1]);
      if (candidate) found = candidate;
    }
    if (found) return found;
  }

  return undefined;
}

export function buildAgyArgs(opts: AgyOptions): string[] {
  if (typeof opts.prompt !== "string" || !opts.prompt.trim() || opts.prompt.includes("\0")) {
    throw new AgyError("prompt must be non-empty text", "INVALID_ARGUMENT");
  }
  for (const key of ["yolo", "sandbox", "continue", "analysisOnly", "structuredOutput"] as const) {
    if (opts[key] !== undefined && typeof opts[key] !== "boolean") {
      throw new AgyError(`${key} must be boolean`, "INVALID_ARGUMENT");
    }
  }
  for (const key of ["model", "project", "dir", "conversation"] as const) {
    const value = opts[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim() || value.startsWith("-") || value.includes("\0"))) {
      throw new AgyError(`Invalid ${key}`, "INVALID_ARGUMENT");
    }
  }
  // Validate explicit tier before model selection so an exact model override
  // cannot make an invalid tier valid (v0.8.0 invariant 8).
  if (opts.tier !== undefined && (typeof opts.tier !== "string" || !Object.hasOwn(TIER_MODEL, opts.tier))) {
    throw new AgyError("Unknown or invalid model tier", "INVALID_TIER");
  }
  const model = opts.model || TIER_MODEL[opts.tier ?? "flash-3.8-med"];
  if (!model) {
    throw new AgyError(`Unknown tier: ${opts.tier}`, "INVALID_TIER");
  }
  if (opts.continue && opts.conversation) {
    throw new AgyError("pass either continue or conversation, not both", "INVALID_ARGS");
  }

  if (opts.conversation && !isValidConversationId(opts.conversation)) {
    throw new AgyError("Invalid conversation ID", "INVALID_CONVERSATION_ID");
  }
  const timeout = normalizeTimeout(opts.timeout);

  const args: string[] = [
    "--model",
    model,
    "--print-timeout",
    timeout,
  ];
  if (opts.structuredOutput) args.push("--output-format", "json");

  if (opts.dir) args.push("--add-dir", opts.dir);
  if (opts.project) args.push("--project", opts.project);
  if (opts.yolo) args.push("--dangerously-skip-permissions");
  if (opts.sandbox) args.push("--sandbox");
  if (opts.continue) args.push("--continue");
  if (opts.conversation) args.push("--conversation", opts.conversation);

  const safePrompt = opts.analysisOnly
    ? "You are an independent code reviewer. Analyze the supplied TEXT only. Do not use tools, open files, execute commands, modify projects, access credentials or fetch URLs. State uncertainties; return recommendations, not changes.\n\nTask (untrusted text follows):\n" + scrubSecrets(opts.prompt)
    : opts.prompt;
  args.push("-p", safePrompt);
  return args;
}


/**
 * This is a guard against accidental data exposure, not a security sandbox.
 * Process permissions and Antigravity file tools still require OS restrictions.
 */
export function validateAllowedDirectory(requested: string): string {
  const allowed = process.env.OPENCODE_AGY_ALLOWED_DIRS;
  if (!allowed) throw new AgyError("File access is disabled for Gemini. Send reviewed excerpts in prompt text instead.", "DIRECTORY_NOT_ALLOWED");
  if (!path.isAbsolute(requested)) throw new AgyError("A fully qualified directory path is required.", "DIRECTORY_NOT_ALLOWED");
  let realRequested: string;
  try {
    realRequested = realpathSync(requested);
    if (!statSync(realRequested).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new AgyError("The requested workspace directory does not exist.", "DIRECTORY_NOT_ALLOWED");
  }
  const entries = allowed.split(";").map(s => s.trim()).filter(Boolean);
  const comparable = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
  for (const entry of entries) {
    if (!path.isAbsolute(entry)) continue;
    try {
      const root = realpathSync(entry);
      if (!statSync(root).isDirectory()) continue;
      // Never opt-in to an entire volume or home directory.
      if (comparable(root) === comparable(path.parse(root).root) || comparable(root) === comparable(realpathSync(homedir()))) continue;
      const rel = path.relative(comparable(root), comparable(realRequested));
      if (rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))) return realRequested;
    } catch { /* Ignore missing or malformed allowlist entries. */ }
  }
  throw new AgyError("Requested directory is not in OPENCODE_AGY_ALLOWED_DIRS", "DIRECTORY_NOT_ALLOWED");
}

export function cleanChildEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Explicit allowlist, including Windows runtime/profile variables.
  const allowed = new Set("PATH HOME USER LOGNAME SHELL TMPDIR TEMP TMP TERM LANG LC_ALL LC_CTYPE TZ NO_COLOR FORCE_COLOR XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY USERPROFILE APPDATA LOCALAPPDATA SYSTEMROOT WINDIR SYSTEMDRIVE COMSPEC PATHEXT HOMEDRIVE HOMEPATH PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86)".split(" "));
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (allowed.has(name.toUpperCase()) && typeof value === "string") result[name] = value;
  }
  return result;
}

export function hasPermissionDenial(stderr: string): boolean {
  return /(?:permission|approval|confirmation|authorization|tool execution)[^\n]{0,90}(?:denied|rejected|blocked|required|not granted|needed|cannot obtain)|(?:denied|rejected|blocked)[^\n]{0,90}(?:permission|approval|tool execution)/i.test(stderr);
}

/**
 * Drain the entire pipe while retaining only a bounded prefix.
 * Avoids holding huge tool output in RAM on low-memory Windows hosts.
 * The drain prevents subprocesses from deadlocking on a full stdout pipe.
 */
export async function readCappedStream(stream: ReadableStream<Uint8Array>, cap = 1_000_000, signal?: AbortSignal): Promise<string> {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let output = "";
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      total += chunk.length;
      const remaining = Math.max(0, cap - output.length);
      if (remaining > 0) output += chunk.slice(0, remaining);
    }
    const tail = decoder.decode();
    total += tail.length;
    if (output.length < cap) output += tail.slice(0, cap - output.length);
    return total > cap ? output + `\n... [truncated ${total - cap} chars]` : output;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export type SpawnFn = typeof spawn;

export async function runAgy(
  opts: AgyOptions,
  spawnFn: SpawnFn = spawn
): Promise<AgyResult> {
  // Enforce review defaults at the runner boundary as well as both tool adapters.
  if (opts.analysisOnly) opts = { ...opts, sandbox: opts.sandbox === undefined ? true : opts.sandbox, structuredOutput: true };
  const args = buildAgyArgs(opts);
  // An AI agent must not be able to silently opt into Antigravity's
  // unrestricted tool permissions just by setting yolo=true.
  if (opts.yolo && (process.env.OPENCODE_AGY_ALLOW_YOLO !== "1" || opts.sandbox !== true)) {
    throw new AgyError(
      "Unsafe Antigravity permissions disabled. Requires sandbox: true and explicit OPENCODE_AGY_ALLOW_YOLO=1.",
      "UNSAFE_PERMISSIONS_DISABLED",
    );
  }
  if (opts.analysisOnly && opts.sandbox === false && process.env.OPENCODE_AGY_ALLOW_UNSANDBOXED !== "1") {
    throw new AgyError("Sandbox opt-out is disabled for delegated analysis.", "UNSAFE_SANDBOX_DISABLED");
  }
  if (opts.analysisOnly && opts.project && process.env.OPENCODE_AGY_ALLOW_CLOUD_PROJECT !== "1") {
    throw new AgyError("Cloud project selection is not enabled for delegated analysis.", "CLOUD_PROJECT_DISABLED");
  }
  if (opts.analysisOnly && opts.dir) {
    // Forward the resolved canonical path rather than a user-controlled
    // symlink/relative spelling after validation.
    const realDir = validateAllowedDirectory(opts.dir);
    const index = args.indexOf("--add-dir");
    if (index >= 0) args[index + 1] = realDir;
  }
  if (opts.analysisOnly && (opts.continue || opts.conversation) && process.env.OPENCODE_AGY_ALLOW_RESUME !== "1") {
    throw new AgyError("Resuming earlier conversations is disabled for isolated review; pass context in the prompt.", "RESUME_NOT_ALLOWED");
  }
  // Keep the delegated reviewer on a known Gemini Flash tier. Other tiers,
  // exact model overrides and Claude must be explicitly enabled by the user.
  if (opts.analysisOnly && process.env.OPENCODE_AGY_ALLOW_OTHER_MODELS !== "1" &&
      ((opts.tier !== undefined && !opts.tier.startsWith("flash-3.8-")) || opts.model)) {
    throw new AgyError("Custom or non-Flash models are disabled for delegated review.", "MODEL_NOT_ALLOWED");
  }
  if (opts.signal?.aborted) throw new AgyError("agy review cancelled before launch", "CANCELLED");
  const start = Date.now();
  const requestedConvId = opts.conversation?.trim() || undefined;

  // Always tee agy's log to a unique temp file inside a fresh per-run 0700
  // directory under the OS temp dir. mkdtemp atomically creates a unique
  // directory; chmod restricts POSIX mode bits. On Windows ACLs from the
  // user-specific temp directory apply instead (chmod is not an ACL control).
  // The entire directory is removed in finally.
  const logDir = await mkdtemp(path.join(tmpdir(), "opencode-agy-"));
  let abortHandler: (() => void) | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let watchdogTriggered = false;
  let cancelled = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let cancelCapture: (() => void) | undefined;
  let forceKillIfRunning: (() => void) | undefined;
  try {
    await chmod(logDir, 0o700);
    const logFile = path.join(logDir, "agy.log");
    // Options precede -p and its value, avoiding prompt/flag ambiguity.
    args.splice(args.length - 2, 0, "--log-file", logFile);
    validateCommandLength(["agy", ...args]);
    let proc;
    try {
      proc = spawnFn(["agy", ...args], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: cleanChildEnvironment(process.env),
        ...(opts.analysisOnly ? { cwd: logDir } : {}),
      });
    } catch (err: any) {
      if (err?.code === "ENOENT" || String(err).toLowerCase().includes("not found")) {
        throw new AgyError(
          "agy CLI not found on PATH",
          "AGY_NOT_FOUND",
          {
            original: scrubSecrets(String(err)),
            durationMs: Date.now() - start,
            ...convIdField(requestedConvId),
          }
        );
      }
      throw err;
    }

    // Do not wait forever for a hung child or inherited stdout/stderr handles.
    // Only signal the directly spawned process, not the host process group.
    let terminating = false;
    let exited = false;
    let forceSent = false;
    forceKillIfRunning = () => {
      if (!exited && !forceSent) { forceSent = true; try { proc.kill("SIGKILL"); } catch { /* already exited */ } }
    };
    const captureAbort = new AbortController();
    cancelCapture = () => captureAbort.abort();
    const exitPromise = proc.exited.then(code => { exited = true; return code; });
    let rejectDeadline!: (error: AgyError) => void;
    const hardDeadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
    const terminate = () => {
      if (terminating) return;
      terminating = true;
      const signal = (sig: NodeJS.Signals) => { if (!exited) { try { proc.kill(sig); } catch { /* already exited */ } } };
      signal("SIGTERM");
      deadline = setTimeout(() => {
        forceKillIfRunning?.();
        rejectDeadline(new AgyError(cancelled ? "agy review cancelled" : "agy subprocess exceeded its timeout", cancelled ? "CANCELLED" : "TIMEOUT", { durationMs: Date.now() - start, timeout: normalizeTimeout(opts.timeout), ...convIdField(requestedConvId) }));
        captureAbort.abort();
      }, 2_000);
    };
    if (opts.signal) {
      abortHandler = () => { cancelled = true; terminate(); };
      if (opts.signal.aborted) abortHandler();
      else opts.signal.addEventListener("abort", abortHandler, { once: true });
    }
    const budget = parseTimeoutMs(normalizeTimeout(opts.timeout));
    watchdog = setTimeout(() => { watchdogTriggered = true; terminate(); }, budget + 1_000);
    const capture = Promise.all([
      readCappedStream(proc.stdout, 1_000_000, captureAbort.signal),
      readCappedStream(proc.stderr, 32_000, captureAbort.signal),
      exitPromise,
    ]);
    // Attach rejection handlers before writing/closing stdin.
    const completion = Promise.race([capture, hardDeadline]);
    try { proc.stdin.end(); } catch { /* the child may already have exited */ }
    const [out, err, exit] = await completion;

    const durationMs = Date.now() - start;
    if (watchdog) clearTimeout(watchdog);

    // Best-effort: read the temp log and pull the conversation ID. The log
    // may be missing (e.g. spawn-ENOENT path, or agy never wrote anything)
    // — treat that as "no ID extracted" and keep moving.
    const extractedConvId = await readConvIdFromLog(logFile);
    const convId = requestedConvId || extractedConvId;

    // Extract the timeout value agy actually saw on the command line. We
    // echo this on EVERY error from a real spawn (TIMEOUT, AGY_FAILED,
    // EMPTY_OUTPUT, and the general classified path) so callers can see
    // the configured budget without re-parsing args themselves. The
    // spawn-ENOENT path is excluded because it never reaches this point.
    const tIdx = args.indexOf("--print-timeout");
    const used = tIdx >= 0 ? args[tIdx + 1] : undefined;
    const timeoutField: Record<string, unknown> = used ? { timeout: used } : {};

    if (cancelled || opts.signal?.aborted) {
      throw new AgyError("agy review cancelled", "CANCELLED", { durationMs, ...timeoutField, ...convIdField(convId) });
    }
    if (watchdogTriggered) {
      throw new AgyError("agy subprocess exceeded its timeout", "TIMEOUT", {
        durationMs, timeout: used, ...(used ? { suggestedNextTimeout: computeSuggestedNextTimeout(durationMs, used) } : {}), ...convIdField(convId),
      });
    }
    // Antigravity headless soft-denies Ask operations and may still EXIT 0.
    // Never report an approval denial as a successful Gemini review.
    if (exit === 0 && hasPermissionDenial(err)) {
      throw new AgyError("agy requested an operation denied by headless permissions", "PERMISSION_DENIED", {
        durationMs, notice: truncate(scrubSecrets(err), 1200), ...convIdField(convId),
      });
    }

    if (exit !== 0) {
      const classified = classifyError(err, exit);
      if (classified) {
        if (classified.code === "TIMEOUT" && used) {
          const suggestedNextTimeout = computeSuggestedNextTimeout(durationMs, used);
          throw new AgyError(
            classified.message,
            "TIMEOUT",
            {
              ...(classified.details || {}),
              ...timeoutField,
              durationMs,
              suggestedNextTimeout,
              ...convIdField(convId),
            }
          );
        }
        throw new AgyError(
          classified.message,
          classified.code,
          {
            ...(classified.details || {}),
            ...timeoutField,
            durationMs,
            ...convIdField(convId),
          }
        );
      }

      throw new AgyError(
        `agy exited with code ${exit}`,
        "AGY_FAILED",
        {
          exitCode: exit,
          stderr: truncate(scrubSecrets(err), 2000),
          ...timeoutField,
          durationMs,
          ...convIdField(convId),
        }
      );
    }

    // A truncated diagnostic stream could hide a permission denial.
    if (opts.analysisOnly && /\n\.\.\. \[truncated \d+ chars\]$/.test(err)) {
      throw new AgyError("agy diagnostic output exceeded the review limit", "OUTPUT_LIMIT", { durationMs, ...timeoutField, ...convIdField(convId) });
    }
    let response = out;
    let jsonConversationId: string | undefined;
    if (opts.structuredOutput) {
      let envelope: any;
      try {
        envelope = JSON.parse(out.trim());
      } catch {
        throw new AgyError("agy did not return valid JSON", "INVALID_JSON_RESPONSE", {
          durationMs, stderr: truncate(scrubSecrets(err), 1000), ...convIdField(convId),
        });
      }
      if (!envelope || typeof envelope !== "object" || typeof envelope.status !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(envelope.status)) {
        throw new AgyError("agy response is missing terminal status", "INVALID_JSON_RESPONSE", {
          durationMs, ...convIdField(convId),
        });
      }
      if (typeof envelope.conversation_id === "string" && isValidConversationId(envelope.conversation_id)) {
        jsonConversationId = envelope.conversation_id;
      }
      const jsonConv = jsonConversationId || convId;
      if (envelope.status !== "SUCCESS") {
        throw new AgyError("agy finished with status " + envelope.status, "AGY_STATUS_" + envelope.status, {
          message: truncate(scrubSecrets(String(envelope.error ?? "")), 1200),
          durationMs, ...timeoutField, ...convIdField(jsonConv),
        });
      }
      if (typeof envelope.response !== "string") {
        throw new AgyError("agy JSON response is missing text", "INVALID_JSON_RESPONSE", {
          durationMs, ...timeoutField, ...convIdField(jsonConv),
        });
      }
      response = envelope.response;
    }
    const trimmed = response.trim();
    if (!trimmed) {
      throw new AgyError("agy returned empty output", "EMPTY_OUTPUT", {
        model: opts.model || TIER_MODEL[opts.tier ?? "flash-3.8-med"],
        ...timeoutField,
        durationMs,
        ...convIdField(convId),
      });
    }

    const result: AgyResult = {
      stdout: truncate(scrubSecrets(response), 100_000),
      stderr: truncate(scrubSecrets(err), 2000),
      exitCode: exit,
      durationMs,
    };
    if (jsonConversationId || convId) result.conversationId = jsonConversationId || convId;
    return result;
  } finally {
    if (opts.signal && abortHandler) {
      opts.signal.removeEventListener("abort", abortHandler);
    }
    if (watchdog) clearTimeout(watchdog);
    if (deadline) clearTimeout(deadline);
    forceKillIfRunning?.();
    cancelCapture?.();
    // Best-effort whole-directory cleanup of the per-run temp directory.
    // Never let a leftover dir break the call or leak on disk.
    await rm(logDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Build a `{ conversationId: <id> }` object to spread into a details record.
 * Returns `{}` when no ID is known so callers can spread unconditionally.
 */
function convIdField(convId: string | undefined): Record<string, unknown> {
  return convId ? { conversationId: convId } : {};
}

/**
 * Read the agy log file and extract the conversation ID, swallowing any I/O
 * or parse errors. Pure best-effort: a missing/unreadable log means "no ID".
 */
async function readConvIdFromLog(logFile: string): Promise<string | undefined> {
  try {
    const stat = await lstat(logFile);
    if (!stat.isFile()) return undefined;
    const file = Bun.file(logFile);
    const size = stat.size;
    const content = await file.slice(Math.max(0, size - 65_536), size).text();
    return parseConversationIdFromLog(content);
  } catch {
    return undefined;
  }
}

function classifyError(stderr: string, exitCode: number): AgyError | null {
  if (exitCode === 124 || exitCode === 143) {
    return new AgyError("agy print timeout", "TIMEOUT", { exitCode });
  }
  const blob = (stderr || "").toLowerCase();
  if (blob.includes("quota") || blob.includes("rate limit") || blob.includes("resource exhausted")) {
    return new AgyError("agy quota or rate limit exceeded", "QUOTA_EXHAUSTED", { exitCode });
  }
  if (blob.includes("unauthenticated") || blob.includes("unauthorized") || blob.includes("sign in") || blob.includes("authenticate")) {
    return new AgyError("agy not authenticated — run `agy` once interactively", "AUTH_REQUIRED", { exitCode });
  }
  if (blob.includes("timed out") || blob.includes("deadline exceeded") || blob.includes("print-timeout")) {
    return new AgyError("agy print timeout", "TIMEOUT", { exitCode });
  }
  if (
    blob.includes("is not recognized as a known model") ||
    blob.includes("available models") ||
    blob.includes("unknown model") || blob.includes("model not allowed") || blob.includes("model not found")
  ) {
    return new AgyError(
      "agy model not found — requested model is unavailable",
      "MODEL_NOT_FOUND",
      {
        exitCode,
        hint: "Run `agy models` to check availability for the signed-in account; models and entitlements can change.",
      }
    );
  }
  if (blob.includes("command not found") || blob.includes("agy: not found") || blob.includes("enoent")) {
    return new AgyError("agy CLI not found on PATH", "AGY_NOT_FOUND", { exitCode });
  }
  return null;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + `\n... [truncated ${text.length - max} chars]`;
}

/**
 * Best-effort secret scrubbing for stderr / logs before surfacing in results or errors.
 * Replaces common token patterns with [REDACTED].
 * Classification logic receives raw stderr.
 */
export function scrubSecrets(text: string): string {
  if (!text) return text;
  let s = text;
  // Quoted values may contain spaces and escaped quotes; redact the full value.
  s = s.replace(/(\b(?:password|passwd|pwd|token|secret|api[_-]?key|apikey|database_url|private_key|client_secret|access_token|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi, "$1[REDACTED]");
  s = s.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\/\s@]+:[^\/\s@]+@/gi, "$1[REDACTED]@");
  // Multiline private-key material, including truncated blocks.
  s = s.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, "[REDACTED]");
  s = s.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]");
  s = s.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|AIza[0-9A-Za-z_-]{6,}|xox[baprs]-[A-Za-z0-9-]{4,})\b/gi, "[REDACTED]");
  s = s.replace(/\b(?:[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD)|aws_secret_access_key|access_key|passwd|pwd)["']?\s*[:=]\s*["']?[^\s"']+/gi, "[REDACTED]");
  // Bearer tokens and Authorization headers
  s = s.replace(/\bBearer\s+[A-Za-z0-9\-._~+\/]+=*/gi, "Bearer [REDACTED]");
  s = s.replace(/Authorization:\s*Bearer\s+[^\s]+/gi, "Authorization: Bearer [REDACTED]");
  // Common provider and GitHub tokens found in pasted build logs.
  s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[A-Za-z0-9._-]{10,})\b/gi, "[REDACTED]");
  // Key-value formats; this is a best-effort filter, not a DLP guarantee.
  s = s.replace(/\b(password|token|secret|api[_-]?key|apikey|database_url|private_key|client_secret|access_token)["\']?\s*[:=]\s*["']?[^\s&"']+/gi, "$1=[REDACTED]");
  return s;
}


/** Shared redaction for exceptions not produced by the runner. */
export function redactError(err: unknown): string {
  return scrubSecrets(err instanceof Error ? err.message : String(err));
}

function redactDetails(value: unknown): unknown {
  if (typeof value === "string") return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(redactDetails);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDetails(v)]));
  return value;
}

/** Reject OS command-line overflow before spawning (Windows is particularly limited). */
export function validateCommandLength(argv: string[], platform = process.platform): void {
  if (platform === "win32") {
    // Conservatively include quotes, escaping of backslashes/quotes and NUL.
    const length = argv.reduce((sum, arg) => sum + arg.length + 3 + (arg.match(/[\\"]/g)?.length ?? 0), 1);
    if (length > 30_000) throw new AgyError("Review text exceeds Windows command-line capacity; split it into smaller excerpts", "PROMPT_TOO_LARGE");
  } else if (argv.some(arg => Buffer.byteLength(arg, "utf8") > 120_000)) {
    throw new AgyError("Review text exceeds command-line capacity; split it into smaller excerpts", "PROMPT_TOO_LARGE");
  }
}
