#!/usr/bin/env bats

load 'test_helper/common.bash'

setup() {
  codeinfo2_shell_harness_setup
  export CODEINFO2_TASK9_TMPDIR
  CODEINFO2_TASK9_TMPDIR="$(codeinfo2_make_temp_dir)"
  export CODEINFO_COMPOSE_REPO_ROOT_OVERRIDE="${CODEINFO2_TASK9_TMPDIR}"
  export CODEINFO_TEST_DOCKER_FIXTURE_LOG="${CODEINFO2_TASK9_TMPDIR}/docker.log"
}

@test "browser renderer defaults to CPU without probing and does not execute dotenv content" {
  printf '%s\n' 'OTHER_SECRET=$(touch should-not-exist)' 'CODEINFO_BROWSER_RENDERER=""' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  codeinfo2_run_compose_wrapper docker-compose.yml host-network-local-valid.json CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1
  assert_success
  refute_output --partial 'OTHER_SECRET'
  [ ! -e should-not-exist ]
  run grep -F -- '--gpus all' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "absent and explicit CPU selectors do not request a GPU" {
  for selector in absent cpu; do
    if [ "${selector}" = cpu ]; then
      printf '%s\n' 'CODEINFO_BROWSER_RENDERER=cpu' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
    fi
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    codeinfo2_run_compose_wrapper docker-compose.yml host-network-local-valid.json CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1
    assert_success
    run grep -F -- '--gpus all' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
  done
}

@test "healthy host-browser broker adds the scoped overlay for main and local without GPU probes" {
  local host_browser_test_token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '{"version":1,"port":24876,"token":"%s"}\n' "${host_browser_test_token}" > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  run grep -F 'PLAYWRIGHT_MCP_CDP_ENDPOINT: http://127.0.0.1:${CHROME_REMOTE_DEBUG_PORT}/playwright' "${CODEINFO2_REPO_ROOT}/docker-compose.host-browser.yml"
  assert_success
  for profile in main local; do
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    compose_file=docker-compose.yml
    image=codeinfo2-server
    preferred_port=2923
    if [ "${profile}" = local ]; then
      compose_file=docker-compose.local.yml
      image=codeinfo2-server-local
      preferred_port=2953
    fi
    codeinfo2_run_compose_wrapper "${compose_file}" host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 CODEINFO_TEST_HOST_BROWSER_PROBE_STDOUT=24876 \
      CODEINFO_TEST_OCCUPIED_PORTS=9222
    assert_success
    if [ "${profile}" = local ]; then
      assert_output --partial '"checkedPorts":[5510,5511,5512,2953,8931]'
    fi
    run grep -F -- "-f ${CODEINFO2_TASK9_TMPDIR}/docker-compose.host-browser.yml up -d" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    run grep -F -- "${image}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    run grep -F -- "run --rm --name codeinfo2-host-browser-probe-" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    for required in \
      '--pull never' \
      '--network host' \
      "src=${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json,dst=/run/codeinfo/host-browser.json,readonly" \
      '--entrypoint node' \
      '--input-type=module' \
      'import { readFile } from "node:fs/promises"' \
      'AbortSignal.timeout(2500)'; do
      run grep -F -- "${required}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
      assert_success
    done
    run grep -E '^rm ' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
    run grep -F -- '--gpus all' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
    run grep -F -- 'nvidia-smi' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
    run grep -F -- "${host_browser_test_token}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
    run grep -Fx "chrome_remote_debug_port=${preferred_port}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    run grep -Fx "host_browser_scope=${profile}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    run grep -E '^host_browser_generation=[a-f0-9]{16}$' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
  done
}

@test "host-browser selects the returned free port and fails closed on exhaustion or probe failure for both profiles" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '%s\n' '{"version":1,"port":24876,"token":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}' > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  local preferred_port fallback_port last_port earlier_ports all_ports port_range
  for compose_file in docker-compose.yml docker-compose.local.yml; do
    preferred_port=2923
    fallback_port=2900
    last_port=2949
    earlier_ports="$(printf '%s,' {2900..2948})"
    all_ports="$(printf '%s,' {2900..2949})"
    port_range=2900..2949
    if [ "${compose_file}" = docker-compose.local.yml ]; then
      preferred_port=2953
      fallback_port=2950
      last_port=2999
      earlier_ports="$(printf '%s,' {2950..2998})"
      all_ports="$(printf '%s,' {2950..2999})"
      port_range=2950..2999
    fi
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    codeinfo2_run_compose_wrapper "${compose_file}" host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 "CODEINFO_TEST_RELAY_OCCUPIED_PORTS=${preferred_port}" \
      CODEINFO_TEST_OCCUPIED_PORTS=9222
    assert_success
    if [ "${compose_file}" = docker-compose.local.yml ]; then
      assert_output --partial '"checkedPorts":[5510,5511,5512,2950,8931]'
    fi
    run grep -Fx "chrome_remote_debug_port=${fallback_port}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    codeinfo2_run_compose_wrapper "${compose_file}" host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 "CODEINFO_TEST_RELAY_OCCUPIED_PORTS=${earlier_ports}"
    assert_success
    run grep -Fx "chrome_remote_debug_port=${last_port}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    codeinfo2_run_compose_wrapper "${compose_file}" host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 "CODEINFO_TEST_RELAY_OCCUPIED_PORTS=${all_ports}"
    assert_failure
    assert_output --partial "no free loopback TCP port in ${port_range}"
    run grep -F -- 'docker-compose.host-browser.yml up -d' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    codeinfo2_run_compose_wrapper "${compose_file}" host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 CODEINFO_TEST_RELAY_PORT_EXIT_CODE=125
    assert_failure
    assert_output --partial 'cannot check loopback TCP ports'
    run grep -F -- 'docker-compose.host-browser.yml up -d' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
  done
}

@test "host-browser leaves standalone Playwright targets containerized" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '%s\n' '{"version":1,"port":24876,"token":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}' > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  : > "${CODEINFO2_TASK9_TMPDIR}/docker-compose.yml"
  for args in 'playwright-mcp' '--no-deps playwright-mcp' '--no-deps server playwright-mcp' '--no-deps' '--no-deps server'; do
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    run env CODEINFO_DOCKER_BIN="${CODEINFO2_DOCKER_FIXTURE_BIN}" \
      CODEINFO_TEST_DOCKER_COMPOSE_CONFIG_JSON="${CODEINFO2_COMPOSE_FIXTURE_DIR}/host-network-local-valid.json" \
      CODEINFO_TEST_DOCKER_FIXTURE_LOG="${CODEINFO_TEST_DOCKER_FIXTURE_LOG}" \
      CODEINFO_TEST_DISABLE_REAL_PORT_CHECKS=1 CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
      bash "${CODEINFO2_REPO_ROOT}/scripts/docker-compose-with-env.sh" \
      -f "${CODEINFO2_TASK9_TMPDIR}/docker-compose.yml" up -d ${args}
    assert_success
    run grep -F 'docker-compose.host-browser.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
  done

}

