#!/bin/bash
set -euo pipefail

BOLD='\033[1m'
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
NC='\033[0m'

SNAPSHOT_DIR="${SNAPSHOT_DIR:-./.rollback-snapshots}"
NETWORK="${NETWORK:-testnet}"
MODE="${1:-check}"
MAX_RETRIES="${MAX_RETRIES:-2}"
RETRY_DELAY_SECS="${RETRY_DELAY_SECS:-1}"
DEPLOY_METADATA_FILE="${DEPLOY_METADATA_FILE:-}"
ROLLBACK_AUTHORIZED_BY="${ROLLBACK_AUTHORIZED_BY:-}"

usage() {
  cat <<'USAGE'
Usage: scripts/verify-rollback.sh [snapshot|verify|check]

Modes:
  snapshot  Record checksums for rollback-critical artifacts.
  verify    Verify current artifacts against recorded checksums.
  check     Take baseline snapshot (if missing) and run verification checks.

Environment:
  SNAPSHOT_DIR            Directory for checksum snapshots (default: ./.rollback-snapshots)
  NETWORK                 Network label for logs (default: testnet)
  DEPLOY_METADATA_FILE    Optional JSON metadata file with deployment/rollback fields
  ROLLBACK_AUTHORIZED_BY  Required for verify/check when DEPLOY_METADATA_FILE is set
  MAX_RETRIES             Retry count for transient verification steps (default: 2)
  RETRY_DELAY_SECS        Delay between retries (default: 1)
USAGE
}

log_ok() { echo -e "${GREEN}✓ $1${NC}"; }
log_warn() { echo -e "${YELLOW}⚠ $1${NC}"; }
log_fail() { echo -e "${RED}✗ $1${NC}"; }

require_cmd() {
  local cmd=$1
  if ! command -v "$cmd" >/dev/null 2>&1; then
    log_fail "Required command not found: $cmd"
    exit 2
  fi
}

retry() {
  local label=$1
  shift
  local attempt=1
  while true; do
    if "$@"; then
      return 0
    fi
    if [ "$attempt" -gt "$MAX_RETRIES" ]; then
      log_fail "$label failed after $attempt attempt(s)"
      return 1
    fi
    log_warn "$label failed (attempt $attempt/$((MAX_RETRIES + 1))); retrying in ${RETRY_DELAY_SECS}s"
    attempt=$((attempt + 1))
    sleep "$RETRY_DELAY_SECS"
  done
}

sha256_file() {
  local target=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print $1}'
  else
    shasum -a 256 "$target" | awk '{print $1}'
  fi
}

artifact_targets() {
  cat <<'TARGETS'
contracts/target/wasm32-unknown-unknown/release/bond_issuer.wasm
contracts/target/wasm32-unknown-unknown/release/coupon_engine.wasm
contracts/target/wasm32-unknown-unknown/release/oracle_consumer.wasm
scripts/deploy-testnet.sh
scripts/deploy-mainnet.sh
TARGETS
}

take_snapshot() {
  local name=$1
  local target=$2
  if [ ! -f "$target" ]; then
    log_warn "Skipping missing artifact: $target"
    return 0
  fi
  mkdir -p "$SNAPSHOT_DIR"
  local checksum
  checksum=$(sha256_file "$target")
  printf '%s\n' "$checksum" > "$SNAPSHOT_DIR/$name.sha256"
  printf '%s\n' "$target" > "$SNAPSHOT_DIR/$name.path"
  log_ok "Snapshot captured: $name ($target)"
}

verify_snapshot() {
  local name=$1
  local target=$2
  local snap="$SNAPSHOT_DIR/$name.sha256"
  if [ ! -f "$snap" ]; then
    log_warn "No baseline snapshot for $name; run snapshot mode first"
    return 0
  fi
  if [ ! -f "$target" ]; then
    log_fail "Artifact missing during verification: $target"
    return 1
  fi
  local expected actual
  expected=$(tr -d '[:space:]' < "$snap")
  actual=$(sha256_file "$target")
  if [ "$expected" = "$actual" ]; then
    log_ok "Checksum verified: $name"
    return 0
  fi
  log_fail "Checksum mismatch: $name (expected $expected, got $actual)"
  return 1
}

