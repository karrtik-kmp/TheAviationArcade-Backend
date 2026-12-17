// Permanently delete the legacy Aircraft Identifier content items so ids restart at ai-a1 (plan snapshot-2026-12-17-import, S8).
// Run `npm run content:purge-module -- --module aircraft-identifier` for a DRY RUN (prints the count and ids, changes nothing);
// add `--confirm` to delete. It refuses (changing nothing) while any release item, Round or dealt Trip deck refers to an item.
// Never prints the database password. Writes one admin_audit row (`content_purge_module`, actor `operator:<os user>`).
//
// Exit codes: 0 done (or dry run, or nothing to purge); 1 unexpected failure (database unreachable, module busy, ...);
// 2 refused because of the arguments or settings (nothing was contacted); 3 refused because items are referenced.
import { userInfo } from "node:os";

try {
  process.loadEnvFile(".env");
} catch {
  // No .env file: the real environment is the only source.
}

const usage = "Usage: npm run content:purge-module -- --module aircraft-identifier [--confirm]";
const refuse = (message, code = 2) => {
  console.error(`${message} Nothing was changed.`);
  process.exit(code);
};

const args = process.argv.slice(2);
let module;
let confirmed = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--confirm") confirmed = true;
  else if (arg === "--module") module = args[(i += 1)] ?? "";
  else if (arg.startsWith("--module=")) module = arg.slice("--module=".length);
  else refuse(`Unknown argument ${arg}. ${usage}.`);
}
const { PURGE_MODULES, purgeModule } = await import("../dist/content/content-purge.js");
if (module === undefined || !Object.hasOwn(PURGE_MODULES, module)) refuse(`Give --module ${Object.keys(PURGE_MODULES).join(" | ")} (the only approved use). ${usage}.`);

const { loadConfig } = await import("../dist/config/config.module.js");
let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  refuse(error instanceof Error ? error.message : "Invalid environment configuration.");
}

try {
  const { default: parseConnectionString } = await import("pg-connection-string");
  const parsed = parseConnectionString.parse(config.databaseUrl);
  console.log(`Target database: host ${parsed.host ?? "(default socket)"}, port ${parsed.port ?? "(default)"}, database ${parsed.database ?? "(none)"} (APP_ENV=${config.appEnv}).`);
} catch {
  refuse("DATABASE_URL could not be parsed.");
}

const { default: pg } = await import("pg");
const { DatabaseService, poolOptions } = await import("../dist/database/database.module.js");
const pool = new pg.Pool(poolOptions({ ...config, dbPoolMax: 2 }));
pool.on("error", () => {});

let osUser = "unknown";
try {
  osUser = userInfo().username || "unknown";
} catch {
  // Keep "unknown".
}

try {
  const outcome = await purgeModule(new DatabaseService(pool), module, confirmed, osUser);
  if (!outcome.ok) {
    console.error(`Refused: items of ${module} are still referenced: ${JSON.stringify(outcome.references)}. Nothing was changed.`);
    process.exitCode = 3;
  } else if (outcome.count === 0) {
    console.log(`${module} has no content items: nothing to purge.`);
  } else if (outcome.applied) {
    console.log(`Deleted ${outcome.count} ${module} items (${outcome.ids.join(", ")}). One audit row was written.`);
  } else {
    console.log(`Dry run: ${outcome.count} ${module} items would be deleted (${outcome.ids.join(", ")}). Add --confirm to delete them.`);
  }
} catch (thrown) {
  const error = thrown?.constructor?.name === "DrizzleQueryError" && thrown.cause ? thrown.cause : thrown;
  const name = error?.constructor?.name ?? "Error";
  const code = typeof error?.code === "string" || typeof error?.code === "number" ? ` code ${error.code}` : "";
  const detail = name === "DatabaseError" || name === "ApiError" ? `: ${error.message}` : "";
  console.error(`The purge failed (${name}${code})${detail}. Nothing is known to be changed.`);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