@test "implicit plain main enables the host-browser overlay" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '%s\n' '{"version":1,"port":24876,"token":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}' > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  : > "${CODEINFO2_TASK9_TMPDIR}/docker-compose.yml"
  cd "${CODEINFO2_TASK9_TMPDIR}"
  run env CODEINFO_DOCKER_BIN="${CODEINFO2_DOCKER_FIXTURE_BIN}" \
    CODEINFO_TEST_DOCKER_COMPOSE_CONFIG_JSON="${CODEINFO2_COMPOSE_FIXTURE_DIR}/host-network-local-valid.json" \
    CODEINFO_TEST_DOCKER_FIXTURE_LOG="${CODEINFO_TEST_DOCKER_FIXTURE_LOG}" \
    CODEINFO_TEST_DISABLE_REAL_PORT_CHECKS=1 CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    bash "${CODEINFO2_REPO_ROOT}/scripts/docker-compose-with-env.sh" up -d
  assert_success
  run grep -F -- "-f docker-compose.yml -f ${CODEINFO2_TASK9_TMPDIR}/docker-compose.host-browser.yml up -d" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
}

@test "implicit Compose selections and custom explicit paths are never replaced by host-browser overlay" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '%s\n' '{"version":1,"port":24876,"token":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}' > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  : > "${CODEINFO2_TASK9_TMPDIR}/docker-compose.yml"
  cd "${CODEINFO2_TASK9_TMPDIR}"
  for selection in compose_file override custom preferred_base project_directory; do
    rm -f "${CODEINFO2_TASK9_TMPDIR}/compose.override.yml" "${CODEINFO2_TASK9_TMPDIR}/compose.yaml"
    environment=''
    args=()
    case "${selection}" in
      compose_file) environment='COMPOSE_FILE=other.yml' ;;
      override) : > "${CODEINFO2_TASK9_TMPDIR}/compose.override.yml" ;;
      custom) args=(-f /tmp/custom/docker-compose.yml) ;;
      preferred_base) : > "${CODEINFO2_TASK9_TMPDIR}/compose.yaml" ;;
      project_directory) args=(--project-directory /tmp) ;;
    esac
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    run env CODEINFO_DOCKER_BIN="${CODEINFO2_DOCKER_FIXTURE_BIN}" \
      CODEINFO_TEST_DOCKER_COMPOSE_CONFIG_JSON="${CODEINFO2_COMPOSE_FIXTURE_DIR}/host-network-local-valid.json" \
      CODEINFO_TEST_DOCKER_FIXTURE_LOG="${CODEINFO_TEST_DOCKER_FIXTURE_LOG}" \
      CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT="${environment}" \
      CODEINFO_TEST_DISABLE_REAL_PORT_CHECKS=1 CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
      bash "${CODEINFO2_REPO_ROOT}/scripts/docker-compose-with-env.sh" "${args[@]}" up -d
    assert_success
    run grep -F 'docker-compose.host-browser.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
  done
}

@test "host-browser leaves multiple explicit Compose files and their arguments intact" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  : > "${CODEINFO2_TASK9_TMPDIR}/docker-compose.yml"
  : > "${CODEINFO2_TASK9_TMPDIR}/docker-compose.local.yml"
  local base form
  local -a args
  for base in docker-compose.yml docker-compose.local.yml; do
    for form in short long equals attached attached_equals mixed; do
      case "${form}" in
        short) args=(-f "${CODEINFO2_TASK9_TMPDIR}/${base}" -f 'custom overlay.yml') ;;
        long) args=(--file "${CODEINFO2_TASK9_TMPDIR}/${base}" --file 'custom overlay.yml') ;;
        equals) args=("--file=${CODEINFO2_TASK9_TMPDIR}/${base}" '--file=custom overlay.yml') ;;
        attached) args=("-f${CODEINFO2_TASK9_TMPDIR}/${base}" '-fcustom overlay.yml') ;;
        attached_equals) args=("-f=${CODEINFO2_TASK9_TMPDIR}/${base}" '-f=custom overlay.yml') ;;
        mixed) args=(-f "${CODEINFO2_TASK9_TMPDIR}/${base}" '-f=custom overlay.yml') ;;
      esac
      : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
      run env CODEINFO_DOCKER_BIN="${CODEINFO2_DOCKER_FIXTURE_BIN}" \
        CODEINFO_TEST_DOCKER_COMPOSE_CONFIG_JSON="${CODEINFO2_COMPOSE_FIXTURE_DIR}/host-network-local-valid.json" \
        CODEINFO_TEST_DOCKER_FIXTURE_LOG="${CODEINFO_TEST_DOCKER_FIXTURE_LOG}" \
        CODEINFO_TEST_DISABLE_REAL_PORT_CHECKS=1 CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
        bash "${CODEINFO2_REPO_ROOT}/scripts/docker-compose-with-env.sh" "${args[@]}" up -d
      assert_success
      assert_output --partial 'host-browser overlay skipped'
      run grep -F -- "compose ${args[*]} up -d" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
      assert_success
      run grep -F -- 'docker-compose.host-browser.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
      assert_failure
      run grep -F -- 'codeinfo2-host-browser-probe-' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
      assert_failure
    done
  done
}

