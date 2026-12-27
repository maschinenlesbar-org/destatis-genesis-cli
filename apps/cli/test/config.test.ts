// `destatis config` and the credentials file: the GENESIS login kept apart from argv
// and the environment, the same mechanism as openka-cli's `ka config`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { run } from "../src/cli/run.js";
import { DestatisClient } from "@maschinenlesbar.org/destatis-genesis-client/internal/client";
import { DestatisError } from "@maschinenlesbar.org/destatis-genesis-client/internal/errors";
import type { CliDeps } from "../src/cli/io.js";
import { readSecretFrom, CredentialStore, credentialProblem, maskCredential, resolveCredentialsPath } from "../src/cli/credentials.js";
import type { HttpRequest, HttpResponse } from "@maschinenlesbar.org/destatis-genesis-client/internal/http";
import { makeMockTransport, jsonResponse, untimed } from "./helpers.js";
import * as fx from "@maschinenlesbar.org/destatis-genesis-client/test/fixtures";

const TOKEN = "0123456789abcdef0123456789abcdef";
const USERNAME = "alice.example";
/** Spaces inside: GENESIS and an HTTP header take them, so the store does too. */
const PASSWORD = "correct horse battery";
const VALUES: Record<string, string> = { token: TOKEN, username: USERNAME, password: PASSWORD };

/**
 * A CLI whose credentials file lives in a temporary directory, whose secret prompt
 * answers `secret`, and whose transport answers `responder` (logincheck's echo by
 * default) and never reaches the network.
 */
