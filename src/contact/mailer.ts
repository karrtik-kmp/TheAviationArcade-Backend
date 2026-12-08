import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
import type { SmtpConfig } from "../config/config.module.js";

export const CONTACT_MAILER = Symbol("CONTACT_MAILER");

/** The finished message handed to the transport. Header-safe by construction: every header value was validated single-line. */
export type MailMessage = {
  from: string;
  to: string;
  replyTo: string;
  subject: string;
  text: string;
  messageId: string;
  envelope: { from: string; to: string };
};

export interface Mailer {
  /** Resolves when SMTP accepted the message; rejects otherwise. */
  send(message: MailMessage): Promise<void>;
}

export type ContactRow = { id: number; category: string; name: string; email: string; subject: string; message: string };

/** Name and email go in the body only; Reply-To is the bare validated address. */
export function buildMail(smtp: Pick<SmtpConfig, "from">, to: string, row: ContactRow): MailMessage {
  return {
    from: smtp.from,
    to,
    replyTo: row.email,
    subject: `[Contact: ${row.category}] ${row.subject}`,
    text: `Name: ${row.name}\nEmail: ${row.email}\n\n${row.message}\n`,
    messageId: `<contact-${row.id}@playairplanegames.com>`,
    envelope: { from: smtp.from, to },
  };
}

/** The real transport. Built on first use from the live config, so it is never created while SMTP is unset. */
export class NodemailerMailer implements Mailer {
  private transport: Transporter | undefined;

  constructor(private readonly smtp: () => SmtpConfig | undefined) {}

  async send(message: MailMessage): Promise<void> {
    const smtp = this.smtp();
    if (!smtp) throw new Error("smtp not configured");
    this.transport ??= nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.security === "tls",
      requireTLS: smtp.security !== "tls",
      auth: { user: smtp.user, pass: smtp.password },
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 10_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    await this.transport.sendMail(message);
  }
}