@test "invalid host-browser probe ports fall back to CPU" {
  local host_browser_test_token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '{"version":1,"port":24876,"token":"%s"}\n' "${host_browser_test_token}" > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  local probe_name
  for port in 0 65536 invalid untrusted-probe-output; do
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    codeinfo2_run_compose_wrapper docker-compose.yml host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 "CODEINFO_TEST_HOST_BROWSER_PROBE_STDOUT=${port}"
    assert_success
    assert_output --partial 'invalid port'
    assert_output --partial 'using CPU'
    refute_output --partial 'untrusted-probe-output'
    refute_output --partial "${host_browser_test_token}"
    probe_name="$(awk '$1 == "run" && $2 == "--rm" && $3 == "--name" { print $4 }' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}")"
    [[ "${probe_name}" == codeinfo2-host-browser-probe-* ]]
    [ "$(grep -c '^rm ' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}")" -eq 1 ]
    run grep -Fx -- "rm -f ${probe_name}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    run grep -F -- 'docker-compose.host-browser.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
  done
}

@test "missing host-browser state falls back to CPU without an overlay or probe" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  codeinfo2_run_compose_wrapper docker-compose.yml host-network-local-valid.json CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1
  assert_success
  assert_output --partial 'host-browser state is unavailable; using CPU'
  run grep -F -- 'docker-compose.host-browser.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
  run grep -F -- 'codeinfo2-host-browser-probe-' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
  run grep -F -- '--gpus all' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "Docker failure during host-browser probe falls back to CPU without the overlay" {
  local host_browser_test_token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '{"version":1,"port":24876,"token":"%s"}\n' "${host_browser_test_token}" > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  codeinfo2_run_compose_wrapper docker-compose.local.yml host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 CODEINFO_TEST_HOST_BROWSER_PROBE_EXIT_CODE=125 \
    CODEINFO_TEST_HOST_BROWSER_PROBE_STDOUT=untrusted-probe-output CODEINFO_TEST_HOST_BROWSER_PROBE_STDERR=untrusted-docker-error
  assert_success
  assert_output --partial 'exit 125'
  assert_output --partial 'using CPU'
  refute_output --partial 'untrusted-probe-output'
  refute_output --partial 'untrusted-docker-error'
  refute_output --partial "${host_browser_test_token}"
  local probe_name
  probe_name="$(awk '$1 == "run" && $2 == "--rm" && $3 == "--name" { print $4 }' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}")"
  [[ "${probe_name}" == codeinfo2-host-browser-probe-* ]]
  [ "$(grep -c '^rm ' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}")" -eq 1 ]
  run grep -Fx -- "rm -f ${probe_name}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
  run grep -F -- 'docker-compose.host-browser.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
  run grep -F -- '--network host' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
  run grep -F -- '--gpus all' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
  run grep -F -- "${host_browser_test_token}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "host-browser helper failures report classified CPU fallback" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '%s\n' '{"version":1,"port":24876,"token":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}' > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  local code reason
  for code in 2 6 7; do
    case "${code}" in
      2) reason='invalid host-browser state' ;;
      6) reason='health request timed out after 2500ms' ;;
      7) reason='authentication rejected' ;;
    esac
    codeinfo2_run_compose_wrapper docker-compose.yml host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 "CODEINFO_TEST_HOST_BROWSER_PROBE_EXIT_CODE=${code}"
    assert_success
    assert_output --partial "${reason}"
    assert_output --partial 'using CPU'
  done
}

@test "failed host-browser cleanup retries the exact probe and warns without Docker output" {
  local host_browser_test_token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '{"version":1,"port":24876,"token":"%s"}\n' "${host_browser_test_token}" > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  codeinfo2_run_compose_wrapper docker-compose.yml host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 CODEINFO_TEST_HOST_BROWSER_PROBE_EXIT_CODE=125 \
    CODEINFO_TEST_DOCKER_RM_EXIT_CODE=1 CODEINFO_TEST_DOCKER_RM_STDOUT=untrusted-cleanup-output
  assert_success
  assert_output --partial 'exit 125'
  assert_output --partial 'using CPU'
  assert_output --partial 'cleanup'
  refute_output --partial 'untrusted-cleanup-output'
  refute_output --partial "${host_browser_test_token}"
  local probe_name
  probe_name="$(awk '$1 == "run" && $2 == "--rm" && $3 == "--name" { print $4 }' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}")"
  [[ "${probe_name}" == codeinfo2-host-browser-probe-* ]]
  assert_output --partial "${probe_name}"
  [ "$(grep -c '^rm ' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}")" -eq 2 ]
  [ "$(grep -Fxc -- "rm -f ${probe_name}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}")" -eq 2 ]
  run grep -F -- 'docker-compose.host-browser.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "host-browser selection does not affect the E2E Compose workflow" {
  local host_browser_test_token=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '{"version":1,"port":24876,"token":"%s"}\n' "${host_browser_test_token}" > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  codeinfo2_run_compose_wrapper docker-compose.e2e.yml host-network-e2e-valid.json CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1
  assert_success
  run grep -F -- 'docker-compose.host-browser.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
  run grep -F -- 'codeinfo2-host-browser-probe-' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
  run grep -F -- '--gpus all' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "unknown renderer warns and uses CPU" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=unknown' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  codeinfo2_run_compose_wrapper docker-compose.yml host-network-local-valid.json CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1
  assert_success
  assert_output --partial 'unknown browser renderer selection'
  run grep -F -- '--gpus all' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "NVIDIA WSL selection adds the override after a daemon probe for both stacks" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER="nvidia_wsl" # selected' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  for profile in main local; do
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    if [ "${profile}" = main ]; then
      compose_file=docker-compose.yml
      fixture=host-network-local-valid.json
    else
      compose_file=docker-compose.local.yml
      fixture=host-network-local-valid.json
    fi
    codeinfo2_run_compose_wrapper "${compose_file}" "${fixture}" CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 CODEINFO_TEST_DOCKER_RUN_STDOUT='private-gpu-output'
    assert_success
    refute_output --partial 'private-gpu-output'
    run grep -F -- '--gpus all --network none' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    for required in nvidia-smi --query-gpu=name /dev/dxg /usr/lib/wsl/lib/libd3d12.so /usr/lib/wsl/lib/libd3d12core.so /usr/lib/wsl/lib/libdxcore.so /usr/lib/wsl/drivers /tmp/.X11-unix/X0; do
      run grep -F -- "${required}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
      assert_success
    done
    run grep -F -- "-f ${CODEINFO2_TASK9_TMPDIR}/docker-compose.nvidia-wsl.yml up -d" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
  done
}

