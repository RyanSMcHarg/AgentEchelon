/**
 * The assistant profile CLI: draft, validate, activate and roll back an assistant's profile from a
 * terminal, with no console.
 *
 *   npm run assistant -- draft <profile> [--replace <id>]                    clone the active version into a draft
 *   npm run assistant -- draft <profile> --config <id> --patch <file.json>   edit the draft's runtime-editable fields
 *   npm run assistant -- draft <profile> --config <id> --set key=value ...   the same, one field at a time
 *   npm run assistant -- validate <profile>                                  validate the draft
 *   npm run assistant -- activate <profile> --config <id>                    promote that draft to a new active version
 *   npm run assistant -- rollback <profile> --version <n>                    move `active` onto an existing version
 *   npm run assistant -- import <profile> --manifest <file> [--export <fn>] [--replace <id>]
 *                                                                            import a manifest as the draft, validate it, activate it
 *
 * IMPORT IS THE PORTABLE-PROFILES ROUTE (`POST /admin/profiles/import`, the console's Profiles tab uses it): the manifest lands
 * as the profile's draft, is validated, and is activated by the configId the import answered with, each a call to the
 * existing route. A manifest is a JSON file, or a compiled module whose `--export` function returns one, so a demo's
 * manifest built from its sources imports with no copy. Nothing is activated when validation refuses the draft; the draft
 * is left for the console. The profile (and its role) must already be declared and deployed: an import lands a version
 * on an assistant that exists.
 *
 * A DRAFT IS NAMED BY ITS configId wherever a command would replace or promote it: an edit by the draft it was based on
 * (`--config`), an activation by the draft that was reviewed (`--config`, required), a new version over an existing
 * draft by the draft it replaces (`--replace`). Each answer prints the configId the next command names
 * (`draftConfigId`, or `configId` from validate), and the API refuses a draft saved since (`409 DRAFT_CHANGED`).
 *
 * EVERY CALL IS A SIGNED CALL TO THE PROFILE API, never a write to the profile store. The profile routes
 * are IAM-authorized admin routes on `AdminApi`, and the management API is the only
 * sanctioned write path to the profile namespace, so this CLI is that API's client: it SigV4-signs each
 * request with the operator's own IAM credentials (the default AWS credential chain: a profile, SSO,
 * environment keys), and API Gateway refuses a principal that does not hold the route. The CLI holds no
 * grant of its own and no shortcut around the API's validation and audit.
 *
 * The API base is `--api <url>`, else `AE_MANAGE_PROFILES_API_URL`, else the profile routes on this
 * instance's `AdminApi` (its `AdminApiUrl` output, then `/admin/profiles`). A deployment
 * without the `admin` capability has no profile API, and the CLI says so rather than reaching for the
 * store.
 *
 * Everything here is a pure function of what it is handed (credentials, the clock, `fetch`, the stack
 * lookup), so `test/the-assistant-cli-signs-its-calls.test.ts` drives it with stubs and makes no AWS call.
 */

const USAGE = [
  'usage: npm run assistant -- <command> <profile> [options]',
  '',
  'commands:',
  '  draft <profile> [--replace <id>]                   clone the active version into a fresh draft (--replace names a draft it replaces)',
  '  draft <profile> --config <id> --patch <file.json>  edit the draft <id> (a JSON object of runtime-editable fields)',
  '  draft <profile> --config <id> --set key=value      edit one field of the draft <id> (repeatable; the value is JSON when it parses)',
  '  validate <profile>                                 validate the draft (prints its configId)',
  '  activate <profile> --config <id>                   promote the draft <id> to a new active version',
  '  rollback <profile> --version <n>                   move active onto an existing version',
  '  import <profile> --manifest <file> [--export <fn>] [--replace <id>]',
  '                                                     import a manifest (a JSON file, or a compiled .js whose --export returns one)',
  '                                                     as the draft (--replace names an open draft it replaces), validate it, activate it',
  '',
  'options:',
  '  --api <url>      the profile API (.../admin/profiles); default AE_MANAGE_PROFILES_API_URL or the AdminApi output',
  '  --region <name>  the region the API is signed for; default AWS_REGION or the region in the API URL',
].join('\n');

class UsageError extends Error {}

/** The value of `--set key=value`: JSON when it parses (`true`, `3`, `{"a":1}`), else the string. */
function setValue(raw) {
  try { return JSON.parse(raw); } catch { return raw; }
}

/**
 * The command line, read. Throws a UsageError naming what is wrong. `readFile` reads a `--patch` file
 * (injected, so the test reads none).
 */
