/**
 * Allowlisted provider RPC method identifiers for privacy-safe analytics.
 *
 * Unknown or caller-supplied method strings always collapse to `'unknown'` so
 * arbitrary strings from web pages can never enter Fathom event names or paths.
 */
export const PROVIDER_TRACKED_METHODS = [
  'xcp_requestAccounts',
  'xcp_accounts',
  'xcp_getAddresses',
  'xcp_chainId',
  'xcp_getNetwork',
  'xcp_disconnect',
  'xcp_signMessage',
  'xcp_signTransaction',
  'xcp_signPsbt',
  'xcp_signBitcoinPsbt',
  'xcp_signPsbts',
  'xcp_getBalances',
  'xcp_getAssets',
  'xcp_getHistory',
  'xcp_broadcastTransaction',
] as const;

export type TrackedProviderMethod = (typeof PROVIDER_TRACKED_METHODS)[number];

const KNOWN_PROVIDER_METHODS: ReadonlySet<string> = new Set(PROVIDER_TRACKED_METHODS);

/** Passive background probe methods excluded from `provider_request_*` volume events. */
const PASSIVE_POLL_PROVIDER_METHODS: ReadonlySet<string> = new Set([
  'xcp_accounts',
]);

/** Return the allowlisted RPC method name, or `'unknown'` for anything unrecognized. */
export function sanitizeProviderMethod(method: string): TrackedProviderMethod | 'unknown' {
  return KNOWN_PROVIDER_METHODS.has(method) ? (method as TrackedProviderMethod) : 'unknown';
}

/** Whether an admitted provider RPC call should emit a `provider_request_<method>` event. */
export function shouldTrackProviderRequest(method: string): boolean {
  return !PASSIVE_POLL_PROVIDER_METHODS.has(method);
}

/** Return the virtual Fathom pathname `/provider/<method>` for a provider RPC call. */
export function providerMethodPath(method: string): string {
  return `/provider/${sanitizeProviderMethod(method)}`;
}

/** Return the Fathom event name for a provider RPC request (`provider_request_<method>`). */
export function providerRequestEvent(method: string): string {
  return `provider_request_${sanitizeProviderMethod(method)}`;
}
