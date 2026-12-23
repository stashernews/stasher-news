const nextJest = require('next/jest')

// Providing the path to your Next.js app which will enable loading next.config.js and .env files
const createJestConfig = nextJest({ dir: './' })

// createJestConfig is exported in this way to ensure that next/jest can load the Next.js configuration, which is async
// NOTE: SN legacy ignored a top-level `/payIn/` integration-test dir that does not
// exist in this fork. That broad pattern silently swallowed `test/api/payIn/**`,
// so it is removed — payIn-type unit tests now run in the default suite.
// The stagenet E2E suite under `test/integration/` is opt-in via
// RUN_STAGENET_INTEGRATION=1; by default those files are not even collected.
// The webhook load test under `test/load/` needs the LIVE compose stack (it
// POSTs to http://app:3000 and consumes real PENDING tips from the DB) —
// opt-in via RUN_WEBHOOK_LOAD=1, mirroring the stagenet gate.
// In-repo git worktrees (`.worktrees/<name>`, dot-prefixed agent-tool
// worktree dirs like `<tool>/worktrees/<name>`) and archived sdd
// artifacts (`.superpowers/sdd/**/archive/**`) hold copies
// or broken-import strays of the suite; running jest from the main tree must
// not collect them (worktrees doubled the suite count and produced ~80 phantom
// "suite failed to run" failures, and eventually an OOM crash; the archived
// curator-budget sim's relative imports only resolve from its pre-archive
// location, so it can never pass as collected).
const testPathIgnorePatterns = process.env.RUN_STAGENET_INTEGRATION === '1'
  ? []
  : process.env.RUN_WEBHOOK_LOAD === '1'
    ? ['<rootDir>/test/integration/']
    : ['<rootDir>/test/integration/', '<rootDir>/test/load/']
testPathIgnorePatterns.push('<rootDir>/.worktrees/', '<rootDir>/\\.[a-z0-9-]+/worktrees/', '<rootDir>/.superpowers/')

module.exports = createJestConfig({
  testPathIgnorePatterns,
  // native-ESM islands: test/capture imports capture/media-check.js, whose
  // nearest package.json declares "type": "module". next/jest's SWC transform
  // downcompiles every file to CJS regardless, which breaks native-ESM loading
  // under --experimental-vm-modules (require() of an ESM module; `exports is
  // not defined`). Both sides of that import stay untransformed and load as
  // real ESM — capture/*.js are plain ESM with no JSX/TS needing a transform.
  transformIgnorePatterns: [
    '/node_modules/',
    '<rootDir>/capture/[^/]+\\.js$',
    '<rootDir>/test/capture/[^/]+\\.js$'
  ],
  // uuid@14 is ESM-only; next-auth v4 CJS-requires it inside jest's sandbox
  // (ERR_REQUIRE_ESM). No first-party code imports uuid, so redirect every
  // require('uuid') to a CJS shim. See test/helpers/uuid-shim.js.
  moduleNameMapper: {
    '^uuid$': '<rootDir>/test/helpers/uuid-shim.js',
    // @auth/prisma-adapter is ESM-only and pages/api/auth/[...nextauth].js
    // imports it at the top, so any suite building NextAuth options pulls it
    // into jest's CJS sandbox. No test exercises the adapter; see
    // test/helpers/prisma-adapter-shim.js.
    '^@auth/prisma-adapter$': '<rootDir>/test/helpers/prisma-adapter-shim.js',
    // @noble/hashes v2 is ESM-only (type:module) and jest 29's CJS sandbox
    // cannot require it. Redirect only the specifiers lib/recoveryPhrase.js
    // imports to a CJS shim (same pattern as the uuid shim). Transitive users
    // of @noble/hashes 1.x (@noble/curves, @scure/bip39) resolve to their own
    // dual builds via nested deps and are unaffected.
    '^@noble/hashes/sha2\\.js$': '<rootDir>/test/helpers/noble-hashes-shim.js',
    '^@noble/hashes/utils\\.js$': '<rootDir>/test/helpers/noble-hashes-shim.js',
    '^css-what$': '<rootDir>/test/helpers/css-what.js',
    // domutils 4 and the css-select 7 / htmlparser2 / cssomnom chain that
    // linkedom 0.18.15 uses are ESM-only; jest 29's CJS sandbox cannot require
    // them, so each specifier loads the installed module through Node, as
    // production does.
    '^domutils$': '<rootDir>/test/helpers/domutils.js',
    '^css-select$': '<rootDir>/test/helpers/css-select.js',
    '^htmlparser2$': '<rootDir>/test/helpers/htmlparser2.js',
    '^cssomnom/parse$': '<rootDir>/test/helpers/cssomnom-parse.js'
  },
  // The real-DB integration suites (rewardsDistributor, curatorShares, paySub,
  // bountyFunding/Lifecycle, confirmFinalizer, ...) assume they are the SOLE
  // writer against the live dev DB (global count assertions like
  // payIn.count(), deterministic fixture addresses/hashes that collide across
  // suites). Jest's default parallel workers run them concurrently, producing
  // rotating 1-2-suite flakes on every full run (each suite green in
  // isolation). Serialize: ~46s total vs ~10s flaky.
  maxWorkers: 1
})
