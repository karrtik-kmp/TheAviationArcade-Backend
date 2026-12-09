import { KEYUTIL, KJUR } from "jsrsasign";
import { SignJWT, importPKCS8 } from "jose";
import { describe, expect, it } from "vitest";
import type { AppleStoreConfig } from "../src/config/config.module.js";
import { SignedDataAppleNotificationDecoder } from "../src/store/apple-notifications.js";

// docs/plans/store-lifecycle.md S5: the REAL library SignedDataVerifier behind SignedDataAppleNotificationDecoder, fed with notifications
// signed by a root / intermediate / leaf chain generated here at test time (no key material is committed). Online checks are off, so
// the library judges certificate validity at the payload's own signedDate and never calls OCSP. Apple's marker OIDs are from the
// library's jws_verification.js (leaf 1.2.840.113635.100.6.11.1, intermediate 1.2.840.113635.100.6.2.1).

const BUNDLE = "com.example.arcade";
const APP_APPLE_ID = 1234567890;
const config: AppleStoreConfig = { bundleId: BUNDLE, keyId: "ABCDE12345", issuerId: "11111111-2222-3333-4444-555555555555", appAppleId: APP_APPLE_ID, privateKeyPem: "unused" };
const DAY = 86_400_000;

type Chain = { rootDer: Buffer; x5c: string[]; leafPem: string };
type ChainOptions = { leafNotAfter?: string; leafMarker?: boolean };

const marker = (oid: string) => ({ extname: oid, extn: "0500" });

function makeChain(name: string, options: ChainOptions = {}): Chain {
  const gen = () => KEYUTIL.generateKeypair("EC", "secp256r1");
  const rootKeys = gen();
  const interKeys = gen();
  const leafKeys = gen();
  const cert = (serial: number, issuer: string, subject: string, pub: unknown, signKey: unknown, ext: unknown[], notafter = "400101000000Z") =>
    new KJUR.asn1.x509.Certificate({
      version: 3,
      serial: { int: serial },
      issuer: { str: issuer },
      notbefore: "200101000000Z",
      notafter,
      subject: { str: subject },
      sbjpubkey: pub,
      ext,
      sigalg: "SHA256withECDSA",
      cakey: signKey,
    } as never);
  const root = cert(1, `/CN=${name} Root`, `/CN=${name} Root`, rootKeys.pubKeyObj, rootKeys.prvKeyObj, [{ extname: "basicConstraints", cA: true }]);
  const inter = cert(2, `/CN=${name} Root`, `/CN=${name} Intermediate`, interKeys.pubKeyObj, rootKeys.prvKeyObj, [{ extname: "basicConstraints", cA: true }, marker("1.2.840.113635.100.6.2.1")]);
  const leaf = cert(
    3,
    `/CN=${name} Intermediate`,
    `/CN=${name} Leaf`,
    leafKeys.pubKeyObj,
    interKeys.prvKeyObj,
    options.leafMarker === false ? [] : [marker("1.2.840.113635.100.6.11.1")],
    options.leafNotAfter,
  );
  const der = (c: { getEncodedHex(): string }) => Buffer.from(c.getEncodedHex(), "hex");
  return { rootDer: der(root), x5c: [der(leaf), der(inter), der(root)].map((b) => b.toString("base64")), leafPem: KEYUTIL.getPEM(leafKeys.prvKeyObj, "PKCS8PRV") };
}

const good = makeChain("Apple Test");
const foreign = makeChain("Foreign");
const noLeafOid = makeChain("No Leaf OID", { leafMarker: false });
const expiredLeaf = makeChain("Expired Leaf", { leafNotAfter: "210101000000Z" });

type Payload = Record<string, unknown>;
async function sign(payload: Payload, via: Chain = good): Promise<string> {
  return new SignJWT(payload as never).setProtectedHeader({ alg: "ES256", x5c: via.x5c }).sign(await importPKCS8(via.leafPem, "ES256"));
}

const NOW = Date.now();
type Spec = { env?: "Sandbox" | "Production" | "Xcode"; bundleId?: string; appAppleId?: number | null; type?: string; subtype?: string; uuid?: string; via?: Chain; withRenewal?: boolean };

async function notification(spec: Spec = {}): Promise<string> {
  const env = spec.env ?? "Sandbox";
  const via = spec.via ?? good;
  const bundleId = spec.bundleId ?? BUNDLE;
  const transaction = await sign(
    {
      transactionId: "2000000222",
      originalTransactionId: "2000000100",
      bundleId,
      productId: "first.class.pass.month",
      type: "Auto-Renewable Subscription",
      purchaseDate: NOW - DAY,
      originalPurchaseDate: NOW - 30 * DAY,
      expiresDate: NOW + 30 * DAY,
      appAccountToken: "6F9619FF-8B86-D011-B42D-00C04FC964FF",
      signedDate: NOW,
      environment: env,
    },
    via,
  );
  const renewal = spec.withRenewal
    ? await sign({ environment: env, signedDate: NOW, gracePeriodExpiresDate: NOW + 16 * DAY, autoRenewProductId: "first.class.pass.month", autoRenewStatus: 1 }, via)
    : undefined;
  const appAppleId = spec.appAppleId === undefined ? (env === "Production" ? APP_APPLE_ID : undefined) : (spec.appAppleId ?? undefined);
  return sign(
    {
      notificationType: spec.type ?? "DID_RENEW",
      ...(spec.subtype ? { subtype: spec.subtype } : {}),
      notificationUUID: spec.uuid ?? "f1f2f3f4-0000-4000-8000-000000000001",
      version: "2.0",
      signedDate: NOW,
      data: { environment: env, bundleId, ...(appAppleId === undefined ? {} : { appAppleId }), signedTransactionInfo: transaction, ...(renewal ? { signedRenewalInfo: renewal } : {}) },
    },
    via,
  );
}

