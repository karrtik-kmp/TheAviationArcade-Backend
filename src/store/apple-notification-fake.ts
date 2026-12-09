import type { AppleDecodeResult, AppleNotificationDecoder, DecodedAppleNotification } from "./apple-notifications.js";

/**
 * Test-only decoder: accepts an UNSIGNED JSON fixture instead of a verified Apple JWS, so it must never exist in a real deployment.
 * It refuses to be constructed under APP_ENV=production or with a Firebase project that is not a `demo-` one.
 */
export class FakeAppleNotificationDecoder implements AppleNotificationDecoder {
  constructor(config: { appEnv: string; firebaseProjectId: string }) {
    if (config.appEnv === "production" || !config.firebaseProjectId.startsWith("demo-")) {
      throw new Error("FakeAppleNotificationDecoder is for tests only (demo- Firebase project, never APP_ENV=production).");
    }
  }

  decode(signedPayload: string): Promise<AppleDecodeResult> {
    try {
      const parsed = JSON.parse(Buffer.from(signedPayload.split(".")[1] ?? "", "base64url").toString("utf8")) as {
        result?: "invalid" | "unavailable";
        notification?: Omit<DecodedAppleNotification, "signedDate"> & { signedDate?: string | null };
      };
      if (parsed.result) return Promise.resolve({ kind: parsed.result });
      const n = parsed.notification;
      if (!n) return Promise.resolve({ kind: "invalid" });
      const reviveDate = (value: unknown) => (typeof value === "string" ? new Date(value) : null);
      return Promise.resolve({
        kind: "ok",
        notification: {
          ...n,
          signedDate: reviveDate(n.signedDate),
          gracePeriodExpiresDate: reviveDate(n.gracePeriodExpiresDate),
          transaction: n.transaction ? { ...n.transaction, expiresDate: reviveDate(n.transaction.expiresDate) } : null,
        },
      });
    } catch {
      return Promise.resolve({ kind: "invalid" });
    }
  }
}

/** A fixture payload shaped like a JWS (three base64url segments) that the fake decoder reads. Dates as ISO strings. */
export function fakeApplePayload(body: { result: "invalid" | "unavailable" } | { notification: unknown }): string {
  return `fake.${Buffer.from(JSON.stringify(body)).toString("base64url")}.fake`;
}
