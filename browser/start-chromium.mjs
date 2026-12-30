import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createXRInitScript } from './xr-init.mjs';

// This owns the server Chromium only. The isolated Playwright MCP service uses
// its own --init-script and remains an independent browser.
export async function startChromium(browserType, env) {
  const hostBrowser = env.CODEINFO_BROWSER_RENDERER === 'host_browser';
  if (hostBrowser && (!env.CHROME_BIN || !env.CHROME_USER_DATA_DIR)) {
    throw new Error(
      'Host Chromium requires an executable and an owned profile',
    );
  }
  const wsl = env.CODEINFO_BROWSER_RENDERER === 'nvidia_wsl';
  const gpu = wsl || env.CODEINFO_BROWSER_RENDERER === 'nvidia_ubuntu';
  const context = await browserType.launchPersistentContext(
    env.CHROME_USER_DATA_DIR || '/tmp/chrome-profile',
    {
      executablePath:
        env.CHROME_BIN ||
        (wsl ? browserType.executablePath() : '/usr/bin/chromium'),
      headless: (env.CHROME_HEADLESS || 'true') === 'true',
      viewport: null,
      chromiumSandbox: hostBrowser,
      // The broker owns signal handling and must remove its rendezvous file.
      ...(hostBrowser
        ? {
            cdpPort: 0,
            handleSIGINT: false,
            handleSIGTERM: false,
            handleSIGHUP: false,
            timeout: 18000,
          }
        : {}),
      args: [
        ...(!hostBrowser
          ? [
              `--remote-debugging-port=${env.CHROME_REMOTE_DEBUG_PORT || '9222'}`,
            ]
          : []),
        `--remote-debugging-address=${hostBrowser ? '127.0.0.1' : env.CHROME_REMOTE_DEBUG_ADDRESS || '0.0.0.0'}`,
        ...(!hostBrowser ? ['--enable-unsafe-swiftshader'] : []),
        ...(hostBrowser ? ['--enable-gpu'] : []),
        ...(gpu
          ? ['--enable-gpu', '--use-gl=angle', '--use-angle=gl-egl']
          : []),
      ],
    },
  );
  try {
    const content = createXRInitScript();
    const initialize = async () => {
      await context.addInitScript({ content });
      // launchPersistentContext creates an initial about:blank before registration.
      for (const page of context.pages()) await page.evaluate(content);
    };
    if (hostBrowser) {
      let timer;
      try {
        await Promise.race([
          initialize(),
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(new Error('Host Chromium XR initialization timed out')),
              3000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      await initialize();
    }
    return context;
  } catch (error) {
    await context.close();
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const context = await startChromium(chromium, process.env);
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => void context.close());
  }
  console.log(
    'CodeInfo Chromium ready: CDP with opt-in Meta Quest 3 emulation',
  );
}
