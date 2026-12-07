# Script caching and releases

## What happens

- Pages are fetched fresh on every visit (the host tells the browser to check each time).
- Scripts under `/js/` are kept by the browser for 4 hours on production, QA and dev (`max-age=14400`). QA used to send `no-store` on every response, which hid this there; since December 2026 QA caches exactly as production does (`app/functions/_middleware.js`, `marketing/_headers`), so a tester who visits QA before and after a deploy sees the same mix a returning visitor sees in production.
- The site has no bundler. Pages and modules ask for scripts by plain path, some with a version (`js/firebase-auth.js?v=20261207-2`), some without.
- A browser stores a script under its full address, version included.

So for up to 4 hours after a release, a returning visitor's browser can run a new page with a mix of new and previous scripts. Two things can go wrong:

1. **It does not link.** A new file imports a name the previous copy of another file does not export, or a previous file imports a file that was removed. The whole script of that page stops.
2. **It links but behaves differently.** A new page talks to a previous copy of a script that does not do what the page now expects.

## The rule that removes both

**When a script changes, change the address of every reference to it**: the `?v=` in every page that loads it and in every module that imports it. A browser then has no previous copy under the new address and fetches the new one.

- A module that gets a new import address has itself changed, so its own references change too. This ends at the pages, which are always fresh.
- Every reference to one module on a page must use the same address. Two addresses load the module twice, with separate state.
- A file under a new name needs nothing: no browser holds it.

When every changed script follows this rule, no previous copy of a changed script ever runs. What still runs from before is unchanged, so it asks for the same addresses as its new copy.

## Two weaker rules, for a change that keeps an address

1. Do not rename or remove an export of an existing module in the same release that changes its importers. Put new names in a new file. Keep the previous file and its exports for one more release.
2. Do not delete a module that the live version of another module imports. Delete it one release later.

These keep the mix linking. They do not cover behaviour.

## The check

```
node app/scripts/js-module-compat.mjs --against=origin/main --release=<commit> [--strict]
```

It reads the pages and scripts both sites serve at the two commits (the same file list as the parity tool) and reports:

| Line | Meaning |
|---|---|
| missing | The release refers to a script or a name that is not there. |
| new with previous | A new page or script asks, at an address the live release also used, for a name the live copy does not export. |
| previous with new | A live script that can still be asked for imports a file that is gone, or a name the new copy does not export. |
| two addresses | A page loads one module under two addresses. |
| reused address | A changed script is still asked for at an address the live release used. Counted only with `--strict`. |

- It exits 1 when it counts a problem, 2 on a usage error.
- A missing reference or a doubled module that the live release already has is counted apart and does not fail the check.
- It reads script tags, static imports, `import()` with a literal path (in scripts, and in module or plain script code inside pages).
- It does not see:
  - a path built at run time, or `import()` with a template literal;
  - a script loaded by setting `script.src` in code (`js/schedule-feedback-widget.js` loads `js/feedback-widget.js` this way, and `js/voice-interview.js` its vendor scripts);
  - a script named in a Pages Function: `app/functions/api/auth/linkedin/callback.js` imports `/js/auth-tool-return.js` with no version, and `app/functions/analytics-check.js` (QA only) names `js/cookie-consent.js`.

  When one of those scripts changes, change its address at the place that loads it by hand.
- It is read only: it runs git and prints a report.

CI (`.github/workflows/test-js-modules.yml`) runs it on every change to a page or a script of either site, against the commit before (on a push of several commits, against the one before the last). A pull request into `main` also runs it with `--strict`.

## Before a production release

1. `node app/scripts/js-module-compat.mjs --against=origin/main --release=<QA commit> --strict` reports no problem. This is part of the release proofs.
2. If it cannot pass, lower the browser cache lifetime of scripts first:
   1. At least 4 hours before the release, set the production zone to revalidate `/js/*` on every load (browser cache lifetime 0, or "respect existing headers") for the app and marketing hosts.
   2. Confirm with `curl -sI https://app.jobhackai.io/js/firebase-auth.js`: `cache-control` shows `max-age=0`.
   3. Release. Every browser now checks each script against the new version, so it never mixes versions.
   4. Afterwards the previous lifetime can be restored.

   This is a production setting. It needs the owner's go ahead like any other release step.
