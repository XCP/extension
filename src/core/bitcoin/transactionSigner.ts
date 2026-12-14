import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { OutScript, p2tr, p2wpkh, SigHash, Transaction } from '@scure/btc-signer';
import { checkScript } from '@scure/btc-signer/payment.js';
import { AddressFormat } from '@/core/bitcoin/addressFormat';
import { DEFAULT_SEQUENCE } from '@/core/bitcoin/constants';
import { parseConsensusTransaction, parseTransactionForSigning } from '@/core/bitcoin/rawTransaction';
import { assertTransactionMatchesReviewed } from '@/core/bitcoin/transactionIntegrity';
import { noTrustedPrevout, type TrustedPrevoutResolver } from '@/core/bitcoin/trustedPrevout';
import { hybridSignTransaction } from '@/core/bitcoin/uncompressedSigner';
import { fetchPreviousRawTransaction, fetchUTXOs, getUtxoByTxid } from '@/core/bitcoin/utxo';
import { isBareMultisigDataOutput } from '@/core/counterparty/unpack/multisig';
import { SigningError, UtxoError, ValidationError } from '@/core/errors';
import type { huntTxid } from '@/core/zeld/hunt';
import { huntZeldWhileSigning } from '@/core/zeld/signHunt';
import type { Address, Wallet } from '@/types/wallet';

/**
 * The output validation btc-signer performs when disableScriptCheck is off, applied per output,
 * except for Counterparty's multisig encoding.
 *
 * btc-signer rejects every bare multisig output ("non-wrapped ms"), and allowUnknownOutputs does
 * not cover it because bare multisig is a known script type. Counterparty's `multisig` encoding
 * carries message data in exactly that shape, so the library option is off on the rebuilt
 * transaction and the rule is re-applied here to every output that is not a recognized
 * Counterparty data output. The recognizer is the one the review policy already trusts.
 */
function assertOutputScriptShape(index: number, script: Uint8Array | undefined): void {
  if (!script || isBareMultisigDataOutput(bytesToHex(script))) return;
  try {
    checkScript(script);
  } catch (err) {
    throw new ValidationError(
      'INVALID_TRANSACTION',
      `Output ${index} is not a script this wallet signs: ${err instanceof Error ? err.message : 'unknown error'}`,
    );
  }
}

/**
 * The input validation btc-signer performs when disableScriptCheck is off, applied per input.
 *
 * Inputs are always this wallet's own standard outputs, so the library's rules apply to them
 * unchanged: a nested SegWit redeemScript must hash to the prevout, and Taproot key material must
 * belong to a P2TR prevout that commits to it.
 */
function assertInputScriptShape(
  index: number,
  input: { redeemScript?: Uint8Array; witnessScript?: Uint8Array; tapInternalKey?: Uint8Array },
  prevoutScript: Uint8Array | undefined,
): void {
  if (!prevoutScript) return;
  try {
    checkScript(prevoutScript, input.redeemScript, input.witnessScript);
    const isTaprootPrevout = OutScript.decode(prevoutScript).type === 'tr';
    if (input.tapInternalKey) {
      if (!isTaprootPrevout) throw new Error('Taproot metadata without P2TR previous output');
      const expected = p2tr(input.tapInternalKey).script;
      if (bytesToHex(expected) !== bytesToHex(prevoutScript)) {
        throw new Error('P2TR previous output does not commit to tapInternalKey');
      }
    }
  } catch (err) {
    throw new ValidationError(
      'INVALID_TRANSACTION',
      `Input ${index} does not match its previous output: ${err instanceof Error ? err.message : 'unknown error'}`,
    );
  }
}

/**
 * Transaction input data for signing.
 * Supports both legacy (nonWitnessUtxo) and SegWit (witnessUtxo) inputs.
 */
interface TransactionInputData {
  txid: Uint8Array;
  index: number;
  sequence: number;
  sighashType: number;
  /** Full previous transaction for legacy P2PKH inputs */
  nonWitnessUtxo?: Uint8Array;
  /** Previous output for SegWit inputs (both script and amount required) */
  witnessUtxo?: {
    script: Uint8Array;
    amount: bigint;
  };
  /** Redeem script for P2SH-P2WPKH (nested SegWit) */
  redeemScript?: Uint8Array;
  /** X-only internal public key for Taproot key-path spends */
  tapInternalKey?: Uint8Array;
}

