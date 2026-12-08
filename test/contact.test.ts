import nodemailer from "nodemailer";
import { describe, expect, it } from "vitest";
import { CONTACT_CATEGORIES, contactRequest, invalidFields } from "../src/contact/contact-schema.js";
import { errorCode } from "../src/contact/contact.service.js";
import { buildMail } from "../src/contact/mailer.js";

// docs/plans/contact-form.md K7/K8: validation and the built mail. No database.

const valid = { name: "Ada Lovelace", email: "ada@example.com", subject: "Hello", category: "general", message: "A message of ten or more." };
const check = (patch: Record<string, unknown>) => contactRequest.safeParse({ ...valid, ...patch });

describe("contact validation", () => {
  it("accepts a valid body and trims, with the honeypot absent or empty", () => {
    expect(contactRequest.parse({ ...valid, name: "  Ada  ", website: "" })).toMatchObject({ name: "Ada" });
    expect(check({}).success).toBe(true);
  });

  it.each([
    ["CR in the name", { name: "a\rb" }],
    ["LF in the name", { name: "a\nBcc: x@y.co" }],
    ["tab in the subject", { subject: "a\tb" }],
    ["NUL in the subject", { subject: "a\u0000b" }],
    ["bidi override in the name", { name: "a‮b" }],
    ["zero-width joiner in the subject", { subject: "a‍b" }],
    ["U+2028 in the subject", { subject: "a b" }],
    ["U+2029 in the name", { name: "a b" }],
    ["empty name", { name: "   " }],
    ["name over 100 code points", { name: "x".repeat(101) }],
    ["subject over 150", { subject: "x".repeat(151) }],
    ["quoted local part", { email: '"a b"@example.com' }],
    ["two addresses", { email: "a@b.co,c@d.co" }],
    ["trailing angle bracket", { email: "a@b.co>" }],
    ["CRLF in the email", { email: "a@b.co\r\nBcc: x@y.co" }],
    ["no domain dot", { email: "a@localhost" }],
    ["bad category", { category: "sales" }],
    ["message under 10", { message: "short" }],
    ["message over 3000", { message: "x".repeat(3001) }],
    ["BEL in the message", { message: "ten chars or more\u0007" }],
    ["NUL in the message", { message: "ten chars or more\u0000" }],
    ["lone CR in the message", { message: "ten chars\rmore than ten" }],
    ["a non-empty honeypot value reaching the schema", { website: "x" }],
  ])("refuses %s", (_label, patch) => {
    expect(check(patch).success).toBe(false);
  });

  it("the message keeps \n and \t and normalises \r\n", () => {
    expect(check({ message: "line one\r\nline\ttwo\nline three" }).data?.message).toBe("line one\nline\ttwo\nline three");
  });

  it("counts code points: 3000 emoji pass, 3001 do not", () => {
    expect(check({ message: "😀".repeat(3000) }).success).toBe(true);
    expect(check({ message: "😀".repeat(3001) }).success).toBe(false);
  });

  it("names only allowlisted fields, maps an unknown key to body, and never echoes a value", () => {
    const unknownKey = contactRequest.safeParse({ ...valid, ["SECRET-key"]: "SECRET-value" });
    expect(invalidFields(unknownKey.error!)).toEqual(["body"]);
    const several = contactRequest.safeParse({ ...valid, name: "SECRET\r\n", category: "SECRET" });
    expect(invalidFields(several.error!).sort()).toEqual(["category", "name"]);
    expect(JSON.stringify(invalidFields(several.error!))).not.toContain("SECRET");
    expect(invalidFields(contactRequest.safeParse("SECRET").error!)).toEqual(["body"]);
  });

  it("the categories match the plan", () => {
    expect([...CONTACT_CATEGORIES]).toEqual(["general", "support", "partnership"]);
  });
});

describe("contact mail", () => {
  const row = { id: 42, category: "support", name: "Ada Lovelace", email: "ada@example.com", subject: "Hello there", message: "Line one\nLine two" };
  const mail = buildMail({ from: "noreply@playairplanegames.com" }, "atc@playairplanegames.com", row);

  it("has the fixed From and To, the bare Reply-To, the stable Message-ID and an explicit envelope", () => {
    expect(mail).toMatchObject({
      from: "noreply@playairplanegames.com",
      to: "atc@playairplanegames.com",
      replyTo: "ada@example.com",
      subject: "[Contact: support] Hello there",
      messageId: "<contact-42@playairplanegames.com>",
      envelope: { from: "noreply@playairplanegames.com", to: "atc@playairplanegames.com" },
    });
    expect(mail.text).toBe("Name: Ada Lovelace\nEmail: ada@example.com\n\nLine one\nLine two\n");
  });

  it("builds a MIME message with exactly the expected headers and no injected header", async () => {
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
    const info = await transport.sendMail(mail);
    const raw = (info.message as Buffer).toString("utf8");
    const headers = raw.split("\n\n")[0]!;
    expect(headers).toMatch(/^From: noreply@playairplanegames\.com$/m);
    expect(headers).toMatch(/^To: atc@playairplanegames\.com$/m);
    expect(headers).toMatch(/^Reply-To: ada@example\.com$/m);
    expect(headers).toMatch(/^Subject: \[Contact: support\] Hello there$/m);
    expect(headers).toMatch(/^Message-ID: <contact-42@playairplanegames\.com>$/m);
    expect(headers).not.toMatch(/^(Bcc|Cc):/im);
  });

  it("the validator refuses the header-injection inputs before any mail is built", () => {
    for (const patch of [{ name: "a\r\nBcc: evil@example.com" }, { subject: "a\r\nBcc: evil@example.com" }, { email: "a@b.co\r\nBcc: evil@example.com" }]) {
      expect(check(patch).success).toBe(false);
    }
  });
});

describe("contact error code", () => {
  it("keeps nodemailer's code and responseCode only, truncated to 64, never the message", () => {
    expect(errorCode({ code: "EENVELOPE", responseCode: 550, message: "SENTINEL" })).toBe("EENVELOPE 550");
    expect(errorCode(new Error("SENTINEL"))).toBe("error");
    expect(errorCode({ code: "x".repeat(100) })).toHaveLength(64);
    expect(errorCode(undefined)).toBe("error");
  });
});
