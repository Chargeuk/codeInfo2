import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { CodexOptions } from '@openai/codex-sdk';
import { buildOpenAiCompatProxyBaseUrl } from '../chat/openaiCompatAdapter.js';
import { baseLogger } from '../logger.js';
import { getScopedEnvValue } from '../test/support/testEnvOverrideScope.js';
import {
  resolveCodeinfoMcpEndpointContract,
  resolveRequiredCodeinfoPlaceholderValue,
} from './mcpEndpoints.js';
import {
  validateOpenAiCompatEndpointConfigForProvider,
  type OpenAiCompatEndpointConfig,
} from './openaiCompatEndpoints.js';
import {
  applyManagedWebToolsToRuntimeConfigForMode,
  resolveConfiguredWebSearchMode,
  type WebSearchMode,
} from './webSearchMcp.js';

const TASK2_BOOTSTRAP_MARKER = 'DEV_0000047_T02_BASE_CONFIG_BOOTSTRAP';

const defaultCodexConfigTemplate = `model = "gpt-6.1-sol"
model_reasoning_effort = "high"
approval_policy = "never"
sandbox_mode    = "danger-full-access"
personality = "pragmatic"
web_search = "live"

[features]
view_image = true

[mcp_servers]
[mcp_servers.context7]
args = ['-y', '@upstash/context7-mcp']
command = 'npx'
startup_timeout_sec = 20.0

[mcp_servers.mui]
args = ['-y', '@mui/mcp@latest']
command = 'npx'

[mcp_servers.deepwiki]
url = "https://mcp.deepwiki.com/mcp"
startup_timeout_sec = 20.0

[mcp_servers.code_info]
command = "npx"
args    = ["-y", "mcp-remote", "http://localhost:\${CODEINFO_SERVER_PORT}/mcp"]
startup_timeout_sec = 60

[mcp_servers.codeinfo_agents]
command = "npx"
args    = ["-y", "mcp-remote", "http://localhost:\${CODEINFO_AGENTS_MCP_PORT}/mcp", "--allow-http"]
startup_timeout_sec = 60
tool_timeout_sec = 86400

[projects]
[projects."/data"]
trust_level = "trusted"

[projects."/app/server"]
trust_level = "trusted"
`;

export function resolveCodexHome(overrideHome?: string): string {
  const testProviderHomeRoot = getScopedEnvValue(
    'CODEINFO_TEST_PROVIDER_HOME_ROOT',
  );
  const defaultHome =
    getScopedEnvValue('CODEINFO_CODEX_HOME') ??
    getScopedEnvValue('CODEX_HOME') ??
    (typeof testProviderHomeRoot === 'string' &&
    testProviderHomeRoot.trim().length > 0
      ? path.join(
          path.resolve(testProviderHomeRoot),
          `pid-${process.pid}`,
          'codex',
        )
      : undefined) ??
    './codex';
  return path.resolve(overrideHome ?? defaultHome);
}

export function getCodexConfigPathForHome(codexHome: string): string {
  return path.join(codexHome, 'config.toml');
}

export function getCodexChatConfigPathForHome(codexHome: string): string {
  return path.join(codexHome, 'chat', 'config.toml');
}

export function getCodexAuthPathForHome(codexHome: string): string {
  return path.join(codexHome, 'auth.json');
}

export function getCodexHome(): string {
  return resolveCodexHome();
}

export function getCodexConfigPath(): string {
  return getCodexConfigPathForHome(getCodexHome());
}

export function getCodexChatConfigPath(): string {
  return getCodexChatConfigPathForHome(getCodexHome());
}

export function getCodexAuthPath(): string {
  return getCodexAuthPathForHome(getCodexHome());
}

const authStoreKey = 'cli_auth_credentials_store';
const authStoreValue = 'file';
const authStoreLine = `${authStoreKey} = "${authStoreValue}"`;
const authStoreRegex =
  /^([ \t]*(?:"cli_auth_credentials_store"|'cli_auth_credentials_store'|cli_auth_credentials_store)[ \t]*=[ \t]*)("[^"\r\n]*"|'[^'\r\n]*')/mu;

