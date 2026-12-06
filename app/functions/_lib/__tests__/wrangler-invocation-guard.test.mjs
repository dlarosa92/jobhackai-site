// Guard: every wrangler call under app/scripts and scripts goes through the
// pinned, quiet helper (app/scripts/lib/wrangler-exec.mjs for Node,
// app/scripts/lib/wrangler-env.sh for bash). Fails on a bare `npx wrangler`,
// an unpinned `npx --yes wrangler`, or any other direct wrangler spawn outside
// the helper. The helper itself, tests and markdown docs are not scanned.
// Run: node --test app/functions/_lib/__tests__/wrangler-invocation-guard.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WRANGLER_PACKAGE } from '../../../scripts/lib/wrangler-exec.mjs';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SCANNED = ['app/scripts', 'scripts'];
const HELPERS = new Set(['app/scripts/lib/wrangler-exec.mjs', 'app/scripts/lib/wrangler-env.sh']);
const isExcluded = path => HELPERS.has(path) || /\.md$/i.test(path) || /(^|\/)__tests__\//.test(path) || /\.test\.[cm]?[jt]s$/.test(path);
const isShell = path => /\.(sh|bash)$/.test(path);
const isScript = path => /\.[cm]?[jt]s$/.test(path);

// Any npx that runs wrangler, pinned or not, is a direct spawn outside the helper.
const NPX_WRANGLER = /\bnpx\b(?:\s+(?:-{1,2}[\w-]+(?:=\S*)?|--))*\s+wrangler\b/;
const BIN_WRANGLER = /node_modules[\\/]\.bin[\\/]wrangler\b/;
// A JS string literal that is the wrangler program, a wrangler package spec
// passed to npx, or a shell command string starting with wrangler.
const JS_WRANGLER_LITERAL = /(['"`])wrangler(?:@[^\s'"`]+)?(?:\1|\s)/;
// bash: wrangler in command position (line start, after an operator, $( or a
// keyword, optionally after VAR=value assignments).
const SHELL_WRANGLER_COMMAND = /(?:^|[;&|(!{`]|\$\(|\b(?:then|do|else|if|elif|while|until|exec|time|command|xargs|env|sudo)\s)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*wrangler(?:@\S+)?(?=$|[\s;&|)])/;
const SOURCES_SHELL_HELPER = /^\s*(?:source|\.)\s+.*\/lib\/wrangler-env\.sh["']?\s*$/m;

function codeLines(path, text) {
  const lines = text.split('\n').map((line, index) => ({ line, number: index + 1 }));
  if (isShell(path)) return lines.filter(({ line }) => !/^\s*#/.test(line));
  if (isScript(path)) return lines.filter(({ line }) => !/^\s*(?:\/\/|\/\*|\*)/.test(line));
  return lines;
}

export function violations(path, text) {
  const found = [];
  for (const { line, number } of codeLines(path, text)) {
    const at = rule => found.push(`${path}:${number}: ${rule}`);
    if (NPX_WRANGLER.test(line)) at('npx runs wrangler directly; use the pinned helper');
    if (BIN_WRANGLER.test(line)) at('spawns a local wrangler binary; use the pinned helper');
    if (isScript(path) && JS_WRANGLER_LITERAL.test(line)) at('spawns wrangler directly; use runWrangler from app/scripts/lib/wrangler-exec.mjs');
    if (isShell(path) && SHELL_WRANGLER_COMMAND.test(line)) at('runs wrangler directly; use wrangler_pinned from app/scripts/lib/wrangler-env.sh');
  }
  if (isShell(path) && codeLines(path, text).some(({ line }) => /\bwrangler_pinned\b/.test(line)) && !SOURCES_SHELL_HELPER.test(text)) {
    found.push(`${path}: calls wrangler_pinned without sourcing app/scripts/lib/wrangler-env.sh`);
  }
  return found;
}

function walk(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path);
    return entry.isFile() ? [path] : [];
  });
}

const files = SCANNED.flatMap(walk).filter(path => !isExcluded(path)).sort();

test('the guard recognizes every forbidden form and leaves prose alone', () => {
  const bad = [
    ['x.sh', 'npx wrangler d1 list'],
    ['x.sh', 'list=$(npx wrangler kv key list --remote) || true'],
    ['x.sh', 'npx -y wrangler@latest pages secret put X'],
    ['x.sh', 'npx --yes wrangler whoami'],
    ['x.sh', 'npx --yes wrangler@4.135.0 d1 list'],
    ['x.sh', 'wrangler d1 execute "$db" --remote'],
    ['x.sh', '  local result=$(wrangler d1 execute "$db" \\'],
    ['x.sh', 'if ! wrangler whoami &> /dev/null; then'],
    ['x.sh', 'X=1 wrangler whoami'],
    ['x.sh', 'echo hi | wrangler kv key put k --path=-'],
    ['x.sh', 'node_modules/.bin/wrangler d1 list'],
    ['x.mjs', "execFileSync('npx', ['wrangler', 'd1', 'execute', db])"],
    ['x.mjs', "execFileSync('npx', ['--yes', 'wrangler@4.135.0', 'whoami'])"],
    ['x.js', "spawn('wrangler', ['whoami'])"],
    ['x.js', 'execSync(`cd app && npx wrangler kv:key put k --path=f`)'],
    ['x.js', 'execSync("wrangler d1 list")']
  ];
  for (const [path, line] of bad) assert.ok(violations(path, line + '\n').length > 0, `must flag ${path}: ${line}`);
  assert.ok(violations('x.sh', 'wrangler_pinned d1 list\n').length > 0, 'wrangler_pinned without sourcing the helper is flagged');

  const fine = [
    ['x.sh', '# npx wrangler login'],
    ['x.sh', 'echo -e "${YELLOW}  wrangler d1 execute $db --file=$f${NC}"'],
    ['x.sh', 'echo "Error: auth failed. Run \'wrangler login\' or set CLOUDFLARE_API_TOKEN."'],
    ['x.sh', 'if ! command -v npx &> /dev/null; then'],
    ['x.sh', 'local wrangler_file="$APP_DIR/wrangler.local.toml"'],
    ['x.mjs', "const config = JSON.parse(await readFile('workers/voice-deadlines/wrangler.jsonc', 'utf8'));"],
    ['x.mjs', "// (one `wrangler d1 execute --file` invocation)"],
    ['x.mjs', " * `wrangler d1 execute --file` invocation"],
    ['x.mjs', "runWrangler(['d1', 'execute', db, '--remote', '--json', `--command=${sql}`])"]
  ];
  for (const [path, line] of fine) assert.deepEqual(violations(path, line + '\n'), [], `must not flag ${path}: ${line}`);
  const sourced = 'source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/wrangler-env.sh"\nwrangler_pinned d1 list\n';
  assert.deepEqual(violations('x.sh', sourced), []);
});

test('no file under app/scripts or scripts spawns wrangler outside the pinned helper', () => {
  assert.ok(files.includes('app/scripts/billing-reconcile.mjs') && files.includes('scripts/load-dictionaries-to-kv.mjs'), 'the scan covers both trees');
  const found = files.flatMap(path => violations(path, readFileSync(join(ROOT, path), 'utf8')));
  assert.deepEqual(found, []);
});

test('the helpers pin one version and every shell script parses', () => {
  const node = readFileSync(join(ROOT, 'app/scripts/lib/wrangler-exec.mjs'), 'utf8');
  const shell = readFileSync(join(ROOT, 'app/scripts/lib/wrangler-env.sh'), 'utf8');
  const version = WRANGLER_PACKAGE.split('@')[1];
  assert.match(node, new RegExp(`WRANGLER_VERSION = '${version.replace(/\./g, '\\.')}'`));
  assert.match(shell, new RegExp(`JOBHACKAI_WRANGLER_VERSION="${version.replace(/\./g, '\\.')}"`));
  assert.match(shell, /npx --yes "wrangler@\$\{JOBHACKAI_WRANGLER_VERSION\}" "\$@"/);
  const scripts = [...files.filter(isShell), 'app/scripts/lib/wrangler-env.sh'];
  for (const path of scripts) {
    const checked = spawnSync('bash', ['-n', join(ROOT, path)], { encoding: 'utf8' });
    assert.equal(checked.status, 0, `bash -n ${relative(ROOT, join(ROOT, path))}: ${checked.stderr}`);
  }
});
