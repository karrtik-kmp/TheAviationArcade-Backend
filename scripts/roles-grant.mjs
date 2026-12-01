// First admin and recovery: grant the `admin` role to one Firebase uid with the backend's own compiled RoleStore, so the role
// lock, the revision bump and the audit row are the same code as the API grant (Backend ADR-0002, plan R-c).
//
// Run `npm run roles:grant -- <uid> --yes` (it builds first). It writes ONLY when NO active admin exists (checked inside the same
// locked transaction as the grant) and when the target database was shown and --yes was given. It builds the principal
// `firebase:<FIREBASE_PROJECT_ID>:<uid>`; it never prints the database password. Like the API grant, it first marks the account's
// Firebase email verified (ADR-0002 follow-up 2026-11-19), so it needs FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE (or the Auth Emulator).
//
// Exit codes: 0 granted; 1 unexpected failure (database unreachable, ...) or Firebase refused / unreachable, nothing is known to be
// written; 2 refused because of the arguments or settings (nothing was contacted); 3 refused by the database or account state (an
// active admin exists, no such Firebase account, a disabled account, a typed email that is not the account's, ...).
import { userInfo } from "node:os";

try {
  process.loadEnvFile(".env");
} catch {
  // No .env file: the real environment is the only source.
}

const refuse = (message, code = 2) => {
  console.error(`${message} Nothing was written.`);
  process.exit(code);
};

const usage = "Usage: npm run roles:grant -- <uid> [--role admin] [--email <address>] --yes";
const args = process.argv.slice(2);
const positionals = [];
let confirmed = false;
let role = "admin";
let typedEmail;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--yes") confirmed = true;
  else if (arg === "--role") role = args[(i += 1)] ?? "";
  else if (arg.startsWith("--role=")) role = arg.slice("--role=".length);
  else if (arg === "--email") typedEmail = args[(i += 1)] ?? "";
  else if (arg.startsWith("--email=")) typedEmail = arg.slice("--email=".length);
  else if (arg.startsWith("--")) refuse(`Unknown option ${arg}. ${usage}.`);
  else positionals.push(arg);
}
if (role !== "admin") refuse(`Only the admin role can be granted here (got "${role}"); photographers activate themselves through POST /v1/me/roles/photographer.`);
if (positionals.length !== 1) refuse(`Give exactly one uid. ${usage}.`);

// The server's own loader: same validation as the API (TLS rules, demo project in production, DATABASE_URL ssl params, CA cert).
// It also checks settings this script does not use (BLOB_STORE, UGS_*, ...), so a broken server setting refuses here too.
// Its messages name variables, never values.
const { loadConfig } = await import("../dist/config/config.module.js");
let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  refuse(error instanceof Error ? error.message : "Invalid environment configuration.");
}
const projectId = config.firebaseProjectId;
const appEnv = config.appEnv;

// The typed email goes through the API's own validator (trim, lowercase, one @, 3-320 characters). Display only, unverified.
let email = null;
if (typedEmail !== undefined) {
  const { normalizeTypedEmail } = await import("../dist/accounts/typed-email.js");
  try {
    email = normalizeTypedEmail(typedEmail);
  } catch (error) {
    refuse(error instanceof Error ? error.message : "That email is not acceptable.");
  }
}

const { accountPrincipalFor, uidOfAccountPrincipal } = await import("../dist/accounts/account-principal.js");
const target = positionals[0];
let principal;
if (target.startsWith("firebase:")) {
  // A full principal is accepted only for the configured project.
  principal = uidOfAccountPrincipal(target, projectId) === undefined ? undefined : target;
  if (principal === undefined) refuse(`"${target}" is not a valid principal of the configured project ${projectId}.`);
} else {
  principal = accountPrincipalFor(target, projectId);
  if (principal === undefined) refuse("That is not a valid uid (1-128 characters, no surrounding whitespace, no ':' or '/', no control characters).");
}