function makeCli(
  options: {
    env?: Record<string, string | undefined>;
    secret?: string;
    credentials?: boolean;
    responder?: (req: HttpRequest) => HttpResponse;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "destatis-config-"));
  const store = new CredentialStore(join(dir, "destatis-genesis", "credentials"));
  const out: string[] = [];
  const err: string[] = [];
  // Each helloworld endpoint's own answer, a search result for everything else.
  const mt = makeMockTransport(
    options.responder ??
      ((req) =>
        jsonResponse(req.url.includes("/logincheck") ? fx.loginOk : req.url.includes("/whoami") ? fx.whoami : fx.findResult)),
  );
  const deps: CliDeps = {
    io: {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      writeFile: () => undefined,
      fileState: () => "absent" as const,
      outBinary: () => undefined,
      ...(options.secret === undefined ? {} : { readSecret: async () => options.secret as string }),
    },
    createClient: (opts) => new DestatisClient({ ...opts, transport: mt.transport }),
    env: options.env ?? {},
    ...(options.credentials === false ? {} : { credentials: () => store }),
  };
  return { deps, out, err, mt, store, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

for (const name of ["token", "username", "password"]) {
  test(`config set ${name} stores the value from the prompt, mode 0600 in a 0700 directory, and shows it masked`, async () => {
    const value = VALUES[name] as string;
    // Only the 32-character token shows its ends; the username is shorter than 20, and a password never shows.
    const masked = name === "token" ? `${value.slice(0, 4)}…${value.slice(-4)}` : "****";
    const cli = makeCli({ secret: value });
    try {
      assert.equal(await run(["config", "set", name], cli.deps), 0, cli.err.join("\n"));
      assert.equal(cli.store.stored(name)?.value, value);
      assert.equal(statSync(cli.store.path).mode & 0o777, 0o600);
      assert.equal(statSync(join(cli.dir, "destatis-genesis")).mode & 0o777, 0o700);
      assert.ok(cli.err.join("\n").includes(`Stored ${name} (${masked}) in `), cli.err.join("\n"));
      assert.ok(!(cli.err.join("\n") + cli.out.join("\n")).includes(value));

      cli.out.length = 0;
      assert.equal(await run(["config", "get", name], cli.deps), 0);
      assert.deepEqual(cli.out, [masked]);
      cli.out.length = 0;
      assert.equal(await run(["config", "get", name, "--reveal"], cli.deps), 0);
      assert.deepEqual(cli.out, [value]);
      cli.out.length = 0;
      assert.equal(await run(["config", "list"], cli.deps), 0);
      assert.deepEqual(cli.out, [`${name}  ${masked}`]);
      assert.match(untimed(cli.err.join("\n")), /^INFO  \[destatis\.config\] Credentials file: .*destatis-genesis\/credentials/m);

      assert.equal(await run(["config", "unset", name], cli.deps), 0);
      assert.equal(cli.store.stored(name)?.value, undefined);
      assert.equal(await run(["config", "unset", name], cli.deps), 1);
      assert.equal(await run(["config", "get", name], cli.deps), 1);
    } finally {
      cli.cleanup();
    }
  });
}

test("config list shows every stored credential, sorted and masked", async () => {
  const cli = makeCli();
  try {
    cli.store.set("username", USERNAME);
    cli.store.set("password", PASSWORD);
    assert.equal(await run(["config", "list"], cli.deps), 0);
    assert.deepEqual(cli.out, ["password  ****", "username  ****"]);
  } finally {
    cli.cleanup();
  }
});

test("config set never takes the value from the command line, and never repeats it", async () => {
  for (const [name, value] of [["token", TOKEN], ["password", "s3cr3t-Passw0rd"], ["username", "alice.example"]] as const) {
    const cli = makeCli({ secret: value });
    try {
      assert.equal(await run(["config", "set", name, value], cli.deps), 2, name);
      const err = cli.err.join("\n");
      assert.match(err, /takes the name only/);
      assert.ok(!err.includes(value), err);
      assert.equal(cli.store.stored(name)?.value, undefined);
    } finally {
      cli.cleanup();
    }
  }
  const cli = makeCli({ secret: TOKEN });
  try {
    assert.equal(await run(["config", "set", "api-key"], cli.deps), 2, "an unknown name");
    assert.equal(cli.store.names().length, 0);
  } finally {
    cli.cleanup();
  }
});

test("config set without a way to read a secret refuses, and stores nothing", async () => {
  const cli = makeCli();
  try {
    assert.equal(await run(["config", "set", "token"], cli.deps), 2);
    assert.match(cli.err.join("\n"), /No way to read a secret here/);
    assert.equal(cli.store.stored("token"), undefined);
  } finally {
    cli.cleanup();
  }
});

test("config set refuses a blank value, a line break, or what the library refuses — and stores nothing", async () => {
  for (const secret of ["", "   ", "\n", "two\nlines", "tab\u0000nul", " leading", "trailing ", "snow☃man"]) {
    const cli = makeCli({ secret });
    try {
      assert.equal(await run(["config", "set", "password"], cli.deps), 2, JSON.stringify(secret));
      assert.match(cli.err.join("\n"), /Nothing was stored/);
      assert.equal(cli.store.stored("password"), undefined);
    } finally {
      cli.cleanup();
    }
  }
});

test("a password with spaces or a tab inside is stored and sent as it is", async () => {
  for (const secret of [PASSWORD, "tab\there-1234"]) {
    const cli = makeCli({ secret });
    try {
      assert.equal(await run(["config", "set", "password"], cli.deps), 0, JSON.stringify(secret));
      cli.store.set("username", USERNAME);
      assert.equal(await run(["logincheck"], cli.deps), 0, cli.err.join("\n"));
      assert.equal(cli.mt.last().headers?.["password"], secret);
    } finally {
      cli.cleanup();
    }
  }
});

test("a stored token is sent when no flag and no variable gives a credential", async () => {
  const cli = makeCli();
  try {
    cli.store.set("token", TOKEN);
    assert.equal(await run(["logincheck"], cli.deps), 0, cli.err.join("\n"));
    assert.equal(cli.mt.last().headers?.["username"], TOKEN);
    assert.equal(cli.mt.last().headers?.["password"], undefined);
  } finally {
    cli.cleanup();
  }
});

test("a stored username and password are sent when no flag and no variable gives a credential", async () => {
  const cli = makeCli();
  try {
    cli.store.set("username", USERNAME);
    cli.store.set("password", PASSWORD);
    assert.equal(await run(["find", "x"], cli.deps), 0, cli.err.join("\n"));
    assert.equal(cli.mt.last().headers?.["username"], USERNAME);
    assert.equal(cli.mt.last().headers?.["password"], PASSWORD);
  } finally {
    cli.cleanup();
  }
});

test("flags and variables come first, as a whole: the file is not read when they give any credential", async () => {
  const cli = makeCli();
  try {
    cli.store.set("username", USERNAME);
    cli.store.set("password", PASSWORD);
    // A token from a flag or a variable next to a stored login: no conflict, the file is not read.
    assert.equal(await run(["--token", TOKEN, "logincheck"], cli.deps), 0, cli.err.join("\n"));
    assert.equal(cli.mt.last().headers?.["username"], TOKEN);
    assert.equal(cli.mt.last().headers?.["password"], undefined);
    const viaEnv = { ...cli.deps, env: { DESTATIS_API_TOKEN: TOKEN } };
    assert.equal(await run(["logincheck"], viaEnv), 0, cli.err.join("\n"));
    assert.equal(cli.mt.last().headers?.["username"], TOKEN);
    // A login from the variables beats the stored one.
    const envLogin = { ...cli.deps, env: { DESTATIS_USERNAME: "envuser123", DESTATIS_PASSWORD: "envpass123" } };
    assert.equal(await run(["logincheck"], envLogin), 0);
    assert.equal(cli.mt.last().headers?.["username"], "envuser123");
    assert.equal(cli.mt.last().headers?.["password"], "envpass123");
  } finally {
    cli.cleanup();
  }
});

test("half a login from the variables is not completed from the file", async () => {
  const cli = makeCli({ env: { DESTATIS_USERNAME: "envuser123" } });
  try {
    cli.store.set("password", PASSWORD);
    cli.store.set("token", TOKEN);
    assert.equal(await run(["logincheck"], cli.deps), 2);
    assert.equal(cli.mt.calls.length, 0);
    const err = untimed(cli.err.join("\n"));
    assert.match(
      err,
      /^ERROR \[destatis\.cli\] A login is a username and a password, or a token\. Set: DESTATIS_USERNAME only; the password is missing\. The credentials file is not read while a flag, a variable or a mounted file gives a credential\.$/m,
    );
    assert.ok(!err.includes(PASSWORD) && !err.includes(TOKEN));
  } finally {
    cli.cleanup();
  }
});

test("half a login names where it came from, and that the credentials file is not read then (01-1)", async () => {
  const cli = makeCli();
  try {
    // A flag's half next to a full stored login.
    cli.store.set("username", USERNAME);
    cli.store.set("password", PASSWORD);
    assert.equal(await run(["--password", "flagpw123", "logincheck"], cli.deps), 2);
    assert.match(cli.err.join("\n"), /Set: --password only; the username is missing\. The credentials file is not read while a flag, a variable or a mounted file gives a credential\./);
    assert.equal(cli.mt.calls.length, 0);
    // No stored login: the same.
    cli.err.length = 0;
    cli.store.unset("username");
    cli.store.unset("password");
    assert.equal(await run(["logincheck"], { ...cli.deps, env: { DESTATIS_USERNAME: "envuser123" } }), 2);
    assert.match(cli.err.join("\n"), /Set: DESTATIS_USERNAME only; the password is missing\./);
    // A credentials file that cannot be read does not stop the message.
    cli.err.length = 0;
    cli.store.set("token", TOKEN);
    chmodSync(cli.store.path, 0o644);
    assert.equal(await run(["logincheck"], { ...cli.deps, env: { DESTATIS_PASSWORD: "envpass123" } }), 2);
    assert.match(cli.err.join("\n"), /Set: DESTATIS_PASSWORD only; the username is missing\./);
  } finally {
    cli.cleanup();
  }
});

test("the file's own login follows the same rules: a token with a login, or half a pair, is a usage error", async () => {
  const cli = makeCli();
  try {
    cli.store.set("token", TOKEN);
    cli.store.set("username", USERNAME);
    assert.equal(await run(["logincheck"], cli.deps), 2);
    assert.equal(cli.mt.calls.length, 0);
    assert.match(cli.err.join("\n"), /A token cannot be combined with a username\/password \(set: the stored token, the stored username\): one login only\..*destatis config unset/);
    cli.err.length = 0;
    cli.store.unset("token");
    assert.equal(await run(["logincheck"], cli.deps), 2);
    assert.equal(cli.mt.calls.length, 0);
    assert.match(cli.err.join("\n"), /Set: the stored username only; the password is missing\. `destatis config set password` stores it\./);
    assert.ok(!cli.err.join("\n").includes(USERNAME));
  } finally {
    cli.cleanup();
  }
});

test("a credential read from the file is redacted when the server echoes it back", async () => {
  const cli = makeCli({ responder: () => jsonResponse({ ...fx.loginOk, Username: TOKEN }) });
  try {
    cli.store.set("token", TOKEN);
    assert.equal(await run(["logincheck"], cli.deps), 0);
    assert.ok(!cli.out.join("\n").includes(TOKEN), cli.out.join("\n"));
    assert.match(cli.out.join("\n"), /"Username": "\*\*\*"/);
  } finally {
    cli.cleanup();
  }
});

test("a credentials file others can read is refused, and only when it is needed", async () => {
  const cli = makeCli();
  try {
    cli.store.set("token", TOKEN);
    chmodSync(cli.store.path, 0o644);
    assert.equal(await run(["logincheck"], cli.deps), 1);
    assert.match(cli.err.join("\n"), /can be read by others \(mode 644\).*chmod 600/);
    assert.equal(cli.mt.calls.length, 0);
    // A login given another way, --guest and hello do not read the file at all.
    assert.equal(await run(["--token", TOKEN, "logincheck"], cli.deps), 0);
    assert.equal(await run(["logincheck"], { ...cli.deps, env: { DESTATIS_API_TOKEN: TOKEN } }), 0);
    assert.equal(await run(["--guest", "find", "x"], cli.deps), 0);
    assert.equal(await run(["hello"], cli.deps), 0);
  } finally {
    cli.cleanup();
  }
});

test("--guest ignores a stored login rather than refusing it", async () => {
  const cli = makeCli({ responder: () => jsonResponse(fx.findResult) });
  try {
    cli.store.set("token", TOKEN);
    assert.equal(await run(["--guest", "find", "x"], cli.deps), 0, cli.err.join("\n"));
    assert.notEqual(cli.mt.last().headers?.["username"], TOKEN);
  } finally {
    cli.cleanup();
  }
});

test("--guest refuses a login piped in or named by a _FILE variable, without reading either", async () => {
  for (const [argv, env, named] of [
    [["--guest", "--token-stdin", "find", "x"], {}, "--token-stdin"],
    [["--guest", "find", "x"], { DESTATIS_PASSWORD_FILE: "/nonexistent/secret" }, "DESTATIS_PASSWORD_FILE"],
  ] as const) {
    const cli = makeCli({ env });
    cli.deps.io.readPiped = () => assert.fail("stdin was read");
    try {
      assert.equal(await run([...argv], cli.deps), 2);
      assert.ok(cli.err.join("\n").includes(`--guest cannot be combined with credentials (${named} set)`), cli.err.join("\n"));
      assert.equal(cli.mt.calls.length, 0);
    } finally {
      cli.cleanup();
    }
  }
});

test("deps without a credentials store never read a credentials file", async () => {
  const cli = makeCli({ credentials: false, env: { XDG_CONFIG_HOME: "/nonexistent" } });
  try {
    assert.equal(await run(["logincheck"], cli.deps), 2);
    assert.match(cli.err.join("\n"), /No credentials\./);
    assert.equal(cli.mt.calls.length, 0);
    assert.equal(await run(["config", "list"], cli.deps), 1);
    assert.match(cli.err.join("\n"), /built without a credentials file/);
  } finally {
    cli.cleanup();
  }
});

test("the messages that ask for credentials name destatis config set", async () => {
  const cli = makeCli({ responder: () => jsonResponse(fx.flatNotAuthorized, 401) });
  try {
    assert.equal(await run(["--guest", "find", "x"], cli.deps), 1);
    assert.match(untimed(cli.err.join("\n")), /^INFO  \[destatis\.api\] GENESIS refused the request without credentials\..*`destatis config set token`/m);
    cli.err.length = 0;
    cli.store.set("token", TOKEN);
    assert.equal(await run(["logincheck"], cli.deps), 1);
    assert.match(untimed(cli.err.join("\n")), /^INFO  \[destatis\.api\] check your credentials .*`destatis config list`/m);
  } finally {
    cli.cleanup();
  }
});

test("the credentials file: where it is, what it refuses, and how it masks", () => {
  assert.equal(resolveCredentialsPath({ XDG_CONFIG_HOME: "/x" }), "/x/destatis-genesis/credentials");
  assert.equal(resolveCredentialsPath({ XDG_CONFIG_HOME: "relative", HOME: "/home/me" }), "/home/me/.config/destatis-genesis/credentials");
  assert.equal(resolveCredentialsPath({ XDG_CONFIG_HOME: "  ", HOME: "/home/me" }), "/home/me/.config/destatis-genesis/credentials");
  assert.equal(maskCredential("short", "token"), "****");
  assert.equal(maskCredential(TOKEN, "token"), "0123…cdef");
  assert.equal(credentialProblem("password", "with spaces inside"), undefined);
  assert.match(credentialProblem("password", "a\r\nb") ?? "", /line break/);
  const dir = mkdtempSync(join(tmpdir(), "destatis-store-"));
  try {
    const path = join(dir, "credentials");
    writeFileSync(path, "{ not json", { mode: 0o600 });
    assert.throws(() => new CredentialStore(path).stored("token")?.value, /not valid JSON/);
    writeFileSync(path, JSON.stringify({ token: 5 }), { mode: 0o600 });
    assert.throws(() => new CredentialStore(path).stored("token")?.value, /not an object of names and strings/);
    writeFileSync(path, JSON.stringify(["token"]), { mode: 0o600 });
    assert.throws(() => new CredentialStore(path).stored("token")?.value, /not an object of names and strings/);
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "real", "credentials"), JSON.stringify({ token: TOKEN }), { mode: 0o600 });
    symlinkSync(join(dir, "real", "credentials"), join(dir, "link"));
    // A link is named as one, with the fix: the file itself in its place, or the login stored again.
    assert.throws(() => new CredentialStore(join(dir, "link")).stored("token")?.value, (err: Error) => {
      assert.match(err.message, /link is a symbolic link; a credentials file is never read through a link/);
      assert.match(err.message, /replace the link with the file itself, or remove it and store token, username, password again with `destatis config set`/);
      return true;
    });
    assert.throws(() => new CredentialStore(join(dir, "real")).stored("token")?.value, /real is not a regular file; it cannot be the credentials file/);
    const store = new CredentialStore(join(dir, "fresh", "credentials"));
    store.set("token", TOKEN);
    store.set("password", PASSWORD);
    assert.deepEqual(JSON.parse(readFileSync(store.path, "utf8")), { password: PASSWORD, token: TOKEN });
    assert.throws(() => store.set("API TOKEN", TOKEN), /Not a credential name/);
    assert.throws(() => store.set("token", " \n"), /empty/);
    // The last unset removes the file.
    store.unset("token");
    store.unset("password");
    assert.throws(() => statSync(store.path), /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stored value the library would refuse fails the run with exit 1, naming the credential, not its value", async () => {
  const cli = makeCli();
  try {
    mkdirSync(join(cli.dir, "destatis-genesis"), { mode: 0o700 });
    writeFileSync(cli.store.path, JSON.stringify({ token: ` ${TOKEN}` }), { mode: 0o600 });
    assert.equal(await run(["logincheck"], cli.deps), 1);
    const err = cli.err.join("\n");
    assert.match(err, /The token stored in .* cannot be used: .*destatis config set token/);
    assert.ok(!err.includes(TOKEN));
    assert.equal(cli.mt.calls.length, 0);
  } finally {
    cli.cleanup();
  }
});

test("a secret piped in is read whole, one trailing newline dropped", async () => {
  assert.equal(await readSecretFrom(Readable.from([`${PASSWORD}\n`]), { write: () => true }, "password: "), PASSWORD);
  assert.equal(await readSecretFrom(Readable.from([TOKEN.slice(0, 16), `${TOKEN.slice(16)}\r\n`]), { write: () => true }, "token: "), TOKEN);
});

test("maskCredential: a value shows its ends only from 20 characters, a password never (C7)", () => {
  assert.equal(maskCredential("Sommer2026!x", "token"), "****");
  assert.equal(maskCredential("a".repeat(19), "token"), "****");
  assert.equal(maskCredential("abcd0123456789abwxyz", "token"), "abcd…wxyz");
  assert.equal(maskCredential(TOKEN, "token"), "0123…cdef");
  assert.equal(maskCredential("a-very-long-password-of-40-characters!!!", "password"), "****");
});

test("a stored password is never partly shown: not by set, get or list (C7)", async () => {
  for (const secret of ["Sommer2026!x", "a-very-long-password-of-40-characters!!!"]) {
    const cli = makeCli({ secret });
    try {
      assert.equal(await run(["config", "set", "password"], cli.deps), 0, cli.err.join("\n"));
      assert.match(cli.err.join("\n"), /Stored password \(\*\*\*\*\) in /);
      assert.equal(await run(["config", "get", "password"], cli.deps), 0);
      assert.equal(await run(["config", "list"], cli.deps), 0);
      assert.deepEqual(cli.out, ["****", "password  ****"]);
      const all = cli.out.join("\n") + cli.err.join("\n");
      assert.ok(!all.includes(secret.slice(0, 4)) && !all.includes(secret.slice(-4)), all);
    } finally {
      cli.cleanup();
    }
  }
});

test("an unwritable config location names the credentials file, for set and for the last unset (C4)", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs POSIX permissions and a non-root user");
  const cli = makeCli({ secret: TOKEN });
  try {
    // The parent of the program's directory cannot be written: mkdir fails.
    const parent = join(cli.dir, "destatis-genesis");
    mkdirSync(cli.dir, { recursive: true });
    chmodSync(cli.dir, 0o500);
    assert.equal(await run(["config", "set", "token"], cli.deps), 1);
    assert.match(cli.err.join("\n"), /Could not write the credentials file .*credentials: EACCES/);
    assert.doesNotMatch(cli.err.join("\n"), /Unexpected error/);
    chmodSync(cli.dir, 0o700);

    // The last name removed from a file in a directory that cannot be written: rm fails.
    cli.err.length = 0;
    cli.store.set("token", TOKEN);
    chmodSync(parent, 0o500);
    assert.equal(await run(["config", "unset", "token"], cli.deps), 1);
    assert.match(cli.err.join("\n"), /Could not write the credentials file .*credentials: EACCES/);
    assert.doesNotMatch(cli.err.join("\n"), /Unexpected error/);
    chmodSync(parent, 0o700);
    assert.equal(cli.store.stored("token")?.value, TOKEN, "nothing was lost");
  } finally {
    chmodSync(cli.dir, 0o700);
    cli.cleanup();
  }
});

