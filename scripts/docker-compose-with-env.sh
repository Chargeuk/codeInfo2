#!/usr/bin/env bash

set -euo pipefail

CODEINFO_COMPOSE_PREFLIGHT_MARKER="DEV-0000050:T09:compose_preflight_result"
DOCKER_BIN="${CODEINFO_DOCKER_BIN:-docker}"

# Cross-platform docker-compose launcher for this repo.
# Why this exists:
# - We run compose on macOS and WSL/Linux.
# - The server container needs Docker socket access for Testcontainers.
# - UID/GID and socket-group behavior differ by host/runtime.
#
# Docker Desktop:
# - The active socket may be exposed via Docker context/DOCKER_HOST or
#   ~/.docker/run/docker.sock, not always /var/run/docker.sock.
# - Even when host-side socket metadata looks non-root, the mounted socket can
#   appear inside Linux containers as root:root with mode 660.
# - Because Compose user/group values are decided on the host, macOS keeps the
#   existing root-based fallback rather than trying to mirror host-side gid
#   values that do not map cleanly into Linux containers.
#
# WSL/Linux:
# - The socket is typically /var/run/docker.sock with a non-root group
#   (for example "docker"), so mapping host uid/gid and socket gid works.

docker_cmd() {
  "${DOCKER_BIN}" "$@"
}

resolve_display_locale() {
  if [ -n "${CODEINFO_DISPLAY_LOCALE:-}" ]; then
    printf '%s\n' "${CODEINFO_DISPLAY_LOCALE}"
    return 0
  fi

  node -e '
const locale = Intl.DateTimeFormat().resolvedOptions().locale;
process.stdout.write(locale || "en-US");
'
}

resolve_display_time_zone() {
  if [ -n "${CODEINFO_DISPLAY_TIME_ZONE:-}" ]; then
    printf '%s\n' "${CODEINFO_DISPLAY_TIME_ZONE}"
    return 0
  fi

  node -e '
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
process.stdout.write(timeZone || "UTC");
'
}

PORT_PROBE_LAST_ERROR=""
LOCAL_CHROME_REMOTE_DEBUG_PORT=9222

json_bool() {
  case "${1:-}" in
    1 | true | TRUE | yes | YES | on | ON)
      printf 'true'
      ;;
    *)
      printf 'false'
      ;;
  esac
}

emit_compose_preflight_marker() {
  local result="$1"
  local compose_file="$2"
  local playwright_present="$3"
  local checked_ports_csv="$4"

  node -e '
const [marker, composeFile, result, playwrightPresent, checkedPortsCsv] = process.argv.slice(1);
const checkedPorts = checkedPortsCsv
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean)
  .map((value) => Number(value));
console.log(`${marker} ${JSON.stringify({
  composeFile,
  result,
  playwrightServicePresent: playwrightPresent === "true",
  checkedPorts,
})}`);
' "${CODEINFO_COMPOSE_PREFLIGHT_MARKER}" "${compose_file}" "${result}" "${playwright_present}" "${checked_ports_csv}"
}

fail_preflight() {
  local compose_file="$1"
  local playwright_present="$2"
  local checked_ports_csv="$3"
  local message="$4"

  emit_compose_preflight_marker "failed" "${compose_file}" "${playwright_present}" "${checked_ports_csv}"
  printf '%s\n' "${message}" >&2
  exit 1
}

resolve_docker_socket() {
  local endpoint path

  # 1) Respect an explicit DOCKER_HOST unix endpoint when present.
  if [ -n "${DOCKER_HOST:-}" ]; then
    case "${DOCKER_HOST}" in
      unix://*)
        path="${DOCKER_HOST#unix://}"
        if [ -S "${path}" ]; then
          printf '%s\n' "${path}"
          return 0
        fi
        ;;
    esac
  fi

  # 2) Use the active Docker context endpoint (works well on macOS Desktop).
  endpoint="$(docker_cmd context inspect --format '{{ .Endpoints.docker.Host }}' 2>/dev/null || true)"
  case "${endpoint}" in
    unix://*)
      path="${endpoint#unix://}"
      if [ -S "${path}" ]; then
        printf '%s\n' "${path}"
        return 0
      fi
      ;;
  esac

  # 3) Fallback paths:
  #    - /var/run/docker.sock (common on WSL/Linux)
  #    - ~/.docker/run/docker.sock (common on macOS Docker Desktop)
  for path in \
    /var/run/docker.sock \
    "${HOME:-}/.docker/run/docker.sock" \
    "${HOME:-}/.docker/desktop/docker.sock"; do
    if [ -S "${path}" ]; then
      printf '%s\n' "${path}"
      return 0
    fi
  done

  printf '%s\n' "/var/run/docker.sock"
}

parse_compose_args() {
  COMPOSE_FILES=()
  COMPOSE_FILE_EXPLICIT=0
  COMPOSE_BASE_ADDED=0
  COMPOSE_PROJECT_DIRECTORY=""
  COMPOSE_OPTIONS=()
  COMPOSE_SUBCOMMAND=""
  COMPOSE_SUBCOMMAND_ARGS=()

  while [ "$#" -gt 0 ]; do
    if [ -z "${COMPOSE_SUBCOMMAND}" ]; then
      case "$1" in
        -f | --file | --env-file | -p | --project-name | --profile | --project-directory | --ansi | --progress)
          if [ "$#" -lt 2 ]; then
            printf 'CODEINFO compose wrapper failed: option %s requires a value\n' "$1" >&2
            exit 1
          fi
          if [ "$1" = "-f" ] || [ "$1" = "--file" ]; then
            COMPOSE_FILES+=("$2")
            COMPOSE_FILE_EXPLICIT=1
          fi
          if [ "$1" = "--project-directory" ]; then
            COMPOSE_PROJECT_DIRECTORY="$2"
          fi
          COMPOSE_OPTIONS+=("$1" "$2")
          shift 2
          continue
          ;;
        -f?* | --file=* | --env-file=* | --project-name=* | --profile=* | --project-directory=* | --ansi=* | --progress=*)
          case "$1" in
            -f?*)
              local file_value="${1#-f}"
              COMPOSE_FILES+=("${file_value#=}")
              COMPOSE_FILE_EXPLICIT=1
              ;;
            --file=*)
              COMPOSE_FILES+=("${1#*=}")
              COMPOSE_FILE_EXPLICIT=1
              ;;
            --project-directory=*)
              COMPOSE_PROJECT_DIRECTORY="${1#*=}"
              ;;
          esac
          COMPOSE_OPTIONS+=("$1")
          shift
          continue
          ;;
        -*)
          COMPOSE_OPTIONS+=("$1")
          shift
          continue
          ;;
        *)
          COMPOSE_SUBCOMMAND="$1"
          shift
          continue
          ;;
      esac
    fi

    COMPOSE_SUBCOMMAND_ARGS+=("$1")
    shift
  done

  COMPOSE_USER_FILE_COUNT="${#COMPOSE_FILES[@]}"
  if [ "${COMPOSE_USER_FILE_COUNT}" -eq 0 ]; then
    COMPOSE_FILES=("docker-compose.yml")
  fi
}

compose_profile_for_files() {
  local file
  for file in "${COMPOSE_FILES[@]}"; do
    case "$(basename "${file}")" in
      docker-compose.local.yml)
        printf 'local\n'
        return 0
        ;;
      docker-compose.e2e.yml)
        printf 'e2e\n'
        return 0
        ;;
    esac
  done
  printf 'main\n'
}

