// Guard: every wrangler call under app/scripts and scripts goes through the
// pinned, quiet helper (app/scripts/lib/wrangler-exec.mjs for Node,
// app/scripts/lib/wrangler-env.sh for bash). Fails on a bare `npx wrangler`,
// an unpinned `npx --yes wrangler`, or any other direct wrangler spawn outside
// the helper: through another package runner, behind a wrapper such as
// timeout or nohup, or by a path to a wrangler binary. Shell, Node and Python
// files are recognized by extension or shebang. The helper itself, tests and
// markdown docs are not scanned.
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

// shell, node (JS or TS) or python, by extension or else by shebang.
function kindOf(path, text) {
  if (/\.(sh|bash)$/.test(path)) return 'shell';
  if (/\.[cm]?[jt]s$/.test(path)) return 'node';
  if (/\.py$/.test(path)) return 'python';
  const shebang = /^#![ \t]*(\S+)(?:[ \t]+(?:-\S+[ \t]+)*(\S+))?/.exec(text.split('\n', 1)[0]);
  const interpreter = shebang ? (/\/env$/.test(shebang[1]) ? shebang[2] || '' : shebang[1]).split('/').pop() : '';
  if (/^(?:ba|da|k|z)?sh$/.test(interpreter)) return 'shell';
  if (/^(?:node|deno|bun)$/.test(interpreter)) return 'node';
  if (/^python/.test(interpreter)) return 'python';
  return 'other';
}