@test "failed GPU probe cleans up and continues without override" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=nvidia_wsl' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  codeinfo2_run_compose_wrapper docker-compose.yml host-network-local-valid.json CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 CODEINFO_TEST_DOCKER_RUN_EXIT_CODE=1
  assert_success
  assert_output --partial 'using CPU'
  run grep -F -- 'rm -f codeinfo2-gpu-probe-' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
  run grep -F -- 'docker-compose.nvidia-wsl.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "NVIDIA Ubuntu selection probes the CDI device and adds the override for both stacks" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=nvidia_ubuntu' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  for profile in main local; do
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    if [ "${profile}" = main ]; then
      compose_file=docker-compose.yml
      image=codeinfo2-server
    else
      compose_file=docker-compose.local.yml
      image=codeinfo2-server-local
    fi
    codeinfo2_run_compose_wrapper "${compose_file}" host-network-local-valid.json CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1
    assert_success
    for required in '--pull never' '--device nvidia.com/gpu=all --network none' "${image} --input-type=module" 'UNMASKED_RENDERER_WEBGL' "-f ${CODEINFO2_TASK9_TMPDIR}/docker-compose.nvidia-ubuntu.yml up -d"; do
      run grep -F -- "${required}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
      assert_success
    done
  done
}

@test "NVIDIA Ubuntu override attaches CDI to both browsers and selects GPU configuration" {
  local override="${CODEINFO2_REPO_ROOT}/docker-compose.nvidia-ubuntu.yml"
  run grep -cFx '      - nvidia.com/gpu=all' "${override}"
  assert_success
  assert_output '2'
  run grep -cFx '      CODEINFO_BROWSER_RENDERER: nvidia_ubuntu' "${override}"
  assert_success
  assert_output '2'
  run grep -Fx '      PLAYWRIGHT_MCP_CONFIG: /app/browser/mcp.gpu.config.json' "${override}"
  assert_success
}

@test "failed NVIDIA Ubuntu probe cleans up and continues on CPU for both stacks" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=nvidia_ubuntu' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  for compose_file in docker-compose.yml docker-compose.local.yml; do
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    codeinfo2_run_compose_wrapper "${compose_file}" host-network-local-valid.json CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 CODEINFO_TEST_DOCKER_RUN_EXIT_CODE=1
    assert_success
    assert_output --partial 'using CPU'
    run grep -F -- 'rm -f codeinfo2-gpu-probe-' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
    run grep -F -- 'docker-compose.nvidia-ubuntu.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
  done
}

@test "GPU override retains the implicit default compose file" {
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=nvidia_wsl' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  run env CODEINFO_DOCKER_BIN="${CODEINFO2_DOCKER_FIXTURE_BIN}" \
    CODEINFO_TEST_DOCKER_COMPOSE_CONFIG_JSON="${CODEINFO2_COMPOSE_FIXTURE_DIR}/host-network-local-valid.json" \
    CODEINFO_TEST_DISABLE_REAL_PORT_CHECKS=1 CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    bash "${CODEINFO2_REPO_ROOT}/scripts/docker-compose-with-env.sh" up -d
  assert_success
  run grep -F -- "-f docker-compose.yml -f ${CODEINFO2_TASK9_TMPDIR}/docker-compose.nvidia-wsl.yml up -d" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
}

teardown() {
  local mount_pid
  if [ -s "${CODEINFO2_TASK9_TMPDIR}/mount.pid" ]; then
    read -r mount_pid < "${CODEINFO2_TASK9_TMPDIR}/mount.pid"
    # Clean up a fixture sleep if an assertion fails before the watchdog does.
    if ps -p "${mount_pid}" -o command= 2>/dev/null | grep -Eq '(^|/)sleep 30$'; then
      kill "${mount_pid}" 2>/dev/null || true
    fi
  fi
  rm -rf "${CODEINFO2_TASK9_TMPDIR}"
}