compose_files_display() {
  local joined=""
  local file
  for file in "${COMPOSE_FILES[@]}"; do
    if [ -n "${joined}" ]; then
      joined="${joined},"
    fi
    joined="${joined}${file}"
  done
  printf '%s\n' "${joined}"
}

repo_root_for_compose_wrapper() {
  if [ -n "${CODEINFO_COMPOSE_REPO_ROOT_OVERRIDE:-}" ]; then
    printf '%s\n' "${CODEINFO_COMPOSE_REPO_ROOT_OVERRIDE}"
    return 0
  fi

  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  cd "${script_dir}/.." && pwd
}

resolve_runtime_codeinfo_config_dir() {
  local repo_root runtime_config_dir fallback_dir
  repo_root="$(repo_root_for_compose_wrapper)"
  runtime_config_dir="${repo_root}/codeinfo_config"
  if [ -d "${runtime_config_dir}" ]; then
    printf '%s\n' "${runtime_config_dir}"
    return 0
  fi

  fallback_dir="${repo_root}/logs/codeinfo2-empty-codeinfo-config"
  mkdir -p "${fallback_dir}"
  printf '%s\n' "${fallback_dir}"
}

ensure_optional_local_env_files_exist() {
  local repo_root env_local_path
  repo_root="$(repo_root_for_compose_wrapper)"

  for env_local_path in \
    "${repo_root}/server/.env.local" \
    "${repo_root}/client/.env.local"; do
    mkdir -p "$(dirname "${env_local_path}")"
    if [ ! -e "${env_local_path}" ]; then
      : > "${env_local_path}"
    fi
  done
}

ensure_repo_bind_mount_dirs_for_profile() {
  case "${COMPOSE_SUBCOMMAND}" in
    up | start | restart | run | create)
      ;;
    *)
      return 0
      ;;
  esac

  local compose_profile repo_root
  compose_profile="$(compose_profile_for_files)"
  repo_root="$(repo_root_for_compose_wrapper)"

  mkdir -p "${repo_root}/logs"

  if [ "${compose_profile}" = "local" ]; then
    mkdir -p \
      "${repo_root}/copilot" \
      "${repo_root}/codex" \
      "${repo_root}/codex/chat" \
      "${repo_root}/lmstudio" \
      "${repo_root}/lmstudio/chat" \
      "${repo_root}/codex_agents" \
      "${repo_root}/flows" \
      "${repo_root}/flows-sandbox" \
      "${repo_root}/playwright-output-local"

    local copilot_settings_path
    copilot_settings_path="${repo_root}/copilot/settings.json"
    if [ ! -e "${copilot_settings_path}" ]; then
      printf '{\n  "storeTokenPlaintext": true\n}\n' > "${copilot_settings_path}"
    fi
  fi
}

resolve_host_codex_home_dir() {
  local override_host_codex_home
  override_host_codex_home="${CODEINFO_HOST_CODEX_HOME:-}"

  if [ -n "${override_host_codex_home//[[:space:]]/}" ]; then
    printf '%s\n' "${override_host_codex_home}"
    return 0
  fi

  local default_host_codex_home repo_root fallback_host_codex_home
  default_host_codex_home="${HOME:-}/.codex"

  case "${default_host_codex_home}" in
    /app/* | /workspace/*)
      repo_root="$(repo_root_for_compose_wrapper)"
      fallback_host_codex_home="${repo_root}/codex"
      mkdir -p "${fallback_host_codex_home}"
      printf '%s\n' "${fallback_host_codex_home}"
      return 0
      ;;
  esac

  printf '%s\n' "${default_host_codex_home}"
}

should_run_compose_preflight() {
  case "${COMPOSE_SUBCOMMAND}" in
    up | start | restart | run | create | config)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

should_check_host_ports() {
  case "${COMPOSE_SUBCOMMAND}" in
    up | run)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

compose_config() {
  # Bash 3.2 cannot expand an empty array under set -u (implicit main calls).
  if [ "${#COMPOSE_OPTIONS[@]}" -gt 0 ]; then
    docker_cmd compose "${COMPOSE_OPTIONS[@]}" config "$@"
  else
    docker_cmd compose config "$@"
  fi
}

render_compose_config_json() {
  compose_config --format json
}

add_optional_local_share_if_available() {
  if [ "$(compose_profile_for_files)" != "local" ]; then
    return 0
  fi

  local share_path wrapper_root
  # Let Compose resolve dotenv quoting and --env-file precedence; never source env files as shell code.
  if ! share_path="$(docker_cmd compose "${COMPOSE_OPTIONS[@]}" config --environment | node -e '
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const prefix = "CODEINFO_OPTIONAL_SHARE_PATH=";
  const line = input.split(/\r?\n/).find((entry) => entry.startsWith(prefix));
  if (line) process.stdout.write(line.slice(prefix.length));
});
')"; then
    printf '%s\n' 'CODEINFO compose wrapper failed: unable to resolve Compose interpolation environment.' >&2
    return 1
  fi

  if [ -z "${share_path//[[:space:]]/}" ]; then
    return 0
  fi

  wrapper_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  if [ "${HOST_OS}" = "Darwin" ]; then
    # macOS has no GNU timeout; isolate the checker so a blocked mount descendant dies too.
    if ! node -e '
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, process.argv.slice(1), { stdio: "ignore", detached: true });
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  if (child.pid) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited or failed to spawn. */ }
  }
  process.exitCode = 1;
}, 10_000);
child.once("error", () => { clearTimeout(timer); process.exitCode = 1; });
child.once("exit", (code) => { clearTimeout(timer); process.exitCode = !timedOut && code === 0 ? 0 : 1; });
' "${wrapper_root}/scripts/check-optional-share.mjs" "${share_path}" 2>/dev/null; then
      printf '%s\n' 'Warning: optional network share unavailable; continuing without its bind mount.' >&2
      return 0
    fi
  else
    if ! timeout 10s node "${wrapper_root}/scripts/check-optional-share.mjs" "${share_path}" 2>/dev/null; then
      printf '%s\n' 'Warning: optional network share unavailable; continuing without its bind mount.' >&2
      return 0
    fi
  fi

  COMPOSE_OPTIONS+=(-f "${wrapper_root}/docker-compose.optional-share.yml")
  COMPOSE_FILES+=("${wrapper_root}/docker-compose.optional-share.yml")
  COMPOSE_FINAL_ARGS=("${COMPOSE_OPTIONS[@]}" "${COMPOSE_SUBCOMMAND}")
  # Bash 3.2 treats expansion of an empty array as unbound under set -u.
  if [ "${#COMPOSE_SUBCOMMAND_ARGS[@]}" -gt 0 ]; then
    COMPOSE_FINAL_ARGS+=("${COMPOSE_SUBCOMMAND_ARGS[@]}")
  fi
}

add_optional_codex_sqlite_volume() {
  [ "${HOST_OS}" = "Darwin" ] || return 0
  [[ "${DOCKER_OPERATING_SYSTEM_LC}" == *"docker desktop"* ]] || return 0
  # Basenames alone would accidentally opt in custom/remote workflows.
  [ "${#COMPOSE_FILES[@]}" -eq 1 ] || return 0
  local repo_root selected endpoint selection seed_file seed_hash state_file state_hash
  repo_root="$(repo_root_for_compose_wrapper)"
  selected="$(node -e 'process.stdout.write(require("node:path").resolve(process.argv[1]))' "${COMPOSE_FILES[0]}")"
  case "${selected}" in
    "${repo_root}/docker-compose.yml" | "${repo_root}/docker-compose.local.yml") ;;
    *) return 0 ;;
  esac
  # DOCKER_CONTEXT takes precedence over DOCKER_HOST in the Docker CLI.
  if [ -n "${DOCKER_CONTEXT:-}" ] || [ -z "${DOCKER_HOST:-}" ]; then
    endpoint="$(docker_cmd context inspect --format '{{ .Endpoints.docker.Host }}')"
  else
    endpoint="${DOCKER_HOST}"
  fi
  case "${endpoint}" in unix://*) ;; *) return 0 ;; esac
  [ -S "${endpoint#unix://}" ] || return 0
  if ! node -e '
