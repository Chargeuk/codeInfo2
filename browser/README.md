# Browser VR testing

## Browser rendering modes

Browser rendering uses `cpu` by default. The host-only
`CODEINFO_BROWSER_RENDERER` setting in the repository-root `.env.local` opts in
to NVIDIA acceleration or host browser rendering; do not put it in
`server/.env.local`. The setting applies to both the server's remote-debugging
Chromium and the separately containerized Playwright MCP browser. Unknown
values warn and use CPU rendering.

On NVIDIA WSL, set `CODEINFO_BROWSER_RENDERER=nvidia_wsl` to use the host's
already-configured NVIDIA/WSLg setup without modifying host drivers. On native
Ubuntu, set `CODEINFO_BROWSER_RENDERER=nvidia_ubuntu`. Docker must expose the
GPU through CDI with `nvidia.com/gpu=all` for this mode. The browser images must
be built first; startup probes NVIDIA rendering and falls back to CPU if the
GPU is unavailable.

Verified candidate scope: the wrapper brought up both services with CDI
selected in an isolated Compose fixture on ARM64 DGX Spark. The actual
candidate server launcher and actual MCP `browser_evaluate` browser each
reported ANGLE NVIDIA GB10 OpenGL ES 3.2 for WebGL 1 and 2, with correct pixel
readbacks and zero GL errors. This proof covers the isolated browser routes;
the full application stack and native x86 hardware were not tested.

## Host browser rendering

Host browser rendering is opt-in. For a manual run, add
`CODEINFO_BROWSER_RENDERER=host_browser` to the repository-root `.env.local`,
start the helper from the repository root, then build and start the stack. Keep
the helper running until the stack is stopped:

```sh
npm run compose:build
npm run compose:up
```

Run the helper in its own terminal. The project requires Node.js 24 or newer
and installed repository dependencies (including Playwright). Use the command
for the host that runs Chrome:

```sh
# macOS or Linux
./start-host-browser-server.sh

# Windows PowerShell (including when Docker runs under WSL)
.\start-host-browser-server.ps1
```

The helper binds to `127.0.0.1:24876` by default and writes
`.codeinfo-host-browser.json` in the repository root. This file contains the
version-1 state and bearer token for the local relay. Keep it private and do
not commit it. On startup, the helper recovers a valid stale file only after
acquiring its recorded endpoint and confirming its recorded process is dead.
For live, changed-endpoint, legacy, invalid, or uncertain state, first confirm
that no helper is running, then remove the file manually. To rotate
credentials, bring down each affected stack, stop the old helper with Ctrl+C
if it is running, start the helper once, then bring back only the stacks that
were active. For the main stack, use `npm run compose:down` then
`npm run compose:up`. For the local stack, use `npm run compose:local:down` then
`npm run compose:local:up`.

Host rendering is intended for normal stack startup through the Compose
wrapper. With host rendering enabled, the main stack tries port `2923` first,
then ascending ports in `2900`–`2949`. The local stack tries port `2953`
first, then ascending ports in `2950`–`2999`. Startup fails if the selected
range is full. Built-in clients use `CHROME_REMOTE_DEBUG_PORT` automatically.
To see the main stack's port, run the following command.

```sh
bash ./scripts/docker-compose-with-env.sh --env-file server/.env --env-file server/.env.local exec server printenv CHROME_REMOTE_DEBUG_PORT
```

For `compose:local`, run this command instead.

```sh
docker exec codeinfo2-server-local printenv CHROME_REMOTE_DEBUG_PORT
```

When host rendering is off, local container Chromium still defaults to port
`9222`. The host-browser helper stays on `24876` unless configured otherwise.

Standalone Playwright runs use their bundled Chromium. The wrapper leaves
implicit user-defined Compose file selections intact. Host rendering does not
change CPU or NVIDIA rendering modes.

Custom multi-file Compose selections skip the host-browser overlay. The relay
accepts `localhost`, `127.0.0.1`, `[::1]`, and `host.docker.internal` as the
`Host` name when paired with the actual relay port. It rejects requests with an
`Origin` header over both HTTP and WebSocket. Node MCP agents work without one.
The relay still listens on `127.0.0.1`, so the `Host` allowlist does not grant
network access.