codeinfo2_run_compose_wrapper() {
  local compose_file="$1"
  local compose_fixture="$2"
  shift 2
  if [ -f "${CODEINFO2_TASK9_TMPDIR}/.env.local" ] &&
    grep -q '^CODEINFO_BROWSER_RENDERER=host_browser' "${CODEINFO2_TASK9_TMPDIR}/.env.local"; then
    case "${compose_file}" in
      docker-compose.yml | docker-compose.local.yml)
        : > "${CODEINFO2_TASK9_TMPDIR}/${compose_file}"
        compose_file="${CODEINFO2_TASK9_TMPDIR}/${compose_file}" ;;
    esac
  fi

  run env \
    CODEINFO_DOCKER_BIN="${CODEINFO2_DOCKER_FIXTURE_BIN}" \
    CODEINFO_TEST_DOCKER_COMPOSE_CONFIG_JSON="${CODEINFO2_COMPOSE_FIXTURE_DIR}/${compose_fixture}" \
    CODEINFO_TEST_DOCKER_FIXTURE_LOG="${CODEINFO_TEST_DOCKER_FIXTURE_LOG}" \
    CODEINFO_TEST_DISABLE_REAL_PORT_CHECKS=1 \
    CODEINFO_DOCKER_DESKTOP_HOST_NETWORKING_ENABLED=1 \
    "$@" \
    bash "${CODEINFO2_REPO_ROOT}/scripts/docker-compose-with-env.sh" \
    --env-file server/.env \
    --env-file server/.env.local \
    -f "${compose_file}" \
    up -d
}

codeinfo2_make_darwin_share_fixture() {
  local fixture_bin="$1"
  mkdir -p "${fixture_bin}"
  cat > "${fixture_bin}/uname" <<'EOF'
#!/bin/sh
printf 'Darwin\n'
EOF
  cat > "${fixture_bin}/mount" <<'EOF'
#!/bin/sh
if [ -n "${CODEINFO_TEST_MOUNT_PID_FILE:-}" ]; then
  printf '%s\n' "$$" > "${CODEINFO_TEST_MOUNT_PID_FILE}"
  exec sleep "${CODEINFO_TEST_MOUNT_DELAY:-0}"
fi
sleep "${CODEINFO_TEST_MOUNT_DELAY:-0}"
printf '%s\n' "${CODEINFO_TEST_MOUNT_OUTPUT}"
EOF
  printf '%s\n' 'Object.defineProperty(process, "platform", { value: "darwin" });' > "${fixture_bin}/darwin.cjs"
  chmod +x "${fixture_bin}/uname" "${fixture_bin}/mount"
}

codeinfo2_run_system_bash_optional_share() {
  local fixture_bin="$1" share_path="$2"
  shift 2

  run env \
    CODEINFO_DOCKER_BIN="${CODEINFO2_DOCKER_FIXTURE_BIN}" \
    CODEINFO_TEST_DOCKER_COMPOSE_CONFIG_JSON="${CODEINFO2_COMPOSE_FIXTURE_DIR}/host-network-local-valid.json" \
    CODEINFO_TEST_DOCKER_FIXTURE_LOG="${CODEINFO_TEST_DOCKER_FIXTURE_LOG}" \
    "CODEINFO_TEST_DOCKER_EXPECT_FINAL_ARG=${CODEINFO_TEST_DOCKER_EXPECT_FINAL_ARG:-}" \
    CODEINFO_TEST_DISABLE_REAL_PORT_CHECKS=1 \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    "PATH=${fixture_bin}:${PATH}" \
    "NODE_OPTIONS=--require=${fixture_bin}/darwin.cjs" \
    "CODEINFO_TEST_MOUNT_OUTPUT=//server/share on ${share_path} (smbfs, nodev)" \
    "CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=${share_path}" \
    /bin/bash "${CODEINFO2_REPO_ROOT}/scripts/docker-compose-with-env.sh" \
    --env-file server/.env \
    --env-file server/.env.local \
    -f docker-compose.local.yml \
    "$@"
}

codeinfo2_make_linux_share_fixture() {
  local fixture_bin="$1"
  mkdir -p "${fixture_bin}"
  cat > "${fixture_bin}/uname" <<'EOF'
#!/bin/sh
printf 'Linux\n'
EOF
  # The Linux wrapper invokes GNU timeout, which is absent on macOS test hosts.
  cat > "${fixture_bin}/timeout" <<'EOF'
#!/bin/sh
shift
exec "$@"
EOF
  printf '%s\n' 'Object.defineProperty(process, "platform", { value: "linux" });' > "${fixture_bin}/linux.cjs"
  chmod +x "${fixture_bin}/uname" "${fixture_bin}/timeout"
}

@test "compose wrapper fails before startup when host networking is unsupported" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=0

  assert_failure
  assert_output --partial "host networking is not supported"
  assert_output --partial "docker-compose.local.yml"
  run grep -F "compose --env-file server/.env --env-file server/.env.local -f docker-compose.local.yml up -d" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "compose wrapper rejects Docker Desktop versions earlier than 4.34 when host networking is required" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_TEST_DOCKER_INFO_JSON='{"OperatingSystem":"Docker Desktop","ServerVersion":"29.1.3"}' \
    CODEINFO_TEST_DOCKER_SERVER_PLATFORM_NAME='Docker Desktop 4.33.2 (100000)'

  assert_failure
  assert_output --partial "Docker Desktop 4.33.2 does not provide the host-network support"
}

@test "compose wrapper blocks startup when a checked-in host port is already occupied" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_TEST_OCCUPIED_PORTS=5510

  assert_failure
  assert_output --partial "required host port 5510 is already in use"
  assert_output --partial "docker-compose.local.yml"
}

@test "compose wrapper rejects host-network services that still declare incompatible ports or networks" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-invalid-shape.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1

  assert_failure
  assert_output --partial "service server"
  assert_output --partial "cannot declare 'ports'"
}

@test "compose wrapper passes through to docker compose when host-network preflight succeeds" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1

  assert_success
  assert_output --partial "fake compose execution"
  assert_output --partial "\"result\":\"passed\""
  run grep -F "compose --env-file server/.env --env-file server/.env.local -f docker-compose.local.yml up -d" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
}

