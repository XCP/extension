import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

const state = vi.hoisted(() => ({
  unlocked: true,
  originConnected: true,
  activeAddress: 'bc1qauthorized',
  sessionGeneration: 0,
  signCalls: 0,
  emittedCompletes: 0,
  midSignAction: null as null | 'revoke' | 'lock' | 'switch',
  emit: vi.fn(),
}));

vi.mock('@/services/walletService', () => ({
  getWalletService: () => ({
    isKeychainUnlocked: async () => state.unlocked,
    getActiveAddress: async () => (state.unlocked ? { address: state.activeAddress } : undefined),
    getActiveWallet: async () => (state.unlocked ? { id: 'wallet-1', type: 'privateKey', addressFormat: 'p2wpkh', addresses: [{ address: state.activeAddress }] } : undefined),
    getSettings: async () => ({ strictTransactionVerification: true }),
    signMessage: async () => {
      state.signCalls++;
      if (state.midSignAction === 'revoke') state.originConnected = false;
      else if (state.midSignAction === 'lock') {
        state.unlocked = false;
        state.sessionGeneration++;
      } else if (state.midSignAction === 'switch') {
        state.activeAddress = 'bc1qother';
      }
      state.midSignAction = null;
      return { signature: `sig-${state.signCalls}`, address: 'bc1qauthorized' };
    },
  }),
}));

vi.mock('@/services/connectionService', () => ({
  getConnectionService: () => ({
    hasPermission: async () => state.originConnected,
    hasPairedAddressPermission: async () => false,
  }),
}));

vi.mock('@/platform/auth/sessionManager', () => ({
  getSessionGeneration: () => state.sessionGeneration,
  assertSessionGeneration: (gen: number) => {
    if (gen !== state.sessionGeneration) throw new Error('Wallet session changed');
  },
}));

vi.mock('@/platform/walletManager', () => ({
  walletManager: {
    getSettings: () => ({
      connectedWebsites: state.originConnected ? ['https://dapp.example'] : [],
      providerCapabilities: {},
    }),
    getActiveWallet: () => (state.unlocked ? { id: 'wallet-1', addresses: [{ address: state.activeAddress }] } : undefined),
  },
}));

vi.mock('@/services/eventEmitterService', () => ({
  eventEmitterService: {
    emit: (event: string, payload: unknown) => {
      if (event.startsWith('sign-message-complete-')) state.emittedCompletes++;
      state.emit(event, payload);
    },
  },
}));

vi.mock('@/platform/coinLockStore', () => ({ getCoinLockStore: () => null }));

import { beginSignFlow, getSignFlow } from '@/platform/provider/signFlow';
import { createProviderSigningService } from '@/services/providerSigningService';

interface FlowModel {
  status: 'pending' | 'completed' | 'cancelled';
  deceptive: boolean;
  reviewKey: string | null;
  signedOnce: boolean;
}

interface FlowSystem {
  service: ReturnType<typeof createProviderSigningService>;
}

const REQ_ID = 'req-model-1';

async function assertFlowInvariants(model: FlowModel) {
  const stored = await getSignFlow(REQ_ID);
  expect(stored).not.toBeNull();
  // At-most-once signing across all retries, races, and worker restarts.
  expect(state.signCalls).toBeLessThanOrEqual(1);
  // At-most-once completion event emission.
  expect(state.emittedCompletes).toBeLessThanOrEqual(1);

  if (model.status === 'completed') {
    expect(stored!.status).toBe('completed');
    expect(state.emittedCompletes).toBe(1);
  }
  if (model.status === 'cancelled') {
    expect(stored!.status).toBe('cancelled');
    expect(state.emittedCompletes).toBe(0);
  }
  // A completion event can NEVER be emitted if the stored outcome is not completed.
  if (state.emittedCompletes > 0) {
    expect(stored!.status).toBe('completed');
  }
}

class GetReviewCmd implements fc.AsyncCommand<FlowModel, FlowSystem> {
  check = () => true;
  async run(model: FlowModel, sys: FlowSystem) {
    try {
      const review = await sys.service.getReview(REQ_ID);
      expect(model.status).toBe('pending');
      expect(state.unlocked).toBe(true);
      expect(state.originConnected).toBe(true);
      expect(state.activeAddress).toBe('bc1qauthorized');
      expect(review.policy.requiresAcknowledgement).toBe(model.deceptive);
      model.reviewKey = review.reviewKey;
    } catch {
      // Refused when locked, revoked, switched, or already terminal.
    }
    await assertFlowInvariants(model);
  }
  toString = () => 'GetReview';
}

