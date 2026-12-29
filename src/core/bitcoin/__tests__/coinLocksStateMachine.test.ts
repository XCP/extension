import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  COIN_LOCK_EXPIRY_GRACE_SECONDS,
  COIN_LOCK_ORPHAN_SECONDS,
  liveCoinLocks,
  sanitizeCoinLocks,
  withCoinLockUpdate,
  withOfferCoinLocks,
} from '@/core/bitcoin/coinLocks';
import {
  cancellationCoinReview,
  withCancelledOfferCoinLocks,
} from '@/core/bitcoin/offerCancellation';
import type { CoinLock } from '@/types/coinLocks';

const ADDRESS = 'bc1qlockmodel0000000000000000000000000001';
const OUTPOINTS = [
  `${'11'.repeat(32)}:0`,
  `${'22'.repeat(32)}:1`,
  `${'33'.repeat(32)}:0`,
] as const;
const ORIGINS = ['https://alpha.market', 'https://beta.market'] as const;

interface RealSystem {
  locks: CoinLock[];
  now: number;
}

interface RefCoin {
  manual: boolean;
  /** Sites currently holding an uncancelled offer lock on this coin. */
  activeOfferOrigins: Set<string>;
  /** Whether a durable signed spend (collection_offer or offer_slot with refs) exists. */
  hasDurableSig: boolean;
}

interface RefModel {
  coins: Map<string, RefCoin>;
}

const getRef = (model: RefModel, outpoint: string): RefCoin => {
  let coin = model.coins.get(outpoint);
  if (!coin) {
    coin = { manual: false, activeOfferOrigins: new Set(), hasDurableSig: false };
    model.coins.set(outpoint, coin);
  }
  return coin;
};

/** Assert core security invariants hold on the real state after every transition. */
function assertStateInvariants(real: RealSystem, model: RefModel): void {
  // 1. Storage sanitization must always be an identity transform on live state.
  expect(sanitizeCoinLocks(real.locks)).toEqual(real.locks);

  // 2. Uniqueness: at most one lock record per outpoint for this address.
  const outpoints = real.locks.map((l) => l.outpoint);
  expect(new Set(outpoints).size).toBe(outpoints.length);

  const live = liveCoinLocks(real.locks, ADDRESS, real.now);
  for (const outpoint of OUTPOINTS) {
    const ref = getRef(model, outpoint);
    const lock = live.find((l) => l.outpoint === outpoint);

    // 3. Manual lock supremacy: a manually locked coin must ALWAYS remain present and locked.
    if (ref.manual) {
      expect(lock).toBeDefined();
      expect(lock!.manual).toBe(true);
      expect(lock!.unlocked).toBe(false);
    }

    // 4. Shared origin integrity: a lock's own origin never appears in its sharedOrigins.
    if (lock?.sharedOrigins) {
      expect(lock.sharedOrigins).not.toContain(lock.origin);
      expect(new Set(lock.sharedOrigins).size).toBe(lock.sharedOrigins.length);
    }
  }
}

class ManualLockCmd implements fc.Command<RefModel, RealSystem> {
  constructor(readonly outpoint: string) {}
  check = () => true;
  run(model: RefModel, real: RealSystem) {
    const next = withCoinLockUpdate(
      real.locks,
      ADDRESS,
      { lock: [{ outpoint: this.outpoint, valueSats: 25_000 }] },
      real.now,
    );
    if (next !== null) real.locks = next;
    getRef(model, this.outpoint).manual = true;
    assertStateInvariants(real, model);
  }
  toString = () => `ManualLock(${this.outpoint.slice(0, 6)})`;
}

class ManualUnlockCmd implements fc.Command<RefModel, RealSystem> {
  constructor(readonly outpoint: string) {}
  check = () => true;
  run(model: RefModel, real: RealSystem) {
    const next = withCoinLockUpdate(real.locks, ADDRESS, { unlock: [this.outpoint] }, real.now);
    if (next !== null) real.locks = next;
    const ref = getRef(model, this.outpoint);
    ref.manual = false;
    ref.activeOfferOrigins.clear();
    assertStateInvariants(real, model);
  }
  toString = () => `ManualUnlock(${this.outpoint.slice(0, 6)})`;
}

