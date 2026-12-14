# Contributing

How to set up, build, test, translate and release XCP Wallet. The code map, trust boundaries and
signing lifecycle are in [ARCHITECTURE.md](ARCHITECTURE.md); the website API is in
[PROVIDER.md](PROVIDER.md).

For file placement, shared types/constants, component boundaries, and hook naming, follow
[Layers and placement](ARCHITECTURE.md#layers-and-placement). It distinguishes current structure
from known exceptions that still need refactoring.

XCP Wallet is a Manifest V3 extension built for Chrome (Chromium) only.

## Setup

Use Node 26.13.0 and npm 12.2.2 (`.nvmrc` and `package.json` pin the toolchain CI uses).

```bash
npm install --global npm@12.2.2 --ignore-scripts
npm install        # plain install: never --legacy-peer-deps, it prunes @testing-library/dom
```

Dependencies are pinned to exact versions, and CI fails on a range (`^`, `~`, `*`, ...).

The development-only Stellar SDK used by Trezor pins a vulnerable Axios version. Its scoped
override pins Axios 1.22.0 until the SDK adopts a patched release; check both `npm audit` and the
Trezor emulator suite when updating or removing it.

### The lockfile

CI installs with `npm ci`, which builds from `package-lock.json` alone and fails if the lock does
not record everything the tree needs. `lint`, `compile` and the tests all run against your
existing `node_modules`, so they pass either way. After changing `package.json` or
`package-lock.json`, run:

```bash
npm run check:lockfile
```

**Regenerate the lockfile with Linux npm.** npm on Windows drops platform-specific optional
entries (such as `@emnapi/core`, `@emnapi/runtime` and `@emnapi/wasi-threads`) that CI's Linux
`npm ci` requires, and every CI job then fails with "Missing: ... from lock file". Start from
`main`'s lock, make the `package.json` change, and regenerate it in a `node:26.13.0` container:

```bash
tar cf - package.json package-lock.json \
  | docker run --rm -i node:26.13.0 sh -c 'mkdir /app && cd /app && tar xf - \
      && npm install --global npm@12.2.2 --ignore-scripts >&2 \
      && npm install --package-lock-only --ignore-scripts >&2 \
      && npm ci --ignore-scripts >&2 \
      && cat package-lock.json' > package-lock.new.json
mv package-lock.new.json package-lock.json
```

Streaming the files over stdin avoids bind-mounting a Windows path. Then check that `npm ci` also
succeeds locally.

## Building

```bash
npm run dev        # development build with reload, loaded into Chrome by WXT
npm run build      # production build in .output/chrome-mv3
npm run build:e2e  # the build the browser tests load (see below)
npm run zip        # production build zipped as .output/xcp-wallet-X.Y.Z-chrome.zip
```

`build:e2e` differs from `build` in one way: it grants the optional `https://suite.trezor.io/*`
host permission at install, because automation cannot answer the prompt a normal build shows on
first Trezor use. Never ship it.

## Testing

```bash
npm run compile                                           # tsc --noEmit && tsc -p e2e --noEmit
npm run lint                                              # Biome, Oxlint, type-aware promise/deprecation rules, lint:i18n
npx vitest run src/platform/proxy/__tests__/proxy.test.ts --retry=0
npm run build:e2e
npx playwright test e2e/tests/provider-message-signing.spec.ts
```

`npm test` (the unit suite) and `npm run test:e2e` (an e2e build, then every Playwright spec) run
the full suites; the e2e suite takes well over an hour serially, so CI shards it. Locally, prefer
the tests your change affects.

- **Unit tests** are Vitest files next to the code under `src`.
- **Browser tests** are Playwright specs under `e2e/`. How to build for them, run them (one
  Playwright job at a time), and write them is in [e2e/TESTING-GUIDE.md](e2e/TESTING-GUIDE.md).

`npm run lint` rejects any increase in the per-file, per-rule warning budgets in
`lint-baseline.json`, and in CI also fails when existing budgets carry unpruned slack. After fixing
warnings, run `npm run lint:prune` to lower those budgets; it cannot add allowances.

### Trezor emulator

`e2e/hardware/` tests Trezor signing against Trezor's emulator (`trezor-user-env`) and is skipped
unless `TREZOR_EMULATOR_AVAILABLE=1`. Disconnect any physical Trezor and stop any local Trezor
Bridge first, since the emulator's bridge uses the same port.

```bash
docker compose -f docker-compose.trezor.yml up -d     # emulator controller :9001, bridge :21325
node e2e/hardware/init-trezor-emulator.js             # start the emulator and bridge with the test seed

TREZOR_EMULATOR_AVAILABLE=1 npm run test:emulator     # TrezorConnect against the emulator (Vitest)

npm run build:e2e
TREZOR_EMULATOR_AVAILABLE=1 npx playwright test e2e/hardware/trezor.spec.ts

docker compose -f docker-compose.trezor.yml down
```

### ZELD regtest

`e2e/zeld/` holds Vitest proofs that run the wallet's ZELD code against Bitcoin Core and
Counterparty Core on regtest. They are skipped unless `ZELD_REGTEST=1`. `e2e/regtest/docker-compose.yml`
starts both, publishing Bitcoin Core's RPC on port 28443 and the Counterparty API on 34000; the
harness (`e2e/regtest/regtestHarness.ts`) defaults to 18443 and 24000, so point it at the containers:

```bash
docker compose -f e2e/regtest/docker-compose.yml up -d

ZELD_REGTEST=1 ZELD_REGTEST_BITCOIND=http://127.0.0.1:28443 ZELD_REGTEST_COUNTERPARTY=http://127.0.0.1:34000   npx vitest run e2e/zeld --no-file-parallelism

docker compose -f e2e/regtest/docker-compose.yml down
```

The files share one chain, so run them without file parallelism. Some files take further
variables (for example `ZELD_REGTEST_ZEROS` in `regtest-hunt.test.ts`); each file's header says
which.

The same stack runs the review-versus-ledger suite in `e2e/regtest/`, which proves that what each
review screen states is what Counterparty Core's ledger records. How to run it is in
[e2e/TESTING-GUIDE.md](e2e/TESTING-GUIDE.md#review-versus-ledger-regtest).

## CI

Pull requests to `main` run `.github/workflows/pr-tests.yml`:

- a check that every dependency is pinned to an exact version;
- type checking, lint (including the translation checks) and a production build;
- the unit test suite (`npx vitest run src`) and the Playwright browser suite (sharded across 4
  parallel jobs with 3 workers each against a `build:e2e` build, excluding `@gallery` specs);
- `npm audit` of production dependencies, which fails on any high or critical advisory.

A pull request that changes only Markdown, `docs/` or `LICENSE` skips the test suites, and a draft
skips the browser tests until it is marked ready. A change to the hardware code also runs the
Trezor emulator workflow. A scheduled workflow runs the full suite, including the fuzz tests and
the compose checks against Counterparty Core, on a regular schedule and opens an issue when it
fails.

## Languages

English, Japanese, Simplified Chinese, and Traditional Chinese (Taiwan and Hong Kong) catalogs
ship in `public/_locales/`. The wallet follows Chrome's interface language; how the catalogs are
selected at runtime is in [src/i18n/README.md](src/i18n/README.md).

**The source of truth is `public/_locales/en/messages.json`.** Every other catalog is a
translation of it:

| Catalog | What it is |
|---|---|
| `ja` | Japanese translation |
| `zh_CN` | Simplified Chinese translation, and the source for the other Chinese catalogs |
| `zh` | An exact copy of `zh_CN`, written by `node scripts/i18n.mjs sync-zh`. Chrome falls back from an unmatched regional Chinese locale (such as `zh_SG`, or a bare `zh`) to `zh`, and without it those users would see English |
| `zh_TW`, `zh_HK` | Derived from `zh_CN`: OpenCC's Taiwan and Hong Kong phrase tables, then the shared glossary's renderings and known OpenCC fixes. The reference implementation is `apps/web/scripts/i18n-derive-zh.mjs` in [XCP/launchpad](https://github.com/XCP/launchpad), which reads that repository's catalog layout |

### Adding or changing text

1. Write the English in `public/_locales/en/messages.json`. Give each entry a `description`
   saying where the text appears and what each `$1` stands for. That is all a translator sees.
2. Use it in code with `t('key')` from `@/i18n`. Keys are typed from the English catalog itself,
   so a misspelled key fails to compile; there is nothing to regenerate.
3. Add the key, with a `message` only, to `ja` and `zh_CN`, then run
   `node scripts/i18n.mjs sync-zh` to copy `zh_CN` into `zh`. Write `zh_TW` and `zh_HK` as the
   regional conversion of that `zh_CN` text, not as separate translations. Change Chinese wording
   in `zh_CN` first and carry it to the others.
4. `npm run lint` checks the catalogs (`lint:i18n`). It fails on keys that are missing, unused, or
   have different placeholders than the English; on a `zh` that differs from `zh_CN`; on numbers
   formatted in a fixed locale; and on approval-screen labels too long to fit on one line (see
   [Approval screens](ARCHITECTURE.md#approval-screens)).

### Reviewing a translation

`node scripts/i18n.mjs review ja > review-ja.md` writes a locale as a table for a native speaker:
the English, the translation, where each string appears and what it means. Apply their
corrections to the catalog.

### Listing approval measurements

`src/services/__tests__/marketplaceBundleProofs.integration.test.ts` exercises batches of 8, 20,
and 40 independently priced listings through background review, approval-time revalidation,
prevout verification, and the real SegWit/Taproot signer. Remote responses and wallet/session
state are fixtures; no real keys or funds are used. It also covers a changed final inventory,
a final price mismatch, signer failure without partial delivery, and bounded lookup concurrency.

To print review time, approval time, inventory-read counts, and serialized request sizes:

```powershell
$env:MEASURE_LISTING_APPROVALS = '1'
npx vitest run src/services/__tests__/marketplaceBundleProofs.integration.test.ts -t 'reviews, rechecks'
```

Set `MEASURE_LISTING_LEDGER_DELAY_MS=100` to simulate 100 ms per inventory lookup. This is a
repeatable latency scenario, not a production benchmark. Other upstream calls remain instant.
These measurements exclude popup startup/rendering, unlocking, key retrieval, the user's review
time, and marketplace submission. Remove both environment variables after measuring. The UI
test in `src/pages/requests/psbts/__tests__/approve.test.tsx` separately verifies that the last of
40 asset/price rows can be inspected before approving.

## Releasing

1. Bump the version in a pull request:

   ```bash
   npm version X.Y.Z --no-git-tag-version   # bumps package.json AND package-lock.json
   ```

   Use `npm version`, not a hand edit of `package.json`: the lockfile records the version too,
   and CI builds from the lockfile alone.
2. After it merges, build the package from `main`:

   ```bash
   npm ci
   npm run zip                              # .output/xcp-wallet-X.Y.Z-chrome.zip
   ```
3. Upload the zip through the Chrome Web Store developer dashboard. A new submission replaces any
   pending review rather than queueing behind it, so check that the previous version has
   published before uploading the next one.
4. Tag the commit you built as `vX.Y.Z`, push the tag, and publish a GitHub release for it with
   release notes, the zip, and a `SHA256SUMS.txt` of the zip.
