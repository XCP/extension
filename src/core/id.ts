/**
 * ID Generation Utilities
 *
 * Shared utilities for generating unique identifiers throughout the extension.
 */

import { bytesToHex } from '@noble/hashes/utils.js';
import { generateRandomBytes } from '@/core/encryption/buffer';

/**
 * Generate a unique, unguessable request ID with a timestamp and 64 bits of CSPRNG entropy
 * so concurrent requests cannot collide and pending approval/signing IDs are not predictable.
 *
 * @param prefix - A descriptive prefix for the request type (e.g., 'sign-message', 'connect')
 * @returns A unique ID in the format: `{prefix}-{timestamp}-{hex}`
 *
 * @example
 * generateRequestId('sign-message') // 'sign-message-1704067200000-a1b2c3d4e5f60718'
 * generateRequestId('connect')       // 'connect-1704067200000-9f8e7d6c5b4a3210'
 */
export function generateRequestId(prefix: string): string {
  const timestamp = Date.now();
  const random = bytesToHex(generateRandomBytes(8));
  return `${prefix}-${timestamp}-${random}`;
}
