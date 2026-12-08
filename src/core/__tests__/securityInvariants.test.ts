import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Repo-wide static security and hygiene invariants.
 *
 * Like `layering.test.ts`, these turn recurring security and maintainability review checks into
 * fast deterministic test assertions so neither humans nor agents can silently re-introduce
 * dead modules, unreviewed third-party network hosts, wildcard postMessage calls, or
 * non-cryptographic randomness in security-sensitive code.
 */
const SRC = join(__dirname, '..', '..');

/**
 * Every external host allowed to appear in non-test runtime source under `src/`.
 * Adding a new third-party API, CDN, or outbound link requires explicitly reviewing and adding it
 * here so privacy leaks (e.g. external favicon services or unexpected telemetry hosts) cannot slip in.
 */
const ALLOWED_EXTERNAL_HOSTS = new Set([
  // Local dApp development (content script matches)
  'localhost',
  '127.0.0.1',
  // Counterparty & XCP Wallet services
  'api.counterparty.io',
  'api.counterparty.io:4000',
  'api.xcp.io',
  'cdn.xcp.io',
  'www.xcp.io',
  'xcpwallet.com',
  // Bitcoin explorers, UTXO, fee, and broadcast endpoints
  'mempool.space',
  'blockstream.info',
  'btcscan.org',
  'blockchain.info',
  'api.blockcypher.com',
  // Market price / swap endpoints
  'api.coinbase.com',
  'api.kraken.com',
  'api.coingecko.com',
  'api.coincap.io',
  'api.dex-trade.com',
  'simpleswap.io',
  // ZELD protocol
  'api.zeldhash.com',
  'zeldhash.com',
  // Hardware wallet (Trezor Suite)
  'suite.trezor.io',
  // Privacy-first analytics (Fathom)
  'cdn.usefathom.com',
  // Help video links (external links opened on user click)
  'youtube.com',
  'www.youtube.com',
  'youtu.be',
  // Inline SVG XML namespace (not a network request)
  'www.w3.org',
]);

/** Hosts allowed to appear with `http://` rather than `https://`. */
const ALLOWED_HTTP_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  'www.w3.org', // SVG xmlns URI
]);

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== '__tests__' && entry !== 'node_modules') walkSourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry) && !entry.endsWith('.d.ts')) {
      out.push(normalize(full));
    }
  }
  return out;
}

/** Strip line and block comments while preserving string and template literals. */
function stripComments(source: string): string {
  let out = '';
  let i = 0;
  let state: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code';
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i++; continue; }
      if (ch === '"') { state = 'double'; out += ch; i++; continue; }
      if (ch === '`') { state = 'template'; out += ch; i++; continue; }
      out += ch; i++;
    } else if (state === 'line') {
      if (ch === '\n') { state = 'code'; out += '\n'; }
      i++;
    } else if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i += 2; continue; }
      if (ch === '\n') out += '\n';
      i++;
    } else {
      const quote = state === 'single' ? "'" : state === 'double' ? '"' : '`';
      if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
      if (ch === quote) state = 'code';
      out += ch; i++;
    }
  }
  return out;
}

function resolveRelativeImport(fromFile: string, specifier: string, knownFiles: ReadonlySet<string>): string | null {
  let base: string;
  if (specifier.startsWith('@/')) base = join(SRC, specifier.slice(2));
  else if (specifier.startsWith('.')) base = resolve(dirname(fromFile), specifier);
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    const normalized = normalize(candidate);
    if (knownFiles.has(normalized)) return normalized;
  }
  return null;
}

describe('repo-wide static security and hygiene invariants', () => {
  const allFiles = walkSourceFiles(SRC);
  const fileSet = new Set(allFiles);
  const strippedByFile = new Map(allFiles.map((file) => [file, stripComments(readFileSync(file, 'utf8'))]));
  const relPath = (file: string) => relative(SRC, file).replace(/\\/g, '/');

  it('keeps every non-test module in src/ reachable from an extension entrypoint', () => {
    const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|new\s+URL\(\s*['"]([^'"]+)['"]/g;
    const adjacency = new Map<string, Set<string>>();

    for (const file of allFiles) {
      const deps = new Set<string>();
      const code = strippedByFile.get(file)!;
      for (const match of code.matchAll(importRe)) {
        const spec = match[1] || match[2] || match[3];
        if (!spec) continue;
        const resolved = resolveRelativeImport(file, spec, fileSet);
        if (resolved) deps.add(resolved);
      }
      adjacency.set(file, deps);
    }

    const reachable = new Set<string>();
    const queue: string[] = [];
    for (const file of allFiles) {
      if (relPath(file).startsWith('entrypoints/')) {
        reachable.add(file);
        queue.push(file);
      }
    }
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const dep of adjacency.get(current) ?? []) {
        if (!reachable.has(dep)) {
          reachable.add(dep);
          queue.push(dep);
        }
      }
    }

    const unreachable = allFiles
      .filter((file) => !reachable.has(file))
      .map(relPath)
      .sort((a, b) => a.localeCompare(b));
    expect(unreachable).toEqual([]);
  });

  it('only embeds explicitly allowlisted external hosts and restricts http:// to local/SVG URIs', () => {
    const unexpectedHosts: string[] = [];
    const insecureHttp: string[] = [];

    for (const file of allFiles) {
      const code = strippedByFile.get(file)!;
      for (const match of code.matchAll(/(https?):\/\/([a-zA-Z0-9.-]+(?::\d+)?)/g)) {
        const scheme = match[1]!.toLowerCase();
        const host = match[2]!.toLowerCase();
        if (!ALLOWED_EXTERNAL_HOSTS.has(host)) {
          unexpectedHosts.push(`${relPath(file)}: ${scheme}://${host}`);
        }
        if (scheme === 'http' && !ALLOWED_HTTP_HOSTS.has(host)) {
          insecureHttp.push(`${relPath(file)}: http://${host}`);
        }
      }
    }

    expect(unexpectedHosts).toEqual([]);
    expect(insecureHttp).toEqual([]);
  });

  it('never uses wildcard targetOrigin "*" in postMessage calls', () => {
    const offenders = allFiles
      .filter((file) => /postMessage\([\s\S]{0,200},\s*['"]\*['"]\s*\)/.test(strippedByFile.get(file)!))
      .map(relPath);
    expect(offenders).toEqual([]);
  });

  it('never uses Math.random() in crypto, bitcoin, wallet, auth, id, or service modules', () => {
    const sensitivePrefixes = [
      'core/bitcoin/',
      'core/encryption/',
      'core/wallet/',
      'core/id.ts',
      'platform/auth/',
      'services/',
    ];
    const offenders = allFiles
      .filter((file) => {
        const rel = relPath(file);
        return sensitivePrefixes.some((prefix) => rel === prefix || rel.startsWith(prefix))
          && /\bMath\.random\s*\(/.test(strippedByFile.get(file)!);
      })
      .map(relPath);
    expect(offenders).toEqual([]);
  });

  it('requires platform and service code to sign PSBTs via signVerifiedPSBT rather than unverified signPSBT', () => {
    const offenders = allFiles
      .filter((file) => {
        const rel = relPath(file);
        if (!rel.startsWith('platform/') && !rel.startsWith('services/')) return false;
        const code = strippedByFile.get(file)!;
        return /\bimport\s*\{[^}]*\bsignPSBT\b[^}]*\}\s*from\s*['"]@\/core\/bitcoin\/psbt['"]/.test(code);
      })
      .map(relPath);
    expect(offenders).toEqual([]);
  });
});