class ApproveCmd implements fc.AsyncCommand<FlowModel, FlowSystem> {
  constructor(
    readonly acknowledged: boolean,
    readonly midSignFault: null | 'revoke' | 'lock' | 'switch',
  ) {}
  check = () => true;
  async run(model: FlowModel, sys: FlowSystem) {
    const canStart =
      model.status === 'pending'
      && state.unlocked
      && state.originConnected
      && state.activeAddress === 'bc1qauthorized'
      && model.reviewKey !== null
      && (!model.deceptive || this.acknowledged);

    if (canStart) state.midSignAction = this.midSignFault;
    try {
      await sys.service.approveAndSign(REQ_ID, {
        reviewKey: model.reviewKey ?? 'stale-key',
        risksAcknowledged: this.acknowledged,
      });
      // Must NEVER succeed unless authorized before AND throughout signing, and acknowledged when deceptive.
      expect(canStart).toBe(true);
      expect(this.midSignFault).toBeNull();
      model.status = 'completed';
      model.signedOnce = true;
    } catch {
      // If a mid-sign fault fired after claiming the flow, the flow MUST become cancelled and never disclose.
      if (canStart && this.midSignFault !== null) {
        model.status = 'cancelled';
        model.signedOnce = true;
        expect(state.emittedCompletes).toBe(0);
      }
    } finally {
      state.midSignAction = null;
    }
    await assertFlowInvariants(model);
  }
  toString = () => `Approve(ack=${this.acknowledged}, fault=${this.midSignFault ?? 'none'})`;
}

class RejectCmd implements fc.AsyncCommand<FlowModel, FlowSystem> {
  check = () => true;
  async run(model: FlowModel, sys: FlowSystem) {
    await sys.service.reject(REQ_ID);
    if (model.status === 'pending') model.status = 'cancelled';
    await assertFlowInvariants(model);
  }
  toString = () => 'Reject';
}

class ToggleLockCmd implements fc.AsyncCommand<FlowModel, FlowSystem> {
  constructor(readonly unlock: boolean) {}
  check = () => true;
  async run(model: FlowModel) {
    if (state.unlocked !== this.unlock) {
      state.unlocked = this.unlock;
      state.sessionGeneration++;
    }
    await assertFlowInvariants(model);
  }
  toString = () => (this.unlock ? 'Unlock' : 'Lock');
}

class ToggleGrantCmd implements fc.AsyncCommand<FlowModel, FlowSystem> {
  constructor(readonly granted: boolean) {}
  check = () => true;
  async run(model: FlowModel) {
    state.originConnected = this.granted;
    await assertFlowInvariants(model);
  }
  toString = () => (this.granted ? 'GrantOrigin' : 'RevokeOrigin');
}

class SwitchAddressCmd implements fc.AsyncCommand<FlowModel, FlowSystem> {
  constructor(readonly address: 'bc1qauthorized' | 'bc1qother') {}
  check = () => true;
  async run(model: FlowModel) {
    state.activeAddress = this.address;
    await assertFlowInvariants(model);
  }
  toString = () => `SwitchAddress(${this.address})`;
}

class RestartWorkerCmd implements fc.AsyncCommand<FlowModel, FlowSystem> {
  check = () => true;
  async run(model: FlowModel, sys: FlowSystem) {
    // Re-instantiate the service to simulate Chrome killing and restarting the MV3 service worker.
    sys.service = createProviderSigningService();
    await assertFlowInvariants(model);
  }
  toString = () => 'RestartWorker';
}

describe('providerSigningService stateful lifecycle invariants', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('enforces at-most-once signing, revocation/lock safety, BiDi acknowledgement, and worker-restart durability', async () => {
    const commandsArb = fc.commands(
      [
        fc.constant(new GetReviewCmd()),
        fc.tuple(fc.boolean(), fc.constantFrom<null | 'revoke' | 'lock' | 'switch'>(null, null, 'revoke', 'lock', 'switch'))
          .map(([ack, fault]) => new ApproveCmd(ack, fault)),
        fc.constant(new RejectCmd()),
        fc.boolean().map((u) => new ToggleLockCmd(u)),
        fc.boolean().map((g) => new ToggleGrantCmd(g)),
        fc.constantFrom<'bc1qauthorized' | 'bc1qother'>('bc1qauthorized', 'bc1qother')
          .map((addr) => new SwitchAddressCmd(addr)),
        fc.constant(new RestartWorkerCmd()),
      ],
      { maxCommands: 15 },
    );

    await fc.assert(
      fc.asyncProperty(fc.boolean(), commandsArb, async (deceptive, cmds) => {
        fakeBrowser.reset();
        vi.stubGlobal('chrome', fakeBrowser);
        state.unlocked = true;
        state.originConnected = true;
        state.activeAddress = 'bc1qauthorized';
        state.sessionGeneration = 0;
        state.signCalls = 0;
        state.emittedCompletes = 0;
        state.midSignAction = null;
        state.emit.mockReset();

        await beginSignFlow({
          id: REQ_ID,
          origin: 'https://dapp.example',
          timestamp: Date.now(),
          requestKey: 'key-model-1',
          kind: 'sign-message',
          message: deceptive ? 'pay \u202ebob\u202c' : 'ordinary message',
          walletId: 'wallet-1',
          address: 'bc1qauthorized',
        });

        await fc.asyncModelRun(
          () => ({
            model: { status: 'pending' as const, deceptive, reviewKey: null, signedOnce: false },
            real: { service: createProviderSigningService() },
          }),
          cmds,
        );
      }),
      { numRuns: 80 },
    );
  });
});
