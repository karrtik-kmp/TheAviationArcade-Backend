import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, eq, ne, sql } from "drizzle-orm";
import { ApiError } from "../common/errors.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { DatabaseService } from "../database/database.module.js";
import { contactMessages } from "../db/schema.js";
import { contactRequest, invalidFields } from "./contact-schema.js";
import { CONTACT_MAILER, buildMail } from "./mailer.js";
import type { ContactRow, Mailer } from "./mailer.js";

export const INLINE_TIMEOUT_MS = 8000;
export const MAX_ATTEMPTS = 6;
/** Seconds to wait after failed attempt 1..5: 1 min, 5 min, 30 min, 2 h, 6 h. */
const BACKOFF_SECONDS = [60, 300, 1800, 7200, 21_600];

export type ClaimedRow = ContactRow & { attempts: number };
export type ContactResult = { status: "sent" | "queued" };

/** The short, non-secret reason kept in `last_error`: nodemailer's code and responseCode only, never the message. */
export function errorCode(error: unknown): string {
  const { code, responseCode } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; responseCode?: unknown };
  const parts = [code, responseCode].filter((part) => typeof part === "string" || typeof part === "number").map(String);
  return (parts.join(" ") || "error").slice(0, 64);
}

/**
 * Website contact form (docs/plans/contact-form.md, K3-K5, K7-K8). The message is stored first, then one inline send (8 s cap); the worker
 * retries. Every finishing write is guarded by the claimed attempt number, so a late or duplicate finisher never overwrites a newer one.
 */
@Injectable()
export class ContactService {
  private readonly logger = new Logger("Contact");

  constructor(
    private readonly database: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "smtp" | "contactTo">,
    @Inject(CONTACT_MAILER) private readonly mailer: Mailer,
  ) {}

  async submit(body: unknown): Promise<ContactResult> {
    // The honeypot answers like a queued message and writes nothing (after the limiter, before validation, so a bot learns nothing).
    const website = typeof body === "object" && body !== null ? (body as { website?: unknown }).website : undefined;
    if (typeof website === "string" && website !== "") return { status: "queued" };
    const parsed = contactRequest.safeParse(body);
    if (!parsed.success) {
      throw new ApiError(422, "contact_invalid", "The message is not valid.", {}, { fields: invalidFields(parsed.error) });
    }
    const { name, email, subject, category, message } = parsed.data;
    const configured = this.config.smtp !== undefined;
    // With SMTP on, the row is inserted already leased (attempt 1, due in 5 min) so the worker cannot take it before the inline send.
    const [row] = await this.database.db
      .insert(contactMessages)
      .values({
        category,
        name,
        email,
        subject,
        message,
        attempts: configured ? 1 : 0,
        nextAttemptAt: configured ? sql`now() + interval '5 minutes'` : sql`now()`,
      })
      .returning({ id: contactMessages.id });
    if (!row) throw new Error("contact insert returned no row");
    if (!configured) {
      this.logger.log(`contact id=${row.id} category=${category} status=pending attempt=0`);
      return { status: "queued" };
    }
    const sending = this.attempt({ id: row.id, attempts: 1, category, name, email, subject, message });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), INLINE_TIMEOUT_MS);
    });
    // On a timeout nothing is written here: the send is still running and finishes through the guarded write.
    const outcome = await Promise.race([sending, timeout]).finally(() => clearTimeout(timer));
    return { status: outcome === "sent" ? "sent" : "queued" };
  }

  /** One send for a leased row, then the guarded finishing write. Never rejects. */
  async attempt(row: ClaimedRow): Promise<"sent" | "failed" | "stale"> {
    const smtp = this.config.smtp;
    try {
      if (!smtp) throw new Error("smtp not configured");
      await this.mailer.send(buildMail(smtp, this.config.contactTo, row));
    } catch (error) {
      return this.finish(row, "failed", errorCode(error));
    }
    return this.finish(row, "sent");
  }

  private async finish(row: ClaimedRow, status: "sent" | "failed", lastError?: string): Promise<"sent" | "failed" | "stale"> {
    const guard = and(eq(contactMessages.id, row.id), eq(contactMessages.attempts, row.attempts), ne(contactMessages.status, "sent"));
    try {
      const done =
        status === "sent"
          ? await this.database.db.update(contactMessages).set({ status: "sent", sentAt: sql`now()`, lastError: null }).where(guard).returning({ id: contactMessages.id })
          : await this.database.db
              .update(contactMessages)
              .set({
                status: "failed",
                lastError: lastError ?? "error",
                nextAttemptAt: sql`now() + make_interval(secs => ${BACKOFF_SECONDS[Math.min(row.attempts, BACKOFF_SECONDS.length) - 1] ?? 21_600})`,
              })
              .where(guard)
              .returning({ id: contactMessages.id });
      if (done.length === 0) {
        this.logger.warn(`contact id=${row.id} stale lease`);
        return "stale";
      }
    } catch {
      // The row stays leased and the worker retries it after the lease; nothing about the row is logged.
      this.logger.warn(`contact id=${row.id} status=write_failed attempt=${row.attempts}`);
      return "failed";
    }
    this.logger.log(`contact id=${row.id} category=${row.category} status=${status} attempt=${row.attempts}${lastError ? ` error=${lastError}` : ""}`);
    return status;
  }
}