const CODEINFO_OPENAI_ENDPOINT_PROVIDER_NAME = 'codeinfo_openai_endpoint';

const hasExplicitWebSearchSetting = (
  config: Record<string, unknown>,
): boolean => {
  if (
    Object.prototype.hasOwnProperty.call(config, 'web_search') ||
    Object.prototype.hasOwnProperty.call(config, 'web_search_mode') ||
    Object.prototype.hasOwnProperty.call(config, 'web_search_request')
  ) {
    return true;
  }

  const features = config.features;
  return (
    typeof features === 'object' &&
    features !== null &&
    !Array.isArray(features) &&
    Object.prototype.hasOwnProperty.call(features, 'web_search_request')
  );
};

export function buildCodexOpenAiCompatRuntimeConfig(
  endpoint: OpenAiCompatEndpointConfig,
  params?: {
    modelId?: string;
    env?: NodeJS.ProcessEnv;
  },
): CodexOptions['config'] {
  validateOpenAiCompatEndpointConfigForProvider({
    endpoint,
    provider: 'codex',
  });
  const providerName = CODEINFO_OPENAI_ENDPOINT_PROVIDER_NAME;
  return {
    model_provider: providerName,
    model_providers: {
      [providerName]: {
        name: providerName,
        base_url: buildOpenAiCompatProxyBaseUrl({
          endpoint,
          consumer: 'codex',
          env: params?.env,
        }),
        wire_api: 'responses',
      },
    },
  } satisfies CodexOptions['config'];
}

export function applyCodexOpenAiCompatEndpointToRuntimeConfig(
  runtimeConfig: CodexOptions['config'] | undefined,
  endpoint?: OpenAiCompatEndpointConfig | null,
  params?: {
    modelId?: string;
    env?: NodeJS.ProcessEnv;
  },
): CodexOptions['config'] | undefined {
  if (!endpoint) {
    return runtimeConfig;
  }

  const generatedConfig = buildCodexOpenAiCompatRuntimeConfig(
    endpoint,
    params,
  ) as Record<string, unknown>;
  const baseConfig =
    runtimeConfig && typeof runtimeConfig === 'object' ? runtimeConfig : {};
  const baseConfigWithoutCatalog = {
    ...(baseConfig as Record<string, unknown>),
  };
  delete baseConfigWithoutCatalog.model_catalog_json;
  const mergedConfig = {
    ...baseConfigWithoutCatalog,
    ...generatedConfig,
    model_providers: {
      ...((baseConfigWithoutCatalog as Record<string, unknown>)
        .model_providers as Record<string, unknown> | undefined),
      ...(generatedConfig.model_providers as Record<string, unknown>),
    },
  } as CodexOptions['config'];

  const mergedRecord = mergedConfig as Record<string, unknown>;
  const configuredWebSearchMode = resolveConfiguredWebSearchMode(mergedRecord);
  const effectiveWebSearchMode: WebSearchMode | undefined =
    configuredWebSearchMode ??
    (hasExplicitWebSearchSetting(mergedRecord) ? undefined : 'live');

  return applyManagedWebToolsToRuntimeConfigForMode({
    config: mergedRecord,
    provider: 'codex',
    webSearchMode: effectiveWebSearchMode,
    env: params?.env,
    usesOpenAiCompatEndpoint: true,
  }) as CodexOptions['config'];
}

export function applyResolvedServerPortToCodexConfig(
  configText: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const { classicMcpUrl } = resolveCodeinfoMcpEndpointContract(env);
  const port = resolveRequiredCodeinfoPlaceholderValue(
    'CODEINFO_SERVER_PORT',
    env,
  );
  return configText
    .replaceAll('${CODEINFO_SERVER_PORT}', port)
    .replaceAll('http://localhost:5010/mcp', classicMcpUrl)
    .replaceAll('http://server:5010/mcp', `http://server:${port}/mcp`)
    .replaceAll('http://localhost:${CODEINFO_SERVER_PORT}/mcp', classicMcpUrl)
    .replaceAll(
      '${CODEINFO_AGENTS_MCP_PORT}',
      resolveRequiredCodeinfoPlaceholderValue('CODEINFO_AGENTS_MCP_PORT', env),
    );
}