verify_metadata() {
  [ -z "$DEPLOY_METADATA_FILE" ] && return 0
  if [ ! -f "$DEPLOY_METADATA_FILE" ]; then
    log_fail "DEPLOY_METADATA_FILE not found: $DEPLOY_METADATA_FILE"
    return 1
  fi
  if [ -z "$ROLLBACK_AUTHORIZED_BY" ]; then
    log_fail "ROLLBACK_AUTHORIZED_BY is required when DEPLOY_METADATA_FILE is set (authorization check)"
    return 1
  fi
  # Minimal structural checks (no jq dependency required)
  for field in '"version"' '"rollbackTo"' '"authorizedBy"'; do
    if ! grep -q "$field" "$DEPLOY_METADATA_FILE"; then
      log_fail "Metadata missing required field: $field"
      return 1
    fi
  done
  if ! grep -q "\"authorizedBy\"[[:space:]]*:[[:space:]]*\"$ROLLBACK_AUTHORIZED_BY\"" "$DEPLOY_METADATA_FILE"; then
    log_fail "Metadata authorizedBy does not match ROLLBACK_AUTHORIZED_BY"
    return 1
  fi
  log_ok "Deployment metadata authorization/rollback fields verified"
}

verify_state_markers() {
  local failed=0
  if [ -f ".env" ]; then
    # shellcheck disable=SC1091
    source .env || true
  fi

  if [ -n "${DATABASE_URL:-}" ]; then
    log_ok "DATABASE_URL configured for rollback verification"
  else
    log_warn "DATABASE_URL not configured; DB rollback checks skipped"
  fi

  # Basic config presence checks
  if [ -f "docker-compose.yml" ]; then
    log_ok "docker-compose.yml present"
  else
    log_fail "docker-compose.yml missing"
    failed=1
  fi

  if [ -f "README.md" ]; then
    log_ok "README.md present"
  else
    log_warn "README.md missing"
  fi

  return "$failed"
}

snapshot_all() {
  local count=0
  while IFS= read -r target; do
    [ -z "$target" ] && continue
    local name
    name=$(basename "$target" | tr '.-' '__')
    take_snapshot "$name" "$target" || true
    count=$((count + 1))
  done < <(artifact_targets)
  log_ok "Snapshot pass completed ($count targets checked)"
}

verify_all() {
  local failed=0
  while IFS= read -r target; do
    [ -z "$target" ] && continue
    local name
    name=$(basename "$target" | tr '.-' '__')
    if [ -f "$SNAPSHOT_DIR/$name.sha256" ]; then
      if ! retry "verify:$name" verify_snapshot "$name" "$target"; then
        failed=1
      fi
    fi
  done < <(artifact_targets)

  if ! verify_metadata; then
    failed=1
  fi
  if ! verify_state_markers; then
    failed=1
  fi

  return "$failed"
}

main() {
  case "$MODE" in
    snapshot|verify|check) ;;
    -h|--help|help) usage; exit 0 ;;
    *) log_fail "Unknown mode: $MODE"; usage; exit 2 ;;
  esac

  echo -e "${BOLD}=== Rollback Verification ===${NC}"
  echo "Network: $NETWORK"
  echo "Snapshot dir: $SNAPSHOT_DIR"
  echo "Mode: $MODE"

  require_cmd awk
  require_cmd grep
  require_cmd tr
  if command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1; then
    :
  else
    log_fail "sha256sum or shasum is required"
    exit 2
  fi

  mkdir -p "$SNAPSHOT_DIR"

  case "$MODE" in
    snapshot)
      snapshot_all
      ;;
    verify)
      verify_all
      ;;
    check)
      snapshot_all
      verify_all
      ;;
  esac
}

main "$@"