@test "optional local share stays disabled when the resolved setting is absent" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1

  assert_success
  refute_output --partial "optional network share unavailable"
  run grep -F 'docker-compose.optional-share.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "optional local share stays disabled when the resolved setting is blank" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    'CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=   '

  assert_success
  refute_output --partial "optional network share unavailable"
  run grep -F 'docker-compose.optional-share.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "optional local share does not hide Compose environment errors" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_EXIT_CODE=1

  assert_failure
  assert_output --partial "unable to resolve Compose interpolation environment"
  run grep -F ' up -d' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "optional local share warns and keeps base config for an empty unmounted directory" {
  local share_path
  share_path="${CODEINFO2_TASK9_TMPDIR}/empty share"
  mkdir -p "${share_path}"

  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    "CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=${share_path}"

  assert_success
  assert_output --partial "optional network share unavailable"
  run grep -F 'docker-compose.optional-share.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "optional local share accepts read-only and writable WSL 9p mounts with spaces" {
  local share_path fixture_bin
  share_path="${CODEINFO2_TASK9_TMPDIR}/network share"
  fixture_bin="${CODEINFO2_TASK9_TMPDIR}/bin"
  mkdir -p "${share_path}" "${fixture_bin}"
  cat > "${fixture_bin}/findmnt" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"filesystems":[{"source":"\\x5c\\x5cfileserver\\x5cShared","fstype":"9p","options":"'"${CODEINFO_TEST_SHARE_MODE}"',relatime,aname=drvfs;path=UNC\\x5cfileserver\\x5cShared;uid=1000"}]}'
EOF
  chmod +x "${fixture_bin}/findmnt"
  codeinfo2_make_linux_share_fixture "${fixture_bin}"

  local mode
  for mode in ro rw; do
    codeinfo2_run_compose_wrapper \
      docker-compose.local.yml \
      host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
      "PATH=${fixture_bin}:${PATH}" \
      "NODE_OPTIONS=--require=${fixture_bin}/linux.cjs" \
      "CODEINFO_TEST_SHARE_MODE=${mode}" \
      "CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=${share_path}"

    assert_success
    refute_output --partial "optional network share unavailable"
    assert_output --partial 'docker-compose.optional-share.yml'
    run grep -F 'docker-compose.optional-share.yml up -d' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
  done
}

@test "host-browser preserves the wrapper-added optional share overlay" {
  local share_path="${CODEINFO2_TASK9_TMPDIR}/network share"
  local fixture_bin="${CODEINFO2_TASK9_TMPDIR}/bin"
  mkdir -p "${share_path}" "${fixture_bin}"
  cat > "${fixture_bin}/findmnt" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"filesystems":[{"source":"\\x5c\\x5cfileserver\\x5cShared","fstype":"9p","options":"rw,relatime,aname=drvfs;path=UNC\\x5cfileserver\\x5cShared;uid=1000"}]}'
EOF
  chmod +x "${fixture_bin}/findmnt"
  codeinfo2_make_linux_share_fixture "${fixture_bin}"
  printf '%s\n' 'CODEINFO_BROWSER_RENDERER=host_browser' > "${CODEINFO2_TASK9_TMPDIR}/.env.local"
  printf '%s\n' '{"version":1,"port":24876,"token":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}' > "${CODEINFO2_TASK9_TMPDIR}/.codeinfo-host-browser.json"
  codeinfo2_run_compose_wrapper docker-compose.local.yml host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 CODEINFO_TEST_HOST_BROWSER_PROBE_STDOUT=24876 \
    "PATH=${fixture_bin}:${PATH}" "NODE_OPTIONS=--require=${fixture_bin}/linux.cjs" \
    "CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=${share_path}"
  assert_success
  run grep -F -- "-f ${CODEINFO2_REPO_ROOT}/docker-compose.optional-share.yml -f ${CODEINFO2_TASK9_TMPDIR}/docker-compose.host-browser.yml up -d" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
}

@test "optional local share rejects 9p mounts with incorrect UNC or drvfs metadata" {
  local share_path fixture_bin
  share_path="${CODEINFO2_TASK9_TMPDIR}/other 9p"
  fixture_bin="${CODEINFO2_TASK9_TMPDIR}/bin"
  mkdir -p "${share_path}" "${fixture_bin}"
  cat > "${fixture_bin}/findmnt" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "${CODEINFO_TEST_FINDMNT_JSON}"
EOF
  chmod +x "${fixture_bin}/findmnt"
  codeinfo2_make_linux_share_fixture "${fixture_bin}"

  local fixture
  for fixture in \
    '{"filesystems":[{"source":"localshare","fstype":"9p","options":"rw,relatime,aname=drvfs;path=UNC\\x5cfileserver\\x5cShared"}]}' \
    '{"filesystems":[{"source":"\\x5c\\x5cfileserver\\x5cShared","fstype":"9p","options":"rw,relatime,aname=drvfs;path=UNC\\x5cother\\x5cShared"}]}'; do
    codeinfo2_run_compose_wrapper \
      docker-compose.local.yml \
      host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
      "PATH=${fixture_bin}:${PATH}" \
      "NODE_OPTIONS=--require=${fixture_bin}/linux.cjs" \
      "CODEINFO_TEST_FINDMNT_JSON=${fixture}" \
      "CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=${share_path}"

    assert_success
    assert_output --partial "optional network share unavailable"
    run grep -F 'docker-compose.optional-share.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_failure
  done
}

