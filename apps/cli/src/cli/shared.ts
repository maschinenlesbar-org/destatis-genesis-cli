// Shared helpers used across CLI command groups: option parsers, credential
// resolution, the global-option -> client-option mapping, and the two
// result-rendering paths (JSON and raw download).

import { constants } from "node:buffer";
import type { Command } from "commander";
import { InvalidArgumentError } from "commander";
import { OutputError, OutputTargetError, isDirectoryMessage, logOf, reasonOf, refuseOverwrite, type CliDeps, type FileState } from "./io.js";
import { CREDENTIALS, chooseLogin } from "./credentials.js";
import { resolveLogin } from "./login.js";
import { pidsProblem, responseCapFor } from "./limits.js";
import { cleartextProblem, DEFAULT_BASE_URL, isBidiControl, type RawResponse, type RetryEvent } from "@maschinenlesbar.org/destatis-genesis-client/internal/engine";
import type { DestatisClientOptions } from "@maschinenlesbar.org/destatis-genesis-client/internal/client";
import { DestatisError, DestatisUsageError, DestatisValidationError, cutForMessage, quoteValue } from "@maschinenlesbar.org/destatis-genesis-client/internal/errors";
import {
  BASE_URL_USERINFO_PROBLEM,
  GUEST_WITH_CREDENTIALS_PROBLEM,
  NO_CREDENTIALS_PROBLEM,
  baseUrlProblem,
  CREDENTIALS_REQUIRED_PROBLEM,
  headerValueProblem,
  intRangeProblem,
  listProblem,
  nonBlankProblem,
  splitList,
  textProblem,
  tokenProblem,
  type Problem,
} from "@maschinenlesbar.org/destatis-genesis-client/internal/validate";
import type { Language } from "@maschinenlesbar.org/destatis-genesis-client/internal/params";


/** The container can't run the CLI as it is limited (limits.ts): an ERROR record of the cli area and exit 1. */
export class EnvironmentError extends DestatisError {}

/**
 * commander value-parser: a non-negative integer in plain decimal notation.
 *
 * Deliberately strict — Number() would happily coerce "0x10" (16), "1e3" (1000),
 * "0b11" (3), whitespace-padded values, and "" / "  " (both 0). We only accept an
 * unpadded run of ASCII digits so the "non-negative integer" promise holds.
 */
export function parseIntArg(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError("Expected a non-negative integer.");
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new InvalidArgumentError("Expected a non-negative integer.");
  }
  return n;
}

/** Throw the library's reason for an invalid value as a commander usage error. */
function check<T>(value: T, problem: Problem<T>): T {
  const reason = problem(value);
  if (reason !== undefined) throw new InvalidArgumentError(reason);
  return value;
}

/** commander value-parser: a non-empty (after trimming) string, for a file path (`-o`). */
export function parseNonEmpty(value: string): string {
  return check(value, nonBlankProblem);
}

/**
 * commander value-parser for `-o, --output <file>`: not blank, and `-` is stdout. Any other
 * dash-leading value is refused as the next option: `destatis hello -o --compact` wrote a
 * file named "--compact" with exit 0, because commander hands a value option the next argument
 * whatever it looks like. commander gives the parser the same string for `-o -x` and
 * `--output=-x`, so a file whose name starts with a dash is written as `./-x`.
 */
export function parseOutputPath(value: string): string {
  parseNonEmpty(value);
  if (value !== "-" && value.startsWith("-")) {
    throw new InvalidArgumentError(
      `looks like a missing value — ${quoteValue(value)} is the next option, consumed because ` +
        "this one was left without a value. For a file whose name starts with a dash, write ./-name.",
    );
  }
  return value;
}

/**
 * commander value-parser for free text (the `find` term): the library's `textProblem` (not
 * blank or only invisible, no control or format character but ZWJ/ZWNJ, no half character), as
 * a usage error before any request. The library trims and composes what it sends
 * (`normalizeText`), so the CLI passes the value on as typed.
 */
export function parseText(value: string): string {
  return check(value, textProblem);
}

/**
 * commander value-parser for a code GENESIS compares exactly (an object code, a selection, an
 * area, a year, a date, a regional or classifying variable or key): the library's
 * `tokenProblem`, as a usage error before any request. The library trims and composes what it
 * sends (`normalizeToken`).
 */
export function parseToken(value: string): string {
  return check(value, tokenProblem);
}

