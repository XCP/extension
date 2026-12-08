import { describe, expect, it } from 'vitest';
import { generateRequestId } from '../id';

describe('generateRequestId', () => {
  it('produces prefixed IDs with a timestamp and 16-char CSPRNG hex suffix', () => {
    const id = generateRequestId('sign-psbt');
    expect(id).toMatch(/^sign-psbt-\d+-[0-9a-f]{16}$/);
  });

  it('produces unique IDs across rapid consecutive calls', () => {
    const ids = new Set(Array.from({ length: 200 }, () => generateRequestId('connect')));
    expect(ids.size).toBe(200);
  });
});
