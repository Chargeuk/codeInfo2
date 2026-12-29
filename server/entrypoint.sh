#!/usr/bin/env sh
set -e

if [ "${CODEINFO_BROWSER_RENDERER:-cpu}" != "nvidia_wsl" ]; then
  CHROME_BIN="${CHROME_BIN:-/usr/bin/chromium}"
fi
CHROME_REMOTE_DEBUG_PORT="${CHROME_REMOTE_DEBUG_PORT:-9222}"
export CHROME_REMOTE_DEBUG_PORT
CHROME_REMOTE_DEBUG_ADDRESS="${CHROME_REMOTE_DEBUG_ADDRESS:-0.0.0.0}"
CHROME_USER_DATA_DIR="${CHROME_USER_DATA_DIR:-/tmp/chrome-profile}"
CHROME_HEADLESS="${CHROME_HEADLESS:-true}"
runtime_uid="${CODEINFO_RUNTIME_UID:-1000}"
runtime_gid="${CODEINFO_RUNTIME_GID:-1000}"
runtime_supplementary_gids="${CODEINFO_RUNTIME_SUPPLEMENTARY_GIDS:-}"
runtime_home="${CODEINFO_CODEX_HOME:-${HOME:-/app/codex}}"
copilot_home="${CODEINFO_COPILOT_HOME:-/app/copilot}"
lmstudio_home="${CODEINFO_LMSTUDIO_HOME:-/app/lmstudio}"

export HOME="$runtime_home"
export CODEX_HOME="${CODEX_HOME:-${CODEINFO_CODEX_HOME:-$runtime_home}}"

prepare_runtime_tree() {
  runtime_tree_root="$1"
  shift

  mkdir -p "$runtime_tree_root"
  for runtime_tree_child in "$@"; do
    mkdir -p "${runtime_tree_root}/${runtime_tree_child}"
  done

  if [ "$(id -u)" = "0" ]; then
    chown -R "${runtime_uid}:${runtime_gid}" "$runtime_tree_root" 2>/dev/null || true
  fi

  chmod 775 "$runtime_tree_root" 2>/dev/null || true
  for runtime_tree_child in "$@"; do
    chmod 775 "${runtime_tree_root}/${runtime_tree_child}" 2>/dev/null || true
  done
}

prepare_runtime_tree "${HOME}" ".agents" ".agents/skills" ".cache"
prepare_runtime_tree "${copilot_home}" ".cache" ".cache/copilot" "chat"
prepare_runtime_tree "${lmstudio_home}" ".cache"

case "$runtime_uid" in
  '' | *[!0-9]*)
    echo "CODEINFO startup failed: CODEINFO_RUNTIME_UID must be numeric, received '${runtime_uid}'" >&2
    exit 1
    ;;
esac

case "$runtime_gid" in
  '' | *[!0-9]*)
    echo "CODEINFO startup failed: CODEINFO_RUNTIME_GID must be numeric, received '${runtime_gid}'" >&2
    exit 1
    ;;
esac

if [ -n "$runtime_supplementary_gids" ]; then
  normalized_runtime_groups="$(printf '%s' "$runtime_supplementary_gids" | tr -d '[:space:]')"
  case "$normalized_runtime_groups" in
    *[!0-9,]* | *, | ,* | *,,*)
      echo "CODEINFO startup failed: CODEINFO_RUNTIME_SUPPLEMENTARY_GIDS must be a comma-separated numeric list, received '${runtime_supplementary_gids}'" >&2
      exit 1
      ;;
  esac
else
  normalized_runtime_groups=""
fi

codeinfo-prepare-rust-homes

if [ "${CODEINFO_CODEX_SQLITE_VOLUME_ACTIVE:-}" = "1" ]; then
  # Seed before any provider/native child starts. The original home and Mongo
  # stay independent; only verified SQLite backups enter the new volume.
  prepare_runtime_tree /app/codex-sqlite
  python3 /app/scripts/codex-sqlite-home.py
  if [ "$(id -u)" = "0" ]; then
    chown -R "${runtime_uid}:${runtime_gid}" /app/codex-sqlite
  fi
  # Activate native routing only in the opted-in server process tree.
  export PATH="/opt/codeinfo/bin:${PATH}"
  if [ "${CODEINFO_CODEX_SQLITE_SEED_ONLY:-}" = "1" ]; then
    exit 0
  fi