/**
 * commander value-parser for a comma-separated list (`--contents A,B`): split with the library's
 * `splitList`, each item checked by `listProblem` (a blank or invisible item is refused, never
 * dropped). The value goes on as typed; the library canonicalises each item.
 */
export function parseList(value: string): string {
  check(splitList(value), listProblem);
  return value;
}

/**
 * commander value-parser for --base-url: the library's `baseUrlProblem` (an
 * absolute http/https URL without userinfo, query, fragment or whitespace).
 * Rejecting at parse time yields the conventional usage exit code (2); for an
 * embedded credential the CLI adds which flags to use instead.
 */
export function parseBaseUrl(value: string): string {
  const reason = baseUrlProblem(value);
  if (reason === BASE_URL_USERINFO_PROBLEM) {
    throw new InvalidArgumentError(`${reason} Use --token-stdin, or --username with --password-stdin.`);
  }
  if (reason !== undefined) throw new InvalidArgumentError(reason);
  return value;
}

/**
 * commander value-parser for a value that ends up in an HTTP header (the
 * User-Agent): the library's `headerValueProblem` — non-blank, no control
 * characters (CR/LF included), nothing above U+00FF. Rejected here as a usage
 * error instead of Node's opaque "Invalid character in header content".
 */
export function parseHeaderValue(value: string): string {
  return check(value, headerValueProblem);
}

/**
 * Build a commander value-parser for an integer constrained to [min, max]: the
 * string is parsed here, the range is the library's rule (`intRangeProblem`).
 */
export function parseBoundedInt(min: number, max: number): (value: string) => number {
  const problem = intRangeProblem(min, max);
  return (value: string) => check(parseIntArg(value), problem);
}

export interface GlobalOptions {
  baseUrl?: string;
  guest?: boolean;
  language?: Language;
  pagelength?: number;
  timeout?: number;
  userAgent?: string;
  maxRetries?: number;
  maxResponseBytes?: number;
  compact?: boolean;
  output?: string;
  force?: boolean;
}

/** The login a run sends, or nothing. */
export type Login = Pick<DestatisClientOptions, "token" | "username" | "password">;

/** How to give one run the login, for the same messages. */
const GIVE_CREDENTIALS_HINT =
  "Set DESTATIS_API_TOKEN, or DESTATIS_USERNAME and DESTATIS_PASSWORD (or pass --token-stdin, or --username with --password-stdin)";

/** How to store the login once, as the messages that ask for credentials name it. */
export const STORE_CREDENTIALS_HINT = "store them once with `destatis config set token` (or `username` and `password`)";

/** The usage error for a run with neither credentials nor `--guest` (no silent guest access). */
export const NO_CREDENTIALS_MESSAGE =
  `No credentials. ${GIVE_CREDENTIALS_HINT}, ${STORE_CREDENTIALS_HINT}, or pass --guest to run without an account ` +
  "(guest access covers `find` only). A free account is available at https://www-genesis.destatis.de.";

/** `HTTP 503 from host: retry 1 of 3 in 2 s` (host only; whole seconds, ms under 1 s). */
export function retryMessage(event: RetryEvent): string {
  let host: string;
  try {
    host = new URL(event.url).host;
  } catch {
    host = "the server";
  }
  const why = event.status === undefined ? "connection reset" : `HTTP ${event.status}`;
  const wait = event.delayMs < 1000 ? `${event.delayMs} ms` : `${Math.round(event.delayMs / 1000)} s`;
  return `${why} from ${host}: retry ${event.retry} of ${event.maxRetries} in ${wait}`;
}

/** Build the client, rewording the library's errors about the access mode with the CLI's options. */
function createClient(deps: CliDeps, options: DestatisClientOptions): ReturnType<CliDeps["createClient"]> {
  options.onRetry = (event) => logOf(deps).warn("http", retryMessage(event));
  // Text of an answer replaced with U+FFFD (invalid bytes, a lone surrogate) is never silent.
  options.onWarning = (message) => logOf(deps).warn("api", message);
  try {
    return deps.createClient(options);
  } catch (err) {
    if (err instanceof DestatisValidationError && err.message.endsWith(NO_CREDENTIALS_PROBLEM)) {
      throw new DestatisUsageError(NO_CREDENTIALS_MESSAGE, { cause: err });
    }
    if (err instanceof DestatisValidationError && err.message.endsWith(GUEST_WITH_CREDENTIALS_PROBLEM)) {
      throw new DestatisUsageError("--guest cannot be combined with credentials.", { cause: err });
    }
    throw err;
  }
}