class ManualRelockCmd implements fc.Command<RefModel, RealSystem> {
  constructor(readonly outpoint: string) {}
  check = () => true;
  run(model: RefModel, real: RealSystem) {
    const next = withCoinLockUpdate(real.locks, ADDRESS, { relock: [this.outpoint] }, real.now);
    if (next !== null) real.locks = next;
    assertStateInvariants(real, model);
  }
  toString = () => `ManualRelock(${this.outpoint.slice(0, 6)})`;
}

class OfferCommitCmd implements fc.Command<RefModel, RealSystem> {
  constructor(
    readonly origin: string,
    readonly outpoint: string,
    readonly kind: 'offer_slot' | 'collection_offer',
    readonly withRef: boolean,
  ) {}
  check = () => true;
  run(model: RefModel, real: RealSystem) {
    const refs = this.withRef ? [`offer-${real.now}`] : [];
    const next = withOfferCoinLocks(
      real.locks,
      ADDRESS,
      [{
        outpoint: this.outpoint,
        kind: this.kind,
        refs,
        valueSats: 25_000,
        origin: this.origin,
        expiresAt: real.now + 3600,
      }],
      real.now,
    );
    if (next !== null) real.locks = next;

    const ref = getRef(model, this.outpoint);
    ref.activeOfferOrigins.add(this.origin);
    if (this.kind === 'collection_offer' || refs.length > 0) ref.hasDurableSig = true;

    // A fresh offer commitment MUST always result in a locked coin.
    const lock = liveCoinLocks(real.locks, ADDRESS, real.now).find((l) => l.outpoint === this.outpoint);
    expect(lock).toBeDefined();
    expect(lock!.unlocked).toBe(false);
    assertStateInvariants(real, model);
  }
  toString = () => `OfferCommit(${this.origin}, ${this.outpoint.slice(0, 6)}, ${this.kind}, ref=${this.withRef})`;
}

class SiteCancelCmd implements fc.Command<RefModel, RealSystem> {
  constructor(
    readonly origin: string,
    readonly outpoint: string,
    readonly stillCommitted: boolean,
  ) {}
  check = () => true;
  run(model: RefModel, real: RealSystem) {
    const [txid, voutStr] = this.outpoint.split(':');
    const intent = {
      standard: 'counterparty-marketplace' as const,
      action: 'cancel_offers' as const,
      offerIds: ['cancel-1'],
      coins: [{ outpoint: { txid: txid!, vout: Number(voutStr) }, stillCommitted: this.stillCommitted }],
    };

    const beforeLive = liveCoinLocks(real.locks, ADDRESS, real.now);
    const beforeLock = beforeLive.find((l) => l.outpoint === this.outpoint);
    const review = cancellationCoinReview(beforeLive, this.origin, intent);

    const next = withCancelledOfferCoinLocks(real.locks, ADDRESS, this.origin, intent);
    if (next !== null) real.locks = next;

    const afterLock = liveCoinLocks(real.locks, ADDRESS, real.now).find((l) => l.outpoint === this.outpoint);
    const ref = getRef(model, this.outpoint);

    // Review/execution agreement: review says 'unlocks' iff the lock actually unlocked.
    const actuallyUnlocked = Boolean(beforeLock && !beforeLock.unlocked && afterLock?.unlocked);
    expect(review[0]!.effect === 'unlocks').toBe(actuallyUnlocked);

    // Cross-origin protection: if another origin also held this coin, this site CANNOT unlock it.
    const otherOrigins = [...ref.activeOfferOrigins].filter((o) => o !== this.origin);
    if (otherOrigins.length > 0 && beforeLock && !beforeLock.unlocked) {
      expect(afterLock?.unlocked).toBe(false);
    }

    // Manual protection: a site cancellation can NEVER release a manual lock.
    if (ref.manual) {
      expect(afterLock?.unlocked).toBe(false);
    }

    if (!this.stillCommitted && !ref.manual) {
      ref.activeOfferOrigins.delete(this.origin);
    }
    assertStateInvariants(real, model);
  }
  toString = () => `SiteCancel(${this.origin}, ${this.outpoint.slice(0, 6)}, still=${this.stillCommitted})`;
}

class ObserveSpentCmd implements fc.Command<RefModel, RealSystem> {
  constructor(readonly outpoint: string) {}
  check = () => true;
  run(model: RefModel, real: RealSystem) {
    const next = withCoinLockUpdate(
      real.locks,
      ADDRESS,
      { observed: { spent: [this.outpoint] } },
      real.now,
    );
    if (next !== null) real.locks = next;
    const ref = getRef(model, this.outpoint);
    ref.manual = false;
    ref.activeOfferOrigins.clear();
    ref.hasDurableSig = false;
    expect(real.locks.find((l) => l.outpoint === this.outpoint)).toBeUndefined();
    assertStateInvariants(real, model);
  }
  toString = () => `ObserveSpent(${this.outpoint.slice(0, 6)})`;
}