const fs = require("node:fs"), path = require("node:path");
const socket = fs.realpathSync(process.argv[1]);
const allowed = [".docker/run/docker.sock", ".docker/desktop/docker.sock"]
  .map(p => path.join(process.env.HOME, p));
process.exit(allowed.some(p => { try { return fs.realpathSync(p) === socket; } catch { return false; } }) ? 0 : 1);
' "${endpoint#unix://}"; then return 0; fi
  # Compose owns dotenv parsing, including quotes, interpolation and precedence.
  selection="$(compose_config --environment | node -e '
let text = ""; process.stdin.on("data", c => text += c); process.stdin.on("end", () => {
const values = Object.fromEntries(text.split(/\r?\n/).filter(l => l.includes("=")).map(l => [l.slice(0,l.indexOf("=")), l.slice(l.indexOf("=")+1)]));
process.stdout.write(JSON.stringify(Object.fromEntries(["CODEINFO_CODEX_SQLITE_VOLUME", "CODEINFO_CODEX_SQLITE_THREAD_HISTORY_SEED", "CODEINFO_CODEX_SQLITE_THREAD_HISTORY_SHA256", "CODEINFO_CODEX_SQLITE_STATE_SEED", "CODEINFO_CODEX_SQLITE_STATE_SHA256", "COMPOSE_FILE"].map(k => [k, values[k] || ""]))));
});')"
  [ "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).CODEINFO_CODEX_SQLITE_VOLUME)' "${selection}")" = "1" ] || return 0
  implicit_compose_selection_safe "${repo_root}" "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).COMPOSE_FILE)' "${selection}")" || return 0
  seed_file="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).CODEINFO_CODEX_SQLITE_THREAD_HISTORY_SEED)' "${selection}")"
  seed_hash="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).CODEINFO_CODEX_SQLITE_THREAD_HISTORY_SHA256)' "${selection}")"
  state_file="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).CODEINFO_CODEX_SQLITE_STATE_SEED)' "${selection}")"
  state_hash="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).CODEINFO_CODEX_SQLITE_STATE_SHA256)' "${selection}")"
  if [ -n "${seed_file}" ] || [ -n "${seed_hash}" ] || [ -n "${state_file}" ] || [ -n "${state_hash}" ]; then
    [ "${selected}" = "${repo_root}/docker-compose.local.yml" ] || { printf '%s\n' 'CODEINFO SQLite recovery input is supported only for compose:local.' >&2; return 1; }
    if [ -n "${seed_file}" ] || [ -n "${seed_hash}" ]; then
      node "${repo_root}/scripts/codex-sqlite-volume.mjs" verify-seed "${seed_file}" "${seed_hash}"
    fi
    if [ -n "${state_file}" ] || [ -n "${state_hash}" ]; then
      node "${repo_root}/scripts/codex-sqlite-volume.mjs" verify-seed "${state_file}" "${state_hash}"
    fi
  fi
  # Refuse legacy source writers before first initialization; opted-in servers
  # already route their SQLite writes to the independent volume.
  if [ "${COMPOSE_SUBCOMMAND}" = "up" ] || [ "${COMPOSE_SUBCOMMAND}" = "run" ]; then
    local mount_descriptor running_ids
    mount_descriptor="$(render_compose_config_json | node "${repo_root}/scripts/codex-sqlite-volume.mjs" describe-source)"
    running_ids="$(docker_cmd ps -q)"
    if [ -n "${running_ids}" ]; then
      # Do not expose Compose environment values in argv or inspect credentials.
      docker_cmd inspect --format '{{$active := false}}{{range .Config.Env}}{{if eq . "CODEINFO_CODEX_SQLITE_VOLUME_ACTIVE=1"}}{{$active = true}}{{end}}{{end}}{"Name":{{json .Name}},"Mounts":{{json .Mounts}},"active":{{$active}}}' ${running_ids} |
        node "${repo_root}/scripts/codex-sqlite-volume.mjs" check-writers "${mount_descriptor}"
    fi
  fi
  if [ "${COMPOSE_FILE_EXPLICIT}" -eq 0 ]; then COMPOSE_OPTIONS+=(-f "${COMPOSE_FILES[0]}"); COMPOSE_BASE_ADDED=1; fi
  COMPOSE_OPTIONS+=(-f "${repo_root}/docker-compose.codex-sqlite.yml")
  COMPOSE_FILES+=("${repo_root}/docker-compose.codex-sqlite.yml")
  if [ -n "${seed_file}" ]; then
    COMPOSE_OPTIONS+=(-f "${repo_root}/docker-compose.codex-sqlite-seed.yml")
    COMPOSE_FILES+=("${repo_root}/docker-compose.codex-sqlite-seed.yml")
  fi
  if [ -n "${state_file}" ]; then
    COMPOSE_OPTIONS+=(-f "${repo_root}/docker-compose.codex-sqlite-state-seed.yml")
    COMPOSE_FILES+=("${repo_root}/docker-compose.codex-sqlite-state-seed.yml")
  fi
  COMPOSE_FINAL_ARGS=("${COMPOSE_OPTIONS[@]}" "${COMPOSE_SUBCOMMAND}")
  if [ "${#COMPOSE_SUBCOMMAND_ARGS[@]}" -gt 0 ]; then COMPOSE_FINAL_ARGS+=("${COMPOSE_SUBCOMMAND_ARGS[@]}"); fi
}

# Shared implicit-discovery guard: adding -f must preserve Compose's selection.
implicit_compose_selection_safe() {
  local repo_root="$1" compose_file="$2"
  [ "${COMPOSE_FILE_EXPLICIT}" -eq 0 ] || return 0
  [ -z "${compose_file}" ] || return 1
  # Names/order: compose-spec/compose-go cli/options.go Default*FileNames.
  node -e '
const fs = require("node:fs"), path = require("node:path");
const [repoRoot, projectDirectory] = process.argv.slice(1);
const directory = path.resolve(projectDirectory || process.cwd());
if (directory !== path.resolve(repoRoot)) process.exit(1);
const bases = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];
const overrides = ["compose.override.yml", "compose.override.yaml", "docker-compose.override.yml", "docker-compose.override.yaml"];
const selectedBase = bases.find(name => fs.existsSync(path.join(directory, name)));
process.exit(selectedBase === "docker-compose.yml" && !overrides.some(name => fs.existsSync(path.join(directory, name))) ? 0 : 1);
' "${repo_root}" "${COMPOSE_PROJECT_DIRECTORY}"
}

host_browser_compose_selection_safe() {
  local repo_root="$1" selected compose_file
  [ "${COMPOSE_USER_FILE_COUNT}" -le 1 ] || return 1
  selected="$(node -e 'process.stdout.write(require("node:path").resolve(process.argv[1]))' "${COMPOSE_FILES[0]}")"
  case "${selected}" in
    "${repo_root}/docker-compose.yml" | "${repo_root}/docker-compose.local.yml") ;;
    *) return 1 ;;
  esac
  [ "${COMPOSE_FILE_EXPLICIT}" -eq 0 ] || return 0
  compose_file="$(compose_config --environment | node -e '