/**
 * A fetched parent is the transaction the input spends only if it hashes to the input's txid. A
 * source answering with other bytes would otherwise set the amount and script the signature
 * commits to. For a legacy input the signing library checks this too (`nonWitnessUtxo: wrong
 * txid`); checking here keeps the rule independent of that, and covers the SegWit fallback, where
 * nothing else does.
 */
function assertParentIs(parent: { id: string }, txidHex: string): void {
  if (parent.id !== txidHex.toLowerCase()) {
    throw new ValidationError('INVALID_TRANSACTION', `Previous transaction data does not match input txid ${txidHex}`);
  }
}

/**
 * Sign a Bitcoin transaction.
 *
 * For SegWit transactions, can optionally use API-provided input data (inputValues + lockScripts)
 * to avoid fetching previous transactions from the network. This is more efficient and reduces
 * dependency on mempool.space availability.
 *
 * For Legacy P2PKH transactions, always fetches previous transactions (needed for nonWitnessUtxo).
 *
 * @param rawTransaction - Raw transaction hex to sign
 * @param wallet - Wallet containing address format info
 * @param targetAddress - Address to sign with
 * @param privateKeyHex - Private key in hex format
 * @param compressed - Whether to use compressed public key (default: true)
 * @param inputValues - Optional array of input values in satoshis (from Counterparty API inputs_values)
 * @param lockScripts - Optional array of input lock scripts in hex (from Counterparty API lock_scripts)
 * @returns Signed transaction hex
 */