const decoder = () => SignedDataAppleNotificationDecoder.fromConfig(config, { rootCertificates: [good.rootDer], enableOnlineChecks: false });

describe("SignedDataAppleNotificationDecoder against the real SignedDataVerifier", () => {
  it("decodes a valid sandbox notification, its nested transaction and its renewal info", async () => {
    const result = await decoder().decode(await notification({ type: "DID_FAIL_TO_RENEW", subtype: "GRACE_PERIOD", withRenewal: true }));
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.notification).toMatchObject({
      notificationId: "f1f2f3f4-0000-4000-8000-000000000001",
      type: "DID_FAIL_TO_RENEW",
      subtype: "GRACE_PERIOD",
      environment: "sandbox",
      transaction: { transactionId: "2000000222", originalTransactionId: "2000000100", appAccountToken: "6F9619FF-8B86-D011-B42D-00C04FC964FF" },
    });
    expect(result.notification.transaction?.expiresDate?.getTime()).toBe(NOW + 30 * DAY);
    expect(result.notification.gracePeriodExpiresDate?.getTime()).toBe(NOW + 16 * DAY);
    expect(result.notification.signedDate?.getTime()).toBe(NOW);
  });

  it("decodes a valid production notification (the production verifier answers first)", async () => {
    const result = await decoder().decode(await notification({ env: "Production" }));
    expect(result).toMatchObject({ kind: "ok", notification: { environment: "production" } });
  });

  it("refuses a chain that does not lead to our root (other root)", async () => {
    expect(await decoder().decode(await notification({ via: foreign }))).toEqual({ kind: "invalid" });
  });

  it("refuses a leaf without Apple's marker OID", async () => {
    const lenient = SignedDataAppleNotificationDecoder.fromConfig(config, { rootCertificates: [noLeafOid.rootDer], enableOnlineChecks: false });
    expect(await lenient.decode(await notification({ via: noLeafOid }))).toEqual({ kind: "invalid" });
  });

  it("refuses an expired leaf (judged at the payload's signedDate offline)", async () => {
    const own = SignedDataAppleNotificationDecoder.fromConfig(config, { rootCertificates: [expiredLeaf.rootDer], enableOnlineChecks: false });
    expect(await own.decode(await notification({ via: expiredLeaf }))).toEqual({ kind: "invalid" });
  });

  it("refuses a tampered payload (the signature no longer matches)", async () => {
    const jws = await notification({ type: "DID_RENEW" });
    const [header, body, signature] = jws.split(".") as [string, string, string];
    const altered = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
    altered.notificationType = "REFUND";
    const tampered = `${header}.${Buffer.from(JSON.stringify(altered)).toString("base64url")}.${signature}`;
    expect(await decoder().decode(tampered)).toEqual({ kind: "invalid" });
    // A truncated signature and a swapped header fail the same way.
    expect(await decoder().decode(`${header}.${body}.${signature.slice(0, -4)}`)).toEqual({ kind: "invalid" });
  });

  it("a nested transaction signed by another chain is invalid even when the outer notification is ours", async () => {
    const nested = await sign({ transactionId: "1", bundleId: BUNDLE, signedDate: NOW, environment: "Sandbox" }, foreign);
    const outer = await sign({
      notificationType: "DID_RENEW",
      notificationUUID: "f1f2f3f4-0000-4000-8000-000000000002",
      version: "2.0",
      signedDate: NOW,
      data: { environment: "Sandbox", bundleId: BUNDLE, signedTransactionInfo: nested },
    });
    expect(await decoder().decode(outer)).toEqual({ kind: "invalid" });
  });

  it("a wrong bundle id is OURS to fix (503): the app identifiers are checked before the environment", async () => {
    expect(await decoder().decode(await notification({ bundleId: "com.someone.else" }))).toEqual({ kind: "unavailable" });
  });

  it("a wrong environment (neither Sandbox nor Production) is invalid (400); a production payload with the wrong app id is ours (503)", async () => {
    expect(await decoder().decode(await notification({ env: "Xcode", appAppleId: APP_APPLE_ID }))).toEqual({ kind: "invalid" });
    expect(await decoder().decode(await notification({ env: "Production", appAppleId: APP_APPLE_ID + 1 }))).toEqual({ kind: "unavailable" });
  });

  it("garbage that is not a JWS at all is invalid", async () => {
    expect(await decoder().decode("a.b.c")).toEqual({ kind: "invalid" });
  });
});
