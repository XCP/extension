import { API_TIMEOUTS, apiClient } from '@/core/api/client';
import { runCounterpartyRequest } from '@/core/counterparty/api';
import {
  clearSharedApiCacheMatching,
  getCachedApiEntry,
  setCachedApiValue,
} from '@/core/counterparty/apiCache';
import { CounterpartyApiError } from '@/core/errors';
import { getActiveSettings } from '@/core/settings';
import { t } from '@/i18n';

export type CounterpartyFeature = 'ammPools' | 'indefiniteOrders' | 'taprootReveals';

export type ProtocolCompatibilityState =
  | 'compatible'
  | 'upgrade_pending'
  | 'incompatible'
  | 'unknown'
  | 'stale'
  | 'bypassed';

export interface ServerProtocolStatus {
  status: ProtocolCompatibilityState;
  required_version?: string | null;
  activation_height?: number | null;
  change_name?: string | null;
  force_override?: boolean;
}

export interface ServerInfo {
  server_ready: boolean;
  network: string;
  version: string;
  backend_height: number;
  counterparty_height: number;
  protocol_status?: ServerProtocolStatus;
}

interface FeatureRequirement {
  minVersion: string;
  activationHeights: Record<string, number>;
  label: string;
  /** The reader's sentence when the API is older than `minVersion`; `label`'s English otherwise. */
  versionMessage?: (minVersion: string, currentVersion: string) => string;
}

const CAPABILITY_CACHE_TTL_MS = 5 * 60_000;
const CAPABILITY_CACHE_PREFIX = 'server-info:';

/**
 * The oldest Counterparty API a custom node may run (`validation/api.ts`, checked when the node is
 * set). Core 11.6.0 fixes mainnet UTXO-cache consensus determinism, introduces `fix_pool_fee_destruction`
 * (mandatory upgrade before mainnet block 981,400), and exposes continuous protocol-compatibility
 * signals on `/v2/` and response headers.
 */
export const MIN_COUNTERPARTY_API_VERSION = '11.6.0';

/**
 * Core 11.5 returns an unsigned reveal the wallet signs with the source key; an older API returns
 * the reveal signed by the server, which 11.5 does not attribute to the source. Every compose that
 * asks for Taproot encoding (inscriptions, and long messages the wallet moves into an envelope)
 * requires it. Enforced by version alone: an 11.5 node applies the rule from its own activation
 * height, and a reveal the source signed is attributed to it on either side of that height.
 */
export const TAPROOT_REVEAL_MIN_VERSION = '11.5.0';

const FEATURE_REQUIREMENTS: Record<CounterpartyFeature, FeatureRequirement> = {
  ammPools: {
    minVersion: '11.1.0',
    activationHeights: {
      mainnet: 952800,
      testnet: 4961300,
      testnet3: 4961300,
      testnet4: 136300,
      signet: 310300,
      regtest: 0,
    },
    label: 'AMM pools',
  },
  indefiniteOrders: {
    minVersion: '11.1.0',
    activationHeights: {
      mainnet: 952800,
      testnet: 4961300,
      testnet3: 4961300,
      testnet4: 136300,
      signet: 310300,
      regtest: 0,
    },
    label: 'Never-expiring orders',
  },
  taprootReveals: {
    minVersion: TAPROOT_REVEAL_MIN_VERSION,
    activationHeights: {
      mainnet: 0,
      testnet: 0,
      testnet3: 0,
      testnet4: 0,
      signet: 0,
      regtest: 0,
    },
    label: 'Taproot encoding and inscriptions',
    versionMessage: (minVersion, currentVersion) =>
      t('capabilities_taproot_requires_api_version', [minVersion, currentVersion]),
  },
};

let cachedServerInfo: { apiBase: string; serverInfo: ServerInfo; timestamp: number } | null = null;
const inFlightServerInfo = new Map<string, Promise<ServerInfo>>();

function getApiBase(): string {
  return getActiveSettings().counterpartyApiBase;
}