@test "optional local share accepts an exact macOS SMB or NFS mountpoint" {
  local share_path fixture_bin mount_type
  share_path="${CODEINFO2_TASK9_TMPDIR}/network share"
  fixture_bin="${CODEINFO2_TASK9_TMPDIR}/darwin-bin"
  mkdir -p "${share_path}"
  codeinfo2_make_darwin_share_fixture "${fixture_bin}"

  for mount_type in smbfs nfs; do
    codeinfo2_run_compose_wrapper \
      docker-compose.local.yml \
      host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
      "PATH=${fixture_bin}:${PATH}" \
      "NODE_OPTIONS=--require=${fixture_bin}/darwin.cjs" \
      "CODEINFO_TEST_MOUNT_OUTPUT=//server/share on ${share_path} (${mount_type}, nodev)" \
      "CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=${share_path}"

    assert_success
    refute_output --partial "optional network share unavailable"
    run grep -F 'docker-compose.optional-share.yml up -d' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
  done
}

@test "optional local share matches a decoded macOS target containing on and regex characters" {
  local share_path fixture_bin encoded_path mount_path
  share_path="${CODEINFO2_TASK9_TMPDIR}/Work on Projects (draft) [x]+"
  fixture_bin="${CODEINFO2_TASK9_TMPDIR}/darwin-bin"
  mkdir -p "${share_path}"
  codeinfo2_make_darwin_share_fixture "${fixture_bin}"
  encoded_path="${share_path// /\\040}"

  for mount_path in "${share_path}" "${encoded_path}"; do
    : > "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    codeinfo2_run_compose_wrapper \
      docker-compose.local.yml \
      host-network-local-valid.json \
      CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
      "PATH=${fixture_bin}:${PATH}" \
      "NODE_OPTIONS=--require=${fixture_bin}/darwin.cjs" \
      "CODEINFO_TEST_MOUNT_OUTPUT=//server/share on archive on ${mount_path} (smbfs, nodev)" \
      "CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=${share_path}"

    assert_success
    refute_output --partial "optional network share unavailable"
    run grep -F 'docker-compose.optional-share.yml up -d' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
  done
}

@test "optional local share rejects a macOS mountpoint with a longer parenthetical name" {
  local share_path fixture_bin
  share_path="${CODEINFO2_TASK9_TMPDIR}/Work"
  fixture_bin="${CODEINFO2_TASK9_TMPDIR}/darwin-bin"
  mkdir -p "${share_path}"
  codeinfo2_make_darwin_share_fixture "${fixture_bin}"

  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    "PATH=${fixture_bin}:${PATH}" \
    "NODE_OPTIONS=--require=${fixture_bin}/darwin.cjs" \
    "CODEINFO_TEST_MOUNT_OUTPUT=//server/share on ${share_path} (Projects) (nfs, nodev)" \
    "CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=${share_path}"

  assert_success
  assert_output --partial "optional network share unavailable"
  run grep -F 'docker-compose.optional-share.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure
}

@test "optional local share times out a stalled macOS mount check and keeps base config" {
  local share_path fixture_bin mount_pid_file mount_pid attempt mount_state
  share_path="${CODEINFO2_TASK9_TMPDIR}/network share"
  fixture_bin="${CODEINFO2_TASK9_TMPDIR}/darwin-bin"
  mount_pid_file="${CODEINFO2_TASK9_TMPDIR}/mount.pid"
  mkdir -p "${share_path}"
  codeinfo2_make_darwin_share_fixture "${fixture_bin}"

  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    "PATH=${fixture_bin}:${PATH}" \
    "NODE_OPTIONS=--require=${fixture_bin}/darwin.cjs" \
    CODEINFO_TEST_MOUNT_DELAY=30 \
    "CODEINFO_TEST_MOUNT_PID_FILE=${mount_pid_file}" \
    "CODEINFO_TEST_MOUNT_OUTPUT=//server/share on ${share_path} (smbfs, nodev)" \
    "CODEINFO_TEST_DOCKER_COMPOSE_ENVIRONMENT_OUTPUT=CODEINFO_OPTIONAL_SHARE_PATH=${share_path}"

  assert_success
  assert_output --partial "optional network share unavailable"
  run grep -F 'docker-compose.optional-share.yml' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_failure

  # The PID file proves the fake mount started; a zombie is already terminated.
  for attempt in {1..50}; do
    [ -s "${mount_pid_file}" ] && break
    sleep 0.1
  done
  [ -s "${mount_pid_file}" ]
  read -r mount_pid < "${mount_pid_file}"
  [[ "${mount_pid}" =~ ^[0-9]+$ ]]
  for attempt in {1..50}; do
    mount_state="$(ps -p "${mount_pid}" -o stat= 2>/dev/null || true)"
    case "${mount_state}" in
      "" | Z*) break ;;
    esac
    sleep 0.1
  done
  case "${mount_state}" in
    "" | Z*) ;;
    *) false ;;
  esac
}

@test "optional share forwards no-tail down and build under macOS system Bash" {
  local share_path fixture_bin command
  share_path="${CODEINFO2_TASK9_TMPDIR}/network share"
  fixture_bin="${CODEINFO2_TASK9_TMPDIR}/darwin-bin"
  mkdir -p "${share_path}"
  codeinfo2_make_darwin_share_fixture "${fixture_bin}"

  for command in down build; do
    codeinfo2_run_system_bash_optional_share "${fixture_bin}" "${share_path}" "${command}"
    assert_success
    run grep -F "docker-compose.optional-share.yml ${command}" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
    assert_success
  done
}

@test "optional share preserves a spaced build argument under macOS system Bash" {
  local share_path fixture_bin
  share_path="${CODEINFO2_TASK9_TMPDIR}/network share"
  fixture_bin="${CODEINFO2_TASK9_TMPDIR}/darwin-bin"
  mkdir -p "${share_path}"
  codeinfo2_make_darwin_share_fixture "${fixture_bin}"

  CODEINFO_TEST_DOCKER_EXPECT_FINAL_ARG='SHARE_LABEL=network files' \
    codeinfo2_run_system_bash_optional_share "${fixture_bin}" "${share_path}" \
      build --build-arg 'SHARE_LABEL=network files'
  assert_success
  run grep -F 'docker-compose.optional-share.yml build --build-arg SHARE_LABEL=network files' "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
}