/** Translate resolved global CLI options and the login into client options. */
export function toClientOptions(global: GlobalOptions, login: Login): DestatisClientOptions {
  const options: DestatisClientOptions = { ...login };
  if (global.baseUrl !== undefined) options.baseUrl = global.baseUrl;
  if (global.timeout !== undefined) options.timeoutMs = global.timeout;
  if (global.userAgent !== undefined) options.userAgent = global.userAgent;
  if (global.maxRetries !== undefined) options.maxRetries = global.maxRetries;
  if (global.maxResponseBytes !== undefined) options.maxResponseBytes = global.maxResponseBytes;
  if (global.guest === true) options.guest = true;
  return options;
}

/**
 * Check `-o` before any request, so a refused target costs none: `--force` without `-o`, a
 * directory, an existing path (a dangling link too) without `--force`, and a file whose
 * directory is missing or not writable (`CliIO.parentProblem`) are usage errors
 * (`OutputTargetError`, exit 2, logged under `destatis.output`). A stream (`/dev/null`, a
 * FIFO, `/dev/stdout`, `>(…)`) needs no `--force`: it is written in place, and nothing in it
 * can be lost. `-o -` is stdout. The write checks again: a file that appears during the
 * request is not overwritten either (an `OutputError` then).
 */
export function checkOutputTarget(deps: CliDeps, global: GlobalOptions): void {
  if (global.force === true && global.output === undefined) {
    throw new OutputTargetError("--force needs --output (it only allows overwriting the -o file).");
  }
  if (!toFile(global)) return;
  let state: FileState;
  try {
    state = deps.io.fileState(global.output);
  } catch (err) {
    // A path that can't be told (EACCES on the way) is refused as that, before any request.
    throw new OutputTargetError(err instanceof Error ? err.message : String(err));
  }
  if (state === "directory") throw new OutputTargetError(isDirectoryMessage(global.output));
  if (state === "stream") return;
  if (state === "exists" && global.force !== true) throw new OutputTargetError(refuseOverwrite(global.output));
  const problem = deps.io.parentProblem?.(global.output, global.force === true);
  if (problem !== undefined) throw new OutputTargetError(problem);
}

/**
 * Write bytes to the --output file, atomically (`CliIO.writeFile`): without --force an
 * exclusive create, so a symlink (even a dangling one) or a file that appeared during the
 * request is refused too. A failure — that refusal, a directory, ENOENT, EACCES, a full
 * disk — is an `OutputError` (exit 1, logged under `destatis.output`) instead of an
 * untyped "Unexpected error: ENOENT: …"; the old file is left as it was.
 */