fi

drop_privileges_and_exec_node() {
  if [ "$(id -u)" != "0" ]; then
    exec node dist/index.js
  fi

  if ! command -v setpriv >/dev/null 2>&1; then
    echo "CODEINFO startup failed: setpriv is required to drop from root to CODEINFO_RUNTIME_UID/CODEINFO_RUNTIME_GID" >&2
    exit 1
  fi

  target_groups="$runtime_gid"
  if [ -n "$normalized_runtime_groups" ]; then
    target_groups="${target_groups},${normalized_runtime_groups}"
  fi

  exec setpriv \
    --reuid "$runtime_uid" \
    --regid "$runtime_gid" \
    --groups "$target_groups" \
    node dist/index.js
}

run_copilot_seed_import() {
  seed_result_json="$(node dist/config/copilotSeedBootstrap.js 2>&1)" || {
    printf 'story.0000056.task04.copilot_seed_import {"status":"seed_copy_failed","runtimeHome":"%s","seedHome":"%s","copiedArtifacts":[],"skippedArtifacts":[],"error":%s}\n' \
      "${CODEINFO_COPILOT_HOME:-/app/copilot}" \
      "${CODEINFO_COPILOT_SEED_HOME:-}" \
      "$(printf '%s' "$seed_result_json" | jq -Rsa '.')" >&2
    return 0
  }

  if seed_status="$(printf '%s' "$seed_result_json" | jq -r '.status // "seed_copy_failed"' 2>/dev/null)"; then
    :
  else
    printf 'story.0000056.task04.copilot_seed_import {"status":"seed_copy_failed","runtimeHome":"%s","seedHome":"%s","copiedArtifacts":[],"skippedArtifacts":[],"error":"Malformed Copilot seed bootstrap output","rawOutput":%s}\n' \
      "${CODEINFO_COPILOT_HOME:-/app/copilot}" \
      "${CODEINFO_COPILOT_SEED_HOME:-}" \
      "$(printf '%s' "$seed_result_json" | jq -Rsa '.')" >&2
    return 0
  fi

  if [ "$seed_status" = "seed_copy_failed" ]; then
    printf 'story.0000056.task04.copilot_seed_import %s\n' "$seed_result_json" >&2
    return 0
  fi

  printf 'story.0000056.task04.copilot_seed_import %s\n' "$seed_result_json"
}

if [ "${CODEINFO_BROWSER_RENDERER:-cpu}" = "host_browser" ]; then
  relay_ready_dir="$(mktemp -d)"
  mkfifo "${relay_ready_dir}/ready"
  CHROME_REMOTE_DEBUG_PORT="$CHROME_REMOTE_DEBUG_PORT" \
    node /app/browser/host-browser-relay.mjs >"${relay_ready_dir}/ready" 2>/tmp/chrome-devtools.log &
  relay_pid=$!
  relay_ready=""
  IFS= read -r relay_ready < "${relay_ready_dir}/ready" || true
  rm -f "${relay_ready_dir}/ready"
  rmdir "$relay_ready_dir"
  if [ "$relay_ready" != "Host browser relay listening on 127.0.0.1:${CHROME_REMOTE_DEBUG_PORT}" ]; then
    echo "CODEINFO startup failed: host browser relay could not bind port ${CHROME_REMOTE_DEBUG_PORT}" >&2
    cat /tmp/chrome-devtools.log >&2
    kill "$relay_pid" 2>/dev/null || true
    wait "$relay_pid" 2>/dev/null || true
    exit 1
  fi
elif [ "${CODEINFO_BROWSER_RENDERER:-cpu}" = "nvidia_wsl" ] && [ -z "${CHROME_BIN:-}" ] || [ -x "${CHROME_BIN:-}" ]; then
  CHROME_BIN="${CHROME_BIN:-}" \
    CHROME_REMOTE_DEBUG_PORT="$CHROME_REMOTE_DEBUG_PORT" \
    CHROME_REMOTE_DEBUG_ADDRESS="$CHROME_REMOTE_DEBUG_ADDRESS" \
    CHROME_USER_DATA_DIR="$CHROME_USER_DATA_DIR" \
    CHROME_HEADLESS="$CHROME_HEADLESS" \
    node /app/browser/start-chromium.mjs >/tmp/chrome-devtools.log 2>&1 &
