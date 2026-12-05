// Publish (or unpublish) Marketplace products in bulk from the command line (docs/plans/marketplace.md), e.g. on dev for the client's
// demo. A thin shell around MarketplaceService.bulkSetPublished: each product that changes gets version + 1 and its own
// `marketplace_edit` audit row, as `PATCH /v1/admin/marketplace/products/{id}` would; the actor is `operator:<os user>`.
//
// Run `npm run marketplace:publish -- --all` or `-- --category books [--subcategory kids]` for a DRY RUN (lists what would change,
// writes nothing). Add `--unpublish` to take products down instead. Add `--yes` to write. It never prints the database password.
//
// Exit codes: 0 fine; 1 unexpected failure (database unreachable, ...), nothing is known to be written; 2 refused because of the
// arguments or settings (nothing was contacted); 3 an unknown category or subcategory, nothing was written.
import { userInfo } from "node:os";

try {
  process.loadEnvFile(".env");
} catch {
  // No .env file: the real environment is the only source.
}

const usage = "Usage: npm run marketplace:publish -- (--all | --category <slug> [--subcategory <slug>]) [--unpublish] [--yes]";
const refuse = (message, code = 2) => {
  console.error(`${message} Nothing was written.`);
  process.exit(code);
};

const args = process.argv.slice(2);
let all = false;
let category;
let subcategory;
let published = true;
let confirmed = false;
const value = (i, name) => {
  const next = args[i + 1];
  if (next === undefined || next.startsWith("--")) refuse(`${name} needs a slug. ${usage}.`);
  return next;
};
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--yes") confirmed = true;
  else if (arg === "--all") all = true;
  else if (arg === "--unpublish") published = false;
  else if (arg === "--category") category = value(i++, "--category");
  else if (arg === "--subcategory") subcategory = value(i++, "--subcategory");
  else refuse(`Unknown argument ${arg}. ${usage}.`);
}
// Scope is never implied: a bare command must not publish everything.
if (all === (category !== undefined)) refuse(`Give either --all or --category. ${usage}.`);
if (subcategory !== undefined && category === undefined) refuse(`--subcategory needs --category. ${usage}.`);
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
for (const slug of [category, subcategory]) if (slug !== undefined && !SLUG.test(slug)) refuse(`"${slug}" is not a slug (lower-case letters, digits and hyphens).`);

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
const scope = all ? "every category" : subcategory === undefined ? `category ${category}` : `${category} > ${subcategory}`;
console.log(`Target database: host ${host}, port ${port}, database ${database} (APP_ENV=${config.appEnv}).`);
console.log(`${published ? "Publish" : "Unpublish"}: ${scope}.`);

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

try {
  const service = new MarketplaceService(new DatabaseService(pool));
  const result = await service.bulkSetPublished({ category, subcategory }, published, actor, confirmed);
  const verb = published ? "published" : "unpublished";
  for (const product of result.changed) console.log(`  ${product.id}: ${product.title}`);
  console.log(`${result.matched} product(s) in scope; ${result.changed.length} not yet ${verb}.`);
  if (result.changed.length === 0) console.log("Nothing to write.");
  else if (!confirmed) console.log(`Dry run: nothing was written. Add --yes to make these ${verb}.`);
  else console.log(`Written: ${result.changed.length} product(s) ${verb}, one marketplace_edit audit row each by ${actor}.`);
} catch (thrown) {
  if (thrown instanceof ApiError) {
    console.error(`${thrown.message} Nothing was written.`);
    process.exitCode = 3;
  } else {
    const error = thrown?.constructor?.name === "DrizzleQueryError" && thrown.cause ? thrown.cause : thrown;
    const name = error?.constructor?.name ?? "Error";
    const code = typeof error?.code === "string" || typeof error?.code === "number" ? ` code ${error.code}` : "";
    const detail = name === "DatabaseError" && typeof error.message === "string" ? `: ${error.message}` : "";
    console.error(`The publish failed (${name}${code})${detail}. Nothing is known to be written.`);
    process.exitCode = 1;
  }
} finally {
  await pool.end().catch(() => {});
}
