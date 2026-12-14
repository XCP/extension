import {
  isVersionAtLeast,
  MIN_COUNTERPARTY_API_VERSION,
} from '@/core/counterparty/capabilities';

/**
 * Interface for Counterparty API validation result
 */
export type ApiValidationDiagnostic =
  | { code: 'url_required' | 'invalid_url' | 'invalid_response' | 'server_not_ready' | 'mainnet_required' | 'timeout' | 'connection_failed' | 'validation_failed' }
  | { code: 'http_error'; status: number }
  | { code: 'version_required'; minimumVersion: string };

export interface ApiValidationResult {
  isValid: boolean;
  /** Original diagnostic retained for callers; known UI text uses diagnostic at render time. */
  error?: string;
  diagnostic?: ApiValidationDiagnostic;
  apiInfo?: {
    version: string;
    network: string;
    backendHeight: number;
    counterpartyHeight: number;
  };
}

/**
 * Validates a Counterparty API endpoint
 * @param url The base URL of the API endpoint
 * @returns Promise with validation result
 */
export async function validateCounterpartyApi(url: string): Promise<ApiValidationResult> {
  // Basic URL validation
  if (!url) {
    return { isValid: false, error: "API URL is required", diagnostic: { code: 'url_required' } };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { isValid: false, error: "Invalid URL format", diagnostic: { code: 'invalid_url' } };
  }

  // Require HTTPS for remote nodes so asset divisibility and UTXO metadata cannot be MITMed.
  // Local HTTP is permitted only for loopback development nodes, matching the provider policy.
  const isLocalHttp = parsedUrl.protocol === 'http:'
    && (parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === '[::1]');
  if (parsedUrl.protocol !== 'https:' && !isLocalHttp) {
    return {
      isValid: false,
      error: "API URL must use HTTPS (except localhost)",
      diagnostic: { code: 'invalid_url' },
    };
  }

  // Create abort controller for timeout covering both headers and JSON body receipt
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new DOMException('Connection timeout', 'AbortError'));
    }, 5000);
  });

  try {
    // Test the API endpoint
    const response = await Promise.race([
      fetch(`${url}/v2`, {
        method: 'GET',
        // No Content-Type: the GET has no body, and declaring one would add a CORS preflight.
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);

    if (!response.ok) {
      return { isValid: false, error: `API returned error: ${response.status}`, diagnostic: { code: 'http_error', status: response.status } };
    }

    const data = await Promise.race([response.json(), timeoutPromise]);

    // Check for required fields
    if (!data?.result) {
      return { isValid: false, error: "Invalid API response format", diagnostic: { code: 'invalid_response' } };
    }

    if (!data.result.server_ready) {
      return { isValid: false, error: "API server is not ready", diagnostic: { code: 'server_not_ready' } };
    }

    if (data.result.network !== "mainnet") {
      return { isValid: false, error: "API must be connected to mainnet", diagnostic: { code: 'mainnet_required' } };
    }

    const version = String(data.result.version ?? '');
    if (!isVersionAtLeast(version, MIN_COUNTERPARTY_API_VERSION)) {
      return {
        isValid: false,
        error: `API must be Counterparty Core ${MIN_COUNTERPARTY_API_VERSION} or newer`,
        diagnostic: { code: 'version_required', minimumVersion: MIN_COUNTERPARTY_API_VERSION },
      };
    }

    const protocolStatus = data.result.protocol_status;
    if (protocolStatus && typeof protocolStatus === 'object') {
      const status = typeof protocolStatus.status === 'string' ? protocolStatus.status : undefined;
      const requiredVersion = typeof protocolStatus.required_version === 'string'
        && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(protocolStatus.required_version)
        ? protocolStatus.required_version
        : undefined;
      if (status === 'incompatible') {
        if (requiredVersion) {
          return {
            isValid: false,
            error: `API must be Counterparty Core ${requiredVersion} or newer`,
            diagnostic: { code: 'version_required', minimumVersion: requiredVersion },
          };
        }
        return {
          isValid: false,
          error: 'API server requires a protocol upgrade',
          diagnostic: { code: 'server_not_ready' },
        };
      }
      if (status === 'unknown') {
        return {
          isValid: false,
          error: 'API server protocol compatibility is unknown',
          diagnostic: { code: 'server_not_ready' },
        };
      }
      if (status === 'bypassed' || protocolStatus.force_override === true) {
        return {
          isValid: false,
          error: 'API server has protocol upgrade checks disabled',
        };
      }
    }

    // Success
    return {
      isValid: true,
      apiInfo: {
        version: data.result.version,
        network: data.result.network,
        backendHeight: data.result.backend_height,
        counterpartyHeight: data.result.counterparty_height,
      }
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return { isValid: false, error: "Connection timeout - API not reachable", diagnostic: { code: 'timeout' } };
    }
    if (error instanceof TypeError) {
      return { isValid: false, error: "Cannot connect to API - check URL and CORS settings", diagnostic: { code: 'connection_failed' } };
    }
    return { isValid: false, error: "Failed to validate API", diagnostic: { code: 'validation_failed' } };
  } finally {
    clearTimeout(timeoutId);
  }
}