function writeOutputFile(deps: CliDeps, global: GlobalOptions, path: string, data: Buffer): void {
  const force = global.force === true;
  let state: FileState;
  try {
    state = deps.io.fileState(path);
  } catch (err) {
    throw new OutputError(err instanceof Error ? err.message : String(err), { cause: err });
  }
  if (state === "directory") throw new OutputError(isDirectoryMessage(path));
  try {
    deps.io.writeFile(path, data, force);
  } catch (err) {
    if (!force && (err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
      throw new OutputError(refuseOverwrite(path), { cause: err });
    }
    throw new OutputError(`Could not write to "${cutForMessage(path)}": ${reasonOf(err)}`, { cause: err });
  }
}

/** True for a UTF-16 unit `escapeControlChars` writes as `\uXXXX`. */
function escaped(c: number): boolean {
  return (c >= 0x7f && c <= 0x9f) || isBidiControl(c);
}

/** How many input characters `escapeControlChars` turns into one piece of output at a time. */
const ESCAPE_CHUNK = 1 << 16;

/** The longest string V8 makes (2^29 - 24 characters on 64-bit): a longer JSON text can't be printed at once. */
const MAX_TEXT_LENGTH = constants.MAX_STRING_LENGTH;

/**
 * Escape the characters JSON.stringify leaves raw although a terminal acts on them. It
 * escapes C0 (including ESC) but not DEL, the C1 range U+0080–U+009F (U+009B is the 8-bit
 * form of CSI) or the bidi formatting characters (isBidiControl), which reorder the text
 * that follows. The output is server data, so escape them; the result is equivalent, valid
 * JSON (these characters only occur inside strings). Checked by char code so the source
 * stays free of control bytes.
 *
 * Each such character becomes six, so the output is measured first: one longer than V8's
 * longest string is an OutputError ("too large to print"), before anything is built. Then the
 * output is built in chunks of ESCAPE_CHUNK characters, each made flat at once, and joined
 * once: one `+=` per character made a rope of 100 M pieces on an answer of DEL characters, and
 * the process died of a heap out-of-memory crash.
 */
export function escapeControlChars(json: string): string {
  let count = 0;
  for (let i = 0; i < json.length; i++) if (escaped(json.charCodeAt(i))) count++;
  if (count === 0) return json;
  const length = json.length + 5 * count;
  if (length > MAX_TEXT_LENGTH) {
    throw new OutputError(`The answer is too large to print (${length} characters once its control characters are escaped).`);
  }
  const chunks: string[] = [];
  for (let start = 0; start < json.length; start += ESCAPE_CHUNK) {
    const end = Math.min(start + ESCAPE_CHUNK, json.length);
    const parts: string[] = [];
    let from = start;
    for (let i = start; i < end; i++) {
      const c = json.charCodeAt(i);
      if (!escaped(c)) continue;
      parts.push(json.slice(from, i), "\\u" + c.toString(16).padStart(4, "0"));
      from = i + 1;
    }
    parts.push(json.slice(from, end));
    chunks.push(parts.join(""));
  }
  return chunks.join("");
}

/**
 * JSON.stringify, pretty or compact. Printing can fail two ways, both an OutputError (exit 1,
 * an ERROR record of `destatis.output`) that names the cause, never "Unexpected error":
 * - an answer nested too deeply (hostile or broken) overflows the stack: "nested too deeply";
 * - a text longer than V8's longest string ("Invalid string length"): "too large to print".
 * "try --compact" is added only when the compact form of this very answer prints: it is probed,
 * not assumed, because whether compact output survives deep nesting depends on the Node version
 * (on Node 26 only the fast path is iterative) and on the machine's stack.
 *
 * Compact output takes V8's fast path (no gap) unless the answer holds a huge string: on Node 26
 * the fast path aborts the process ("Zone Allocation failed", exit 134, a native dump on stderr)
 * on a string of some 250 MB that JSON.parse made, while the gap path (an empty gap, the same
 * text) prints it. The fast path stays the default because on Node 26 only it is iterative and
 * prints nesting the gap path refuses (~7,000 levels).
 */
function stringifyJson(value: unknown, compact: boolean): string {
  try {
    return compact ? stringifyCompact(value) : JSON.stringify(value, null, 2);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    const deep = /call stack/i.test(err.message);
    const cause = deep ? "nested too deeply" : `too large (more than ${MAX_TEXT_LENGTH} characters of JSON)`;
    const hint = !compact && compactPrints(value) ? "; try --compact" : "";
    throw new OutputError(`The answer is ${cause} to ${compact ? "print" : "pretty-print"}${hint}.`, { cause: err });
  }
}

/** Compact JSON: the fast path, or the gap path for an answer holding a huge string. */
function stringifyCompact(value: unknown): string {
  return holdsHugeString(value) ? JSON.stringify(value, null, "") : JSON.stringify(value);
}

/** Whether `--compact` prints this answer on this runtime (the hint after a failed pretty-print). */
function compactPrints(value: unknown): boolean {
  try {
    return stringifyCompact(value).length <= MAX_TEXT_LENGTH;
  } catch {
    return false;
  }
}

/** A string or key this long sends --compact through the gap path: a quarter of where Node 26's fast path aborts. */
const HUGE_STRING_LENGTH = 64 * 1024 * 1024;

/**
 * Whether `value` holds a string or key of HUGE_STRING_LENGTH or more. Iterative, so nesting
 * costs no stack, linear, and without an allocation per value: an array is walked by index, an
 * object by `for…in` (own keys only: an answer's objects have none inherited), and only nested
 * objects and arrays are kept for later. (`Object.entries` made a pair per element: on an array
 * of 48M numbers that took 7 GB and crashed.)
 */
function holdsHugeString(value: unknown): boolean {
  if (typeof value === "string") return value.length >= HUGE_STRING_LENGTH;
  const pending: object[] = [];
  if (typeof value === "object" && value !== null) pending.push(value);
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) {
        const element: unknown = item[i];
        if (typeof element === "string") {
          if (element.length >= HUGE_STRING_LENGTH) return true;
        } else if (typeof element === "object" && element !== null) pending.push(element);
      }
      continue;
    }
    const record = item as Record<string, unknown>;
    for (const key in record) {
      if (key.length >= HUGE_STRING_LENGTH) return true;
      const element = record[key];
      if (typeof element === "string") {
        if (element.length >= HUGE_STRING_LENGTH) return true;
      } else if (typeof element === "object" && element !== null) pending.push(element);
    }
  }
  return false;
}