let text = ""; process.stdin.on("data", c => text += c); process.stdin.on("end", () => {
  const line = text.split(/\r?\n/).find(line => line.startsWith("COMPOSE_FILE="));
  if (line) process.stdout.write(line.slice("COMPOSE_FILE=".length));
});')" || return 1
  implicit_compose_selection_safe "${repo_root}" "${compose_file}"
}

# A Playwright-only invocation must keep its own Chromium, including --no-deps.
host_browser_server_selected() {
  local arg skip=0 targets=0 server=0 client=0
  [ "${#COMPOSE_SUBCOMMAND_ARGS[@]}" -gt 0 ] || return 0
  for arg in "${COMPOSE_SUBCOMMAND_ARGS[@]}"; do
    if [ "${skip}" -eq 1 ]; then skip=0; continue; fi
    case "${arg}" in
      --no-deps) return 1 ;;
      --scale | --pull | --wait-timeout | --timeout | -t | --attach | --no-attach | --exit-code-from) skip=1 ;;
      -*) ;;
      *) targets=1; [ "${arg}" != server ] || server=1; [ "${arg}" != client ] || client=1 ;;
    esac
  done
  [ "${targets}" -eq 0 ] || [ "${server}" -eq 1 ] || [ "${client}" -eq 1 ]
}

# Bind every candidate in one host-network container; connection probes can miss
# bound sockets that are not listening. Unexpected bind errors fail closed.
select_host_browser_port() {
  local image="$1" profile="$2" result status host_busy="" low high preferred
  case "${profile}" in
    main) low=2900; high=2949; preferred=2923 ;;
    local) low=2950; high=2999; preferred=2953 ;;
    *) printf '%s\n' 'CODEINFO host-browser startup failed: invalid port probe profile.' >&2; return 1 ;;
  esac
  # Docker Desktop has a separate VM namespace; also exclude ports bound on
  # the macOS host when the wrapper runs there.
  if [ "${HOST_OS}" = "Darwin" ] && [[ "${DOCKER_OPERATING_SYSTEM_LC}" == *"docker desktop"* ]]; then
    if ! host_busy="$(node -e '
const net = require("node:net");
const [low, high] = process.argv.slice(1).map(Number);
(async () => {
  const busy = [];
  for (let port = low; port <= high; port++) {
    const free = await new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once("error", error => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
      server.listen({host: "127.0.0.1", port, exclusive: true}, () => server.close(() => resolve(true)));
    });
    if (!free) busy.push(port);
  }
  process.stdout.write(busy.join(","));
})().catch(() => { process.exitCode = 1; });
' "${low}" "${high}")"; then
      printf '%s\n' 'CODEINFO host-browser startup failed: cannot check loopback TCP ports on the Docker Desktop host.' >&2
      return 1
    fi
  fi
  set +e
  result="$(docker_cmd run --rm --pull never --network host --entrypoint node "${image}" -e '
const net = require("node:net");
const [hostBusy, lowValue, highValue, preferredValue] = process.argv.slice(1);
const [low, high, preferred] = [lowValue, highValue, preferredValue].map(Number);
(async () => {
  const busy = new Set((hostBusy || "").split(",").map(Number));
  for (const port of [preferred, ...Array.from({ length: high - low + 1 }, (_, i) => low + i).filter(p => p !== preferred)]) {
    if (busy.has(port)) continue;
    const available = await new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once("error", error => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve(true)));
    });
    if (available) { process.stdout.write(String(port)); return; }
  }
  process.exitCode = 3;
})().catch(() => { process.exitCode = 2; });
' "${host_busy}" "${low}" "${high}" "${preferred}" 2>&1)"
  status=$?
  set -e
  if [ "${status}" -ne 0 ]; then
    if [ "${status}" -eq 3 ]; then
      printf '%s\n' "CODEINFO host-browser startup failed: no free loopback TCP port in ${low}..${high}." >&2
    else
      printf '%s\n' "CODEINFO host-browser startup failed: cannot check loopback TCP ports in the Docker host network (exit ${status})." >&2
    fi
    return 1
  fi
  case "${result}" in
    29[0-9][0-9])
      if [ "${result}" -ge "${low}" ] && [ "${result}" -le "${high}" ]; then
        printf '%s' "${result}"
      else
        printf '%s\n' 'CODEINFO host-browser startup failed: invalid port probe result.' >&2; return 1
      fi
      ;;
    *) printf '%s\n' 'CODEINFO host-browser startup failed: invalid port probe result.' >&2; return 1 ;;
  esac
}