For Docker running on the same host, the default loopback address is used. If
the containers must reach the host through another interface, set
`CODEINFO_HOST_BROWSER_ADDRESS` in the repository-root `.env.local` to the
host's reachable IP address or hostname (without a scheme or path), and set
`CODEINFO_HOST_BROWSER_BIND` in the helper's environment to that private
interface address. The helper binds to loopback by default; optionally set
`CODEINFO_HOST_BROWSER_PORT` to change its port from `24876`. The browser
executable is auto-detected; set `CODEINFO_HOST_BROWSER_EXECUTABLE` in the
helper's environment to select a custom path. The helper lazily starts
separate Chrome instances for the server CDP browser and the Playwright MCP
browser. An observed idle browser was reclaimed after the 30-second grace
period, and the next request started a new instance.

If host-browser preflight is unavailable, the wrapper warns and falls back to
CPU rendering. The existing `cpu`, `nvidia_wsl`, and `nvidia_ubuntu` modes and
E2E browser contracts remain available. Open applications through URLs
reachable from the host. This mode is separate from Playwright Test runs
against external repositories.

### Worker browser routing and capacity

Named Playwright workers send HTTP and WebSocket requests through the relay
using `/playwright/instances/<lowercase-v4-UUID>/...` routes. Each UUID
identifies a separate worker browser within its `main` or `local` stack scope.
The helper allows 12 named instances shared across both scopes by default.
Interactive server CDP and Playwright MCP roles do not count toward this limit.
Set `CODEINFO_HOST_BROWSER_MAX_INSTANCES` in the helper environment to change
it. Under capacity pressure, idle named instances can be recycled early. The
idle grace period is 30 seconds. The queue holds up to 128 requests and queued
requests time out after 30 seconds.

After changing relay code, rebuild the browser and server images and restart
each affected stack. Use `npm run compose:build` then `npm run compose:up` for
the main stack. For the local stack, use `npm run compose:local:build` then
`npm run compose:local:up`.

The helper writes one log per process under `logs/host-browser/`, named
`host-browser-<UTC timestamp>-<pid>.log`. Find the newest file there and match
its timestamps with the console output. Search for the worker UUID to follow
its queued, allocated, attached, disconnected, and closed events. Queue entries
include `reason=capacity` or `reason=waiting for close`. A timeout waiting for
the same UUID's prior cleanup does not by itself mean all instance slots are
full. Check the UUID's `context close` and `profile removal` start and finish
durations to see whether cleanup is delaying reuse. The log redacts the helper
token. Keep log files private because other diagnostic details may still be
sensitive.

Changes to helper-only settings or code require restarting the host helper.
Relay changes require rebuilding and restarting each affected stack as
described above. Restart the helper only after bringing down stacks that must
load changed helper credentials, then bring back only the stacks that were
active.

An isolated Mac proof used Chrome 158.0.8127.88, Docker Desktop's real Linux
ARM64 DevTools CDP route, and the pinned Playwright MCP image 0.0.83. On Apple
M4 Max, ANGLE Metal produced WebGL 1 and 2 pixel `[51,102,204,255]` with zero
GL errors. The proof also covered native XR, opt-in and reset, lazy startup of
the separate Chrome instances, and cleanup. This is isolated proof scope, not
full application stack validation. Actual Windows and native Linux runs are
unverified. Existing WSL and Ubuntu evidence below is unchanged.

## Rendering proof status

- On 2026-11-17, the server CDP browser and pinned Playwright MCP browser both
  passed WebGL 1 and WebGL 2 rendering and pixel readback in CPU mode, with no
  GL errors. Both reported Chromium SwiftShader software rendering.
- The wrapper's failed-GPU-probe fallback check passed and the isolated CPU
  browser proofs confirmed that both browser routes start without GPU requests
  or WSL graphics mounts.
- On 2026-11-17, both GPU routes passed with the NVIDIA WSL graphics mounts and
  GPU request: the server CDP browser (Chromium 141) and pinned Playwright MCP
  browser (Chromium 155) reported an NVIDIA GeForce RTX 5090 D3D12 renderer for
  WebGL 1 and 2, correct pixel readback, and no GL errors.

CodeInfo2 includes offline WebXR emulation for browser tests. The browser startup path makes its initialization script available before page scripts; the pinned IWER 2.7.0 runtime is installed only after a test opts in. Ordinary sessions retain Chromium's native XR API and stay in 2D.