/**
 * True when --output names a file. `-o -` means stdout, as in other CLIs (P12): it used
 * to create a file named "-".
 */
function toFile(global: GlobalOptions): global is GlobalOptions & { output: string } {
  return typeof global.output === "string" && global.output !== "-";
}

/**
 * Render a JSON value, pretty by default and compact with --compact. Writes to
 * the file given by --output (with a short stderr confirmation so stdout stays
 * clean for piping), or to stdout otherwise.
 */
export function renderJson(deps: CliDeps, global: GlobalOptions, value: unknown): void {
  const text = escapeControlChars(stringifyJson(value, global.compact === true));
  if (toFile(global)) {
    const data = Buffer.from(text + "\n", "utf8");
    writeOutputFile(deps, global, global.output, data);
    logOf(deps).info("output", `Wrote ${data.length} bytes to ${global.output}`);
  } else {
    deps.io.out(text);
  }
}

/**
 * Render a raw (binary/text) download. Writes to the file given by --output, or
 * to stdout otherwise. Prints a short confirmation to stderr when writing a file
 * so stdout stays clean for piping. The confirmation reports the server's
 * Content-Type so the user can tell what the bytes actually are (e.g. a ZIP).
 */
export function renderRaw(deps: CliDeps, global: GlobalOptions, response: RawResponse): void {
  // Server text: sanitised by the engine, and cut here like every quoted value.
  const typeNote = response.contentType ? ` (Content-Type: ${cutForMessage(response.contentType)})` : "";
  if (toFile(global)) {
    writeOutputFile(deps, global, global.output, response.data);
    logOf(deps).info("output", `Wrote ${response.data.length} bytes to ${global.output}${typeNote}`);
  } else {
    deps.io.outBinary(response.data);
    logOf(deps).info("output", `Wrote ${response.data.length} bytes to stdout${typeNote}`);
  }
}

export interface ActionContext {
  client: ReturnType<CliDeps["createClient"]>;
  global: GlobalOptions;
  /** This command's own parsed options. */
  opts: Record<string, unknown>;
}

/** The root program: credential options and their sources live on it. */
function rootCommand(command: Command): Command {
  let c = command;
  while (c.parent) c = c.parent;
  return c;
}

/**
 * Warn (once per run, a WARN record of `destatis.http`) when the requests go to a remote host over plain
 * `http:` (P20): the library's `cleartextProblem` for the effective base URL
 * (`--base-url`, else the default), naming what travels with them — "the token" or
 * "the login" (username and password) when the command sends credentials. Called
 * after the options and credentials are checked, right before the command's first
 * request, so help, `--version` and usage errors never warn. Never prints a value.
 */
function warnCleartext(deps: CliDeps, global: GlobalOptions, login: Login): void {
  const secrets = login.token !== undefined ? ["the token"] : login.username !== undefined ? ["the login"] : [];
  const problem = cleartextProblem(global.baseUrl ?? DEFAULT_BASE_URL, secrets);
  if (problem !== undefined) logOf(deps).warn("http", problem);
}

/**
 * Run a command body, rewording the library's "this endpoint needs an account"
 * error with the flags and env vars that supply credentials, and the signup URL.
 */
async function withCredentialsHint(body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    if (err instanceof DestatisValidationError && err.message.endsWith(CREDENTIALS_REQUIRED_PROBLEM)) {
      throw new DestatisUsageError(
        `This command needs credentials. ${GIVE_CREDENTIALS_HINT}, or ${STORE_CREDENTIALS_HINT}. ` +
          "A free account is available at https://www-genesis.destatis.de.",
        { cause: err },
      );
    }
    throw err;
  }
}

/** The command as typed after the program name (`catalogue tables`, `logincheck`). */
function commandPath(command: Command): string {
  const names: string[] = [];
  for (let c: Command | null = command; c?.parent; c = c.parent) names.unshift(c.name());
  return names.join(" ");
}

/**
 * `--guest` is an explicit choice of anonymous access, so a credential given to the run next to it (a
 * flag, a set variable) is a contradiction, not something to pick from: a usage error naming the
 * flags and variables (never their values). Stored ones are not read as guest.
 */