probe_host_browser_renderer() {
  local repo_root="$1" profile="$2"
  local host_address host_authority host_port host_generation image probe_name
  image=codeinfo2-server
  if [ "${profile}" = "local" ]; then image=codeinfo2-server-local; fi

  # Read dotenv as data; the probe keeps the token out of its argv and environment.
  if ! host_address="$(node -e '
const fs = require("node:fs");
const net = require("node:net");
const { parseEnv } = require("node:util");
let values = {};
try { values = parseEnv(fs.readFileSync(process.argv[1], "utf8")); }
catch (error) { if (error.code !== "ENOENT") process.exit(1); }
const address = (process.env.CODEINFO_HOST_BROWSER_ADDRESS || values.CODEINFO_HOST_BROWSER_ADDRESS || "127.0.0.1").trim();
const validName = address.length <= 253 && address.split(".").every((label) => /^(?=.{1,63}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(label));
if (net.isIP(address) || validName) process.stdout.write(address);
else process.exit(1);
' "${repo_root}/.env.local")"; then
    printf '%s\n' 'Warning: invalid CODEINFO_HOST_BROWSER_ADDRESS; using CPU. Start the host-browser broker and set it to a hostname or IP without a scheme or path.' >&2
    return 0
  fi
  host_authority="$(node -e 'const net = require("node:net"); const host = process.argv[1]; process.stdout.write(net.isIP(host) === 6 ? `[${host}]` : host);' "${host_address}")"
  if [ ! -f "${repo_root}/.codeinfo-host-browser.json" ] || [ ! -r "${repo_root}/.codeinfo-host-browser.json" ]; then
    printf '%s\n' 'Warning: host-browser state is unavailable; using CPU. Start the host-browser broker so it writes .codeinfo-host-browser.json.' >&2
    return 0
  fi

  probe_name="codeinfo2-host-browser-probe-$$-${RANDOM}"
  if ! host_port="$(node -e '
const { spawnSync } = require("node:child_process");
const [docker, name, image, statePath, address] = process.argv.slice(1);
const script = `
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
let signal;
try {
  let state;
  try { state = JSON.parse(await readFile("/run/codeinfo/host-browser.json", "utf8")); }
  catch { process.exit(2); }
  if (!state || state.version !== 1 || !Number.isInteger(state.port) || state.port < 1 || state.port > 65535 || typeof state.token !== "string" || !/^[a-f0-9]{64}$/.test(state.token)) process.exit(2);
  const host = ${JSON.stringify(address)};
  const authority = isIP(host) === 6 ? "[" + host + "]" : host;
  signal = AbortSignal.timeout(2500);
  const response = await fetch("http://" + authority + ":" + state.port + "/health", { headers: { authorization: "Bearer " + state.token }, redirect: "error", signal });
  if (response.status === 401 || response.status === 403) process.exit(7);
  if (response.status !== 200 || Number(response.headers.get("content-length") || 0) > 1024) process.exit(3);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 1024) { await reader.cancel(); process.exit(3); }
    chunks.push(value);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { process.exit(4); }
  if (!body || body.version !== 1) process.exit(4);
  process.stdout.write(String(state.port));
} catch { process.exit(signal?.aborted ? 6 : 5); }
`;
const args = ["run", "--rm", "--name", name, "--pull", "never", "--network", "host", "--mount", `type=bind,src=${statePath},dst=/run/codeinfo/host-browser.json,readonly`, "--entrypoint", "node", image, "--input-type=module", "-e", script];
const result = spawnSync(docker, args, { encoding: "utf8", timeout: 30000, killSignal: "SIGKILL", maxBuffer: 1024, stdio: ["ignore", "pipe", "ignore"] });
const port = (result.stdout || "").trim();
const numericPort = /^[0-9]{1,5}$/.test(port) ? Number(port) : 0;
if (result.error || result.status !== 0 || numericPort < 1 || numericPort > 65535) {
  let reason;
  if (result.error?.code === "ETIMEDOUT") reason = "host-browser probe timed out after 30s";
  else if (result.error) reason = "host-browser Docker spawn failed";
  else if (result.status === 2) reason = "invalid host-browser state";
  else if (result.status === 3) reason = "host-browser health response failed";
  else if (result.status === 4) reason = "invalid host-browser health response";
  else if (result.status === 5) reason = "host-browser health request failed";
  else if (result.status === 6) reason = "host-browser health request timed out after 2500ms";
  else if (result.status === 7) reason = "host-browser authentication rejected (401 or 403)";
  else if (result.status !== 0) reason = Number.isInteger(result.status) ? `host-browser Docker probe failed (exit ${result.status})` : "host-browser Docker probe terminated";
  else reason = "invalid port from host-browser probe";
  console.error(`Warning: ${reason}; using CPU.`);
  let cleaned = false;
  for (let attempt = 0; attempt < 2 && !cleaned; attempt++) {
    const cleanup = spawnSync(docker, ["rm", "-f", name], { encoding: "utf8", timeout: 10000, killSignal: "SIGKILL", maxBuffer: 4096, stdio: ["ignore", "ignore", "pipe"] });
    cleaned = !cleanup.error && (cleanup.status === 0 || (cleanup.status !== null && (cleanup.stderr || "").trim() === `Error response from daemon: No such container: ${name}`));
  }
  if (!cleaned) console.error(`Warning: host-browser probe cleanup unresolved for ${name}.`);
  process.exit(1);
}
process.stdout.write(port);
' "${DOCKER_BIN}" "${probe_name}" "${image}" "${repo_root}/.codeinfo-host-browser.json" "${host_address}")"; then
    return 0
  fi

  # Rotate the resolved Compose spec when the broker writes a fresh token file.
  if ! host_generation="$(node -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (state.version !== 1 || typeof state.token !== "string" || !/^[a-f0-9]{64}$/.test(state.token)) process.exit(1);
process.stdout.write(crypto.createHash("sha256").update(state.token).digest("hex").slice(0, 16));
' "${repo_root}/.codeinfo-host-browser.json")"; then
    printf '%s\n' 'Warning: host-browser state changed during startup; using CPU. Start the host-browser broker and retry.' >&2
    return 0
  fi
  local relay_port
  relay_port="$(select_host_browser_port "${image}" "${profile}")" || return 1
  if [ "${profile}" = "local" ]; then LOCAL_CHROME_REMOTE_DEBUG_PORT="${relay_port}"; fi
  export CHROME_REMOTE_DEBUG_PORT="${relay_port}"
  export CODEINFO_HOST_BROWSER_URL="http://${host_authority}:${host_port}"
  export CODEINFO_HOST_BROWSER_SCOPE="${profile}"
  export CODEINFO_HOST_BROWSER_GENERATION="${host_generation}"
  if [ "${COMPOSE_FILE_EXPLICIT}" -eq 0 ] && [ "${COMPOSE_BASE_ADDED}" -eq 0 ]; then COMPOSE_OPTIONS+=(-f "${COMPOSE_FILES[0]}"); fi
  local override="${repo_root}/docker-compose.host-browser.yml"
  COMPOSE_OPTIONS+=(-f "${override}")
  COMPOSE_FILES+=("${override}")
  COMPOSE_FINAL_ARGS=("${COMPOSE_OPTIONS[@]}" "${COMPOSE_SUBCOMMAND}")
  if [ "${#COMPOSE_SUBCOMMAND_ARGS[@]}" -gt 0 ]; then COMPOSE_FINAL_ARGS+=("${COMPOSE_SUBCOMMAND_ARGS[@]}"); fi
}

add_optional_browser_renderer() {
  # Only startup of the checked-in main/local stacks selects a renderer.
  [ "${COMPOSE_SUBCOMMAND}" = "up" ] || return 0
  case "$(basename "${COMPOSE_FILES[0]}")" in
    docker-compose.yml | docker-compose.local.yml) ;;
    *) return 0 ;;
  esac
  case "$(compose_profile_for_files)" in
    main | local) ;;
    *) return 0 ;;
  esac
  local repo_root renderer image probe_name profile
  repo_root="$(repo_root_for_compose_wrapper)"
  if ! renderer="$(node -e '
const fs = require("node:fs");
const { parseEnv } = require("node:util");
try {
  const values = parseEnv(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write((values.CODEINFO_BROWSER_RENDERER || "").trim());
} catch (error) {
  if (error.code !== "ENOENT") { console.error("Warning: cannot read browser renderer selection; using CPU."); process.exitCode = 1; }
}
' "${repo_root}/.env.local")"; then
    return 0
  fi
  case "${renderer}" in
    "" | cpu) return 0 ;;
    host_browser)
      host_browser_server_selected || return 0
      if ! host_browser_compose_selection_safe "${repo_root}"; then
        printf '%s\n' 'Warning: host-browser overlay skipped because Compose file selection is not the checked-in stack.' >&2
        return 0
      fi
      profile="$(compose_profile_for_files)"
      probe_host_browser_renderer "${repo_root}" "${profile}"
      return $?
      ;;
    nvidia_wsl | nvidia_ubuntu) ;;
    *) printf '%s\n' 'Warning: unknown browser renderer selection; using CPU.' >&2; return 0 ;;
  esac

  image=codeinfo2-server
  if [ "$(compose_profile_for_files)" = "local" ]; then image=codeinfo2-server-local; fi
  probe_name="codeinfo2-gpu-probe-$$-${RANDOM}"
  if [ "${renderer}" = "nvidia_ubuntu" ]; then
    if ! node -e '
const { spawnSync } = require("node:child_process");
const [docker, name, image] = process.argv.slice(1);
const args = ["run", "--rm", "--name", name, "--pull", "never", "--user", `${process.env.CODEINFO_DOCKER_UID}:${process.env.CODEINFO_DOCKER_GID}`, "--device", "nvidia.com/gpu=all", "--network", "none", "--entrypoint", "node", image, "--input-type=module", "-e", `
import { chromium } from "/opt/playwright/node_modules/playwright/index.mjs";
const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true, chromiumSandbox: false, args: ["--enable-unsafe-swiftshader", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
try {
  const page = await browser.newPage();
  const renderer = await page.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    return ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
  });
  if (!renderer || !/nvidia/i.test(renderer) || /swiftshader/i.test(renderer)) process.exitCode = 1;
} finally { await browser.close(); }
`];
const result = spawnSync(docker, args, { timeout: 30000, stdio: "ignore" });
if (result.status !== 0) {
  spawnSync(docker, ["rm", "-f", name], { timeout: 5000, stdio: "ignore" });
  console.error(result.error?.code === "ETIMEDOUT" ? "Warning: NVIDIA Ubuntu probe timed out; using CPU." : "Warning: NVIDIA Ubuntu GPU, graphics resources, or built server image unavailable; using CPU.");
  process.exitCode = 1;
}
' "${DOCKER_BIN}" "${probe_name}" "${image}"; then
      return 0
    fi
  else
    # The daemon validates the GPU request and bind mounts. Never pull an image;
    # the ordinary build-first workflow supplies the server image.
    if ! node -e '
