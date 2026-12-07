# shellcheck shell=bash
# Pinned, quiet wrangler for operator shell scripts. Source it, then call
# wrangler_pinned exactly where the script used to call wrangler:
#
#   source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/wrangler-env.sh"
#   wrangler_pinned d1 execute "$db" --remote --json --command "SELECT 1"
#
# In an interactive terminal, use a subshell so nothing stays behind:
#
#   ( source app/scripts/lib/wrangler-env.sh && wrangler_pinned whoami )
#
# Shell counterpart of app/scripts/lib/wrangler-exec.mjs (same version, same
# settings; the guard test keeps both in step):
#   * one version: npx --yes wrangler@4.135.0, never a global install;
#   * no log file: wrangler 4.135.0 appends every log line, including the
#     rows that `d1 execute --json` prints, to ~/.wrangler/logs unless
#     WRANGLER_WRITE_LOGS is false, and npx writes ~/.npm/_logs with the full
#     argv (so the SQL) unless logs-max is 0. Each call also points
#     WRANGLER_LOG_PATH and npm's logs-dir at a private temporary directory
#     that is removed when the call ends.
# Sourcing exports only the WRANGLER_* switches, which only wrangler reads.
# The npm settings apply only inside wrangler_pinned, next to its private logs
# dir: exported into the calling shell, logs-max 0 would make every later npm
# command there delete the existing debug logs in npm's default logs dir, and
# loglevel error would hide npm's warnings.
# Credentials pass through unchanged: CLOUDFLARE_API_TOKEN and
# CLOUDFLARE_ACCOUNT_ID, or a prior `wrangler login`
# (app/scripts/API_TOKEN_SETUP.md). Exit status, stdin, stdout and stderr are
# exactly those of wrangler.

JOBHACKAI_WRANGLER_VERSION="4.135.0"

jobhackai_wrangler_quiet_env() {
  export WRANGLER_WRITE_LOGS=false
  export WRANGLER_LOG=log
  export WRANGLER_LOG_SANITIZE=true
  export WRANGLER_SEND_METRICS=false
  export WRANGLER_SEND_ERROR_REPORTS=false
  unset WRANGLER_OUTPUT_FILE_PATH WRANGLER_OUTPUT_FILE_DIRECTORY
}

# Only called inside wrangler_pinned; $1 is the private logs dir.
jobhackai_wrangler_quiet_npm_env() {
  # npm reads npm_config_* without regard to case: drop other spellings.
  unset NPM_CONFIG_LOGS_MAX NPM_CONFIG_LOGS_DIR NPM_CONFIG_LOGLEVEL NPM_CONFIG_UPDATE_NOTIFIER
  export npm_config_logs_max=0
  export npm_config_logs_dir="$1"
  export npm_config_loglevel=error
  export npm_config_update_notifier=false
}

jobhackai_wrangler_quiet_env

# Runs in a subshell so the EXIT trap removes the temporary directory however
# the call ends, also under set -e, without touching the caller's traps, and
# so that the npm settings never reach the caller.
wrangler_pinned() (
  jobhackai_wrangler_quiet_env
  jobhackai_wrangler_log_dir="$(mktemp -d "${TMPDIR:-/tmp}/jobhackai-wrangler.XXXXXX")" || exit 1
  trap 'rm -rf "$jobhackai_wrangler_log_dir"' EXIT
  export WRANGLER_LOG_PATH="$jobhackai_wrangler_log_dir"
  jobhackai_wrangler_quiet_npm_env "$jobhackai_wrangler_log_dir"
  npx --yes "wrangler@${JOBHACKAI_WRANGLER_VERSION}" "$@"
)
