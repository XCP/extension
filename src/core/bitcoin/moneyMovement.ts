import { normalizeAddressForComparison } from '@/core/bitcoin/address';
import { isCounterpartyDataScript } from '@/core/counterparty/transactionSafety';

export interface MovementDestination {
  /** Destination address, or null if the decode couldn't resolve it. */
  address: string | null;
  /** Value in sats. */
  value: number;
  /** True when the script is a Counterparty multisig data output (payload, recoverable). */
  isData?: boolean;
}

export interface MoneyMovement {
  /** Sats spent from your addresses. */
  spent: number;
  /** Sats returned to your addresses that the signature commits to — change you are promised. */
  backToYou: number;
  /**
   * Sats sent back to your addresses that the signature does *not* commit to. Whoever completes the
   * transaction can redirect these and the signature still verifies, so this is money you may not
   * keep. Non-zero only under a sighash that leaves outputs free (SINGLE|ANYONECANPAY).
   */
  atRisk: number;
  /** Outputs to addresses that aren't yours (zero-value OP_RETURN excluded). */
  external: MovementDestination[];
  /** Network fee in sats. */
  fee: number;
  /** Net change to your balance in sats: positive = you receive, negative = you send. */
  net: number;
  /**
   * True if an input/output value or an input address couldn't be resolved, so
   * `net`/`spent` are not fully reliable and the UI should say so rather than
   * present a confident number.
   */
  incomplete: boolean;
}

interface MovementInput {
  address?: string;
  value?: number;
  /** Display-order txid; the first input's is the key multisig data is obfuscated with. */
  txid?: string;
}
interface MovementOutput {
  address?: string;
  value: number;
  type?: string;
  /** Raw scriptPubKey hex, when the parser kept it. */
  script?: string;
}

/**
 * Compute the net effect of a transaction on the signer's wallet, structurally
 * (no heuristics): what leaves your addresses, what returns as change, and what
 * goes to others. Works for any transaction shape — plain sends, atomic swaps,
 * multi-party — because it is computed relative to your addresses, not the tx's
 * form. This is the anti-blind-signing summary: it answers "what leaves my
 * wallet, and to whom?".
 */
export function computeMoneyMovement(params: {
  inputs: MovementInput[];
  outputs: MovementOutput[];
  /** Your address(es) — active plus any paired signer. */
  myAddresses: string[];
  /** Network fee in sats. */
  fee: number;
  /**
   * Output indices the signature commits to (see `committedOutputIndices`), or `null` when every
   * output is committed. An uncommitted output back to you is reported as at-risk rather than
   * counted as change. Required, since `null` is the permissive value and must be chosen
   * deliberately.
   */
  committedOutputs: Set<number> | null;
}): MoneyMovement {
  const mine = new Set(params.myAddresses.map(normalizeAddressForComparison));
  const isMine = (address?: string) =>
    address != null && mine.has(normalizeAddressForComparison(address));

  let spent = 0;
  let backToYou = 0;
  let incomplete = false;

  for (const input of params.inputs) {
    // An input with no address can't be classified; one with no value can't be summed.
    if (input.address === undefined || input.value === undefined) {
      incomplete = true;
      continue;
    }
    if (isMine(input.address)) spent += input.value;
  }

  const external: MovementDestination[] = [];
  let atRisk = 0;
  params.outputs.forEach((output, index) => {
    // Data, not money movement — unless it carries value, which an OP_RETURN burns. That is listed
    // as leaving to no address, so the destroyed amount is shown rather than silently missing.
    if (output.type === 'op_return' && output.value === 0) return;
    const committed = !params.committedOutputs || params.committedOutputs.has(index);
    if (isMine(output.address)) {
      // Only a committed output is change you are promised; an uncommitted one can be repointed by
      // whoever completes the transaction.
      if (committed) backToYou += output.value;
      else atRisk += output.value;
    } else {
      // Counterparty multisig data outputs are the message payload, not a payment to an unknown
      // party, so they are classified rather than left as an unresolved destination.
      const isData = output.address === undefined
        && isCounterpartyDataScript(output.script, output.value, params.inputs[0]?.txid);
      // An output with no resolvable address can't be classified as yours or theirs, so the totals
      // below are a lower bound on what comes back to you.
      // A burning OP_RETURN is fully known: its value is destroyed, not unaccounted for.
      if (output.address === undefined && !isData && output.type !== 'op_return') incomplete = true;
      // Already leaving either way, so not also counted as at-risk.
      external.push({
        address: output.address ?? null,
        value: output.value,
        ...(isData ? { isData: true } : {}),
      });
    }
  });

  return {
    spent,
    backToYou,
    external,
    fee: params.fee,
    net: backToYou - spent,
    atRisk,
    incomplete,
  };
}