function checkGuestAlone(deps: CliDeps, global: GlobalOptions, root: Command): void {
  if (global.guest !== true) return;
  const options = root.opts<Record<string, unknown>>();
  const given = CREDENTIALS.flatMap(({ name, flag, env }) => {
    if (options[name] !== undefined) return [flag];
    if (options[`${name}Stdin`] === true) return [`${flag}-stdin`];
    return [env, `${env}_FILE`].filter((variable) => (deps.env?.[variable] ?? "").trim() !== "");
  });
  if (given.length > 0) {
    throw new DestatisUsageError(
      `--guest cannot be combined with credentials (${given.join(", ")} set). ` +
        "Drop --guest to use them, or unset them to run as guest.",
    );
  }
}

/**
 * Wrap an async command action with credential resolution and client
 * construction. The callback receives a context (client + resolved global
 * options + this command's options) and the positional args.
 *
 * Access is explicit (no silent guest): a command that sends credentials runs with
 * credentials (any source) or with `--guest`; neither is a usage error
 * naming both ways (the library's `NO_CREDENTIALS_PROBLEM`, reworded), and so is
 * `--guest` together with a credential. `options.guest` marks the commands guest
 * access covers (`find`); any other is refused with `--guest` before any request.
 * `options.credentials: false` is a command that sends none (`hello`): it needs
 * neither, but still refuses `--guest` with a credential.
 *
 * Commander invokes actions as (arg1, ..., argN, options, command); we slice off
 * the trailing options object and command instance to recover the positionals.
 */
export function action(
  deps: CliDeps,
  fn: (ctx: ActionContext, positionals: string[]) => Promise<void>,
  options: { credentials?: boolean; guest?: boolean } = {},
): (...args: unknown[]) => Promise<void> {
  return async (...args: unknown[]) => {
    const command = args[args.length - 1] as Command;
    const positionals = args.slice(0, Math.max(0, args.length - 2)) as string[];
    const global = command.optsWithGlobals() as GlobalOptions;
    const root = rootCommand(command);
    // A refused -o target is a usage error before anything else happens.
    checkOutputTarget(deps, global);
    // In a container: under a pids limit Node can't work with, refuse before any request; under a
    // memory limit the 100 MiB default can't be held, so cap by the memory instead (an oversized
    // answer is then the cap's error, not an OOM kill). An explicit --max-response-bytes wins.
    const limits = deps.limits?.() ?? {};
    const problem = pidsProblem(limits);
    if (problem !== undefined) throw new EnvironmentError(problem);
    const given = command.getOptionValueSourceWithGlobals("maxResponseBytes");
    const memory = given === undefined || given === "default" ? limits.memoryBytes : undefined;
    const capped = (options: DestatisClientOptions): DestatisClientOptions =>
      memory === undefined ? options : { ...options, maxResponseBytes: responseCapFor(memory) };
    checkGuestAlone(deps, global, root);
    // A command that sends no credentials (`hello`) neither reads nor checks them, so
    // a malformed or half-set variable can't stop it. It always runs as guest.
    if (options.credentials === false) {
      const client = createClient(deps, capped({ ...toClientOptions(global, {}), guest: true }));
      warnCleartext(deps, global, {});
      await fn({ client, global, opts: command.opts() }, positionals);
      return;
    }
    if (global.guest === true && options.guest !== true) {
      throw new DestatisUsageError(
        `\`${commandPath(command)}\` needs an account; --guest covers \`find\` only. ` +
          `${GIVE_CREDENTIALS_HINT}, or ${STORE_CREDENTIALS_HINT}.`,
      );
    }
    // One login from one place (`resolveCredentials`), checked before any request: a later source is
    // not read when an earlier one gives any credential, so a problem with it never stops the run.
    // `--guest` reads none.
    const login: Login = global.guest === true ? {} : ((await resolveLogin(deps, command, chooseLogin))?.values ?? {});
    // Neither a login nor --guest: the library refuses, and the error is reworded (exit 2).
    const client = createClient(deps, capped(toClientOptions(global, login)));
    warnCleartext(deps, global, login);
    await withCredentialsHint(() => fn({ client, global, opts: command.opts() }, positionals));
  };
}

/** Common list-request params derived from global options (language, pagelength). */
export function commonListParams(global: GlobalOptions): { language?: Language; pagelength?: number } {
  const params: { language?: Language; pagelength?: number } = {};
  if (global.language !== undefined) params.language = global.language;
  if (global.pagelength !== undefined) params.pagelength = global.pagelength;
  return params;
}
