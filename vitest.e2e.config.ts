import swc from "unplugin-swc";
import { defineConfig } from "vitest/config";

try {
  process.loadEnvFile(".env");
} catch {
  // Fine: fall back to the local default below.
}

// Tests never reach real UGS: the UGS suites set their own fake values, so nothing real from .env may stay.
for (const name of Object.keys(process.env)) if (name.startsWith("UGS_")) delete process.env[name];
// Nor the real stores: a developer's .env may hold Apple and Google keys (docs/plans/purchases.md, wave P2-P3).
for (const name of Object.keys(process.env)) if (name.startsWith("APPLE_") || name.startsWith("GOOGLE_PLAY_")) delete process.env[name];
// Nor the Pub/Sub push settings or the notification kill switch (docs/plans/store-lifecycle.md): tests set their own.
for (const name of Object.keys(process.env)) if (name.startsWith("GOOGLE_PUBSUB_")) delete process.env[name];
delete process.env.STORE_NOTIFICATIONS;
delete process.env.STORE_VERIFIER;
delete process.env.STORE_ENABLED;
// Tests never reach real Bunny either: a developer's .env may hold the live storage password and CDN key (plan T10). Tests
// use the in-memory store and set any CDN values they need themselves. TRUST_PROXY is dropped so rate-limit tests key on
// the socket address as they expect.
for (const name of Object.keys(process.env)) if (name.startsWith("BUNNY_")) delete process.env[name];
delete process.env.BLOB_STORE;
delete process.env.TRUST_PROXY;
// The demo-account rule is set per test (test/demo-account.e2e.test.ts); a developer's value must not switch it on elsewhere.
delete process.env.DEMO_ACCOUNT_UID;
// Nor the dev-demo waiver (docs/plans/dev-licence-waiver.md): test/dev-demo-waiver.e2e.test.ts sets it per app.
delete process.env.DEV_DEMO_WAIVER;
// Nor the dev-only Code Search dealing switch (docs/plans/code-search.md): test/code-search-trips.e2e.test.ts sets it per app.
delete process.env.DEAL_FROM_ITEMS;
// Nor release delivery (docs/plans/server-dealt-trips.md): test/military-dealt-trips.e2e.test.ts sets it per app.
delete process.env.DEAL_FROM_RELEASES;
delete process.env.RELEASE_DELIVERY_SINCE;
// Nor the LevelPlay callback (docs/plans/rewarded-ad-hint.md): test/ad-rewards.e2e.test.ts sets its own switch and a throw-away key.
delete process.env.LEVELPLAY_REWARDS;
delete process.env.LEVELPLAY_PRIVATE_KEY_FILE;
// Nor the forum gate and its limits (docs/plans/community-forum.md): the forum e2e suites set their own per app.
for (const name of Object.keys(process.env)) if (name.startsWith("FORUM_")) delete process.env[name];
// Nor real mail: a developer's .env may hold SMTP settings (contact form, ruling 2026-12-02); the contact suites fake the sender.
for (const name of Object.keys(process.env)) if (name.startsWith("SMTP_")) delete process.env[name];

// Local throwaway default (matches docker-compose.yml). Never the dev database.
const DEFAULT_TEST_DATABASE_URL =
  "postgres://airplane:airplane_local_only@127.0.0.1:5433/airplane_games_test";

// The admin grant marks emails verified through the Firebase Auth Emulator, never a real project (ADR-0002 follow-up 2026-11-19).
// test/global-setup.ts starts it (firebase.json, port 9199) unless one already listens here. A developer's real key never applies.
delete process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE;
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.TEST_FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9199";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
// globalSetup runs in this process, so it must see the test URL, never the dev DATABASE_URL from .env.
process.env.DATABASE_URL = TEST_DATABASE_URL;

// API tests: the real Nest app against the real test database. SWC emits the decorator metadata
// that Nest's constructor injection needs (esbuild, Vitest's default, does not).
export default defineConfig({
  plugins: [swc.vite({ module: { type: "es6" } })],
  test: {
    include: ["test/api.test.ts", "test/*.e2e.test.ts"],
    globalSetup: ["./test/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      DATABASE_URL: TEST_DATABASE_URL,
      // Tests never touch the real Firebase project: demo- project with emulator tokens.
      FIREBASE_PROJECT_ID: "demo-airplane-games",
      ALLOW_EMULATOR_TOKENS: "true",
      FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST,
      APP_ENV: "test",
      BLOB_STORE: "memory",
      // test/api.test.ts sends far more than the default per-minute limits from one IP and one principal.
      // The rate limit tests build their own app with low limits.
      RATE_LIMIT_AUTH_PER_MIN: "100000",
      RATE_LIMIT_PUBLIC_PER_MIN: "100000",
    },
  },
});