const HELP = 'use runWrangler or d1Execute from app/scripts/lib/wrangler-exec.mjs, or wrangler_pinned from app/scripts/lib/wrangler-env.sh';
// A package runner that runs wrangler, pinned or not, is a direct spawn
// outside the helper: npx, bunx, npm exec, pnpm dlx, yarn.
const RUNNER_WRANGLER = /\b(?:npx|bunx|bun\s+x|npm\s+(?:exec|x)|pnpm\s+(?:dlx|exec)|yarn(?:\s+(?:dlx|exec))?)(?:\s+(?:-{1,2}[\w-]+(?:=\S*)?|--))*\s+wrangler\b/;
// A path to a wrangler binary or package: node_modules/.bin/wrangler,
// "$(npm bin)/wrangler", /usr/local/bin/wrangler, node_modules/wrangler/...
// (not .wrangler/ state, wrangler.toml, wrangler-env.sh or a docs URL).
const PATH_WRANGLER = /(?<!:\/\/\S*)[\\/]wrangler(?![\w.-])/;
// One command that runs the rest of its line as a command, with its options:
// timeout 60, nohup, nice -n 5, env -i, sudo -E, xargs -I{}, exec, time.
const WRAPPER = String.raw`(?:(?:time|command|builtin|exec|nohup|nice|ionice|stdbuf|timeout|gtimeout|sudo|env|xargs|caffeinate|unbuffer|chronic)(?:\s+(?:-\S+|[A-Z]+\b|\d\S*))*\s+)`;
const ASSIGNMENT = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)`;
// A JS or Python string literal that is the wrangler program, a wrangler
// package spec, or a shell command string running wrangler, perhaps through
// a wrapper.
const STRING_WRANGLER = new RegExp(String.raw`(['"\x60])${WRAPPER}*wrangler(?:@[^\s'"\x60]+)?(?:\1|\s)`);
// bash: wrangler in command position (line start, after an operator, $( or a
// keyword), optionally after VAR=value assignments and wrappers.
const SHELL_WRANGLER_COMMAND = new RegExp(String.raw`(?:^|[;&|(!{\x60]|\$\(|\b(?:then|do|else|if|elif|while|until)\s)\s*(?:${ASSIGNMENT}|${WRAPPER})*wrangler(?:@\S+)?(?=$|[\s;&|)])`);
const SOURCES_SHELL_HELPER = /^\s*(?:source|\.)\s+.*\/lib\/wrangler-env\.sh["']?\s*$/m;

function codeLines(kind, text) {
  const lines = text.split('\n').map((line, index) => ({ line, number: index + 1 }));
  if (kind === 'shell' || kind === 'python') return lines.filter(({ line }) => !/^\s*#/.test(line));
  if (kind === 'node') return lines.filter(({ line }) => !/^\s*(?:\/\/|\/\*|\*)/.test(line));
  return lines;
}

export function violations(path, text) {
  const kind = kindOf(path, text);
  const found = [];
  for (const { line, number } of codeLines(kind, text)) {
    const at = rule => found.push(`${path}:${number}: ${rule}; ${HELP}`);
    if (RUNNER_WRANGLER.test(line)) at('a package runner runs wrangler directly');
    if (PATH_WRANGLER.test(line)) at('runs a wrangler binary by path');
    if ((kind === 'node' || kind === 'python') && STRING_WRANGLER.test(line)) at('spawns wrangler directly');
    if (kind === 'shell' && SHELL_WRANGLER_COMMAND.test(line)) at('runs wrangler directly');
  }
  if (kind === 'shell' && codeLines(kind, text).some(({ line }) => /\bwrangler_pinned\b/.test(line)) && !SOURCES_SHELL_HELPER.test(text)) {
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
    ['x.js', 'execSync("wrangler d1 list")'],
    // Wrappers, other package runners and binary paths.
    ['x.sh', 'timeout 60 wrangler d1 execute DB --remote --command "DELETE FROM t"'],
    ['x.sh', 'timeout -s KILL 5m wrangler whoami'],
    ['x.sh', 'nohup wrangler pages deployment tail &'],
    ['x.sh', 'out=$(nice -n 5 wrangler d1 list)'],
    ['x.sh', 'sudo -E env -i wrangler whoami'],
    ['x.sh', 'printf "%s" "$v" | xargs -I{} wrangler kv key get {}'],
    ['x.sh', 'pnpm dlx wrangler d1 list'],
    ['x.sh', 'yarn wrangler d1 list'],
    ['x.sh', 'bunx wrangler d1 list'],
    ['x.sh', 'npm exec -- wrangler d1 list'],
    ['x.sh', '"$(npm bin)/wrangler" d1 list'],
    ['x.sh', '/usr/local/bin/wrangler d1 list'],
    ['x.mjs', "execSync('timeout 60 wrangler d1 list')"],
    ['x.mjs', "execFileSync('timeout', ['60', 'wrangler', 'd1', 'list'])"],
    ['x.mjs', "execFileSync(join(root, 'node_modules/wrangler/bin/wrangler.js'), ['whoami'])"],
    ['x.py', "subprocess.run(['wrangler', 'd1', 'list'], check=True)"],
    ['x.py', 'subprocess.run("npx wrangler d1 list", shell=True)'],
    ['tool', '#!/usr/bin/env bash\nwrangler d1 list'],
    ['tool', '#!/usr/bin/env node\nexecFileSync("wrangler", ["whoami"])']
  ];
  for (const [path, line] of bad) assert.ok(violations(path, line + '\n').length > 0, `must flag ${path}: ${line}`);
  assert.ok(violations('x.sh', 'wrangler_pinned d1 list\n').length > 0, 'wrangler_pinned without sourcing the helper is flagged');
  assert.match(violations('x.sh', 'npx wrangler whoami\n')[0], /runWrangler or d1Execute .* wrangler_pinned/, 'a finding names the helper to use');

  const fine = [
    ['x.sh', '# npx wrangler login'],
    ['x.sh', 'echo -e "${YELLOW}  wrangler d1 execute $db --file=$f${NC}"'],
    ['x.sh', 'echo "Error: auth failed. Run \'wrangler login\' or set CLOUDFLARE_API_TOKEN."'],
    ['x.sh', 'if ! command -v npx &> /dev/null; then'],
    ['x.sh', 'local wrangler_file="$APP_DIR/wrangler.local.toml"'],
    ['x.mjs', "const config = JSON.parse(await readFile('workers/voice-deadlines/wrangler.jsonc', 'utf8'));"],
    ['x.mjs', "// (one `wrangler d1 execute --file` invocation)"],
    ['x.mjs', " * `wrangler d1 execute --file` invocation"],
    ['x.mjs', "runWrangler(['d1', 'execute', db, '--remote', '--json', `--command=${sql}`])"],
    ['x.js', "const wrangler = (args) => runWrangler(args, { cwd: path.join(__dirname, '../../..') });"],
    ['x.sh', 'rm -rf "$APP_DIR/.wrangler/state"'],
    ['x.sh', 'cp "$APP_DIR/wrangler.toml" "$APP_DIR/wrangler.local.toml"'],
    ['x.sh', 'source "$(dirname "$0")/lib/wrangler-env.sh"\ntimeout 60 wrangler_pinned d1 list'],
    ['x.sh', 'echo "Waiting for the timeout of 60 seconds"'],
    ['x.sh', 'echo "See https://developers.cloudflare.com/workers/wrangler/commands/"'],
    ['x.mjs', "console.error('Docs: https://developers.cloudflare.com/workers/wrangler/configuration/');"],
    ['x.py', '# wrangler d1 list'],
    ['tool', '#!/usr/bin/env bash\n# wrangler d1 list\necho done'],
    ['notes.txt', 'wrangler d1 list --remote']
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
  const scripts = [...files.filter(path => kindOf(path, readFileSync(join(ROOT, path), 'utf8')) === 'shell'), 'app/scripts/lib/wrangler-env.sh'];
  for (const path of scripts) {
    const checked = spawnSync('bash', ['-n', join(ROOT, path)], { encoding: 'utf8' });
    assert.equal(checked.status, 0, `bash -n ${relative(ROOT, join(ROOT, path))}: ${checked.stderr}`);
  }
});
