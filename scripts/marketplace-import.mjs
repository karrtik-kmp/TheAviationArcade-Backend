// Import the client's Bookshop sheet into the Marketplace from the command line (docs/plans/marketplace.md), without an admin
// token. A thin shell around the compiled MarketplaceService, so the row checks, the plan, the advisory lock and the
// `marketplace_import` audit row are the same code as `POST /v1/admin/marketplace/imports`; the actor is `operator:<os user>`.
//
// Run `npm run marketplace:import -- --file <xlsx>` for a DRY RUN (reads the sheet and the database, prints the report, writes
// nothing). Add `--yes` to write: it plans again and applies only that plan. New products start unpublished. It never prints the
// database password.
//
// Exit codes: 0 fine (dry run, nothing to change, or written); 1 unexpected failure (database unreachable, ...), nothing is known
// to be written; 2 refused because of the arguments or settings (nothing was contacted); 3 the sheet or the database refused it
// (not an xlsx, no header, the products changed during the run), nothing was written.
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { userInfo } from "node:os";

try {
  process.loadEnvFile(".env");
} catch {
  // No .env file: the real environment is the only source.
}

const usage = "Usage: npm run marketplace:import -- --file <xlsx> [--yes]";
const refuse = (message, code = 2) => {
  console.error(`${message} Nothing was written.`);
  process.exit(code);
};

const args = process.argv.slice(2);
let file;
let confirmed = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--yes") confirmed = true;
  else if (arg === "--file") file = args[(i += 1)] ?? "";
  else if (arg.startsWith("--file=")) file = arg.slice("--file=".length);
  else refuse(`Unknown argument ${arg}. ${usage}.`);
}
if (file === undefined || file === "") refuse(`Give the sheet. ${usage}.`);

const { MAX_UPLOAD_BYTES } = await import("../dist/content/xlsx.js");
let bytes;
try {
  if (statSync(file).size > MAX_UPLOAD_BYTES) refuse(`The file is over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB, the same cap as the API.`);
  bytes = readFileSync(file);
} catch {
  refuse(`Cannot read ${file}.`);
}

// The server's own loader: same validation as the API. Its messages name variables, never values.
const { loadConfig } = await import("../dist/config/config.module.js");
let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  refuse(error instanceof Error ? error.message : "Invalid environment configuration.");
}

let host;
let port;
let database;
try {
  const { default: parseConnectionString } = await import("pg-connection-string");
  const parsed = parseConnectionString.parse(config.databaseUrl);
  host = parsed.host ?? "(default socket)";
  port = parsed.port ?? "(default)";
  database = parsed.database ?? "(none)";
} catch {
  refuse("DATABASE_URL could not be parsed.");
}
console.log(`Target database: host ${host}, port ${port}, database ${database} (APP_ENV=${config.appEnv}).`);
console.log(`Sheet: ${file}`);

let osUser = "unknown";
try {
  osUser = userInfo().username || "unknown";
} catch {
  // Keep "unknown".
}
const actor = `operator:${osUser}`.slice(0, 256);

const { default: pg } = await import("pg");
const { DatabaseService, poolOptions } = await import("../dist/database/database.module.js");
const { MarketplaceService } = await import("../dist/marketplace/marketplace.service.js");
const { ApiError } = await import("../dist/common/errors.js");
const pool = new pg.Pool(poolOptions({ ...config, dbPoolMax: 2 }));
pool.on("error", () => {});

function print(report) {
  const c = report.counts;
  console.log(`Rows ${c.rows}: ${c.added} new, ${c.changed} changed, ${c.unchanged} unchanged, ${c.rejected} rejected; ${c.notInSheet} stored product(s) not in this sheet (left as they are).`);
  console.log(`Affiliate ids: ${report.affiliateIds.join(", ") || "(none)"}`);
  for (const category of report.categoriesAdded) console.log(`  new category: ${category.category} > ${category.subcategory}`);
  for (const row of report.changed) console.log(`  row ${row.row} changed (${row.fields.join(", ")}): ${row.title}`);
  for (const row of report.rejected) console.log(`  row ${row.row} REJECTED: ${row.message}`);
}

try {
  const service = new MarketplaceService(new DatabaseService(pool));
  const dry = await service.dryRunImport(bytes);
  print(dry);
  if (dry.counts.added + dry.counts.changed === 0) {
    console.log("Nothing to write.");
  } else if (!confirmed) {
    console.log("Dry run: nothing was written. Add --yes to write these products (new ones start unpublished).");
  } else {
    // Applies exactly the plan just printed: if the products change in between, the database refuses it (plan_changed).
    const result = await service.applyImport(bytes, basename(file).slice(0, 200), actor, dry.planHash);
    console.log(`Written: ${result.counts.added} added, ${result.counts.changed} changed. One marketplace_import audit row by ${actor}. New products are unpublished; publish them in the Admin desk.`);
  }
} catch (thrown) {
  if (thrown instanceof ApiError) {
    console.error(`${thrown.message} Nothing was written.`);
    process.exitCode = 3;
  } else {
    // Safe fields only: never the stack, the URL or the config (as roles:grant).
    const error = thrown?.constructor?.name === "DrizzleQueryError" && thrown.cause ? thrown.cause : thrown;
    const name = error?.constructor?.name ?? "Error";
    const code = typeof error?.code === "string" || typeof error?.code === "number" ? ` code ${error.code}` : "";
    const detail = name === "DatabaseError" && typeof error.message === "string" ? `: ${error.message}` : "";
    console.error(`The import failed (${name}${code})${detail}. Nothing is known to be written.`);
    process.exitCode = 1;
  }
} finally {
  await pool.end().catch(() => {});
}
