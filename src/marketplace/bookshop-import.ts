import { SpreadsheetError } from "../content/xlsx.js";
import type { SheetRow } from "../content/xlsx.js";

/**
 * Reads the client's Bookshop sheet (docs/plans/marketplace.md, brief marketplace-bookshop-2026-12-04 M2/M5). Pure.
 * The Image column is Bookshop's `<script>` widget snippet: client markup from a spreadsheet, so a trust boundary. Only the 13 digits
 * of its `data-sku` are read, to cross-check the link's ISBN; the cell itself never leaves this function.
 */

export const BOOKSHOP_LINK = /^https:\/\/bookshop\.org\/a\/(\d{1,10})\/(\d{13})$/;
const MARKUP = /<\s*[a-z/!?]/i;
// Control characters except \t and \n (\r is normalised away before this test), plus the line/paragraph separators and bidi
// controls the FAQ refuses too (src/content/documents/faq.ts): invisible, and they reorder or break displayed text.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;
const DATA_SKU = /data-sku\s*=\s*["'](\d{13})["']/g;

export const LIMITS = { title: 300, author: 300, name: 80, description: 10_000, url: 2048 } as const;

export type BookshopRow = {
  row: number;
  title: string;
  author: string;
  category: string;
  subcategory: string;
  affiliateUrl: string;
  isbn: string;
  description: string;
};
export type RowIssue = { row: number; message: string };

const COLUMNS = {
  title: "title",
  author: "author",
  category: "category",
  subcategory: "subcategory",
  link: "affiliate link",
  image: "image",
  description: "description",
} as const;

export function isbn13Valid(isbn: string): boolean {
  if (!/^\d{13}$/.test(isbn)) return false;
  let sum = 0;
  for (let i = 0; i < 13; i += 1) sum += Number(isbn[i]) * (i % 2 === 0 ? 1 : 3);
  return sum % 10 === 0;
}

/** Lower-case ASCII slug: "Coloring Books" -> "coloring-books". */
export function slugify(value: string, max = 80): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.slice(0, max).replace(/-+$/g, "");
}

/** `<title-slug>-<isbn>`: unique because the ISBN is, and always has a letter, so it never looks like an id. Set once at insert. */
export function productSlug(title: string, isbn: string): string {
  const slug = slugify(title, 60);
  return `${/[a-z]/.test(slug) ? slug : "book"}-${isbn}`; // "1984" or "747" alone would read as an id
}

/** The Bookshop affiliate id and ISBN of a stored link, for the website's iframe (M2). */
export function bookshopParts(url: string): { affiliateId: string; isbn: string } | null {
  const match = BOOKSHOP_LINK.exec(url);
  return match ? { affiliateId: match[1] as string, isbn: match[2] as string } : null;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; message: string };

type TextField = { label: string; value: string; max: number };

/** The import's text rules in the import's order: length (all), plain text (all), one line, then a slug-able name. First failure wins. */
function firstTextIssue(fields: TextField[], oneLineLabels: string, oneLine: string[], slugged: string[], slugMessage: string): string | undefined {
  const bad = fields.find((f) => f.value === "" || f.value.length > f.max);
  if (bad) return bad.value === "" ? `${bad.label} is missing.` : `${bad.label} is longer than ${bad.max} characters.`;
  // Plain text only (M4): no markup and no control characters in any stored cell; the Description may keep \n and \t.
  if (fields.some((f) => MARKUP.test(f.value) || CONTROL.test(f.value))) {
    return "A text cell contains markup (<...) or control characters; only plain text is accepted.";
  }
  const lines = fields.filter((f) => oneLine.includes(f.label));
  if (lines.some((f) => /[\n\t]/.test(f.value))) return `${oneLineLabels} must be one line.`;
  if (fields.some((f) => slugged.includes(f.label) && !slugify(f.value))) return slugMessage;
  return undefined;
}

/** A category or subcategory name, as the sheet's Category cell is checked (shared with the staff create and rename routes). */
export function checkCategoryName(raw: string): Checked<string> {
  const name = raw.trim();
  const message = firstTextIssue([{ label: "Name", value: name, max: LIMITS.name }], "The name", ["Name"], ["Name"], "The name needs at least one letter or digit.");
  return message ? { ok: false, message } : { ok: true, value: name };
}

export type ProductTextInput = { title: string; author: string; link: string; description: string; category?: string; subcategory?: string };
export type ProductText = { title: string; author: string; link: string; description: string; category: string; subcategory: string };