const { spawnSync } = require("node:child_process");
const [docker, name, image] = process.argv.slice(1);
const args = ["run", "--rm", "--name", name, "--pull", "never", "--user", `${process.env.CODEINFO_DOCKER_UID}:${process.env.CODEINFO_DOCKER_GID}`, "--gpus", "all", "--network", "none", "--entrypoint", "node",
  "--mount", "type=bind,src=/usr/lib/wsl,dst=/usr/lib/wsl,readonly",
  "--mount", "type=bind,src=/tmp/.X11-unix,dst=/tmp/.X11-unix,readonly",
  "--mount", "type=bind,src=/mnt/wslg,dst=/mnt/wslg,readonly", image, "-e",
  `const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
for (const p of ["/dev/dxg", "/usr/lib/wsl/lib/libd3d12.so", "/usr/lib/wsl/lib/libd3d12core.so", "/usr/lib/wsl/lib/libdxcore.so", "/usr/lib/wsl/drivers", "/tmp/.X11-unix/X0", "/mnt/wslg"]) fs.accessSync(p, fs.constants.R_OK);
if (!fs.statSync("/dev/dxg").isCharacterDevice() || !fs.statSync("/tmp/.X11-unix/X0").isSocket() || !fs.statSync("/usr/lib/wsl/drivers").isDirectory()) process.exit(1);
for (const p of ["/usr/lib/wsl/lib/libd3d12.so", "/usr/lib/wsl/lib/libd3d12core.so", "/usr/lib/wsl/lib/libdxcore.so"]) if (!fs.statSync(p).isFile()) process.exit(1);
const gpu = spawnSync("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], { encoding: "utf8", maxBuffer: 65536, stdio: ["ignore", "pipe", "ignore"] });
if (gpu.status !== 0 || !gpu.stdout?.split(/\\r?\\n/).some((line) => line.trim())) process.exit(1);`];
const result = spawnSync(docker, args, { timeout: 15000, stdio: "ignore" });
if (result.status !== 0) {
  spawnSync(docker, ["rm", "-f", name], { timeout: 5000, stdio: "ignore" });
  console.error(result.error?.code === "ETIMEDOUT" ? "Warning: NVIDIA WSL probe timed out; using CPU." : "Warning: NVIDIA WSL GPU, graphics resources, or built server image unavailable; using CPU.");
  process.exitCode = 1;
}
' "${DOCKER_BIN}" "${probe_name}" "${image}"; then
      return 0
    fi
  fi
  if [ "${COMPOSE_FILE_EXPLICIT}" -eq 0 ]; then
    COMPOSE_OPTIONS+=(-f "${COMPOSE_FILES[0]}")
  fi
  local override="${repo_root}/docker-compose.${renderer//_/-}.yml"
  COMPOSE_OPTIONS+=(-f "${override}")
  COMPOSE_FILES+=("${override}")
  COMPOSE_FINAL_ARGS=("${COMPOSE_OPTIONS[@]}" "${COMPOSE_SUBCOMMAND}")
  if [ "${#COMPOSE_SUBCOMMAND_ARGS[@]}" -gt 0 ]; then
    COMPOSE_FINAL_ARGS+=("${COMPOSE_SUBCOMMAND_ARGS[@]}")
  fi
}

inspect_compose_config_json() {
  node -e '
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  const data = JSON.parse(input || "{}");
  const services = data.services ?? {};
  const hostNetworkServices = [];
  const invalidHostNetworkShapes = [];

  for (const [serviceName, serviceDefinition] of Object.entries(services)) {
    if (serviceDefinition?.network_mode === "host") {
      hostNetworkServices.push(serviceName);

      if (Array.isArray(serviceDefinition.ports) && serviceDefinition.ports.length > 0) {
        invalidHostNetworkShapes.push(`${serviceName}:ports`);
      }

      const networks = serviceDefinition.networks;
      if (
        (Array.isArray(networks) && networks.length > 0) ||
        (networks && typeof networks === "object" && Object.keys(networks).length > 0)
      ) {
        invalidHostNetworkShapes.push(`${serviceName}:networks`);
      }
    }
  }

  const hasService = (serviceName) => Object.prototype.hasOwnProperty.call(services, serviceName);
  const portProbeImage =
    (typeof services.server?.image === "string" ? services.server.image : "") ||
    hostNetworkServices
      .map((serviceName) => services?.[serviceName]?.image)
      .find((image) => typeof image === "string" && image.length > 0) ||
    "";

  const lines = [
    `hostNetworkServices=${hostNetworkServices.join(",")}`,
    `invalidHostNetworkShapes=${invalidHostNetworkShapes.join("|")}`,
    `hostNetworkServiceCount=${hostNetworkServices.length}`,
    `playwrightServicePresent=${hasService("playwright-mcp")}`,
    `serverServicePresent=${hasService("server")}`,
    `portProbeImage=${portProbeImage}`,
  ];

  process.stdout.write(lines.join("\n"));
});
'
}

determine_checked_ports_csv() {
  local compose_profile="$1"
  local host_network_services_csv="$2"
  local checked_ports=""
  local host_network_services=",$(printf '%s' "${host_network_services_csv}" | tr -d '[:space:]'),"

  case "${compose_profile}" in
    local)
      if [[ "${host_network_services}" == *,server,* ]]; then
        checked_ports="5510,5511,5512,${LOCAL_CHROME_REMOTE_DEBUG_PORT}"
      fi
      if [[ "${host_network_services}" == *,playwright-mcp,* ]]; then
        checked_ports="${checked_ports:+${checked_ports},}8931"
      fi
      ;;
    e2e)
      if [[ "${host_network_services}" == *,server,* ]]; then
        checked_ports="6010,6011,6012"
      fi
      ;;
    *)
      if [[ "${host_network_services}" == *,server,* ]]; then
        checked_ports="5010,5011,5012"
      fi
      if [[ "${host_network_services}" == *,playwright-mcp,* ]]; then
        checked_ports="${checked_ports:+${checked_ports},}8932"
      fi
      ;;
  esac

  printf '%s\n' "${checked_ports}"
}

docker_info_json() {
  docker_cmd info --format '{{json .}}' 2>/dev/null || true
}

docker_server_platform_name() {
  docker_cmd version --format '{{.Server.Platform.Name}}' 2>/dev/null || true
}

docker_server_operating_system() {
  local info_json
  info_json="$(docker_info_json)"
  printf '%s' "${info_json}" | docker_info_field "OperatingSystem"
}

docker_info_field() {
  local field_name="$1"

  node -e '
const [fieldName] = process.argv.slice(1);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  if (!input.trim()) {
    process.stdout.write("");
    return;
  }
  const data = JSON.parse(input);
  const value = data?.[fieldName];
  process.stdout.write(typeof value === "string" ? value : "");
});
' "${field_name}"
}