## Availability and lifecycle

The emulation is included in both the isolated Playwright MCP browser and the server's Chrome DevTools browser. After pulling or changing this browser support, rebuild the Docker images and restart the relevant CodeInfo2 stack so the images load the generated init script. For the main stack, run `npm run compose:build` and then `npm run compose:up`. The main and local Compose configurations build the separate MCP image from `browser/Dockerfile`; server images also copy the browser launcher and init script.

From a page on the origin under test, opt in and reload before the application detects WebXR:

```js
window.__codeinfoXR.setEnabledForReload(true);
location.reload();
```

The setting is stored in `sessionStorage`, so it applies to that origin and tab. It cannot change the XR environment already observed by the current document. The next document exposes `window.__codeinfoXR.mode === 'metaQuest3'` and `window.__codeinfoXR.device`. Disable emulation and reload to restore the browser's native API:

```js
window.__codeinfoXR.setEnabledForReload(false);
location.reload();
```

Disabling takes effect in the next document; the current document remains emulated until it is replaced. A fresh tab without an opener has its own session storage and starts in native mode.

## Headset and controller controls

The device is IWER's Meta Quest 3 profile with stereo enabled. Set poses and input values before the frame the test inspects:

```js
const device = window.__codeinfoXR.device;
device.position.set(0.25, 1.75, -0.5);
device.controllers.right.position.set(0.5, 1.25, -0.5);
device.controllers.right.updateButtonValue('trigger', 1);
device.controllers.right.updateAxes('thumbstick', 0.5, -0.25);
```

Controller button and axis values can also be read with `getButtonValue('trigger')` and `getAxes('thumbstick')`. Our browser proof requests the `local-floor` reference space. The emulated session presents left and right views through a stereo framebuffer; browser tests can use `XRWebGLLayer.getViewport(view)` to render and inspect each eye.

## Browser entry points and standalone tests

- The isolated Playwright MCP service uses the generated `/app/browser/xr-init.js` through its `--init-script` option.
- The server starts its own persistent Chromium profile with `browser/start-chromium.mjs`. It registers the same init script on the context before page scripts run, so pages created through an external Chrome DevTools Protocol (CDP) attachment receive the emulation too.
- A standalone Playwright runner must register the script before navigation. From the repository root:

  ```js
  import { chromium } from 'playwright';
  import { createXRInitScript } from './browser/xr-init.mjs';

  const browser = await chromium.launch();
  const context = await browser.newContext();
  await context.addInitScript({ content: createXRInitScript() });
  const page = await context.newPage();
  // Navigate only after registering the initialization script.
  ```

## Scope and limitations

This provides software emulation for browser behavior and test input. It does not emulate a physical headset's GPU, performance, thermal behavior, tracking quality, or native multiview implementation. Passing these checks does not replace device testing for those properties.

## Proof record

- `e2e/browser-xr.spec.ts`: focused Compose-backed run passed 1/1. It exercised ordinary native mode, opt-in/reload, a fresh tab, a real Chromium WebXR session with `local-floor`, both eye viewport pixel readbacks, headset/controller poses, trigger selection events, session end, and disable/reload reset.
- Focused server unit checks passed 35/35, including the seven XR unit/contract checks in `server/src/test/unit/browser-xr.test.ts`. The final full server unit run passed 3,117, failed 0, and skipped 3 of 3,120.
- The final full E2E run passed 81/81. The Compose build passed all 3 build items; lint and formatting checks passed.
- The built Playwright MCP image passed the same browser behavior proof through an actual MCP `browser_run_code_unsafe` call in headless Chromium with software WebGL2. It observed native default, reload opt-in, left/right framebuffer pixels, the requested headset/controller poses, right-trigger `selectstart`/`select`/`selectend`, successful session end, a fresh tab in native mode, and native reset after disable/reload.
- The built server image passed the same behavior proof through an external Playwright CDP attachment to Chromium started by `browser/start-chromium.mjs`. It observed both eye pixels, headset/controller poses, trigger selection events, the session end event, a fresh tab in native mode, and native reset. This exercises the server launch path independently of the MCP browser.
- Physical Quest hardware checks for GPU/performance behavior were not run; they remain necessary for properties the software emulator does not cover.