export async function signTransaction(
  rawTransaction: string,
  wallet: Wallet,
  targetAddress: Address,
  privateKeyHex: string,
  compressed: boolean = true,
  inputValues?: number[],
  lockScripts?: string[],
  resolveTrustedPrevout: TrustedPrevoutResolver = noTrustedPrevout,
  assertStillAuthorized: () => void = () => {},
  zeldHuntSeconds: number = 0,
  zeldHunt?: typeof huntTxid,
): Promise<string> {
  if (!wallet) {
    throw new ValidationError('INVALID_TRANSACTION', 'Wallet not provided');
  }
  if (!targetAddress) {
    throw new ValidationError('INVALID_ADDRESS', 'Target address not provided');
  }

  const privateKeyBytes = hexToBytes(privateKeyHex);

  try {
    const pubkeyBytes = secp256k1.getPublicKey(privateKeyBytes, compressed);

    // Determine if this is a legacy (non-SegWit) wallet
    const isLegacy = wallet.addressFormat === AddressFormat.P2PKH ||
                     wallet.addressFormat === AddressFormat.Counterwallet ||
                     wallet.addressFormat === AddressFormat.FreewalletBIP39;

    // Can use API-provided data for SegWit when available (avoids N network fetches)
    const hasApiData = inputValues && lockScripts &&
                       inputValues.length > 0 && lockScripts.length > 0;

    const parsedTx = parseTransactionForSigning(rawTransaction);

    // A provider transaction can spend change from a transaction this extension broadcast only
    // milliseconds earlier. Resolve those inputs from the trusted cross-context journal first;
    // public indexers are merely the fallback for inputs we did not create ourselves.
    const shouldResolvePrevouts = isLegacy || !hasApiData;
    const trustedPrevouts = shouldResolvePrevouts
      ? await Promise.all(Array.from({ length: parsedTx.inputsLength }, async (_, index) => {
          const input = parsedTx.getInput(index);
          if (!input?.txid || input.index === undefined) return null;
          return resolveTrustedPrevout(
            bytesToHex(input.txid),
            input.index,
            targetAddress.address
          );
        }))
      : [];
    const needsUtxoFetch = shouldResolvePrevouts
      && trustedPrevouts.some((prevout) => prevout === null);
    const utxos = needsUtxoFetch ? await fetchUTXOs(targetAddress.address) : [];
    // Carry the version and lock time across. Rebuilding without them silently rewrote the
    // transaction the user reviewed: @scure defaults to version 2 and lockTime 0, so a transaction
    // presented as "not valid until block N" was signed as immediately spendable, and the txid shown
    // on the approval screen was not the txid of the bytes being signed.
    const tx = new Transaction({
      version: parsedTx.version,
      lockTime: parsedTx.lockTime,
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      allowLegacyWitnessUtxo: true,
      // The library check is all-or-nothing per transaction and rejects Counterparty's bare
      // multisig data outputs. It is off here and re-applied per input and per output by
      // assertInputScriptShape and assertOutputScriptShape, which exempt only recognized
      // Counterparty data outputs.
      disableScriptCheck: true,
      lowR: true,
    });

    // For legacy uncompressed key signing, we need previous output scripts
    const prevOutputScripts: Uint8Array[] = [];

    // Validate API data length matches input count (if using API data)
    if (hasApiData && !isLegacy) {
      if (inputValues.length !== parsedTx.inputsLength) {
        throw new ValidationError(
          'INVALID_TRANSACTION',
          `Input values count (${inputValues.length}) doesn't match transaction inputs (${parsedTx.inputsLength})`
        );
      }
      if (lockScripts.length !== parsedTx.inputsLength) {
        throw new ValidationError(
          'INVALID_TRANSACTION',
          `Lock scripts count (${lockScripts.length}) doesn't match transaction inputs (${parsedTx.inputsLength})`
        );
      }
    }

    for (let i = 0; i < parsedTx.inputsLength; i++) {
      const input = parsedTx.getInput(i);
      if (!input?.txid || input.index === undefined) {
        throw new ValidationError('INVALID_TRANSACTION', `Invalid input at index ${i}: missing txid or index`);
      }
      const txidHex = bytesToHex(input.txid);
      const trustedPrevout = trustedPrevouts[i] ?? null;

      // A locally journalled output was parsed from a transaction this extension successfully
      // broadcast and was classified as safe wallet-owned change. Other inputs retain the
      // existing live UTXO check.
      if (shouldResolvePrevouts && !trustedPrevout) {
        const utxo = getUtxoByTxid(utxos, txidHex, input.index);
        if (!utxo) {
          throw new UtxoError('UTXO_NOT_FOUND', `UTXO not found for input ${i}: ${txidHex}:${input.index}`, {
            txid: txidHex,
            userMessage: 'Transaction input not found. Please go back and try again.',
          });
        }
      }

      const inputData: TransactionInputData = {
        txid: input.txid,
        index: input.index,
        // Preserve the sequence the reviewed transaction carried. Forcing 0xfffffffd overrode any
        // relative timelock (BIP68) and re-enabled RBF on a transaction presented as final.
        sequence: input.sequence ?? DEFAULT_SEQUENCE,
        sighashType: SigHash.ALL,
      };

      if (wallet.addressFormat === AddressFormat.P2TR) {
        // Taproot key-path spend (BIP341): the signer matches the input by
        // tapInternalKey and tweaks the private key itself. SIGHASH_DEFAULT is
        // required — an explicit ALL is rejected for taproot inputs.
        inputData.sighashType = SigHash.DEFAULT;
        inputData.tapInternalKey = pubkeyBytes.slice(1, 33);
      }

      if (isLegacy) {
        // Legacy P2PKH needs full previous transaction for nonWitnessUtxo
        const rawPrevTx = trustedPrevout?.rawTxHex
          ?? await fetchPreviousRawTransaction(txidHex);
        if (!rawPrevTx) {
          throw new UtxoError('UTXO_NOT_FOUND', `Failed to fetch previous transaction: ${txidHex}`, {
            txid: txidHex,
            userMessage: 'Could not retrieve transaction data from the network. Please try again.',
          });
        }
        const prevTx = parseConsensusTransaction(rawPrevTx);
        assertParentIs(prevTx, txidHex);
        const prevOutput = prevTx.getOutput(input.index);
        if (!prevOutput) {
          throw new UtxoError('UTXO_NOT_FOUND', `Output not found in previous transaction: ${txidHex}:${input.index}`, {
            txid: txidHex,
            userMessage: 'Transaction output not found. The transaction data may be incomplete.',
          });
        }

        inputData.nonWitnessUtxo = hexToBytes(rawPrevTx);
        // Assigned by index, not pushed. hybridSignTransaction reads prevOutputScripts[i] for
        // input i, so a conditional push would shift every later entry and sign an input against
        // another input's scriptPubKey — a valid-looking signature over the wrong preimage.
        if (prevOutput.script) {
          prevOutputScripts[i] = prevOutput.script;
        }
      } else if (hasApiData) {
        // SegWit with API-provided data - use directly, no fetch needed
        // This is more efficient: avoids N network requests for N inputs
        inputData.witnessUtxo = {
          script: hexToBytes(lockScripts[i]!),
          amount: BigInt(inputValues[i]!),
        };
        if (wallet.addressFormat === AddressFormat.P2SH_P2WPKH) {
          // Generate redeem script for nested SegWit
          const redeemScript = p2wpkh(pubkeyBytes).script;
          if (redeemScript) {
            inputData.redeemScript = redeemScript;
          }
        }
      } else if (trustedPrevout) {
        // SegWit prevout data comes directly from the parent bytes we already broadcast, so the
        // signature does not wait for mempool.space or blockstream.info to index that parent.
        inputData.witnessUtxo = {
          script: hexToBytes(trustedPrevout.scriptPubKey),
          amount: BigInt(trustedPrevout.value),
        };
        if (wallet.addressFormat === AddressFormat.P2SH_P2WPKH) {
          const redeemScript = p2wpkh(pubkeyBytes).script;
          if (redeemScript) inputData.redeemScript = redeemScript;
        }
      } else {
        // SegWit without API data - fetch previous transaction (fallback)
        const rawPrevTx = await fetchPreviousRawTransaction(txidHex);
        if (!rawPrevTx) {
          throw new UtxoError('UTXO_NOT_FOUND', `Failed to fetch previous transaction: ${txidHex}`, {
            txid: txidHex,
            userMessage: 'Could not retrieve transaction data from the network. Please try again.',
          });
        }
        const prevTx = parseConsensusTransaction(rawPrevTx);
        assertParentIs(prevTx, txidHex);
        const prevOutput = prevTx.getOutput(input.index);
        if (!prevOutput) {
          throw new UtxoError('UTXO_NOT_FOUND', `Output not found in previous transaction: ${txidHex}:${input.index}`, {
            txid: txidHex,
            userMessage: 'Transaction output not found. The transaction data may be incomplete.',
          });
        }

        if (!prevOutput.script || prevOutput.amount === undefined) {
          throw new ValidationError('INVALID_TRANSACTION', `Missing script or amount in previous output for input ${i}`);
        }
        inputData.witnessUtxo = {
          script: prevOutput.script,
          amount: prevOutput.amount,
        };
        if (wallet.addressFormat === AddressFormat.P2SH_P2WPKH) {
          const redeemScript = p2wpkh(pubkeyBytes).script;
          if (redeemScript) {
            inputData.redeemScript = redeemScript;
          }
        }
      }

      assertInputScriptShape(i, inputData, inputData.witnessUtxo?.script ?? prevOutputScripts[i]);
      tx.addInput(inputData);
    }

    for (let i = 0; i < parsedTx.outputsLength; i++) {
      const output = parsedTx.getOutput(i);
      assertOutputScriptShape(i, output.script);
      tx.addOutput({
        script: output.script,
        amount: output.amount,
      });
    }

    // Checked before signing, so a mismatch costs nothing and no signature over the wrong bytes
    // is ever produced.
    assertTransactionMatchesReviewed(tx, parsedTx);

    // Sign and finalize the transaction
    try {
      // Prevout resolution above awaits the network; a lock or identity change during that
      // work must invalidate the key already held by this operation before it signs anything.
      assertStillAuthorized();
      if (isLegacy && zeldHuntSeconds > 0) {
        const hunted = await huntZeldWhileSigning({
          rawTxHex: rawTransaction,
          sourceAddress: targetAddress.address,
          // These scripts came from resolved parent transactions, not compose API hints.
          lockScripts: prevOutputScripts.map(bytesToHex),
          privateKeyHex,
          compressed,
          seconds: zeldHuntSeconds,
          assertStillAuthorized,
          hunt: zeldHunt,
        });
        assertStillAuthorized();
        if (hunted) return hunted.signedTxHex;
      }
      if (!compressed && (wallet.addressFormat === AddressFormat.P2PKH || wallet.addressFormat === AddressFormat.Counterwallet || wallet.addressFormat === AddressFormat.FreewalletBIP39)) {
        // Uncompressed P2PKH - use hybrid signing approach
        const compressedPubkey = secp256k1.getPublicKey(privateKeyBytes, true);
        hybridSignTransaction(
          tx,
          privateKeyBytes,
          compressedPubkey,
          pubkeyBytes, // uncompressed pubkey
          prevOutputScripts,
          () => true // All inputs need uncompressed signing in this case
        );
      } else {
        // Standard signing for all compressed keys
        tx.sign(privateKeyBytes);
      }

      tx.finalize();
    } catch (err) {
      throw new SigningError(
        err instanceof Error ? err.message : 'Unknown signing error',
        {
          userMessage: 'Failed to sign the transaction. Please try again.',
          cause: err instanceof Error ? err : undefined,
        }
      );
    }

    return tx.hex;
  } finally {
    // Zero out private key bytes after use (defense in depth)
    // See the memory-clearing note in sessionManager.ts for JS memory limitation context
    privateKeyBytes.fill(0);
  }
}
