import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
// Pinned, quiet wrangler: argv array, no shell, no log files, fixed error codes.
import { runWrangler } from '../app/scripts/lib/wrangler-exec.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const dictDir = join(__dirname, '../app/functions/dictionaries');
const wordsPath = join(dictDir, 'english-words.txt');

console.log('Loading english-words dictionary into KV...');

try {
  // Use namespace-id directly (from wrangler.local.toml)
  // Dev namespace ID: 5237372648c34aa6880f91e1a0c9708a
  // Preview namespace ID: 06a6323598244fc8a1b2daadeec8a043
  const namespaceId = process.env.KV_NAMESPACE_ID || '5237372648c34aa6880f91e1a0c9708a';
  
  // Same arguments as before the pin. wrangler 4 has no `kv:key` command, so
  // this fails loudly, as it already did with wrangler 4 before the pin. Do
  // not just respell it `kv key put`: without --remote, wrangler 4 writes
  // local storage and exits 0, so the loader would report success while the
  // remote namespace stays empty. Writing the remote namespace (by default
  // the one dev and QA share) needs `kv key put ... --remote` and the
  // owner's go ahead.
  runWrangler(
    ['kv:key', 'put', `--namespace-id=${namespaceId}`, 'dictionary:english-words', `--path=${wordsPath}`],
    { cwd: join(__dirname, '../app'), stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }
  );
  console.log('✅ Dictionary loaded into KV successfully');
} catch (error) {
  console.error('❌ Failed to load dictionary into KV:', error.message);
  process.exit(1);
}


