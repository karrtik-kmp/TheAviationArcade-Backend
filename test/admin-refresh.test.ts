import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionContext } from "@nestjs/common";
import { ThrottlerStorage } from "@nestjs/throttler";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterAll, describe, expect, it } from "vitest";
import { InternalOnlyGuard, internalAccess, internalRequestAllowed } from "../src/admin-refresh/internal-access.js";
import { decodeEnvelope, decodeToken, hashToken } from "../src/admin-refresh/token.js";
import { APP_CONFIG, loadConfig } from "../src/config/config.module.js";
import type { AppConfig } from "../src/config/config.module.js";

// No database. docs/plans/admin-session-refresh.md R2, R3 (shapes), R6 (access), and the key file setting.

const KEY = "unit-internal-key-0123456789-abcdefghij";
const DIGEST = createHash("sha256").update(KEY, "utf8").digest();

const req = (over: { remoteAddress?: string | undefined; headers?: Record<string, string> } = {}) =>
  ({ socket: { remoteAddress: "remoteAddress" in over ? over.remoteAddress : "127.0.0.1" }, headers: { "x-internal-key": KEY, ...over.headers } }) as never;

describe("internalRequestAllowed (R6)", () => {
  it("passes only a loopback socket with no proxy header and the right key", () => {
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) expect(internalRequestAllowed(req({ remoteAddress: address }), DIGEST), address).toBe(true);
  });

  it("refuses a non-loopback or unknown socket address", () => {
    for (const address of ["10.0.0.5", "203.0.113.9", "::ffff:10.0.0.5", "127.0.0.2", "::2", "localhost", "", undefined]) {
      expect(internalRequestAllowed(req({ remoteAddress: address }), DIGEST), String(address)).toBe(false);
    }
  });

  it("refuses X-Forwarded-For, X-Real-IP and Forwarded, even empty", () => {
    for (const name of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
      for (const value of ["1.2.3.4", ""]) expect(internalRequestAllowed(req({ headers: { [name]: value } }), DIGEST), `${name}=${value}`).toBe(false);
    }
  });

  it("refuses a missing, wrong, truncated or longer key, and any key when none is configured", () => {
    expect(internalRequestAllowed({ socket: { remoteAddress: "127.0.0.1" }, headers: {} } as never, DIGEST)).toBe(false);
    for (const key of ["", "x", KEY.slice(0, -1), `${KEY}!`, KEY.toUpperCase()]) {
      expect(internalRequestAllowed(req({ headers: { "x-internal-key": key } }), DIGEST), key).toBe(false);
    }
    expect(internalRequestAllowed(req(), undefined)).toBe(false);
    // A repeated header arrives as a comma-joined string and never equals the key.
    expect(internalRequestAllowed(req({ headers: { "x-internal-key": `${KEY}, ${KEY}` } }), DIGEST)).toBe(false);
  });
});

describe("the route guard repeats the check (second layer)", () => {
  const context = (request: unknown): ExecutionContext => ({ switchToHttp: () => ({ getRequest: () => request }) }) as ExecutionContext;
  const guard = new InternalOnlyGuard({ adminRefreshInternalKeyDigest: DIGEST } as AppConfig);

  it("lets a good request through and answers 404 not_found to any failure", () => {
    expect(guard.canActivate(context(req()))).toBe(true);
    for (const bad of [req({ remoteAddress: "10.0.0.5" }), req({ headers: { "x-forwarded-for": "1.1.1.1" } }), req({ headers: { "x-internal-key": "no" } })]) {
      expect(() => guard.canActivate(context(bad))).toThrowError(expect.objectContaining({ status: 404, code: "not_found" }));
    }
    expect(() => new InternalOnlyGuard({} as AppConfig).canActivate(context(req()))).toThrowError(expect.objectContaining({ status: 404 }));
  });
});

describe("internalAccess middleware", () => {
  const hits: string[] = [];
  const storage = {
    async increment(key: string) {
      hits.push(key);
      return { totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 };
    },
  };
  const app = {
    get: (token: unknown) => (token === APP_CONFIG ? { adminRefreshInternalKeyDigest: DIGEST } : token === ThrottlerStorage ? storage : undefined),
  } as unknown as NestExpressApplication;

  const run = (request: unknown) =>
    new Promise<unknown>((resolve) => {
      internalAccess(app)(request as never, {} as never, (error?: unknown) => resolve(error));
    });

  it("passes a good request and counts it once in the internal bucket", async () => {
    hits.length = 0;
    const request = req();
    expect(await run(request)).toBeUndefined();
    expect(hits).toEqual(["default:internal:admin-refresh"]);
  });

  it("answers a non-loopback socket and a proxy header with 404 and counts neither", async () => {
    hits.length = 0;
    expect(await run(req({ remoteAddress: "198.51.100.7" }))).toMatchObject({ status: 404, code: "not_found" });
    expect(await run(req({ headers: { "x-real-ip": "198.51.100.7" } }))).toMatchObject({ status: 404 });
    expect(hits).toEqual([]);
  });
});

