// How the MCP server reaches this repository's client. The server's generic files (server.ts,
// limiter.ts, config.ts, run.ts, result.ts, credentials.ts, auth.ts: the kit, the same in every
// repository) import the client only through this file, under the names below; the names on the
// right are this client's. Per repository, like tools.ts: a client whose names or functions differ
// adapts here.
//
// GENESIS needs a personal account: a token, or a username and password. No login is bundled and
// none is taken from argv: `findCredentials` (the kit's hook, credentials.ts) takes it, at the first
// tool call, from DESTATIS_API_TOKEN or DESTATIS_USERNAME + DESTATIS_PASSWORD (or the files their
// _FILE forms name), else from $CREDENTIALS_DIRECTORY, else from the credentials file `destatis config set` writes. One login, never pieced together from two places.
// Because the server calls GENESIS with that account, it serves HTTP only with a bearer token
// (`HTTP_NEEDS_AUTH_TOKEN`, auth.ts): a personal account must not become an open endpoint.

import { CredentialStore, resolveCredentials } from "@maschinenlesbar.org/destatis-genesis-client/internal/credentials";
import { chooseLogin } from "@maschinenlesbar.org/destatis-genesis-client/internal/credentials-spec";
import { DEFAULT_BASE_URL, DestatisValidationError } from "@maschinenlesbar.org/destatis-genesis-client";
import type { CredentialContext, FoundCredentials } from "./credentials.js";

export {
  DestatisClient as Client,
  DestatisError as ClientError,
  DestatisNetworkError as NetworkError,
  baseUrlProblem,
  DEFAULT_BASE_URL,
  MAX_TIMEOUT_MS,
  nodeHttpTransport,
  type HttpRequest,
  type HttpResponse,
  type Transport,
} from "@maschinenlesbar.org/destatis-genesis-client";
export { sizeLimitMessage } from "@maschinenlesbar.org/destatis-genesis-client/internal/http";
export { cutText, toWellFormed } from "@maschinenlesbar.org/destatis-genesis-client/internal/errors";

/** The REST API's path under the host: every endpoint is below it. */
export const API_PATH = "/genesisWS/rest/2020";

/** The API's base URL as a result's `source` starts with it (`--base-url`, else the default, and the API's path). */
export function apiBase(baseUrl: string | undefined): string {
  return `${(baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")}${API_PATH}`;
}

/**
 * The client refuses to be built without a login; `guest: true` builds one without. The kit
 * (config.ts) builds such a client once at start, only to check the options the server passes to
 * every client (`--base-url`, `--user-agent`); the server itself never runs as guest.
 */
export const CHECK_CLIENT_OPTIONS = { guest: true };

/** The server calls GENESIS with a personal account: HTTP only with a bearer token (auth.ts). */
export const HTTP_NEEDS_AUTH_TOKEN = true;

/** How to give the server a login, for the messages. */
const HOW =
  "Set DESTATIS_API_TOKEN, or DESTATIS_USERNAME and DESTATIS_PASSWORD (or each with _FILE, naming a file that holds it), in the server's environment " +
  "(the MCP client's config for this server), or store the login once with `destatis config set token` (or `username` and `password`). " +
  "A free account: https://www-genesis.destatis.de. The server takes no login on its command line; restart it after changing the login.";

/**
 * The GENESIS login, as the CLI finds it: the DESTATIS_* variables of the server's environment (what
 * an MCP client's config sets) or the files their _FILE forms name, else $CREDENTIALS_DIRECTORY
 * (systemd), else the credentials file (`destatis config`; only when the server runs from its bin).
 * A source is used whole: a token, or a username and password, never both and never half a pair, and
 * never one field from each place. A value that cannot be used is an error naming where it came from,
 * never the value. Passwords are used exactly as given (not trimmed). Every value is a secret of the
 * server from here on.
 */
export async function findCredentials(context: CredentialContext): Promise<FoundCredentials> {
  const secrets: string[] = [];
  const found = await resolveCredentials({
    env: context.env,
    store: context.credentialsFile ? CredentialStore.fromEnv(context.env) : undefined,
    choose: chooseLogin,
    onSecret: (value) => secrets.push(value),
    // The server's stderr is its log, and nobody could answer a prompt there.
    helper: { stderr: "ignore" },
  });
  if (found === undefined) throw new DestatisValidationError(`No GENESIS login. ${HOW}`);
  const wheres = [...new Set(Object.values(found.places).map(({ where }) => where))];
  return { clientOptions: found.values, secrets, source: `the GENESIS ${Object.keys(found.values).join(" and ")} from ${wheres.join(" and ")}` };
}