export function buildDefaultCodexConfig(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return applyResolvedServerPortToCodexConfig(defaultCodexConfigTemplate, env);
}

export function ensureCodexConfigSeeded(): string {
  const home = getCodexHome();
  const target = getCodexConfigPath();

  if (!fs.existsSync(home)) {
    fs.mkdirSync(home, { recursive: true });
  }

  if (fs.existsSync(target)) {
    console.info(TASK2_BOOTSTRAP_MARKER, {
      config_path: target,
      outcome: 'existing',
      template_source: 'in_code',
      success: true,
    });
    return target;
  }

  try {
    fs.writeFileSync(target, buildDefaultCodexConfig(), {
      encoding: 'utf8',
      flag: 'wx',
    });
    console.info(TASK2_BOOTSTRAP_MARKER, {
      config_path: target,
      outcome: 'seeded',
      template_source: 'in_code',
      success: true,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      console.info(TASK2_BOOTSTRAP_MARKER, {
        config_path: target,
        outcome: 'existing',
        template_source: 'in_code',
        success: true,
      });
      return target;
    }

    console.warn(TASK2_BOOTSTRAP_MARKER, {
      config_path: target,
      outcome: 'seed_failed',
      template_source: 'in_code',
      success: false,
      error:
        error instanceof Error ? error.message : 'failed to seed codex config',
      error_code: (error as NodeJS.ErrnoException).code,
    });
    throw error;
  }

  // const configText = fs.readFileSync(target, 'utf8');
  // const hasMcpSection = /\[mcp_servers\]/.test(configText);
  // const hasHost = /codeinfo_host\s*=/.test(configText);
  // const hasDocker = /codeinfo_docker\s*=/.test(configText);

  // if (!hasHost || !hasDocker || !hasMcpSection) {
  //   const mcpBlock = [
  //     hasMcpSection ? '' : '[mcp_servers]',
  //     hasHost ? '' : 'codeinfo_host = { url = "http://localhost:5010/mcp" }',
  //     hasDocker ? '' : 'codeinfo_docker = { url = "http://server:5010/mcp" }',
  //   ]
  //     .filter(Boolean)
  //     .join('\n');
  // }

  return target;
}

export async function ensureCodexAuthFileStore(configPath: string): Promise<{
  changed: boolean;
  configPath: string;
}> {
  let contents: string;
  try {
    contents = await fs.promises.readFile(configPath, 'utf8');
  } catch {
    throw new Error('codex config persistence unavailable');
  }

  // A setting appended after a TOML table header belongs to that table.
  // Write the credential-store setting before the first table instead.
  const newline = contents.includes('\r\n') ? '\r\n' : '\n';
  const firstTableIndex = contents.search(/^[ \t]*\[/mu);
  const root =
    firstTableIndex === -1 ? contents : contents.slice(0, firstTableIndex);
  const tables = firstTableIndex === -1 ? '' : contents.slice(firstTableIndex);
  const rootStore = root.match(authStoreRegex);
  let nextRoot = root;
  if (!rootStore) {
    const separator = root && !root.endsWith('\n') ? newline : '';
    nextRoot += `${separator}${authStoreLine}${newline}`;
  } else if (rootStore[2].slice(1, -1) !== authStoreValue) {
    nextRoot = root.replace(authStoreRegex, (_, prefix: string) => {
      return `${prefix}"${authStoreValue}"`;
    });
  }
  const nextContents = nextRoot + tables;
  const changed = nextContents !== contents;

  if (changed) {
    try {
      await fs.promises.writeFile(configPath, nextContents, 'utf8');
    } catch {
      throw new Error('codex config persistence unavailable');
    }
  }

  baseLogger.info(
    { changed, configPath },
    'DEV-0000031:T3:codex_device_auth_config_persisted',
  );

  return { changed, configPath };
}

/** Only the Mac Compose override activates this; the dotenv opt-in alone does not. */
export function resolveCodexSqliteHome(
  codexHome: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (env.CODEINFO_CODEX_SQLITE_VOLUME_ACTIVE !== '1') return undefined;
  const home = path.resolve(codexHome);
  const relative = path.relative('/app/codex', home);
  const parts = relative.split(path.sep);
  if (
    relative !== '' &&
    (parts.length !== 2 ||
      parts[0] !== '.codeinfo-chat-runtimes' ||
      !parts[1] ||
      parts[1] === '.' ||
      parts[1] === '..')
  ) {
    throw new Error(
      'SQLite routing requires a shared or isolated CodeInfo Codex home',
    );
  }
  return path.join('/app/codex-sqlite', relative || 'shared');
}

const codexSqliteDatabaseNames = new Set([
  'logs_2.sqlite',
  'goals_1.sqlite',
  'memories_1.sqlite',
  'memories_v2_1.sqlite',
  'queue_1.sqlite',
  'state_5.sqlite',
  'thread_history_1.sqlite',
]);

/** Ready homes need no Python process on the Node request path. */
export function isCodexSqliteHomeReady(
  home: string,
  sqliteHome: string,
): boolean {
  const marker = path.join(sqliteHome, '.codeinfo-sqlite-ready-v1');
  const markerStat = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (!markerStat) return false;
  if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
    throw new Error('Invalid Codex SQLite readiness marker');
  }
  for (const candidate of [home, sqliteHome]) {
    let existing = candidate;
    while (!fs.lstatSync(existing, { throwIfNoEntry: false })) {
      existing = path.dirname(existing);
    }
    if (fs.realpathSync(existing) !== existing) {
      throw new Error('Codex SQLite routing refuses symlinked homes');
    }
  }
  const manifest: unknown = JSON.parse(fs.readFileSync(marker, 'utf8'));
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('version' in manifest) ||
    manifest.version !== 1 ||
    !('databases' in manifest) ||
    !Array.isArray(manifest.databases)
  ) {
    throw new Error('Invalid Codex SQLite readiness manifest');
  }
  for (const name of manifest.databases) {
    if (typeof name !== 'string' || !codexSqliteDatabaseNames.has(name)) {
      throw new Error('Invalid Codex SQLite seeded database name');
    }
    const stat = fs.lstatSync(path.join(sqliteHome, name), {
      throwIfNoEntry: false,
    });
    if (!stat?.isFile() || stat.isSymbolicLink()) {
      throw new Error(
        'Ready Codex SQLite volume is missing a seeded database; refusing overwrite',
      );
    }
  }
  return true;
}