describe("token and envelope shapes", () => {
  it("decodes only a canonical 43-character base64url token and hashes its decoded bytes", () => {
    const bytes = randomBytes(32);
    const token = bytes.toString("base64url");
    expect(token).toHaveLength(43);
    expect(decodeToken(token)?.equals(bytes)).toBe(true);
    expect(hashToken(bytes).toString("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));
    // The last character carries only 4 bits: a spelling that is not what the bytes encode to is refused.
    expect(decodeToken("A".repeat(43))?.equals(Buffer.alloc(32))).toBe(true);
    expect(decodeToken(`${"A".repeat(42)}B`)).toBeUndefined(); // "B" sets a spare bit: the same 32 bytes as all A, spelled differently
    expect(decodeToken(token.slice(1))).toBeUndefined();
    expect(decodeToken(`${token}=`)).toBeUndefined();
    expect(decodeToken(token.replace(/.$/, "+"))).toBeUndefined();
  });

  it("accepts envelopes of 1 to 4096 bytes in canonical base64url only", () => {
    expect(decodeEnvelope(randomBytes(1).toString("base64url"))).toHaveLength(1);
    expect(decodeEnvelope(randomBytes(4096).toString("base64url"))).toHaveLength(4096);
    expect(decodeEnvelope(randomBytes(4097).toString("base64url"))).toBeUndefined();
    expect(decodeEnvelope("")).toBeUndefined();
    expect(decodeEnvelope("AB")).toBeUndefined(); // decodes to one byte that re-encodes as "AA"
    expect(decodeEnvelope("AAAA==")).toBeUndefined();
    expect(decodeEnvelope("a+b/")).toBeUndefined();
    expect(decodeEnvelope("A")).toBeUndefined(); // a single character is not a whole byte
  });
});

describe("ADMIN_REFRESH_INTERNAL_KEY_FILE", () => {
  const dir = mkdtempSync(join(tmpdir(), "ar-key-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const env = (file?: string): NodeJS.ProcessEnv => ({
    APP_ENV: "test",
    DATABASE_URL: "postgres://u:p@127.0.0.1:5433/airplane_games_test",
    FIREBASE_PROJECT_ID: "demo-airplane-games",
    ...(file === undefined ? {} : { ADMIN_REFRESH_INTERNAL_KEY_FILE: file }),
  });
  const keyFile = (name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const config = (file?: string): AppConfig => loadConfig(env(file));

  it("is off when unset or blank", () => {
    expect(config().adminRefreshInternalKeyDigest).toBeUndefined();
    expect(config("   ").adminRefreshInternalKeyDigest).toBeUndefined();
  });

  it("keeps only the SHA-256 of the trimmed key", () => {
    const key = randomBytes(32).toString("base64");
    const digest = config(keyFile("good", `${key}\r\n`)).adminRefreshInternalKeyDigest;
    expect(digest?.equals(createHash("sha256").update(key, "utf8").digest())).toBe(true);
    expect(JSON.stringify(config(keyFile("good2", key)))).not.toContain(key);
  });

  it("stops the start for a missing file, a key under 32 bytes after trimming, and a file inside the repo, naming the setting only", () => {
    const short = keyFile("short", `${"k".repeat(31)}\n\n`);
    const missing = join(dir, "missing");
    for (const file of [short, missing, keyFile("empty", "  \n")]) {
      let message = "";
      try {
        config(file);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, file).toContain("ADMIN_REFRESH_INTERNAL_KEY_FILE");
      expect(message).not.toContain(dir);
      expect(message).not.toContain("kkkk");
    }
    // 32 bytes exactly is enough.
    expect(config(keyFile("exact", "k".repeat(32))).adminRefreshInternalKeyDigest).toBeDefined();
    expect(() => config("package.json")).toThrowError(/ADMIN_REFRESH_INTERNAL_KEY_FILE/);
  });
});
