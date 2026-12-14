/**
 * Deny-by-default output accounting.
 *
 * The point of these tests is the *default*: an output nobody asked for is rejected, without anyone
 * having enumerated the field or message type that produced it.
 */

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { p2wpkh, Transaction } from '@scure/btc-signer';
import { describe, expect, it } from 'vitest';
import { encodeAddress } from '@/core/bitcoin/address';
import { AddressFormat } from '@/core/bitcoin/addressFormat';
import {
  checkOutputPolicy,
  pinnedDestinations,
  pinnedQuantity,
  requestedOutputs,
  withPinnedDestinations,
} from '../outputPolicy';
import { arc4 } from '../unpack/binary';
import { COUNTERPARTY_PREFIX_HEX } from '../unpack/messageTypes';
import { decodeMultisigChunk } from '../unpack/multisig';

const OWNER_KEY = hexToBytes('11'.repeat(32));
const OWNER_PUBKEY = secp256k1.getPublicKey(OWNER_KEY, true);
const OWNER = encodeAddress(OWNER_PUBKEY, AddressFormat.P2WPKH);

const RECIPIENT = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const STRANGER = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';

/** Display-order txid of the single input every hand-built transaction below spends. */
const FIRST_INPUT_TXID = '33'.repeat(32);
/** A short message chunk: it fits in the first data key, as a final chunk often does. */
const MESSAGE_CHUNK = hexToBytes('0200000000000000010000000005f5e100');
/** An OP_RETURN data output; its contents do not matter to the accounting. */
const OP_RETURN_SCRIPT = '6a04deadbeef';

/**
 * The fake public key core makes from 31 data bytes (`make_valid_pubkey`): a sign byte, the data,
 * and a nonce byte chosen so the result lies on the curve.
 */
function fakePubkey(data: Uint8Array): Uint8Array {
  for (let nonce = 0; nonce < 256; nonce += 1) {
    const candidate = new Uint8Array([0x02, ...data, nonce]);
    try {
      secp256k1.Point.fromHex(bytesToHex(candidate));
      return candidate;
    } catch {
      // Not on the curve; try the next nonce.
    }
  }
  throw new Error('no nonce puts these bytes on the curve');
}

/** One bare-multisig data output exactly as core's composer writes it (`data_to_pubkey_pairs`). */
function coreMultisigScript(chunk: Uint8Array, recoveryPubkey: Uint8Array): string {
  const content = new Uint8Array([...hexToBytes(COUNTERPARTY_PREFIX_HEX), ...chunk]);
  const plain = new Uint8Array(62);
  plain[0] = content.length;
  plain.set(content, 1);
  const obfuscated = arc4(hexToBytes(FIRST_INPUT_TXID), plain);
  return bytesToHex(new Uint8Array([
    0x51,
    0x21, ...fakePubkey(obfuscated.slice(0, 31)),
    0x21, ...fakePubkey(obfuscated.slice(31, 62)),
    0x21, ...recoveryPubkey,
    0x53,
    0xae,
  ]));
}

/** Build a raw transaction with the given outputs, plus an optional OP_RETURN data output. */
function rawTxWith(
  outputs: Array<{ address: string; value: bigint }>,
  options: { opReturn?: boolean } = {}
): string {
  const tx = new Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  tx.addInput({
    txid: hexToBytes('33'.repeat(32)),
    index: 0,
    witnessUtxo: { script: p2wpkh(OWNER_PUBKEY).script, amount: 200_000n },
  });
  if (options.opReturn) {
    tx.addOutput({ script: new Uint8Array([0x6a, 0x04, 0xde, 0xad, 0xbe, 0xef]), amount: 0n });
  }
  for (const output of outputs) tx.addOutputAddress(output.address, output.value);
  return bytesToHex(tx.unsignedTx);
}