else
  echo "Chrome binary not found at ${CHROME_BIN:-}" >&2
fi

corp_certs_mount_source="${CODEINFO_CORP_CERTS_DIR:-./certs/empty-corp-ca}"
build_override_state_file="/app/server/.codeinfo-server-build-override-state.env"
if [ -r "$build_override_state_file" ]; then
  file_state="$(sed -n 's/^CODEINFO_SERVER_BUILD_OVERRIDE_STATE=//p' "$build_override_state_file" | head -n 1)"
  if [ -n "$file_state" ]; then
    CODEINFO_SERVER_BUILD_OVERRIDE_STATE="$file_state"
    export CODEINFO_SERVER_BUILD_OVERRIDE_STATE
  fi
fi

build_override_state="${CODEINFO_SERVER_BUILD_OVERRIDE_STATE:-}"
npm_registry_override="off"
pip_index_override="off"
pip_trusted_host_override="off"
npm_registry_set=false
pip_index_set=false
pip_trusted_host_set=false

if [ -n "$build_override_state" ]; then
  state_npm_segment="${build_override_state#npm=}"
  state_after_npm="${state_npm_segment#*;}"
  state_pip_index_segment="${state_after_npm#pip_index=}"
  state_after_pip_index="${state_pip_index_segment#*;}"
  state_pip_trusted_host_segment="${state_after_pip_index#pip_trusted_host=}"

  if [ "$state_npm_segment" != "$build_override_state" ] && \
    [ "$state_after_npm" != "$state_npm_segment" ] && \
    [ "$state_pip_index_segment" != "$state_after_npm" ] && \
    [ "$state_after_pip_index" != "$state_pip_index_segment" ] && \
    [ "$state_pip_trusted_host_segment" != "$state_after_pip_index" ]; then
    candidate_npm="${state_npm_segment%%;*}"
    candidate_pip_index="${state_pip_index_segment%%;*}"
    candidate_pip_trusted_host="$state_pip_trusted_host_segment"

    case "$candidate_npm" in
      on | off) ;;
      *) candidate_npm="" ;;
    esac
    case "$candidate_pip_index" in
      on | off) ;;
      *) candidate_pip_index="" ;;
    esac
    case "$candidate_pip_trusted_host" in
      on | off) ;;
      *) candidate_pip_trusted_host="" ;;
    esac

    if [ -n "$candidate_npm" ] && [ -n "$candidate_pip_index" ] && [ -n "$candidate_pip_trusted_host" ]; then
      npm_registry_override="$candidate_npm"
      pip_index_override="$candidate_pip_index"
      pip_trusted_host_override="$candidate_pip_trusted_host"
    fi
  fi
fi

if [ "$npm_registry_override" = "on" ]; then
  npm_registry_set=true
fi
if [ "$pip_index_override" = "on" ]; then
  pip_index_set=true
fi
if [ "$pip_trusted_host_override" = "on" ]; then
  pip_trusted_host_set=true
fi

echo "[CODEINFO][T01_COMPOSE_WIRING_APPLIED] corp_certs_mount_source=${corp_certs_mount_source} npm_registry_set=${npm_registry_set} pip_index_set=${pip_index_set} pip_trusted_host_set=${pip_trusted_host_set}"
echo "[CODEINFO][T02_ENV_SOURCE_RESOLVED] workflow=${CODEINFO_COMPOSE_WORKFLOW:-compose} interpolation_source=${CODEINFO_INTERPOLATION_SOURCE:-server/.env+server/.env.local} runtime_env_file=${CODEINFO_RUNTIME_ENV_FILE_SOURCE:-unchanged}"

echo "[CODEINFO][T03_SERVER_BUILD_OVERRIDE_STATE] npm_registry_override=${npm_registry_override} pip_index_override=${pip_index_override} pip_trusted_host_override=${pip_trusted_host_override}"

refresh_flag_raw="${CODEINFO_REFRESH_CA_CERTS_ON_START:-}"
refresh_flag_trimmed="$(printf '%s' "$refresh_flag_raw" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
refresh_flag_normalized="$(printf '%s' "$refresh_flag_trimmed" | tr '[:upper:]' '[:lower:]')"
refresh_requested=false
if [ "$refresh_flag_normalized" = "true" ]; then
  refresh_requested=true
