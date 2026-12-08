import { z } from "zod";

export const CONTACT_CATEGORIES = ["general", "support", "partnership"] as const;
export const CONTACT_STATUSES = ["pending", "sent", "failed"] as const;
export type ContactCategory = (typeof CONTACT_CATEGORIES)[number];

/** The only names a 422 may list; anything else (an unknown client key) is reported as "body". */
export const CONTACT_FIELDS = ["name", "email", "subject", "category", "message", "website"] as const;

const codePoints = (value: string): number => Array.from(value).length;
// Single-line fields refuse every control (CR, LF, tab, NUL), every format character (bidi controls, zero-width) and U+2028/2029.
const SINGLE_LINE_BAD = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
// The message allows \n and \t only (after \r\n is normalised): every other control is refused, \r on its own too.
const MESSAGE_BAD = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
// ASCII dot-atom address: no quoted local part, comma, angle bracket, space or non-ASCII (shortcut: no internationalised addresses).
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

const singleLine = (min: number, max: number) =>
  z
    .string()
    .refine((value) => !SINGLE_LINE_BAD.test(value))
    .transform((value) => value.trim())
    .refine((value) => codePoints(value) >= min && codePoints(value) <= max);

export const contactRequest = z.strictObject({
  name: singleLine(1, 100),
  email: singleLine(3, 254).refine((value) => EMAIL.test(value)),
  subject: singleLine(1, 150),
  category: z.enum(CONTACT_CATEGORIES),
  message: z
    .string()
    .transform((value) => value.replace(/\r\n/g, "\n"))
    .refine((value) => !MESSAGE_BAD.test(value))
    .transform((value) => value.trim())
    .refine((value) => codePoints(value) >= 10 && codePoints(value) <= 3000),
  /** Honeypot: the website renders it hidden. Absent or "" here; a non-empty value is answered before validation. */
  website: z.literal("").optional(),
});
export type ContactRequest = z.infer<typeof contactRequest>;

/** Allowlisted field names of a failed parse; never a value, never a client-chosen key. */
export function invalidFields(error: z.ZodError): string[] {
  const names = new Set<string>();
  for (const issue of error.issues) {
    const head = issue.code === "unrecognized_keys" ? undefined : issue.path[0];
    names.add(typeof head === "string" && (CONTACT_FIELDS as readonly string[]).includes(head) ? head : "body");
  }
  return [...names];
}
