# Script caching and releases

## What happens

- Pages are fetched fresh on every visit (`max-age=0`).
- Scripts under `/js/` are kept by the browser for 4 hours on production and dev (`max-age=14400`). QA sends `no-store`, so QA never shows this.
- The site has no bundler. Modules import each other by plain path, with no version in the path.

So for up to 4 hours after a release, a returning visitor's browser can run a new page with a mix of new and previous script files. If a new file imports a name the previous copy of another file does not export, or a previous file imports a file that was removed, the whole script of that page stops.

## Rules for changes

1. Do not rename or remove an export of an existing module in the same release that changes its importers. Put new names in a new file. Keep the previous file and its exports for one more release.
2. Do not delete a module that the live version of another module imports. Delete it one release later.
3. `node --test app/functions/_lib/__tests__/js-module-graph.test.mjs` checks that every import between browser modules names a real export. CI runs it on every change under `js/` and `marketing/js/`.

## Check before a release

```
node app/scripts/js-module-compat.mjs --against=origin/main
```

It compares the modules live on production with the tree to be released and lists every pairing that would not link. It exits 1 if there is one.

The check covers names only. A pairing that links can still behave differently from what either version expects.

## Release step

For a release that changes how modules work together, lower the browser cache lifetime of scripts first:

1. At least 4 hours before the release, set the production zone to revalidate `/js/*` on every load (browser cache lifetime 0, or "respect existing headers") for the app and marketing hosts.
2. Confirm with `curl -sI https://app.jobhackai.io/js/firebase-auth.js`: `cache-control` shows `max-age=0`.
3. Release. Every browser now checks each script against the new version, so it never mixes versions.
4. Afterwards the previous lifetime can be restored.

This is a production setting. It needs the owner's go ahead like any other release step.