test("config refuses -o: the value goes to stdout only, never silently to the terminal instead of a file (C10)", async () => {
  const cli = makeCli({ secret: TOKEN });
  try {
    cli.store.set("token", TOKEN);
    for (const argv of [
      ["-o", "token.txt", "config", "get", "token", "--reveal"],
      ["config", "get", "token", "--reveal", "-o", "token.txt"],
      ["--output=token.txt", "config", "get", "token"],
      ["-o", "token.txt", "config", "list"],
      ["-o", "token.txt", "config", "set", "token"],
      ["-o", "token.txt", "config", "unset", "token"],
    ]) {
      cli.out.length = 0;
      cli.err.length = 0;
      assert.equal(await run(argv, cli.deps), 2, argv.join(" "));
      assert.deepEqual(cli.out, [], argv.join(" "));
      assert.match(cli.err.join("\n"), /ERROR \[destatis\.cli\] destatis config prints to stdout only/, argv.join(" "));
    }
    assert.equal(cli.store.stored("token")?.value, TOKEN, "unset did not run");
    // `-o -` is stdout, as everywhere.
    cli.out.length = 0;
    assert.equal(await run(["-o", "-", "config", "get", "token", "--reveal"], cli.deps), 0);
    assert.deepEqual(cli.out, [TOKEN]);
  } finally {
    cli.cleanup();
  }
});