function parseVersion(version: string): [number, number, number] {
  const match = version.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isVersionAtLeast(version: string, minimum: string): boolean {
  const current = parseVersion(version);
  const required = parseVersion(minimum);

  for (let i = 0; i < required.length; i += 1) {
    if (current[i]! > required[i]!) return true;
    if (current[i]! < required[i]!) return false;
  }
  return true;
}

/**
 * The node's `/v2/` status: readiness, version, network and ledger height. Paced through
 * `RequestGate`, deduplicated while in flight, and cached per API base for 5 minutes (and across
 * popup opens via the session cache backing).
 */
export async function fetchCounterpartyServerInfo(): Promise<ServerInfo> {
  const apiBase = getApiBase();

  if (
    cachedServerInfo &&
    cachedServerInfo.apiBase === apiBase &&
    Date.now() - cachedServerInfo.timestamp < CAPABILITY_CACHE_TTL_MS
  ) {
    return cachedServerInfo.serverInfo;
  }

  const cacheKey = `${CAPABILITY_CACHE_PREFIX}${apiBase}`;
  const persisted = await getCachedApiEntry<ServerInfo>(cacheKey);
  if (persisted) {
    cachedServerInfo = {
      apiBase,
      serverInfo: persisted.data,
      timestamp: persisted.timestamp,
    };
    return persisted.data;
  }

  const existing = inFlightServerInfo.get(apiBase);
  if (existing) return existing;

  const pending = (async (): Promise<ServerInfo> => {
    const request = () => apiClient.get<{ result?: ServerInfo }>(`${apiBase}/v2/`, {
      retries: 1,
      timeout: API_TIMEOUTS?.QUICK ?? 10_000,
    });
    const response = typeof runCounterpartyRequest === 'function'
      ? await runCounterpartyRequest(request)
      : await request();
    if (!response.data.result) {
      throw new CounterpartyApiError('Invalid API response: missing result', '/v2/');
    }

    cachedServerInfo = {
      apiBase,
      serverInfo: response.data.result,
      timestamp: Date.now(),
    };
    setCachedApiValue(cacheKey, response.data.result, CAPABILITY_CACHE_TTL_MS);

    return response.data.result;
  })();

  inFlightServerInfo.set(apiBase, pending);
  try {
    return await pending;
  } finally {
    if (inFlightServerInfo.get(apiBase) === pending) {
      inFlightServerInfo.delete(apiBase);
    }
  }
}

export async function getCounterpartyFeatureStatus(feature: CounterpartyFeature): Promise<{
  supported: boolean;
  serverInfo: ServerInfo;
  reason?: string;
}> {
  const requirement = FEATURE_REQUIREMENTS[feature];
  const serverInfo = await fetchCounterpartyServerInfo();

  if (!serverInfo.server_ready) {
    return {
      supported: false,
      serverInfo,
      reason: 'API server is not ready',
    };
  }

  if (serverInfo.protocol_status?.status === 'incompatible') {
    const required = serverInfo.protocol_status.required_version;
    return {
      supported: false,
      serverInfo,
      reason: typeof required === 'string' && required.length > 0
        ? `Counterparty API requires upgrade to ${required}`
        : 'Counterparty API requires a protocol upgrade',
    };
  }

  if (!isVersionAtLeast(serverInfo.version, requirement.minVersion)) {
    return {
      supported: false,
      serverInfo,
      reason: requirement.versionMessage?.(requirement.minVersion, String(serverInfo.version))
        ?? `${requirement.label} require Counterparty API ${requirement.minVersion} or newer; current API is ${serverInfo.version}`,
    };
  }

  const activationHeight =
    requirement.activationHeights[serverInfo.network] ??
    requirement.activationHeights.mainnet!;

  if (serverInfo.counterparty_height < activationHeight) {
    return {
      supported: false,
      serverInfo,
      reason: `${requirement.label} activate at block ${activationHeight}; current Counterparty height is ${serverInfo.counterparty_height}`,
    };
  }

  return { supported: true, serverInfo };
}

export async function requireCounterpartyFeature(feature: CounterpartyFeature): Promise<void> {
  const status = await getCounterpartyFeatureStatus(feature);
  if (!status.supported) {
    throw new CounterpartyApiError(
      status.reason ?? 'Counterparty feature is not supported by this API',
      '/v2/'
    );
  }
}

export function clearCounterpartyCapabilityCache(): void {
  cachedServerInfo = null;
  inFlightServerInfo.clear();
  clearSharedApiCacheMatching(CAPABILITY_CACHE_PREFIX);
}