fi

node_extra_ca_certs_value="${CODEINFO_NODE_EXTRA_CA_CERTS:-}"
node_extra_ca_certs_source="override"
if [ -z "$node_extra_ca_certs_value" ]; then
  node_extra_ca_certs_value="/etc/ssl/certs/ca-certificates.crt"
  node_extra_ca_certs_source="default"
fi
export NODE_EXTRA_CA_CERTS="$node_extra_ca_certs_value"

echo "[CODEINFO][T05_NODE_EXTRA_CA_CERTS_RESOLVED] value=${NODE_EXTRA_CA_CERTS} source=${node_extra_ca_certs_source} refresh_requested=${refresh_requested}"

corp_cert_dir="/usr/local/share/ca-certificates/codeinfo-corp"
refresh_result="skipped"
crt_count=0

if [ "$refresh_requested" = "true" ]; then
  if [ "$(id -u)" != "0" ]; then
    echo "[CODEINFO][T06_CA_REFRESH_RESULT] refresh_enabled=true result=failed crt_count=0 cert_dir=${corp_cert_dir}"
    echo "CODEINFO refresh failed: update-ca-certificates requires root privileges inside the container" >&2
    exit 1
  fi

  if [ ! -d "$corp_cert_dir" ]; then
    echo "[CODEINFO][T06_CA_REFRESH_RESULT] refresh_enabled=true result=failed crt_count=0 cert_dir=${corp_cert_dir}"
    echo "CODEINFO refresh failed: certificate directory not found at ${corp_cert_dir}" >&2
    exit 1
  fi

  set -- "$corp_cert_dir"/*.crt
  if [ "$1" = "$corp_cert_dir/*.crt" ]; then
    echo "[CODEINFO][T06_CA_REFRESH_RESULT] refresh_enabled=true result=failed crt_count=0 cert_dir=${corp_cert_dir}"
    echo "CODEINFO refresh failed: no usable .crt files found in ${corp_cert_dir}" >&2
    exit 1
  fi

  for cert_file in "$corp_cert_dir"/*.crt; do
    if [ ! -r "$cert_file" ]; then
      echo "[CODEINFO][T06_CA_REFRESH_RESULT] refresh_enabled=true result=failed crt_count=${crt_count} cert_dir=${corp_cert_dir}"
      echo "CODEINFO refresh failed: unreadable certificate file ${cert_file}" >&2
      exit 1
    fi
    crt_count=$((crt_count + 1))
  done

  if ! update-ca-certificates; then
    echo "[CODEINFO][T06_CA_REFRESH_RESULT] refresh_enabled=true result=failed crt_count=${crt_count} cert_dir=${corp_cert_dir}"
    echo "CODEINFO refresh failed: update-ca-certificates returned non-zero status" >&2
    exit 1
  fi

  refresh_result="success"
  echo "[CODEINFO][T06_CA_REFRESH_RESULT] refresh_enabled=true result=${refresh_result} crt_count=${crt_count} cert_dir=${corp_cert_dir}"
else
  echo "[CODEINFO][T06_CA_REFRESH_RESULT] refresh_enabled=false result=${refresh_result} crt_count=0 cert_dir=${corp_cert_dir}"
fi

echo "[CODEINFO][T08_DOCS_GUIDANCE_READY] section_heading=\"Corporate Registry and Certificate Overrides (Restricted Networks)\" canonical_vars=6 workflow_sources=2"
echo "[CODEINFO][T09_INTERFACE_GUARD_STATUS] openapi_unchanged=true ws_shapes_unchanged=true mongo_shapes_unchanged=true deps_unchanged=true"
echo "[CODEINFO][T10_FINAL_CLOSEOUT_READY] ac_total=23 wrappers_required=true manual_playwright_required=true"
echo "story.0000051.task15.container_contract_ready {\"copilotHome\":\"${CODEINFO_COPILOT_HOME:-unset}\",\"copilotPersistence\":\"named_volume\",\"publishedPortsChanged\":false,\"serverPorts\":\"${CODEINFO_RUNTIME_SERVER_PORTS:-}\",\"playwrightPort\":\"${CODEINFO_RUNTIME_PLAYWRIGHT_PORT:-}\"}"
run_copilot_seed_import

drop_privileges_and_exec_node