test("a secret typed in place of the name is never echoed, by any config command (C2)", async () => {
  const cli = makeCli({ secret: TOKEN });
  try {
    const typed = "Hunter2SECRET!pw";
    for (const argv of [
      ["config", "set", typed],
      ["config", "get", typed],
      ["config", "get", typed, "--reveal"],
      ["config", "unset", typed],
      ["config", "get", "password", typed],
      ["config", "unset", "password", typed],
      ["config", "list", typed],
      ["--log-format", "jsonl", "config", "set", typed],
    ]) {
      cli.err.length = 0;
      assert.equal(await run(argv, cli.deps), 2, argv.join(" "));
      const err = cli.err.join("\n");
      assert.ok(!err.includes("SECRET"), `${argv.join(" ")}:\n${err}`);
      assert.match(err, /ERROR.*destatis\.cli/, argv.join(" "));
    }
    cli.err.length = 0;
    assert.equal(await run(["config", "get", typed], cli.deps), 2);
    assert.match(cli.err.join("\n"), /Not a credential name this program knows: expected token, username, password\./);
  } finally {
    cli.cleanup();
  }
});

test("a secret read from stdin stops at 64 KiB and is refused, an endless input included (C3)", async () => {
  await assert.rejects(readSecretFrom(Readable.from([Buffer.alloc(70 * 1024, "a")]), { write: () => true }, "password: "), /longer than 64 KiB; nothing was stored/);
  let chunks = 0;
  async function* zero() {
    for (;;) {
      chunks++;
      yield Buffer.alloc(16 * 1024);
    }
  }
  await assert.rejects(readSecretFrom(Readable.from(zero()), { write: () => true }, "password: "), /longer than 64 KiB/);
  assert.ok(chunks < 10, `read ${chunks} chunks`);
  const exact = "a".repeat(64 * 1024);
  assert.equal(await readSecretFrom(Readable.from([exact + "\n"]), { write: () => true }, "password: "), exact);
});