function parseArgs(argv, { readFile } = {}) {
  const [command, profileName, ...rest] = argv;
  if (!command || command === 'help' || command === '--help') throw new UsageError(USAGE);
  if (!['draft', 'validate', 'activate', 'rollback', 'import'].includes(command)) throw new UsageError(`unknown command '${command}'\n\n${USAGE}`);
  if (!profileName || profileName.startsWith('--')) throw new UsageError(`${command} needs a profile name\n\n${USAGE}`);
  const out = { command, profileName };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (!['--patch', '--set', '--version', '--config', '--replace', '--api', '--region', '--manifest', '--export'].includes(flag)) throw new UsageError(`unknown option '${flag}'\n\n${USAGE}`);
    if (value === undefined) throw new UsageError(`${flag} needs a value`);
    i += 1;
    if (flag === '--patch') {
      if (!readFile) throw new UsageError('--patch cannot be read here');
      let patch;
      try { patch = JSON.parse(readFile(value)); } catch (e) { throw new UsageError(`--patch ${value} is not a JSON file: ${e.message}`); }
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new UsageError(`--patch ${value} must hold a JSON object`);
      out.patch = { ...(out.patch || {}), ...patch };
    } else if (flag === '--set') {
      const eq = value.indexOf('=');
      if (eq < 1) throw new UsageError(`--set takes key=value, not '${value}'`);
      out.patch = { ...(out.patch || {}), [value.slice(0, eq)]: setValue(value.slice(eq + 1)) };
    } else if (flag === '--version') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) throw new UsageError(`--version takes a version number (1 or more), not '${value}'`);
      out.version = n;
    } else if (flag === '--config') {
      out.configId = value;
    } else if (flag === '--replace') {
      out.replaceConfigId = value;
    } else if (flag === '--manifest') {
      out.manifestPath = value;
    } else if (flag === '--export') {
      out.exportName = value;
    } else if (flag === '--api') {
      out.api = value;
    } else {
      out.region = value;
    }
  }
  if (command === 'rollback' && out.version === undefined) throw new UsageError(`rollback needs --version <n>\n\n${USAGE}`);
  if (command !== 'rollback' && out.version !== undefined) throw new UsageError('--version is for rollback only');
  if (command !== 'draft' && out.patch) throw new UsageError('--patch and --set are for draft only');
  if (command === 'activate' && !out.configId) throw new UsageError(`activate needs --config <id>, the configId of the draft being activated

${USAGE}`);
  if (command === 'draft' && out.patch && !out.configId) throw new UsageError(`an edit needs --config <id>, the configId of the draft it was based on

${USAGE}`);
  if (out.configId && !(command === 'activate' || (command === 'draft' && out.patch))) throw new UsageError('--config is for activate and for a draft edit only');
  if (out.replaceConfigId && !((command === 'draft' && !out.patch) || command === 'import')) throw new UsageError('--replace is for a new draft or an import only');
  if (command === 'import' && !out.manifestPath) throw new UsageError(`import needs --manifest <file>, a manifest JSON file or a compiled .js module\n\n${USAGE}`);
  if (command !== 'import' && (out.manifestPath || out.exportName)) throw new UsageError('--manifest and --export are for import only');
  if (command === 'import' && /\.(c|m)?js$/.test(out.manifestPath) && !out.exportName) throw new UsageError('a .js manifest names the function that returns it: --export <fn>');
  return out;
}

/**
 * The route and body a parsed command sends, relative to the profile API base (`.../admin/profiles`).
 * The base already ends at `admin/profiles`.
 */
function requestFor(apiBase, parsed) {
  const base = String(apiBase).replace(/\/+$/, '');
  const { command, profileName } = parsed;
  if (command === 'draft' && !parsed.patch) {
    return { url: `${base}/version`, body: { profileName, ...(parsed.replaceConfigId ? { replaceConfigId: parsed.replaceConfigId } : {}) } };
  }
  if (command === 'draft') return { url: `${base}/draft`, body: { profileName, patch: parsed.patch, configId: parsed.configId } };
  if (command === 'rollback') return { url: `${base}/rollback`, body: { profileName, version: parsed.version } };
  if (command === 'activate') return { url: `${base}/activate`, body: { profileName, configId: parsed.configId } };
  if (command === 'import') {
    return { url: `${base}/import`, body: { manifest: parsed.manifest, targetProfileName: profileName, ...(parsed.replaceConfigId ? { replaceConfigId: parsed.replaceConfigId } : {}) } };
  }
  return { url: `${base}/${command}`, body: { profileName } };
}

/** The region an execute-api URL is served from (`<id>.execute-api.<region>.amazonaws.com`), or undefined. */
function regionOfApiUrl(url) {
  const m = /\.execute-api\.([a-z0-9-]+)\.amazonaws\.com/.exec(String(url));
  return m ? m[1] : undefined;
}

/**
 * A SigV4-signed POST of `body` to `url` for API Gateway (`execute-api`), on `credentials`. Returns what
 * `fetch` is handed. `SignatureV4` and `Sha256` are passed in so this file needs no SDK of its own, and
 * `signingDate` lets a test pin the clock.
 */
async function signedPost({ url, body, credentials, region, SignatureV4, Sha256, signingDate }) {
  const u = new URL(url);
  const payload = JSON.stringify(body);
  const signer = new SignatureV4({ service: 'execute-api', region, credentials, sha256: Sha256 });
  const signed = await signer.sign({
    method: 'POST',
    protocol: u.protocol,
    hostname: u.hostname,
    ...(u.port ? { port: Number(u.port) } : {}),
    path: u.pathname,
    query: Object.fromEntries(u.searchParams),
    headers: { host: u.host, 'content-type': 'application/json' },
    body: payload,
  }, signingDate ? { signingDate } : undefined);
  return { url: u.toString(), init: { method: 'POST', headers: signed.headers, body: payload } };
}

