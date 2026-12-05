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
    const oneLine = (value: string) => value.trim();
    const title = oneLine(raw.title as string);
    const author = oneLine(raw.author as string);
    const category = oneLine(raw.category as string);
    const subcategory = oneLine(raw.subcategory as string);
    const link = oneLine(raw.link as string);
    const description = (raw.description as string).replace(/\r\n?/g, "\n").trim();

    const fields: [string, string, number][] = [
      ["Title", title, LIMITS.title],
      ["Author", author, LIMITS.author],
      ["Category", category, LIMITS.name],
      ["Subcategory", subcategory, LIMITS.name],
      ["Affiliate Link", link, LIMITS.url],
      ["Description", description, LIMITS.description],
    ];
    const bad = fields.find(([, value, max]) => value === "" || value.length > max);
    if (bad) {
      reject(bad[1] === "" ? `${bad[0]} is missing.` : `${bad[0]} is longer than ${bad[2]} characters.`);
      continue;
    }
    // Plain text only (M4): no markup and no control characters in any stored cell; the Description may keep \n and \t.
    if ([title, author, category, subcategory, link, description].some((value) => MARKUP.test(value) || CONTROL.test(value))) {
      reject("A text cell contains markup (<...) or control characters; only plain text is accepted.");
      continue;
    }
    if (/[\n\t]/.test(title + author + category + subcategory)) {
      reject("Title, Author, Category and Subcategory must be one line.");
      continue;
    }
    if (!slugify(category) || !slugify(subcategory)) {
      reject("Category and Subcategory need at least one letter or digit.");
      continue;
    }
    const match = BOOKSHOP_LINK.exec(link);
    if (!match) {
      reject(`The Affiliate Link is not a Bookshop link of the form https://bookshop.org/a/<affiliate id>/<ISBN-13>.`);
      continue;
    }
    const isbn = match[2] as string;
    if (!isbn13Valid(isbn)) {
      reject(`The ISBN ${isbn} in the Affiliate Link fails the ISBN-13 checksum.`);
      continue;
    }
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
    // Rebuilt from its two parts, never the raw cell.
    out.push({ row, title, author, category, subcategory, affiliateUrl: `https://bookshop.org/a/${match[1]}/${isbn}`, isbn, description });
  }
  return { rows: out, issues };
}