docker_desktop_version() {
  local platform_name
  platform_name="$(docker_server_platform_name)"
  printf '%s\n' "${platform_name}" | sed -nE 's/.*Docker Desktop ([0-9]+\.[0-9]+(\.[0-9]+)?).*/\1/p'
}

ensure_host_network_environment_supported() {
  local compose_file_display="$1"
  local playwright_present="$2"
  local checked_ports_csv="$3"

  case "${CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE:-auto}" in
    0 | false | FALSE | no | NO | off | OFF)
      fail_preflight \
        "${compose_file_display}" \
        "${playwright_present}" \
        "${checked_ports_csv}" \
        "CODEINFO compose preflight failed for ${compose_file_display}: host networking is not supported for the checked-in compose workflow on this environment."
      ;;
    1 | true | TRUE | yes | YES | on | ON)
      return 0
      ;;
  esac

  local operating_system desktop_version operating_system_lc
  operating_system="$(docker_server_operating_system)"
  desktop_version="$(docker_desktop_version)"
  operating_system_lc="$(printf '%s' "${operating_system}" | tr '[:upper:]' '[:lower:]')"

  if [[ "${operating_system_lc}" == *"docker desktop"* ]]; then
    local desktop_enabled="${CODEINFO_DOCKER_DESKTOP_HOST_NETWORKING_ENABLED:-auto}"
    case "${desktop_enabled}" in
      0 | false | FALSE | no | NO | off | OFF)
        fail_preflight \
          "${compose_file_display}" \
          "${playwright_present}" \
          "${checked_ports_csv}" \
          "CODEINFO compose preflight failed for ${compose_file_display}: Docker Desktop host networking is disabled for the checked-in compose workflow."
        ;;
    esac

    if [ -n "${desktop_version}" ]; then
      local major minor
      major="${desktop_version%%.*}"
      minor="${desktop_version#*.}"
      minor="${minor%%.*}"
      if [[ "${major}" =~ ^[0-9]+$ ]] && [[ "${minor}" =~ ^[0-9]+$ ]]; then
        if [ "${major}" -lt 4 ] || { [ "${major}" -eq 4 ] && [ "${minor}" -lt 34 ]; }; then
          fail_preflight \
            "${compose_file_display}" \
            "${playwright_present}" \
            "${checked_ports_csv}" \
            "CODEINFO compose preflight failed for ${compose_file_display}: Docker Desktop ${desktop_version} does not provide the host-network support required by the checked-in compose workflow."
        fi
      fi
    fi

    return 0
  fi

  if [ "${HOST_OS}" != "Linux" ] && [ "${HOST_OS}" != "Darwin" ]; then
    fail_preflight \
      "${compose_file_display}" \
      "${playwright_present}" \
      "${checked_ports_csv}" \
      "CODEINFO compose preflight failed for ${compose_file_display}: host networking is only supported for the checked-in compose workflow on Linux or compatible Docker Desktop environments."
  fi
}

is_port_occupied() {
  local port="$1"
  local probe_image="${2:-}"
  local occupied_ports=",${CODEINFO_TEST_OCCUPIED_PORTS:-},"
  local probe_status
  local had_errexit=0
  PORT_PROBE_LAST_ERROR=""

  run_docker_host_probe() {
    local had_errexit=0
    if [ -z "${probe_image}" ]; then
      PORT_PROBE_LAST_ERROR="docker-host port probe image is unavailable for checked host-port validation"
      return 2
    fi

    local probe_output probe_status
    case "$-" in
      *e*)
        had_errexit=1
        set +e
        ;;
    esac
    probe_output="$(
      docker_cmd run --rm --network host --entrypoint node "${probe_image}" -e '
const net = require("node:net");
const [portValue] = process.argv.slice(1);
const port = Number(portValue);
const socket = net.connect({ host: "127.0.0.1", port, timeout: 250 });
const finish = (occupied) => {
  socket.destroy();
  process.exit(occupied ? 0 : 1);
};
socket.once("connect", () => finish(true));
socket.once("timeout", () => finish(false));
socket.once("error", () => finish(false));
' "${port}" 2>&1
    )"
    probe_status=$?
    if [ "${had_errexit}" -eq 1 ]; then
      set -e
    fi

    case "${probe_status}" in
      0 | 1)
        return "${probe_status}"
        ;;
      *)
        probe_output="$(printf '%s' "${probe_output}" | tr '\n' ' ' | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//')"
        PORT_PROBE_LAST_ERROR="docker-host port probe failed for image ${probe_image} with exit ${probe_status}${probe_output:+: ${probe_output}}"
        return 2
        ;;
    esac
  }

  if [[ "${occupied_ports}" == *,"${port}",* ]]; then
    return 0
  fi

  case "${CODEINFO_HOST_PORT_CHECK_SCOPE:-auto}" in
    skip)
      return 1
      ;;
    docker_host)
      case "$-" in
        *e*)
          had_errexit=1
          set +e
          ;;
      esac
      run_docker_host_probe
      probe_status=$?
      if [ "${had_errexit}" -eq 1 ]; then
        set -e
      fi
      return "${probe_status}"
      ;;
    auto)
      if [ -f "/.dockerenv" ] || [ -n "${CODEINFO_TEST_RUNNING_IN_CONTAINER:-}" ]; then
        case "$-" in
          *e*)
            had_errexit=1
            set +e
            ;;
        esac
        run_docker_host_probe
        probe_status=$?
        if [ "${had_errexit}" -eq 1 ]; then
          set -e
        fi
        return "${probe_status}"
      fi
      ;;
    *)
      ;;
  esac

  case "${CODEINFO_TEST_DISABLE_REAL_PORT_CHECKS:-0}" in
    1 | true | TRUE | yes | YES | on | ON)
      return 1
      ;;
  esac

  node -e '
const net = require("node:net");
const [portValue] = process.argv.slice(1);
const port = Number(portValue);
const socket = net.connect({ host: "127.0.0.1", port, timeout: 250 });
const finish = (occupied) => {
  socket.destroy();
  process.exit(occupied ? 0 : 1);
};
socket.once("connect", () => finish(true));
socket.once("timeout", () => finish(false));
socket.once("error", () => finish(false));
' "${port}"
}