describe('checkOutputPolicy', () => {
  it('accepts a message-carrying transaction whose only value output is change', () => {
    // The shape of most Counterparty composes: the recipient lives inside the payload, so the only
    // outputs are the data output and change.
    const result = checkOutputPolicy({
      rawTransaction: rawTxWith([{ address: OWNER, value: 190_000n }], { opReturn: true }),
      ownAddresses: [OWNER],
      intendedDestinations: [],
    });

    expect(result.ok).toBe(true);
  });

  it('rejects an output to a stranger that the request never asked for', () => {
    // This is the whole point: nobody enumerated a field for this output, and it is still caught.
    const result = checkOutputPolicy({
      rawTransaction: rawTxWith(
        [{ address: STRANGER, value: 50_000n }, { address: OWNER, value: 140_000n }],
        { opReturn: true }
      ),
      ownAddresses: [OWNER],
      intendedDestinations: [],
    });

    expect(result.ok).toBe(false);
    expect(result.unexplained).toHaveLength(1);
    expect(result.unexplained[0]!.address).toBe(STRANGER);
    expect(result.error).toMatch(/does not account for/i);
    expect(result.diagnostic).toEqual({ code: 'output_unexplained', data: { outputs: [{ index: 1, address: STRANGER, value: 50_000 }] } });
  });

  it('accepts an output to an address the user asked to pay', () => {
    const result = checkOutputPolicy({
      rawTransaction: rawTxWith([
        { address: RECIPIENT, value: 50_000n },
        { address: OWNER, value: 140_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [{ address: RECIPIENT }],
    });

    expect(result.ok).toBe(true);
  });

  it('rejects a pinned destination paid the wrong amount', () => {
    const result = checkOutputPolicy({
      rawTransaction: rawTxWith([
        { address: RECIPIENT, value: 10_000n },
        { address: OWNER, value: 180_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [{ address: RECIPIENT, value: 50_000 }],
    });

    expect(result.ok).toBe(false);
    expect(result.unexplained[0]!.address).toBe(RECIPIENT);
  });

  it('consumes each intended destination once, so a duplicated payout is caught', () => {
    // Paying the requested recipient twice is not "two matches" — the second output is unexplained.
    const result = checkOutputPolicy({
      rawTransaction: rawTxWith([
        { address: RECIPIENT, value: 50_000n },
        { address: RECIPIENT, value: 50_000n },
        { address: OWNER, value: 90_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [{ address: RECIPIENT }],
    });

    expect(result.ok).toBe(false);
    expect(result.unexplained).toHaveLength(1);
  });

  /**
   * Assemble a raw transaction by hand. @scure refuses to *build* bare-multisig outputs (it parses
   * them fine), and Counterparty's multisig data encoding is exactly that shape.
   */
  function rawTxWithScripts(outputs: Array<{ scriptHex: string; value: bigint }>): string {
    const littleEndian = (value: bigint, byteCount: number) => {
      let hex = '';
      for (let i = 0; i < byteCount; i += 1) {
        hex += Number((value >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, '0');
      }
      return hex;
    };
    const parts = [
      '02000000', '01', '33'.repeat(32), '00000000', '00', 'ffffffff',
      outputs.length.toString(16).padStart(2, '0'),
    ];
    for (const output of outputs) {
      parts.push(
        littleEndian(output.value, 8),
        (output.scriptHex.length / 2).toString(16).padStart(2, '0'),
        output.scriptHex
      );
    }
    parts.push('00000000');
    return parts.join('');
  }

  it('treats a bare-multisig data output as data, not as a payment', () => {
    // Counterparty's multisig encoding carries the message in 1-of-3 outputs; those are data.
    const result = checkOutputPolicy({
      rawTransaction: rawTxWithScripts([
        { scriptHex: coreMultisigScript(MESSAGE_CHUNK, OWNER_PUBKEY), value: 1000n },
        { scriptHex: bytesToHex(p2wpkh(OWNER_PUBKEY).script), value: 190_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [],
    });

    expect(result.ok).toBe(true);
  });

  describe('recovery key in data outputs', () => {
    const strangerPubkey = secp256k1.getPublicKey(hexToBytes('55'.repeat(32)), true);

    const policyInput = (recovery: Uint8Array, expected?: string) => ({
      rawTransaction: rawTxWithScripts([
        { scriptHex: coreMultisigScript(MESSAGE_CHUNK, recovery), value: 1000n },
        { scriptHex: bytesToHex(p2wpkh(OWNER_PUBKEY).script), value: 190_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [],
      expectedRecoveryPubkey: expected,
    });

    it('accepts data outputs embedding the key the request sent', () => {
      const result = checkOutputPolicy(policyInput(OWNER_PUBKEY, bytesToHex(OWNER_PUBKEY)));
      expect(result.ok).toBe(true);
    });

    it('is not case-sensitive about the expected key', () => {
      const result = checkOutputPolicy(
        policyInput(OWNER_PUBKEY, bytesToHex(OWNER_PUBKEY).toUpperCase())
      );
      expect(result.ok).toBe(true);
    });

    // The compose request named the recovery key and core honors that parameter verbatim, so a
    // different key in the response is a substitution: the dust would be spendable by whoever
    // holds it. This is the check the request-side multisig_pubkey parameter exists to enable.
    it('rejects data outputs embedding a key the request did not send', () => {
      const result = checkOutputPolicy(policyInput(strangerPubkey, bytesToHex(OWNER_PUBKEY)));

      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/recovery key/);
      expect(result.diagnostic).toEqual({ code: 'output_recovery_key_mismatch' });
    });

    // No expectation, no check: an absent key means the wallet sent none, and core then chose one
    // from the address's own history. Manufacturing a failure there would block every compose
    // from a wallet that cannot supply keys (test-only wallets), which all worked before.
    it('checks nothing when the request sent no key', () => {
      const result = checkOutputPolicy(policyInput(strangerPubkey, undefined));
      expect(result.ok).toBe(true);
    });
  });

  /**
   * Data outputs are exempt from destination accounting, so the exemption has to be exactly as wide
   * as what core writes: an OP_RETURN at 0 sats, and a 1-of-3 multisig at core's dust whose two data
   * keys decrypt to the message and zero padding. Anything wider is a payment the accounting skips.
   */
  describe('data outputs that carry value', () => {
    const attackerPubkey = secp256k1.getPublicKey(hexToBytes('66'.repeat(32)), true);
    const change = { scriptHex: bytesToHex(p2wpkh(OWNER_PUBKEY).script), value: 100_000n };
    const policy = (outputs: Array<{ scriptHex: string; value: bigint }>) => checkOutputPolicy({
      rawTransaction: rawTxWithScripts(outputs),
      ownAddresses: [OWNER],
      intendedDestinations: [],
      expectedRecoveryPubkey: bytesToHex(OWNER_PUBKEY),
    });

    it('rejects an OP_RETURN that burns value', () => {
      const result = policy([{ scriptHex: OP_RETURN_SCRIPT, value: 50_000n }, change]);

      expect(result.ok).toBe(false);
      expect(result.unexplained).toEqual([{ index: 0, address: null, value: 50_000 }]);
    });

    it('does not read an amount too large to compare as zero', () => {
      const result = policy([{ scriptHex: OP_RETURN_SCRIPT, value: 2n ** 60n }, change]);

      expect(result.ok).toBe(false);
      expect(result.unexplained).toEqual([{ index: 0, address: null, value: Number.MAX_SAFE_INTEGER }]);
    });

    it('accepts the zero-value OP_RETURN core writes', () => {
      expect(policy([{ scriptHex: OP_RETURN_SCRIPT, value: 0n }, change]).ok).toBe(true);
    });

    it('rejects a core-shaped data output carrying more than core\'s dust', () => {
      const result = policy([
        { scriptHex: coreMultisigScript(MESSAGE_CHUNK, OWNER_PUBKEY), value: 1_000_000n },
        change,
      ]);

      expect(result.ok).toBe(false);
      expect(result.unexplained).toEqual([{ index: 0, address: null, value: 1_000_000 }]);
    });

    it('rejects a multisig whose first data key is a real key', () => {
      const script = new Uint8Array([
        0x51, 0x21, ...attackerPubkey, 0x21, ...attackerPubkey, 0x21, ...OWNER_PUBKEY, 0x53, 0xae,
      ]);
      const result = policy([{ scriptHex: bytesToHex(script), value: 1000n }, change]);

      expect(result.ok).toBe(false);
      expect(result.unexplained[0]!.index).toBe(0);
    });

    // A short final chunk fits wholly in the first data key, so its message still decodes when the
    // second key is replaced: only the zero padding core writes pins that key.
    it('rejects a short chunk whose second data key is a real key', () => {
      const honest = hexToBytes(coreMultisigScript(MESSAGE_CHUNK, OWNER_PUBKEY));
      const tampered = new Uint8Array(honest);
      tampered.set(attackerPubkey, 36);
      const scriptHex = bytesToHex(tampered);

      expect(decodeMultisigChunk(scriptHex, FIRST_INPUT_TXID)).toBe(bytesToHex(MESSAGE_CHUNK));
      const result = policy([{ scriptHex, value: 1000n }, change]);

      expect(result.ok).toBe(false);
      expect(result.unexplained[0]!.index).toBe(0);
    });
  });

  it('rejects an output whose script cannot be attributed to any address', () => {
    // An unattributable script might pay anyone, so it cannot be explained — unknown is not safe.
    const tx = new Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
    tx.addInput({
      txid: hexToBytes('33'.repeat(32)),
      index: 0,
      witnessUtxo: { script: p2wpkh(OWNER_PUBKEY).script, amount: 200_000n },
    });
    tx.addOutput({ script: new Uint8Array([0x52, 0x53, 0xae]), amount: 100_000n });
    tx.addOutputAddress(OWNER, 90_000n);

    const result = checkOutputPolicy({
      rawTransaction: bytesToHex(tx.unsignedTx),
      ownAddresses: [OWNER],
      intendedDestinations: [],
    });

    expect(result.ok).toBe(false);
    expect(result.unexplained[0]!.address).toBeNull();
  });

  it('accepts change to any of the signer\'s own addresses', () => {
    // Paired legacy/SegWit addresses are both the signer's.
    const legacyOwn = encodeAddress(OWNER_PUBKEY, AddressFormat.P2PKH);
    const result = checkOutputPolicy({
      rawTransaction: rawTxWith([{ address: legacyOwn, value: 190_000n }], { opReturn: true }),
      ownAddresses: [OWNER, legacyOwn],
      intendedDestinations: [],
    });

    expect(result.ok).toBe(true);
  });

  it('does not block an unparseable transaction (signing will fail on its own)', () => {
    const result = checkOutputPolicy({
      rawTransaction: 'not-a-transaction',
      ownAddresses: [OWNER],
      intendedDestinations: [],
    });

    expect(result.ok).toBe(true);
  });
});

/** Build a transaction with outputs in an exact order; `'data'` places the OP_RETURN. */
function orderedTx(items: Array<'data' | { address: string; value: bigint }>): string {
  const tx = new Transaction({ allowUnknownOutputs: true, allowLegacyWitnessUtxo: true });
  tx.addInput({
    txid: hexToBytes('33'.repeat(32)),
    index: 0,
    witnessUtxo: { script: p2wpkh(OWNER_PUBKEY).script, amount: 1_000_000n },
  });
  for (const item of items) {
    if (item === 'data') tx.addOutput({ script: new Uint8Array([0x6a, 0x04, 0xde, 0xad, 0xbe, 0xef]), amount: 0n });
    else tx.addOutputAddress(item.address, item.value);
  }
  return bytesToHex(tx.unsignedTx);
}

describe('checkOutputPolicy, where the destination is read from output order', () => {
  // Some messages name no destination: the node takes every non-data output ahead of the first
  // data output and joins them — `"-".join(destinations)` in parser/gettxinfo.py — and an issuance
  // then assigns `issuer = tx["destination"]`. Position is therefore part of the meaning, and
  // nothing else checks it: the message carries no destination so byte equality passes, and each
  // output is individually explainable so accounting passes.

  it('accepts the ordering every honest compose produces', () => {
    // core assembles outputs as destinations, then data, then change (api/composer.py).
    const result = checkOutputPolicy({
      rawTransaction: orderedTx([
        { address: RECIPIENT, value: 546n },
        'data',
        { address: OWNER, value: 400_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [{ address: RECIPIENT }],
      positionalDestination: RECIPIENT,
    });

    expect(result.ok).toBe(true);
  });

  it('rejects change placed ahead of the data output', () => {
    // Two outputs in front make the recipient the pseudo-address "owner-recipient", which nobody
    // holds a key to: an ownership transfer composed this way destroys the asset.
    const result = checkOutputPolicy({
      rawTransaction: orderedTx([
        { address: OWNER, value: 400_000n },
        { address: RECIPIENT, value: 546n },
        'data',
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [{ address: RECIPIENT }],
      positionalDestination: RECIPIENT,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('join them into a single recipient');
    expect(result.diagnostic).toEqual({ code: 'output_recipient_position', data: {
      expected: RECIPIENT,
      preceding: [{ address: OWNER, value: 400_000 }, { address: RECIPIENT, value: 546 }],
    } });
  });

  it('rejects a recipient that is not paid ahead of the data output at all', () => {
    // Read as no destination: the transfer silently does not happen while the wallet shows one.
    const result = checkOutputPolicy({
      rawTransaction: orderedTx([
        'data',
        { address: RECIPIENT, value: 546n },
        { address: OWNER, value: 400_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [{ address: RECIPIENT }],
      positionalDestination: RECIPIENT,
    });

    expect(result.ok).toBe(false);
    expect(result.diagnostic).toEqual({ code: 'output_recipient_missing', data: { expected: RECIPIENT } });
  });

  it('rejects a different address standing in the recipient\'s position', () => {
    const result = checkOutputPolicy({
      rawTransaction: orderedTx([
        { address: OWNER, value: 546n },
        'data',
        { address: RECIPIENT, value: 400_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [{ address: RECIPIENT }],
      positionalDestination: RECIPIENT,
    });

    expect(result.ok).toBe(false);
    // Preserve legacy diagnostics for existing callers while supplying the actual one-output
    // evidence, so translated UI must not repeat the historical "more than one" assumption.
    expect(result.error).toContain('more than one output');
    expect(result.diagnostic).toEqual({ code: 'output_recipient_position', data: {
      expected: RECIPIENT, preceding: [{ address: OWNER, value: 546 }],
    } });
  });

  it('does not apply to a transaction with no data output', () => {
    // A taproot-encoded issuance commits its message to a P2TR output rather than an OP_RETURN, and
    // `composeIssuance` accepts `inscription` and `transfer_destination` together. With no data
    // output there is no boundary to be positioned against, and treating every output as preceding
    // would reject a legitimate compose.
    const result = checkOutputPolicy({
      rawTransaction: orderedTx([
        { address: RECIPIENT, value: 546n },
        { address: OWNER, value: 400_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: [{ address: RECIPIENT }],
      positionalDestination: RECIPIENT,
    });

    expect(result.ok).toBe(true);
  });

  it('leaves transactions with no positional destination alone', () => {
    // An enhanced send carries its recipient in the payload, so output order says nothing about it
    // and change ahead of the data output is merely unusual, not a substitution.
    const result = checkOutputPolicy({
      rawTransaction: orderedTx([{ address: OWNER, value: 400_000n }, 'data']),
      ownAddresses: [OWNER],
      intendedDestinations: [],
    });

    expect(result.ok).toBe(true);
  });
});

describe('pinnedDestinations', () => {
  // Naming an address is not the same as agreeing to an amount.

  it('pins the dispenser output to the requested quantity', () => {
    // A dispense pays the dispenser in BTC and gets back whatever that buys; the message itself is
    // a bare marker byte, so byte equality says nothing about the amount.
    expect(pinnedDestinations('dispense', { dispenser: RECIPIENT, quantity: '50000' }))
      .toEqual([{ address: RECIPIENT, value: 50_000 }]);
  });

  it('pins a BTC send, which carries no message to check at all', () => {
    expect(pinnedDestinations('send', { asset: 'BTC', destination: RECIPIENT, quantity: '50000' }))
      .toEqual([{ address: RECIPIENT, value: 50_000 }]);
  });

  it('pins nothing for a type whose recipient is not in the payload and not stated', () => {
    expect(pinnedDestinations('order', { give_quantity: '50000' })).toEqual([]);
    expect(pinnedDestinations('issuance', { asset: 'XCP', quantity: '1' })).toEqual([]);
  });

  it('leaves the amount unpinned rather than pinning an unreadable one', () => {
    // Pinning NaN would reject every honest transaction of that type.
    expect(pinnedDestinations('dispense', { dispenser: RECIPIENT, quantity: 'not a number' }))
      .toEqual([]);
    expect(pinnedQuantity(2 ** 60)).toBe(undefined);
    expect(pinnedQuantity(0)).toBe(undefined);
  });

  it('rejects a dispense paying the dispenser more than was asked for', () => {
    const result = checkOutputPolicy({
      rawTransaction: rawTxWith([
        { address: RECIPIENT, value: 500_000n },
        { address: OWNER, value: 400_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: pinnedDestinations('dispense', {
        dispenser: RECIPIENT,
        quantity: '50000',
      }),
    });

    expect(result.ok).toBe(false);
  });

  it('accepts the dispense the request actually asked for', () => {
    const result = checkOutputPolicy({
      rawTransaction: rawTxWith([
        { address: RECIPIENT, value: 50_000n },
        { address: OWNER, value: 900_000n },
      ]),
      ownAddresses: [OWNER],
      intendedDestinations: pinnedDestinations('dispense', {
        dispenser: RECIPIENT,
        quantity: '50000',
      }),
    });

    expect(result.ok).toBe(true);
  });
});

describe('pinnedDestinations, where the recipient travels in the payload', () => {
  // core returns no destination outputs for these types — mpma.compose returns `(source, [], data)`
  // — so the only BTC that belongs there is what the user attached through more_outputs.

  it('pins an enhanced send destination to zero when no BTC was attached', () => {
    expect(pinnedDestinations('send', { asset: 'XCP', destination: RECIPIENT, quantity: '50000' }))
      .toEqual([{ address: RECIPIENT, value: 0 }]);
  });

  it('pins it to exactly the BTC the request attached', () => {
    expect(pinnedDestinations('send', {
      asset: 'XCP',
      destination: RECIPIENT,
      quantity: '50000',
      more_outputs: `7000:${RECIPIENT}`,
    })).toEqual([{ address: RECIPIENT, value: 7000 }]);
  });

  it('pins a sweep destination the same way', () => {
    expect(pinnedDestinations('sweep', { destination: RECIPIENT }))
      .toEqual([{ address: RECIPIENT, value: 0 }]);
    expect(pinnedDestinations('sweep', {
      destination: RECIPIENT,
      more_outputs: `7000:${RECIPIENT}`,
    })).toEqual([{ address: RECIPIENT, value: 7000 }]);
  });

  it('pins every MPMA recipient to zero', () => {
    // The form cannot attach BTC to a multi-destination send, and core pays these in the payload.
    expect(pinnedDestinations('send', {
      asset: 'XCP',
      destinations: `${RECIPIENT},${STRANGER}`,
    })).toEqual([
      { address: RECIPIENT, value: 0 },
      { address: STRANGER, value: 0 },
    ]);
  });

  it('does not pin an address the signer also owns', () => {
    // Change to yourself is indistinguishable from a payment to yourself, so a pin would reject a
    // send to your own address.
    expect(pinnedDestinations('send', { asset: 'XCP', destination: OWNER }, [OWNER])).toEqual([]);
  });

  it('rejects BTC routed to the recipient of an asset send', () => {
    const pins = pinnedDestinations('send', {
      asset: 'XCP',
      destination: RECIPIENT,
      quantity: '50000',
    }, [OWNER]);

    const result = checkOutputPolicy({
      rawTransaction: rawTxWith([
        { address: RECIPIENT, value: 40_000n },
        { address: OWNER, value: 150_000n },
      ], { opReturn: true }),
      ownAddresses: [OWNER],
      intendedDestinations: withPinnedDestinations([{ address: RECIPIENT }], pins),
    });

    expect(result.ok).toBe(false);
  });

  it('accepts the BTC the request actually attached', () => {
    const params = {
      asset: 'XCP',
      destination: RECIPIENT,
      quantity: '50000',
      more_outputs: `40000:${RECIPIENT}`,
    };

    const result = checkOutputPolicy({
      rawTransaction: rawTxWith([
        { address: RECIPIENT, value: 40_000n },
        { address: OWNER, value: 150_000n },
      ], { opReturn: true }),
      ownAddresses: [OWNER],
      // Both entries the caller derives for this address — the destination field and the one parsed
      // out of more_outputs — are replaced by the pin.
      intendedDestinations: withPinnedDestinations(
        [{ address: RECIPIENT }, { address: RECIPIENT }],
        pinnedDestinations('send', params, [OWNER])
      ),
    });

    expect(result.ok).toBe(true);
  });

  it('leaves no unpinned duplicate for a second output to slip through', () => {
    // The hole this closes: `more_outputs` names its recipient twice, so without replacement one
    // entry stays unpinned and explains any amount.
    const merged = withPinnedDestinations(
      [{ address: RECIPIENT }, { address: RECIPIENT }],
      pinnedDestinations('send', {
        asset: 'XCP',
        destination: RECIPIENT,
        more_outputs: `40000:${RECIPIENT}`,
      }, [OWNER])
    );

    expect(merged).toEqual([{ address: RECIPIENT, value: 40_000 }]);
  });
});

describe('requestedOutputs', () => {
  const SEGWIT = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
  const TAPROOT = 'bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297';
  const LEGACY = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';

  it('pins a new owner to the dust core pays it, by address type', () => {
    expect(requestedOutputs('issuance', { transfer_destination: LEGACY })).toEqual([{ address: LEGACY, value: 546 }]);
    expect(requestedOutputs('issuance', { transfer_destination: SEGWIT })).toEqual([{ address: SEGWIT, value: 330 }]);
    expect(requestedOutputs('issuance', { transfer_destination: TAPROOT })).toEqual([{ address: TAPROOT, value: 330 }]);
  });

  it.each([
    ['a memo', 'send', { asset: 'XCP', destination: SEGWIT, memo: LEGACY }],
    ['a description', 'issuance', { asset: 'A', description: `see ${LEGACY}` }],
    ['a dispenser\'s open address', 'dispenser', { open_address: LEGACY }],
    ['a dispenser\'s oracle address', 'dispenser', { oracle_address: LEGACY }],
    ['a detach destination', 'detach', { destination: LEGACY }],
    ['a broadcast\'s text', 'broadcast', { text: LEGACY }],
  ])('does not take an address in %s as an output', (_label, composeType, params) => {
    expect(requestedOutputs(composeType, params).map(output => output.address)).not.toContain(LEGACY);
  });

  it('takes each more_outputs entry at the amount it states', () => {
    expect(requestedOutputs('send', { destination: SEGWIT, more_outputs: `600:${SEGWIT},700:${LEGACY}` }))
      .toEqual([{ address: SEGWIT }, { address: SEGWIT, value: 600 }, { address: LEGACY, value: 700 }]);
  });

  it('takes the payee of a dispense, every recipient of a send, and a move\'s destination', () => {
    expect(requestedOutputs('dispense', { dispenser: LEGACY })).toEqual([{ address: LEGACY }]);
    expect(requestedOutputs('mpma', { destinations: `${LEGACY}, ${SEGWIT}` }))
      .toEqual([{ address: LEGACY }, { address: SEGWIT }]);
    expect(requestedOutputs('move', { destination: SEGWIT })).toEqual([{ address: SEGWIT }]);
  });

  it('refuses an ownership transfer that pays the new owner more than dust', () => {
    const result = checkOutputPolicy({
      rawTransaction: orderedTx([{ address: RECIPIENT, value: 50_000n }, 'data', { address: OWNER, value: 900_000n }]),
      ownAddresses: [OWNER],
      intendedDestinations: requestedOutputs('issuance', { transfer_destination: RECIPIENT }),
      positionalDestination: RECIPIENT,
    });
    expect(result.ok).toBe(false);
    expect(result.unexplained).toEqual([{ index: 0, address: RECIPIENT, value: 50_000 }]);
  });

  it('accepts an ownership transfer paying the new owner core\'s dust', () => {
    const result = checkOutputPolicy({
      rawTransaction: orderedTx([{ address: RECIPIENT, value: 330n }, 'data', { address: OWNER, value: 900_000n }]),
      ownAddresses: [OWNER],
      intendedDestinations: requestedOutputs('issuance', { transfer_destination: RECIPIENT }),
      positionalDestination: RECIPIENT,
    });
    expect(result.ok).toBe(true);
  });
});