/**
 * Run one command. Returns `{ exitCode, output }` and never exits the process. Every dependency is
 * handed in: `credentials` (an object or a provider function), `fetchImpl`, `resolveApi` (the stack
 * output lookup, called only when neither `--api` nor `AE_MANAGE_PROFILES_API_URL` names the API).
 */
/**
 * The manifest an import names: a JSON file through `readFile`, or a compiled module through `loadModule` whose named export
 * returns one. Throws a UsageError naming what could not be read.
 */
async function manifestOf(parsed, { readFile, loadModule }) {
  const path = parsed.manifestPath;
  let manifest;
  if (/\.(c|m)?js$/.test(path)) {
    if (!loadModule) throw new UsageError('a .js manifest cannot be loaded here');
    const mod = await loadModule(path);
    const fn = mod && mod[parsed.exportName];
    if (typeof fn !== 'function') throw new UsageError(`${path} exports no function '${parsed.exportName}'`);
    manifest = await fn();
  } else {
    if (!readFile) throw new UsageError('--manifest cannot be read here');
    try { manifest = JSON.parse(readFile(path)); } catch (e) { throw new UsageError(`--manifest ${path} is not a JSON file: ${e.message}`); }
  }
  if (!manifest || typeof manifest !== 'object' || manifest.kind !== 'assistant-profile' || !manifest.body) {
    throw new UsageError(`--manifest ${path} is not an assistant-profile manifest (kind "assistant-profile" with a body)`);
  }
  return manifest;
}

async function run({ argv, env = {}, credentials, fetchImpl, resolveApi, readFile, loadModule, SignatureV4, Sha256, signingDate }) {
  let parsed;
  try {
    parsed = parseArgs(argv, { readFile });
    if (parsed.command === 'import') parsed.manifest = await manifestOf(parsed, { readFile, loadModule });
  } catch (e) {
    if (e instanceof UsageError) return { exitCode: 2, output: e.message };
    throw e;
  }
  const api = parsed.api || env.AE_MANAGE_PROFILES_API_URL || (resolveApi ? await resolveApi() : '');
  if (!api) {
    return {
      exitCode: 2,
      output: 'no profile API to call: this instance publishes no AdminApiUrl (the profile routes are part of the '
        + "admin capability's AdminApi stack). Deploy with admin in capabilities, or pass --api <url>.",
    };
  }
  const region = parsed.region || env.AWS_REGION || regionOfApiUrl(api);
  if (!region) return { exitCode: 2, output: 'no region to sign for: pass --region or set AWS_REGION' };
  const creds = typeof credentials === 'function' ? await credentials() : credentials;
  /** One signed call of one parsed command: its answer, or the refusal `run` returns. */
  const call = async (cmd) => {
    const { url, body } = requestFor(api, cmd);
    const req = await signedPost({ url, body, credentials: creds, region, SignatureV4, Sha256, signingDate });
    const res = await fetchImpl(req.url, req.init);
    const text = await res.text();
    let answer;
    try { answer = text ? JSON.parse(text) : {}; } catch { answer = { raw: text.slice(0, 500) }; }
    const pretty = JSON.stringify(answer, null, 2);
    if (!res.ok) {
      const refusedByGateway = res.status === 403 && /not authorized to perform|explicit deny|no identity-based policy/i.test(text);
      return {
        refused: {
          exitCode: 1,
          output: refusedByGateway
            ? `refused by IAM: your credentials do not hold POST ${new URL(url).pathname} on the profile API (${res.status}).\n${pretty}`
            : `${cmd.command} ${cmd.profileName} failed (${res.status}).\n${pretty}`,
        },
      };
    }
    // A validation answers 200 with `valid: false`, which is a result the operator acts on, not a success.
    if (cmd.command === 'validate' && answer.valid === false) {
      return { refused: { exitCode: 1, output: `${cmd.profileName}'s draft is not valid; nothing was activated.\n${pretty}` } };
    }
    return { answer, pretty };
  };

  if (parsed.command !== 'import') {
    const one = await call(parsed);
    return one.refused ?? { exitCode: 0, output: one.pretty };
  }
  // IMPORT, THEN VALIDATE, THEN ACTIVATE the draft the import answered with: each the existing route, stopping at the first refusal.
  const imported = await call(parsed);
  if (imported.refused) return imported.refused;
  const configId = imported.answer.configId;
  if (typeof configId !== 'string' || !configId) return { exitCode: 1, output: `the import answered no configId.\n${imported.pretty}` };
  const validated = await call({ command: 'validate', profileName: parsed.profileName });
  if (validated.refused) return validated.refused;
  const activated = await call({ command: 'activate', profileName: parsed.profileName, configId });
  if (activated.refused) return activated.refused;
  return { exitCode: 0, output: `imported as draft ${configId}, validated and activated.\n${activated.pretty}` };
}

module.exports = { USAGE, UsageError, parseArgs, requestFor, regionOfApiUrl, signedPost, run };