if (config.demoPrincipal === undefined) {
  console.log("Note: DEMO_ACCOUNT_UID is not set, so the shared demo account is not recognised here.");
}
// The shared demo account (DEMO_ACCOUNT_UID) never holds a staff role (incident 2026-11-04); the store refuses it as well.
if (config.demoPrincipal !== undefined && principal === config.demoPrincipal) {
  refuse("That is the shared demo account (DEMO_ACCOUNT_UID); it can never hold the admin role.");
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
// The grant marks the account's Firebase email verified (ADR-0002 follow-up 2026-11-19), so it needs Firebase admin access.
if (config.firebaseAdmin === undefined) {
  refuse(
    "Granting admin also marks the account's email verified and needs Firebase admin access: set FIREBASE_ADMIN_SERVICE_ACCOUNT_FILE (or FIREBASE_AUTH_EMULATOR_HOST with the demo project).",
  );
}
console.log(`Target database: host ${host}, port ${port}, database ${database} (APP_ENV=${appEnv}).`);
console.log(`Firebase project: ${projectId} (${config.firebaseAdmin.kind === "emulator" ? `Auth Emulator at ${config.firebaseAdmin.host}` : "service account"}).`);
console.log(`Principal about to be granted admin: ${principal}`);
console.log("Check this is the right person's uid before confirming with --yes.");
if (!confirmed) refuse("Add --yes to confirm this is the right database and account.");

const { default: pg } = await import("pg");
const { DatabaseService, poolOptions } = await import("../dist/database/database.module.js");
const { RoleStore } = await import("../dist/accounts/role-store.js");
const { firebaseAccountsFor } = await import("../dist/accounts/firebase-accounts.js");
const { importStoreKeys } = await import("../dist/config/config.module.js");
try {
  // Proves the Firebase admin key imports (and the store keys), as the server does at start. Names the setting only.
  await importStoreKeys(config);
} catch (error) {
  refuse(error instanceof Error ? error.message : "A key could not be imported.");
}

const pool = new pg.Pool(poolOptions({ ...config, dbPoolMax: 2 }));
pool.on("error", () => {});

let osUser = "unknown";
try {
  osUser = userInfo().username || "unknown";
} catch {
  // Keep "unknown".
}

try {
  const store = new RoleStore(new DatabaseService(pool), config, firebaseAccountsFor(config.firebaseAdmin));
  // actorName in the store cuts `operator:<id>` to 256 characters.
  const outcome = await store.grantAdmin({ kind: "operator", id: osUser }, principal, null, { onlyIfNoActiveAdmin: true, email });
  if (!outcome.ok) {
    console.error(`${outcome.error.message}`);
    // 503: Firebase refused or could not be reached; nothing was written, and trying again later may work.
    process.exitCode = outcome.error.status === 503 ? 1 : 3;
  } else {
    const verification = {
      verified: "Its Firebase email is now verified; the person signs out and in again to pick that up.",
      already_verified: "Its Firebase email was already verified.",
      no_email: "The account has no email, so it could not be verified; it cannot use the admin role until it has a verified email.",
    }[outcome.emailVerification];
    console.log("Note: a signed-in admin's session keeps the old email_verified until its next renewal (within 24 h) or sign-in.");
    console.log(`Granted: admin is now ${outcome.row.state} at revision ${outcome.row.revision} for ${principal}. One audit row was written. ${verification}`);
  }
} catch (thrown) {
  // Drizzle wraps a query's pg error (DrizzleQueryError, with the SQL text and parameters in its message): report the cause.
  const error = thrown?.constructor?.name === "DrizzleQueryError" && thrown.cause ? thrown.cause : thrown;
  // Safe fields only: never the stack, the URL or the config. A pg DatabaseError message comes from the server (for example
  // "password authentication failed for user ...") and holds no password.
  const name = error?.constructor?.name ?? "Error";
  const code = typeof error?.code === "string" || typeof error?.code === "number" ? ` code ${error.code}` : "";
  const detail = name === "DatabaseError" && typeof error.message === "string" ? `: ${error.message}` : "";
  console.error(`The grant failed (${name}${code})${detail}. Nothing is known to be written.`);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
