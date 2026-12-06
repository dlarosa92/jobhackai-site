# AGENTS.md

Instructions for coding agents working in this repository.

Repositioning work: brief at docs/jobhackai-repositioning-brief.md, execution plan at docs/jobhackai-pr-sequence.md.

## Promotion rules

Pipeline: feature branch off `dev0`, then `dev0` (dev), then `develop` (QA), then `main` (production). All three branches deploy automatically on Cloudflare Pages when a PR merges. These rules bind every agent and every session: Claude, Codex or any other. CLAUDE.md and AGENTS.md carry the same rules; change both together.

1. Start every change on a feature branch off `dev0` and merge it to `dev0` first. Never open a PR from a feature branch into `develop` or `main`.
2. Promote to QA only after the change is merged and verified on dev: a `<topic>-qa-<date>` branch off `develop` that cherry picks (`git cherry-pick -x`) only commits already on `dev0`, then a PR into `develop`.
3. Promote to production only after QA verification and the owner's go ahead: a `<topic>-main-<date>` branch off `main` with the same commits, then a PR into `main`. `main` deploys production on merge.
4. Never merge into `develop` or `main` without the owner's explicit go ahead in the current session. Green CI is required, not sufficient.
5. Run migrations and data tools on dev, then QA, then production, each with the owner's approval.
6. A change that skipped these steps is reverted on the branch it reached, then replayed from `dev0`.