/** A terminal as far as readSecretFrom needs one: raw mode, data events. */
class FakeTty extends EventEmitter {
  readonly isTTY = true;
  raw = false;
  setRawMode(on: boolean): this {
    this.raw = on;
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
}

/** What the prompt returns for keystrokes arriving in `reads` (one data event each). */
async function typed(...reads: string[]): Promise<string> {
  const tty = new FakeTty();
  const result = readSecretFrom(tty as unknown as NodeJS.ReadStream, { write: () => true }, "password: ");
  for (const read of reads) tty.emit("data", Buffer.from(read));
  return result;
}

test("the prompt drops escape sequences and keeps what was typed (C1)", async () => {
  assert.equal(await typed("abc\u001b[A\u001b[Ddef\r"), "abcdef", "arrow keys");
  assert.equal(await typed("\u001bOAabc\r"), "abc", "SS3");
  assert.equal(await typed("\u001b[200~my pass word\u001b[201~\r"), "my pass word", "bracketed paste");
  assert.equal(await typed("\u001b[1;5Cabc\r"), "abc", "a CSI with parameters");
  assert.equal(await typed("abc\u001b", "[Adef\r"), "abcdef", "a sequence split across reads");
  assert.equal(await typed("abcd\u007f\r"), "abc", "Backspace");
  assert.equal(await typed("key\r\n"), "key", "CR LF is one line break");
  // A tab is kept: a password may hold one, and the same value from a pipe is stored too.
  assert.equal(await typed("abc\tdef\r"), "abc\tdef");
  await assert.rejects(typed("abc\u0003"), /Interrupted; nothing was stored/);
});

test("the prompt refuses a paste with more after its first line break (C1)", async () => {
  for (const read of ["firstline\nsecondline\n", "key\rsecondline\r", "key\r\nmore"]) {
    await assert.rejects(typed(read), /The value holds a line break; nothing was stored\./, JSON.stringify(read));
  }
});

test("set and unset take credentials.lock: a held lock fails after 2 s, a stale one is taken over (C8)", () => {
  const dir = mkdtempSync(join(tmpdir(), "destatis-lock-"));
  try {
    let clock = 1_000_000;
    const waits: number[] = [];
    const options = { now: () => clock, sleep: (ms: number) => { waits.push(ms); clock += ms; } };
    const path = join(dir, "destatis-genesis", "credentials");
    const store = new CredentialStore(path, options);
    store.set("username", USERNAME);
    assert.equal(existsSync(`${path}.lock`), false, "the lock is released");

    // Another writer holds the lock: retried for 2 s, then refused, nothing changed.
    writeFileSync(`${path}.lock`, "4242");
    utimesSync(`${path}.lock`, clock / 1000, clock / 1000);
    assert.throws(() => store.set("password", PASSWORD), /Another destatis config is writing .*credentials; try again\./);
    assert.ok(waits.length > 1 && waits.reduce((a, b) => a + b, 0) >= 2000, `waited ${waits.join(",")}`);
    assert.throws(() => store.unset("username"), /Another destatis config is writing/);
    assert.deepEqual(JSON.parse(readFileSync(store.path, "utf8")), { username: USERNAME });

    // A lock older than 30 s is left over from a crash: taken over.
    clock += 31_000;
    store.set("password", PASSWORD);
    assert.deepEqual(JSON.parse(readFileSync(store.path, "utf8")), { password: PASSWORD, username: USERNAME });
    assert.equal(existsSync(`${path}.lock`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a held lock fails config set with exit 1 and the stored values kept (C8)", async () => {
  const cli = makeCli({ secret: PASSWORD });
  try {
    cli.store.set("username", USERNAME);
    writeFileSync(`${cli.store.path}.lock`, "4242");
    const store = new CredentialStore(cli.store.path, { sleep: () => undefined, now: (() => { let t = Date.now(); return () => (t += 500); })() });
    assert.equal(await run(["config", "set", "password"], { ...cli.deps, credentials: () => store }), 1);
    assert.match(cli.err.join("\n"), /ERROR \[destatis\.config\] Another destatis config is writing/);
    assert.deepEqual(JSON.parse(readFileSync(cli.store.path, "utf8")), { username: USERNAME });
  } finally {
    cli.cleanup();
  }
});

test("config get --reveal prints the value as stored, untouched by the run's redaction (C9)", async () => {
  const cli = makeCli();
  try {
    cli.store.set("password", "my pass word");
    cli.store.set("token", TOKEN);
    // A credential from a variable or a flag that occurs in the stored value.
    assert.equal(await run(["config", "get", "password", "--reveal"], { ...cli.deps, env: { DESTATIS_USERNAME: "word" } }), 0);
    assert.equal(await run(["--password", "word", "config", "get", "password", "--reveal"], cli.deps), 0);
    // The same token exported and stored.
    assert.equal(await run(["config", "get", "token", "--reveal"], { ...cli.deps, env: { DESTATIS_API_TOKEN: TOKEN } }), 0);
    assert.deepEqual(cli.out, ["my pass word", "my pass word", TOKEN]);
  } finally {
    cli.cleanup();
  }
});

test("every stored value is a secret of the run the moment it is read: no record shows it (C5)", async () => {
  const personal = { token: "personal-token-of-another-shape-0123", username: "personal-user-0123", password: "personal pass 0123" };
  for (const names of [["token"], ["username", "password"]] as const) {
    const cli = makeCli();
    try {
      for (const name of names) cli.store.set(name, personal[name]);
      for (const format of ["text", "jsonl"]) {
        cli.err.length = 0;
        // Whatever path a value takes to a message — here a client that quotes them all.
        const deps: CliDeps = {
          ...cli.deps,
          createClient: (opts) => {
            throw new DestatisError(`could not use ${String(opts.token)} ${String(opts.username)} ${String(opts.password)}`);
          },
        };
        assert.equal(await run(["--log-format", format, "logincheck"], deps), 1);
        const err = cli.err.join("\n");
        assert.ok(!err.includes("personal"), `${format}: ${err}`);
      }
    } finally {
      cli.cleanup();
    }
  }
  // config set reads a value too: it is a secret of its run, should a message quote it.
  const cli = makeCli({ secret: personal.password });
  try {
    const store = new CredentialStore(cli.store.path);
    store.set = (name: string, value: string) => {
      throw new DestatisError(`could not store ${name}: ${value}`);
    };
    assert.equal(await run(["config", "set", "password"], { ...cli.deps, credentials: () => store }), 1);
    assert.match(cli.err.join("\n"), /could not store password: \*\*\*/);
  } finally {
    cli.cleanup();
  }
});

test("a credential a server echoes URL-encoded is replaced in a record; inside text on stdout it is data and stays (03-2, 03-1)", async () => {
  const password = "s3cret+p@ss/w%rd";
  const note = `login=${encodeURIComponent("DEUSER0001")}&pw=${encodeURIComponent(password)}`;
  const cli = makeCli({ responder: () => jsonResponse({ ...fx.loginOk, Username: "DEUSER0001", Note: note }) });
  try {
    cli.store.set("username", "DEUSER0001");
    cli.store.set("password", password);
    assert.equal(await run(["logincheck", "--compact"], cli.deps), 0, cli.err.join("\n"));
    // On stdout the note is data: stdout carries what -o would write.
    assert.ok(cli.out.join("\n").includes(`"Note":"${note}"`), cli.out.join("\n"));
    // In a record it is replaced, from the file and from the variables alike.
    const failing = makeCli({ responder: () => ({ status: 500, headers: { "content-type": "text/plain" }, body: Buffer.from(note) }) });
    try {
      failing.store.set("username", "DEUSER0001");
      failing.store.set("password", password);
      assert.notEqual(await run(["logincheck"], failing.deps), 0);
      assert.ok(!failing.err.join("\n").includes(encodeURIComponent(password)), failing.err.join("\n"));
      failing.err.length = 0;
      const viaEnv = { ...failing.deps, env: { DESTATIS_USERNAME: "DEUSER0001", DESTATIS_PASSWORD: password } };
      assert.notEqual(await run(["logincheck"], viaEnv), 0);
      assert.ok(!failing.err.join("\n").includes(encodeURIComponent(password)), failing.err.join("\n"));
    } finally {
      failing.cleanup();
    }
  } finally {
    cli.cleanup();
  }
});

test("a password with a control character, C1 included, is refused by its source and never repeated (#6)", async () => {
  for (const password of ["pass\u0085word123", "pass\u009bword123"]) {
    const cli = makeCli({ secret: password });
    try {
      assert.equal(await run(["config", "set", "password"], cli.deps), 2);
      assert.equal(existsSync(cli.store.path), false);
      assert.equal(await run(["logincheck"], { ...cli.deps, env: { DESTATIS_USERNAME: USERNAME, DESTATIS_PASSWORD: password } }), 2);
      assert.match(cli.err.join("\n"), /The password in the environment variable DESTATIS_PASSWORD cannot be used: The value holds a control character/);
      assert.ok(!cli.err.join("\n").includes("word123"), cli.err.join("\n"));
      assert.equal(cli.mt.calls.length, 0);
    } finally {
      cli.cleanup();
    }
  }
});

test("a failure of the credentials file is an ERROR record of destatis.config, like its successes (04-1)", async () => {
  const cli = makeCli({ secret: TOKEN });
  try {
    const records = async (argv: string[], deps: CliDeps = cli.deps): Promise<Array<Record<string, unknown>>> => {
      cli.err.length = 0;
      await run(["--log-format", "jsonl", ...argv], deps);
      return cli.err.map((line) => JSON.parse(line) as Record<string, unknown>);
    };
    const errorTopic = (rs: Array<Record<string, unknown>>): unknown => rs.find((r) => r["level"] === "ERROR")?.["topic"];
    // Nothing stored: get and unset.
    assert.equal(errorTopic(await records(["config", "get", "token"])), "destatis.config");
    assert.equal(errorTopic(await records(["config", "unset", "token"])), "destatis.config");
    // A file others can read: from config list and from a command that needs the login.
    cli.store.set("token", TOKEN);
    chmodSync(cli.store.path, 0o644);
    for (const argv of [["config", "list"], ["logincheck"]]) {
      const rs = await records(argv);
      assert.equal(errorTopic(rs), "destatis.config", JSON.stringify(rs));
      assert.match(String(rs.find((r) => r["level"] === "ERROR")?.["msg"]), /can be read by others/);
    }
    chmodSync(cli.store.path, 0o600);
    // A stored value the library refuses.
    writeFileSync(cli.store.path, JSON.stringify({ token: ` ${TOKEN}` }), { mode: 0o600 });
    assert.equal(errorTopic(await records(["logincheck"])), "destatis.config");
    // The success is config too.
    rmSync(cli.store.path);
    const stored = await records(["config", "set", "token"]);
    assert.deepEqual([stored[0]?.["level"], stored[0]?.["topic"]], ["INFO", "destatis.config"]);
  } finally {
    cli.cleanup();
  }
});

test("on stdout a bare secret is replaced only as a whole value, never inside other text (03-1)", async () => {
  // A password that is also a year: the data keeps its "Statistik 2023"; an echoed whole value is still hidden.
  const cli = makeCli({ responder: () => jsonResponse({ ...fx.loginOk, Username: USERNAME, Note: "Statistik 2023", Year: "2023" }) });
  try {
    cli.out.length = 0;
    assert.equal(await run(["logincheck", "--compact"], { ...cli.deps, env: { DESTATIS_USERNAME: USERNAME, DESTATIS_PASSWORD: "2023" } }), 0, cli.err.join("\n"));
    const out = cli.out.join("\n");
    assert.match(out, /"Note":"Statistik 2023"/);
    assert.match(out, /"Username":"\*\*\*"/);
    assert.match(out, /"Year":"\*\*\*"/);
    // A token login: the user name in the data is no secret of this run.
    cli.out.length = 0;
    assert.equal(await run(["logincheck", "--compact"], { ...cli.deps, env: { DESTATIS_API_TOKEN: TOKEN } }), 0, cli.err.join("\n"));
    assert.match(cli.out.join("\n"), new RegExp(`"Username":"${USERNAME.replace(".", "\\.")}","Note":"Statistik 2023"`));
    // A record replaces it anywhere: a server error that echoes the password inside its text.
    const failing = makeCli({ responder: () => ({ status: 500, headers: { "content-type": "text/plain" }, body: Buffer.from("bad password 2023 for user") }) });
    try {
      assert.notEqual(await run(["logincheck"], { ...failing.deps, env: { DESTATIS_USERNAME: USERNAME, DESTATIS_PASSWORD: "2023" } }), 0);
      assert.ok(!failing.err.join("\n").includes("2023"), failing.err.join("\n"));
    } finally {
      failing.cleanup();
    }
  } finally {
    cli.cleanup();
  }
});

test("with a credential set, an answer holding one string of 12 MB prints, and a whole echoed value is still hidden (02-1)", async () => {
  // `data table` carries the whole table as one CSV string. The stdout redaction scanned it with
  // a backtracking regex, which overflowed the stack from about 10 M characters: "Unexpected
  // error: Maximum call stack size exceeded", exit 1, for every account user.
  const content = "a;b\n".repeat(3 * 1024 * 1024);
  const answer = { ...fx.dataTable, Object: { ...(fx.dataTable.Object as object), Content: content }, Echo: TOKEN, Inner: `x ${TOKEN} y` };
  const cli = makeCli({ responder: () => jsonResponse(answer) });
  try {
    for (const compact of [true, false]) {
      cli.out.length = 0;
      cli.err.length = 0;
      const argv = ["data", "table", "12411-0001", ...(compact ? ["--compact"] : [])];
      assert.equal(await run(argv, { ...cli.deps, env: { DESTATIS_API_TOKEN: TOKEN } }), 0, untimed(cli.err.join("\n")));
      const printed = JSON.parse(cli.out.join("\n")) as typeof answer;
      assert.equal(printed.Object.Content, content);
      assert.equal(printed.Echo, "***");
      // Only whole values: a secret inside other text is data (03-1 of 2026-10-09).
      assert.equal(printed.Inner, `x ${TOKEN} y`);
    }
  } finally {
    cli.cleanup();
  }
});

test("config set refuses a credential given with --token, --username or --password instead of silently storing stdin", async () => {
  const flagValue = "flagvalue12345-abcdefgh";
  for (const flag of ["--token", "--username", "--password"]) {
    for (const name of ["token", "username", "password"]) {
      for (const argv of [
        ["config", "set", name, flag, flagValue],
        [flag, flagValue, "config", "set", name],
        ["config", "set", name, `${flag}=${flagValue}`],
      ]) {
        const cli = makeCli({ secret: "stdinvalue12345-abcdefgh" });
        try {
          assert.equal(await run(argv, cli.deps), 2, argv.join(" "));
          assert.equal(cli.store.stored(name)?.value, undefined, `${argv.join(" ")}: nothing stored`);
          const err = cli.err.join("\n");
          assert.match(err, new RegExp(`takes the name only.*${flag} is not read here.*shell history`), argv.join(" "));
          assert.ok(!err.includes(flagValue), "the flag's value is not repeated");
        } finally {
          cli.cleanup();
        }
      }
    }
  }
  // DESTATIS_API_TOKEN is not a value given on the command line: config set reads stdin as before.
  const env = makeCli({ secret: TOKEN, env: { DESTATIS_API_TOKEN: "envtoken-1234567" } });
  try {
    assert.equal(await run(["config", "set", "token"], env.deps), 0);
    assert.equal(env.store.stored("token")?.value, TOKEN);
  } finally {
    env.cleanup();
  }
});