export function codexSqliteCliArgs(
  options: CodexOptions | undefined,
): string[] {
  const sqliteHome = options?.config?.sqlite_home;
  return typeof sqliteHome === 'string'
    ? ['--config', `sqlite_home=${JSON.stringify(sqliteHome)}`]
    : [];
}

export function buildCodexOptions(params?: {
  codexHome?: string;
  runtimeConfig?: CodexOptions['config'];
  envOverrides?: NodeJS.ProcessEnv;
}): CodexOptions | undefined {
  const home = resolveCodexHome(params?.codexHome);
  const env = { ...process.env, ...(params?.envOverrides ?? {}) };
  const sqliteHome = resolveCodexSqliteHome(home, env);
  if (sqliteHome && !isCodexSqliteHomeReady(home, sqliteHome)) {
    // New isolated homes may appear after startup. Initialization is idempotent
    // and refuses corrupt/unready legacy data instead of creating empty state.
    execFileSync(
      'python3',
      ['/app/scripts/codex-sqlite-home.py', '--home', home],
      {
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 120_000,
      },
    );
  }
  const config = sqliteHome
    ? { ...(params?.runtimeConfig ?? {}), sqlite_home: sqliteHome }
    : params?.runtimeConfig;
  return {
    ...(config ? { config } : {}),
    env: {
      // ensure we give the full environment so MCP servers work
      ...process.env,
      ...(params?.envOverrides ?? {}),
      CODEX_HOME: home,
    },
  } satisfies CodexOptions;
}
