// What credentials.ts (the kit) needs to know about this API: its credentials, their variables and
// flags, and the names messages use. Per repository.

import type { CredentialLookup, CredentialSpec } from "./credentials.js";
import { DestatisUsageError } from "./errors.js";
import { credentialProblem as problem } from "./validate.js";

export { DestatisError as ClientError, DestatisUsageError as UsageError } from "./errors.js";

/** The CLI's command, as messages name it (`destatis config set …`), in the MCP server too. */
export const PROGRAM = "destatis";

/** The directory of the credentials file, below $XDG_CONFIG_HOME or ~/.config. */
export const CONFIG_DIR_NAME = "destatis-genesis";

/** What the credentials are, in the middle of a sentence. */
export const SUBJECT = "the GENESIS-Online login";

/** An example of piping a value into `config set`, for its help. */
export const PIPE_EXAMPLE = "destatis config set token < token.txt";

/** A login's values are sent exactly as given: a password's spaces belong to it. */
export const CREDENTIALS: readonly CredentialSpec[] = [
  { name: "token", env: "DESTATIS_API_TOKEN", flag: "--token", argv: "deprecated", kind: "login", problem },
  { name: "username", env: "DESTATIS_USERNAME", flag: "--username", argv: "value", kind: "login", problem },
  { name: "password", env: "DESTATIS_PASSWORD", flag: "--password", argv: "deprecated", kind: "login", problem },
];

/**
 * One login, in the CLI and the MCP server: a token, or a username and a password. Which of two
 * logins is meant can't be told, so both together are an error, and so is half a pair.
 */
export const chooseLogin: NonNullable<CredentialLookup["choose"]> = (places, origin) => {
  const { token, username, password } = places;
  const stored = origin === "file";
  const set = Object.entries(places).map(([name, { where }]) => (stored ? `the stored ${name}` : where));
  if (token !== undefined && (username !== undefined || password !== undefined)) {
    throw new DestatisUsageError(
      `A token cannot be combined with a username/password (set: ${set.join(", ")}): one login only. ` +
        (stored
          ? "Remove the stored one you don't use: `destatis config unset token` (or `username` and `password`)."
          : "Leave out the token, or the username and password."),
    );
  }
  if (token === undefined && (username === undefined || password === undefined)) {
    const missing = username === undefined ? "username" : "password";
    throw new DestatisUsageError(
      `A login is a username and a password, or a token. Set: ${set.join(", ")} only; the ${missing} is missing. ` +
        (stored
          ? `\`destatis config set ${missing}\` stores it.`
          : "The credentials file is not read while a flag, a variable or a mounted file gives a credential."),
    );
  }
  return Object.keys(places);
};