/** The sheet's text cells, trimmed and checked (the description keeps \n and \t, `\r\n` becomes `\n`). Category cells are skipped when absent. */
export function checkProductText(input: ProductTextInput): Checked<ProductText> {
  const value: ProductText = {
    title: input.title.trim(),
    author: input.author.trim(),
    category: (input.category ?? "").trim(),
    subcategory: (input.subcategory ?? "").trim(),
    link: input.link.trim(),
    description: input.description.replace(/\r\n?/g, "\n").trim(),
  };
  const fields: TextField[] = [
    { label: "Title", value: value.title, max: LIMITS.title },
    { label: "Author", value: value.author, max: LIMITS.author },
    ...(input.category === undefined ? [] : [{ label: "Category", value: value.category, max: LIMITS.name }]),
    ...(input.subcategory === undefined ? [] : [{ label: "Subcategory", value: value.subcategory, max: LIMITS.name }]),
    { label: "Affiliate Link", value: value.link, max: LIMITS.url },
    { label: "Description", value: value.description, max: LIMITS.description },
  ];
  const message = firstTextIssue(
    fields,
    "Title, Author, Category and Subcategory",
    ["Title", "Author", "Category", "Subcategory"],
    ["Category", "Subcategory"],
    "Category and Subcategory need at least one letter or digit.",
  );
  return message ? { ok: false, message } : { ok: true, value };
}

/** A Bookshop link (already trimmed): shape and ISBN-13 checksum. `url` is rebuilt from the two parts, never the raw text. */
export function parseBookshopLink(link: string): Checked<{ affiliateId: string; isbn: string; url: string }> {
  const match = BOOKSHOP_LINK.exec(link);
  if (!match) return { ok: false, message: "The Affiliate Link is not a Bookshop link of the form https://bookshop.org/a/<affiliate id>/<ISBN-13>." };
  const isbn = match[2] as string;
  if (!isbn13Valid(isbn)) return { ok: false, message: `The ISBN ${isbn} in the Affiliate Link fails the ISBN-13 checksum.` };
  return { ok: true, value: { affiliateId: match[1] as string, isbn, url: `https://bookshop.org/a/${match[1]}/${isbn}` } };
}

export function parseBookshopSheet(rows: readonly SheetRow[]): { rows: BookshopRow[]; issues: RowIssue[] } {
  const first = rows.findIndex((row) => row.some((cell) => typeof cell === "string" && cell.trim() !== ""));
  const header = first < 0 ? [] : (rows[first] ?? []).map((cell) => (typeof cell === "string" ? cell.trim().toLowerCase() : ""));
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([key, name]) => [key, header.indexOf(name)])) as Record<keyof typeof COLUMNS, number>;
  if (Object.values(at).some((index) => index < 0)) {
    throw new SpreadsheetError('The first row must be the header "Title", "Author", "Category", "Subcategory", "Affiliate Link", "Image", "Description".');
  }

  const out: BookshopRow[] = [];
  const issues: RowIssue[] = [];
  const seen = new Map<string, number>();
  for (let index = first + 1; index < rows.length; index += 1) {
    const cells = rows[index] ?? [];
    const row = index + 1;
    if (cells.every((cell) => cell === null || (typeof cell === "string" && cell.trim() === ""))) continue;
    const reject = (message: string) => issues.push({ row, message });

    const text = (key: keyof typeof COLUMNS): string | undefined => {
      const cell = cells[at[key]];
      if (cell === null || cell === undefined) return "";
      return typeof cell === "string" ? cell : undefined;
    };
    const raw = { title: text("title"), author: text("author"), category: text("category"), subcategory: text("subcategory"), link: text("link"), image: text("image"), description: text("description") };
    const notText = Object.entries(raw).find(([, value]) => value === undefined);
    if (notText) {
      reject(`The ${COLUMNS[notText[0] as keyof typeof COLUMNS]} cell is not text.`);
      continue;
    }
    const checked = checkProductText({
      title: raw.title as string,
      author: raw.author as string,
      category: raw.category as string,
      subcategory: raw.subcategory as string,
      link: raw.link as string,
      description: raw.description as string,
    });
    if (!checked.ok) {
      reject(checked.message);
      continue;
    }
    const { title, author, category, subcategory, description } = checked.value;
    const parsedLink = parseBookshopLink(checked.value.link);
    if (!parsedLink.ok) {
      reject(parsedLink.message);
      continue;
    }
    const { isbn } = parsedLink.value;
    const skus = [...(raw.image as string).matchAll(DATA_SKU)].map((m) => m[1]);
    if (skus.length !== 1 || skus[0] !== isbn) {
      reject(skus.length === 0 ? "The Image cell has no data-sku." : skus.length > 1 ? "The Image cell has more than one data-sku." : `The Image cell's data-sku ${skus[0]} is not the link's ISBN ${isbn}.`);
      continue;
    }
    const earlier = seen.get(isbn);
    if (earlier !== undefined) {
      reject(`ISBN ${isbn} is already on row ${earlier}.`);
      continue;
    }
    seen.set(isbn, row);
    // The link is rebuilt from its two parts, never the raw cell.
    out.push({ row, title, author, category, subcategory, affiliateUrl: parsedLink.value.url, isbn, description });
  }
  return { rows: out, issues };
}