run_compose_preflight_if_needed() {
  if ! should_run_compose_preflight; then
    return 0
  fi

  local compose_file_display compose_profile config_json
  compose_file_display="$(compose_files_display)"
  compose_profile="$(compose_profile_for_files)"

  if ! config_json="$(render_compose_config_json)"; then
    fail_preflight \
      "${compose_file_display}" \
      "false" \
      "" \
      "CODEINFO compose preflight failed for ${compose_file_display}: unable to render 'docker compose config --format json' for host-network validation."
  fi

  local inspection_output host_network_services_csv invalid_host_network_shapes host_network_service_count
  local playwright_service_present server_service_present checked_ports_csv port_probe_image
  inspection_output="$(printf '%s' "${config_json}" | inspect_compose_config_json)"
  host_network_services_csv="$(printf '%s\n' "${inspection_output}" | sed -n 's/^hostNetworkServices=//p')"
  invalid_host_network_shapes="$(printf '%s\n' "${inspection_output}" | sed -n 's/^invalidHostNetworkShapes=//p')"
  host_network_service_count="$(printf '%s\n' "${inspection_output}" | sed -n 's/^hostNetworkServiceCount=//p')"
  playwright_service_present="$(printf '%s\n' "${inspection_output}" | sed -n 's/^playwrightServicePresent=//p')"
  server_service_present="$(printf '%s\n' "${inspection_output}" | sed -n 's/^serverServicePresent=//p')"
  port_probe_image="$(printf '%s\n' "${inspection_output}" | sed -n 's/^portProbeImage=//p')"
  checked_ports_csv="$(determine_checked_ports_csv "${compose_profile}" "${host_network_services_csv}")"

  if [ "${host_network_service_count}" -gt 0 ]; then
    ensure_host_network_environment_supported "${compose_file_display}" "${playwright_service_present}" "${checked_ports_csv}"
  fi

  if [ -n "${invalid_host_network_shapes}" ]; then
    local invalid_entry service_name invalid_key
    IFS='|' read -r -a invalid_entries <<<"${invalid_host_network_shapes}"
    invalid_entry="${invalid_entries[0]}"
    service_name="${invalid_entry%%:*}"
    invalid_key="${invalid_entry#*:}"
    fail_preflight \
      "${compose_file_display}" \
      "${playwright_service_present}" \
      "${checked_ports_csv}" \
      "CODEINFO compose preflight failed for ${compose_file_display} service ${service_name}: host-network service definitions cannot declare '${invalid_key}'."
  fi

  if should_check_host_ports && [ -n "${checked_ports_csv}" ]; then
    local port port_status
    IFS=',' read -r -a checked_ports <<<"${checked_ports_csv}"
    for port in "${checked_ports[@]}"; do
      set +e
      is_port_occupied "${port}" "${port_probe_image}"
      port_status=$?
      set -e

      case "${port_status}" in
        0)
          fail_preflight \
            "${compose_file_display}" \
            "${playwright_service_present}" \
            "${checked_ports_csv}" \
            "CODEINFO compose preflight failed for ${compose_file_display}: required host port ${port} is already in use."
          ;;
        1)
          ;;
        2)
          fail_preflight \
            "${compose_file_display}" \
            "${playwright_service_present}" \
            "${checked_ports_csv}" \
            "CODEINFO compose preflight failed for ${compose_file_display}: unable to verify required host port ${port} because ${PORT_PROBE_LAST_ERROR}."
          ;;
        *)
          fail_preflight \
            "${compose_file_display}" \
            "${playwright_service_present}" \
            "${checked_ports_csv}" \
            "CODEINFO compose preflight failed for ${compose_file_display}: host-port preflight returned unexpected status ${port_status} for port ${port}."
          ;;
      esac
    done
  fi

  if [ "${compose_profile}" = "local" ] && [ "${host_network_service_count}" -gt 0 ] && [ "${server_service_present}" = "true" ]; then
    case ",${checked_ports_csv}," in
      *,"${LOCAL_CHROME_REMOTE_DEBUG_PORT}",*)
        ;;
      *)
        fail_preflight \
          "${compose_file_display}" \
          "${playwright_service_present}" \
          "${checked_ports_csv}" \
          "CODEINFO compose preflight failed for ${compose_file_display} service server: the local host-network manual-testing contract must keep Chrome DevTools on port ${LOCAL_CHROME_REMOTE_DEBUG_PORT}."
        ;;
    esac
  fi

  emit_compose_preflight_marker "passed" "${compose_file_display}" "${playwright_service_present}" "${checked_ports_csv}"
}

parse_compose_args "$@"
COMPOSE_FINAL_ARGS=("$@")
ensure_optional_local_env_files_exist
ensure_repo_bind_mount_dirs_for_profile

SOCKET_PATH="$(resolve_docker_socket)"
SOCKET_GID="$(stat -c %g "${SOCKET_PATH}" 2>/dev/null || stat -f %g "${SOCKET_PATH}" 2>/dev/null || echo 0)"
CONTAINER_SOCKET_GID="${SOCKET_GID}"
RUNTIME_SUPPLEMENTARY_GIDS="${SOCKET_GID}"
HOST_OS="$(uname -s 2>/dev/null || echo unknown)"
DOCKER_OPERATING_SYSTEM="$(docker_server_operating_system)"
DOCKER_OPERATING_SYSTEM_LC="$(printf '%s' "${DOCKER_OPERATING_SYSTEM}" | tr '[:upper:]' '[:lower:]')"

DOCKER_UID="$(id -u)"
DOCKER_GID="$(id -g)"

# Docker Desktop socket ownership can change across Linux container mounts.
# Some hosts surface the mounted socket as root:root 660, while others keep the
# original socket gid. Preserve the actual socket gid for the bind mount and
# add root as a runtime fallback so the server process can reach either shape.
if [[ "${DOCKER_OPERATING_SYSTEM_LC}" == *"docker desktop"* ]]; then
  if [ "${SOCKET_GID}" = "0" ]; then
    RUNTIME_SUPPLEMENTARY_GIDS="0"
  else
    RUNTIME_SUPPLEMENTARY_GIDS="${SOCKET_GID},0"
  fi
fi
# macOS default:
# - Force compose service user to root unless explicitly disabled.
# - This avoids host->container socket ownership translation surprises.
if [ "${HOST_OS}" = "Darwin" ] && [ "${CODEINFO_DOCKER_FORCE_ROOT_ON_DARWIN:-1}" = "1" ]; then
  DOCKER_UID=0
  DOCKER_GID=0
  CONTAINER_SOCKET_GID=0
# Non-mac fallback:
# - If socket gid is 0, treat it as a root-owned socket case and fallback to
#   root so /var/run/docker.sock remains accessible.
# - Disable with CODEINFO_DOCKER_FORCE_ROOT_WHEN_SOCK_GID_0=0.
elif [ "${SOCKET_GID}" = "0" ] && [ "${CODEINFO_DOCKER_FORCE_ROOT_WHEN_SOCK_GID_0:-1}" = "1" ]; then
  DOCKER_UID=0
  DOCKER_GID=0
fi

export CODEINFO_DOCKER_UID="${DOCKER_UID}"
export CODEINFO_DOCKER_GID="${DOCKER_GID}"
export CODEINFO_DOCKER_SOCK_GID="${CONTAINER_SOCKET_GID}"
export CODEINFO_DOCKER_RUNTIME_SUPPLEMENTARY_GIDS="${RUNTIME_SUPPLEMENTARY_GIDS}"
export CODEINFO_DOCKER_SOCKET_PATH="${SOCKET_PATH}"
export CODEINFO_RUNTIME_CODEINFO_CONFIG_DIR="$(resolve_runtime_codeinfo_config_dir)"
export CODEINFO_HOST_CODEX_HOME="$(resolve_host_codex_home_dir)"
export CODEINFO_DISPLAY_LOCALE="$(resolve_display_locale)"
export CODEINFO_DISPLAY_TIME_ZONE="$(resolve_display_time_zone)"

compose_args="$*"
if [[ "${compose_args}" == *"--env-file .env.e2e"* ]]; then
  export CODEINFO_COMPOSE_WORKFLOW="e2e"
  export CODEINFO_INTERPOLATION_SOURCE=".env.e2e"
  export CODEINFO_RUNTIME_ENV_FILE_SOURCE="unchanged"
else
  if [[ "${compose_args}" == *"-f docker-compose.local.yml"* ]]; then
    export CODEINFO_COMPOSE_WORKFLOW="compose:local"
  else
    export CODEINFO_COMPOSE_WORKFLOW="compose"
  fi
  export CODEINFO_INTERPOLATION_SOURCE="server/.env+server/.env.local"
  export CODEINFO_RUNTIME_ENV_FILE_SOURCE="unchanged"
fi

add_optional_codex_sqlite_volume
add_optional_local_share_if_available
add_optional_browser_renderer
run_compose_preflight_if_needed

exec "${DOCKER_BIN}" compose "${COMPOSE_FINAL_ARGS[@]}"