class ObserveOrphanCmd implements fc.Command<RefModel, RealSystem> {
  constructor(readonly outpoint: string) {}
  check = () => true;
  run(model: RefModel, real: RealSystem) {
    const markAbsent = withCoinLockUpdate(real.locks, ADDRESS, { observed: { absent: [this.outpoint] } }, real.now);
    if (markAbsent !== null) real.locks = markAbsent;
    real.now += COIN_LOCK_ORPHAN_SECONDS + 1;
    const markUnknown = withCoinLockUpdate(real.locks, ADDRESS, { observed: { unknown: [this.outpoint] } }, real.now);
    if (markUnknown !== null) real.locks = markUnknown;

    const ref = getRef(model, this.outpoint);
    ref.activeOfferOrigins.clear();
    ref.hasDurableSig = false;
    // Manual lock survives even orphan cleanup; non-manual offer locks are dropped.
    const after = liveCoinLocks(real.locks, ADDRESS, real.now).find((l) => l.outpoint === this.outpoint);
    if (ref.manual) {
      expect(after?.kind).toBe('manual');
      expect(after?.unlocked).toBe(false);
    } else {
      expect(after).toBeUndefined();
    }
    assertStateInvariants(real, model);
  }
  toString = () => `ObserveOrphan(${this.outpoint.slice(0, 6)})`;
}

class AdvanceClockCmd implements fc.Command<RefModel, RealSystem> {
  constructor(readonly deltaSeconds: number) {}
  check = () => true;
  run(model: RefModel, real: RealSystem) {
    const beforeDurableLocked = liveCoinLocks(real.locks, ADDRESS, real.now)
      .filter((l) => !l.unlocked && (l.kind === 'collection_offer' || (l.kind === 'offer_slot' && l.refs.length > 0)))
      .map((l) => l.outpoint);

    real.now += this.deltaSeconds;
    const afterLive = liveCoinLocks(real.locks, ADDRESS, real.now);

    // Durable signed authorizations NEVER expire from clock advancement alone.
    for (const outpoint of beforeDurableLocked) {
      const lock = afterLive.find((l) => l.outpoint === outpoint);
      expect(lock).toBeDefined();
      expect(lock!.unlocked).toBe(false);
    }
    assertStateInvariants(real, model);
  }
  toString = () => `AdvanceClock(+${this.deltaSeconds}s)`;
}

describe('coinLocks stateful security model', () => {
  it('preserves manual locks, cross-origin isolation, durable signatures, and review agreement across random interleavings', async () => {
    const outpointArb = fc.constantFrom(...OUTPOINTS);
    const originArb = fc.constantFrom(...ORIGINS);
    const commandsArb = fc.commands(
      [
        outpointArb.map((o) => new ManualLockCmd(o)),
        outpointArb.map((o) => new ManualUnlockCmd(o)),
        outpointArb.map((o) => new ManualRelockCmd(o)),
        fc.tuple(originArb, outpointArb, fc.constantFrom<'offer_slot' | 'collection_offer'>('offer_slot', 'collection_offer'), fc.boolean())
          .map(([origin, outpoint, kind, withRef]) => new OfferCommitCmd(origin, outpoint, kind, withRef)),
        fc.tuple(originArb, outpointArb, fc.boolean())
          .map(([origin, outpoint, still]) => new SiteCancelCmd(origin, outpoint, still)),
        outpointArb.map((o) => new ObserveSpentCmd(o)),
        outpointArb.map((o) => new ObserveOrphanCmd(o)),
        fc.constantFrom(600, 3600 + COIN_LOCK_EXPIRY_GRACE_SECONDS + 10, 365 * 24 * 3600)
          .map((delta) => new AdvanceClockCmd(delta)),
      ],
      { maxCommands: 25 },
    );

    await fc.assert(
      fc.property(commandsArb, (cmds) => {
        const setup = () => ({
          model: { coins: new Map<string, RefCoin>() },
          real: { locks: [] as CoinLock[], now: 1_700_000_000 },
        });
        fc.modelRun(setup, cmds);
      }),
      { numRuns: 100 },
    );
  });
});