@test "compose wrapper preserves explicit display locale and time-zone overrides" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_TEST_RECORD_DISPLAY_ENV=1 \
    CODEINFO_DISPLAY_LOCALE=fr-FR \
    CODEINFO_DISPLAY_TIME_ZONE=Europe/Paris

  assert_success
  run grep -F "display_env locale=fr-FR time_zone=Europe/Paris" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
}

@test "compose wrapper infers non-empty display settings when overrides are absent" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_TEST_RECORD_DISPLAY_ENV=1 \
    CODEINFO_DISPLAY_LOCALE= \
    CODEINFO_DISPLAY_TIME_ZONE=

  assert_success
  run grep -E "display_env locale=.+ time_zone=.+" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
}

@test "compose wrapper creates missing repo-owned local bind-mount directories before startup" {
  local workspace_root
  workspace_root="${CODEINFO2_TASK9_TMPDIR}/workspace"
  mkdir -p "${workspace_root}"

  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_COMPOSE_REPO_ROOT_OVERRIDE="${workspace_root}"

  assert_success
  [ -d "${workspace_root}/logs" ]
  [ -d "${workspace_root}/codex" ]
  [ -d "${workspace_root}/codex/chat" ]
  [ -d "${workspace_root}/codex_agents" ]
  [ -d "${workspace_root}/flows" ]
  [ -d "${workspace_root}/flows-sandbox" ]
  [ -d "${workspace_root}/playwright-output-local" ]
}

@test "compose wrapper creates empty local env overlay files when missing" {
  local workspace_root
  workspace_root="${CODEINFO2_TASK9_TMPDIR}/workspace-env"
  mkdir -p "${workspace_root}/server" "${workspace_root}/client"

  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_COMPOSE_REPO_ROOT_OVERRIDE="${workspace_root}"

  assert_success
  [ -f "${workspace_root}/server/.env.local" ]
  [ -f "${workspace_root}/client/.env.local" ]
  [ ! -s "${workspace_root}/server/.env.local" ]
  [ ! -s "${workspace_root}/client/.env.local" ]
}

@test "compose wrapper does not require playwright-mcp for compose files that are out of scope" {
  codeinfo2_run_compose_wrapper \
    docker-compose.e2e.yml \
    host-network-e2e-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1

  assert_success
  assert_output --partial "\"playwrightServicePresent\":false"
  assert_output --partial "\"checkedPorts\":[6010,6011,6012]"
}

@test "compose wrapper failure output names the affected compose file or service" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-invalid-shape.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1

  assert_failure
  assert_output --partial "docker-compose.local.yml"
  assert_output --partial "service server"
}

@test "compose wrapper keeps the local host-network Chrome DevTools contract on 9222" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CHROME_REMOTE_DEBUG_PORT=2923 CODEINFO_HOST_BROWSER_SCOPE=local

  assert_success
  assert_output --partial "\"checkedPorts\":[5510,5511,5512,9222,8931]"
}

@test "compose wrapper skips host-port occupancy failures for restart on an already-running host-network stack" {
  run env \
    CODEINFO_DOCKER_BIN="${CODEINFO2_DOCKER_FIXTURE_BIN}" \
    CODEINFO_TEST_DOCKER_COMPOSE_CONFIG_JSON="${CODEINFO2_COMPOSE_FIXTURE_DIR}/host-network-local-valid.json" \
    CODEINFO_TEST_DOCKER_FIXTURE_LOG="${CODEINFO_TEST_DOCKER_FIXTURE_LOG}" \
    CODEINFO_TEST_DISABLE_REAL_PORT_CHECKS=1 \
    CODEINFO_DOCKER_DESKTOP_HOST_NETWORKING_ENABLED=1 \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_TEST_OCCUPIED_PORTS=5510 \
    bash "${CODEINFO2_REPO_ROOT}/scripts/docker-compose-with-env.sh" \
    --env-file server/.env \
    --env-file server/.env.local \
    -f docker-compose.local.yml \
    restart

  assert_success
  assert_output --partial "fake compose execution"
}

@test "compose wrapper can probe docker-host ports when the launcher itself runs inside a container" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_HOST_PORT_CHECK_SCOPE=docker_host \
    CODEINFO_TEST_RUNNING_IN_CONTAINER=1

  assert_success
  run grep -F "run --rm --network host --entrypoint node codeinfo2-server-local" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
}

@test "compose wrapper fails closed when the docker-host probe image is unavailable" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-missing-probe-image.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_HOST_PORT_CHECK_SCOPE=docker_host \
    CODEINFO_TEST_RUNNING_IN_CONTAINER=1

  assert_failure
  assert_output --partial "docker-compose.local.yml"
  assert_output --partial "unable to verify required host port 5510"
  assert_output --partial "probe image is unavailable"
}

@test "compose wrapper fails closed when the docker-host probe process cannot launch" {
  codeinfo2_run_compose_wrapper \
    docker-compose.local.yml \
    host-network-local-valid.json \
    CODEINFO_HOST_NETWORK_SUPPORTED_OVERRIDE=1 \
    CODEINFO_HOST_PORT_CHECK_SCOPE=docker_host \
    CODEINFO_TEST_RUNNING_IN_CONTAINER=1 \
    CODEINFO_TEST_DOCKER_RUN_EXIT_CODE=125 \
    CODEINFO_TEST_DOCKER_RUN_STDERR="probe image pull failed"

  assert_failure
  assert_output --partial "docker-compose.local.yml"
  assert_output --partial "unable to verify required host port 5510"
  assert_output --partial "probe image pull failed"
  run grep -F "run --rm --network host --entrypoint node codeinfo2-server-local" "${CODEINFO_TEST_DOCKER_FIXTURE_LOG}"
  assert_success
}
