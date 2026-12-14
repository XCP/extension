import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beginApprovalFlow,
  findPendingApproval,
  recordApprovalOutcome,
} from '@/platform/provider/approvalFlow';

describe('approvalFlow', () => {
  let store: Record<string, unknown>;
  let setCalls: Array<Record<string, unknown>>;

  beforeEach(() => {
    store = {};
    setCalls = [];
    global.chrome = {
      storage: {
        session: {
          get: vi.fn(async (key: string) => (key in store ? { [key]: store[key] } : {})),
          set: vi.fn(async (items: Record<string, unknown>) => {
            setCalls.push(structuredClone(items));
            Object.assign(store, items);
          }),
        },
      },
    } as unknown as typeof chrome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('updates approval outcome atomically without an intermediate empty-store write', async () => {
    await beginApprovalFlow({
      id: 'approval-1',
      origin: 'https://dapp.example',
      method: 'xcp_requestAccounts',
      type: 'connection',
      params: [],
      timestamp: Date.now(),
    });
    setCalls.length = 0;

    await recordApprovalOutcome('approval-1', 'completed', { approved: true });

    expect(setCalls).toHaveLength(1);
    const written = setCalls[0]?.pending_approval_flow as Array<{ id: string; status: string }>;
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ id: 'approval-1', status: 'completed' });
  });

  it('preserves the pending approval entry if the outcome write fails', async () => {
    await beginApprovalFlow({
      id: 'approval-2',
      origin: 'https://dapp.example',
      method: 'xcp_requestAccounts',
      type: 'connection',
      params: [],
      timestamp: Date.now(),
    });

    const mockSet = vi.fn(async (items: Record<string, unknown>) => {
      attempts += 1;
      // Fail the write that persists the completed record (1st write when atomic, 2nd when remove+store).
      const rows = items.pending_approval_flow as Array<{ status?: string }> | undefined;
      if (rows?.some((r) => r.status === 'completed')) {
        throw new Error('storage write failed');
      }
      Object.assign(store, items);
    });
    let attempts = 0;
    (global.chrome.storage.session as unknown as { set: typeof mockSet }).set = mockSet;

    await expect(
      recordApprovalOutcome('approval-2', 'completed', { approved: true }),
    ).rejects.toThrow();

    expect(attempts).toBe(1);
    const pending = await findPendingApproval();
    expect(pending?.id).toBe('approval-2');
    expect(pending?.status).toBe('pending');
  });
});
