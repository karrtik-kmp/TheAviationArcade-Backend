import { describe, expect, it } from "vitest";
import { checkCategoryName, checkProductText, isbn13Valid, parseBookshopLink, parseBookshopSheet, productSlug, slugify } from "../src/marketplace/bookshop-import.js";
import { SpreadsheetError } from "../src/content/xlsx.js";

const HEADER = ["Title", "Author", "Category", "Subcategory", "Affiliate Link", "Image", "Description"];
const ISBN = "9781452128993"; // Planes Go, from the client's sheet
const widget = (sku: string) => `<script src="https://bookshop.org/widgets.js" data-type="book" data-affiliate-id="3052" data-sku="${sku}"></script>`;
const row = (over: Partial<Record<"title" | "author" | "link" | "image" | "description", string | number | null>> = {}) => [
  over.title ?? "Planes Go",
  over.author ?? "Steve Light ",
  "Books",
  "Kids",
  over.link ?? `https://bookshop.org/a/3052/${ISBN}`,
  over.image ?? widget(ISBN),
  over.description ?? "  First line.\r\n\r\nSecond line.  ",
];

describe("parseBookshopSheet", () => {
  it("reads a good row: trims, keeps newlines, takes the ISBN from the link", () => {
    const { rows, issues } = parseBookshopSheet([HEADER, row()]);
    expect(issues).toEqual([]);
    expect(rows).toEqual([
      { row: 2, title: "Planes Go", author: "Steve Light", category: "Books", subcategory: "Kids", affiliateUrl: `https://bookshop.org/a/3052/${ISBN}`, isbn: ISBN, description: "First line.\n\nSecond line." },
    ]);
  });

  it("never carries the Image cell's markup into a parsed row", () => {
    const { rows } = parseBookshopSheet([HEADER, row()]);
    const json = JSON.stringify(rows);
    expect(json).not.toMatch(/<script|widgets\.js|data-sku/i);
  });

  it.each([
    ["http, not https", `http://bookshop.org/a/3052/${ISBN}`],
    ["another host", `https://bookshop.org.evil.com/a/3052/${ISBN}`],
    ["a trailing path", `https://bookshop.org/a/3052/${ISBN}/x`],
    ["a 10-digit ISBN", "https://bookshop.org/a/3052/1452128995"],
    ["a query string", `https://bookshop.org/a/3052/${ISBN}?x=1`],
  ])("rejects a bad link (%s)", (_name, link) => {
    const { rows, issues } = parseBookshopSheet([HEADER, row({ link })]);
    expect(rows).toEqual([]);
    expect(issues[0]?.message).toMatch(/not a Bookshop link/);
  });

  it("rejects an ISBN that fails the checksum", () => {
    const bad = "9781452128994";
    const { rows, issues } = parseBookshopSheet([HEADER, row({ link: `https://bookshop.org/a/3052/${bad}`, image: widget(bad) })]);
    expect(rows).toEqual([]);
    expect(issues).toEqual([{ row: 2, message: expect.stringMatching(/checksum/) }]);
  });

  it("rejects a data-sku that differs from the link, is missing, or is repeated", () => {
    const other = "9798723301719";
    for (const [image, pattern] of [
      [widget(other), /is not the link's ISBN/],
      ["<script src=\"https://bookshop.org/widgets.js\"></script>", /no data-sku/],
      [widget(ISBN) + widget(ISBN), /more than one data-sku/],
    ] as const) {
      const { rows, issues } = parseBookshopSheet([HEADER, row({ image })]);
      expect(rows).toEqual([]);
      expect(issues[0]?.message).toMatch(pattern);
    }
  });

  it("rejects a repeated ISBN, missing or non-text cells, and skips blank lines", () => {
    const { rows, issues } = parseBookshopSheet([
      HEADER,
      row(),
      [null, null, null, null, null, null, null],
      row(),
      row({ title: "" }),
      row({ author: 12 }),
      row({ title: "Two\nlines" }),
    ]);
    expect(rows.map((r) => r.row)).toEqual([2]);
    expect(issues.map((i) => i.row)).toEqual([4, 5, 6, 7]);
    expect(issues[0]?.message).toMatch(/already on row 2/);
    expect(issues[1]?.message).toMatch(/Title is missing/);
    expect(issues[2]?.message).toMatch(/not text/);
    expect(issues[3]?.message).toMatch(/one line/);
  });

  it.each([
    ["a script in the Description", { description: "Great book <script>alert(1)</script>" }],
    ["a tag in the Title", { title: "<b>Planes</b> Go" }],
    ["an HTML comment in the Author", { author: "<!-- x --> Steve" }],
    ["a control character", { description: "Fine\u0000text" }],
    ["a bidi override", { title: "Planes \u202eoG" }],
  ])("rejects markup or control characters in a stored cell (%s)", (_name, over) => {
    const { rows, issues } = parseBookshopSheet([HEADER, row(over)]);
    expect(rows).toEqual([]);
    expect(issues[0]?.message).toMatch(/plain text/);
  });

  it("keeps a bare < that is not markup", () => {
    expect(parseBookshopSheet([HEADER, row({ description: "For ages < 5.\tTabs stay." })]).rows[0]?.description).toBe("For ages < 5.\tTabs stay.");
  });

  it("refuses a sheet without the header", () => {
    expect(() => parseBookshopSheet([["Title", "Author"], row()])).toThrow(SpreadsheetError);
  });
});

describe("helpers", () => {
  it("checks ISBN-13 checksums", () => {
    expect(isbn13Valid(ISBN)).toBe(true);
    expect(isbn13Valid("9798723301719")).toBe(true);
    expect(isbn13Valid("9781452128990")).toBe(false);
    expect(isbn13Valid("97814521289")).toBe(false);
  });

  it("makes slugs", () => {
    expect(slugify("Coloring Books")).toBe("coloring-books");
    expect(slugify("  Émile's  Planes!! ")).toBe("emile-s-planes");
    expect(productSlug("!!!", ISBN)).toBe(`book-${ISBN}`);
    expect(productSlug("1984", ISBN)).toBe(`book-${ISBN}`);
    expect(productSlug("747 Jumbo", ISBN)).toBe(`747-jumbo-${ISBN}`);
    expect(productSlug("The Wright Brothers: Nose-Diving into History", ISBN)).toBe(`the-wright-brothers-nose-diving-into-history-${ISBN}`);
  });
});

describe("the extracted checks (shared with the staff routes, T51)", () => {
  const LINK = `https://bookshop.org/a/3052/${ISBN}`;
  const good = { title: " Planes Go ", author: "Steve Light ", link: ` ${LINK} `, description: " One.\r\nTwo.\tTab ", category: "Books", subcategory: "Kids" };

  it("checkCategoryName trims and refuses blank, long, multiline, markup, control and slugless names", () => {
    expect(checkCategoryName("  Kids  ")).toEqual({ ok: true, value: "Kids" });
    expect(checkCategoryName("   ")).toMatchObject({ ok: false, message: "Name is missing." });
    expect(checkCategoryName("x".repeat(81))).toMatchObject({ ok: false, message: "Name is longer than 80 characters." });
    expect(checkCategoryName("a\nb")).toMatchObject({ ok: false, message: "The name must be one line." });
    expect(checkCategoryName("a <b>")).toMatchObject({ ok: false, message: expect.stringMatching(/plain text/) });
    expect(checkCategoryName("a\u0000b")).toMatchObject({ ok: false, message: expect.stringMatching(/plain text/) });
    expect(checkCategoryName("!!!")).toMatchObject({ ok: false, message: "The name needs at least one letter or digit." });
  });

  it("checkProductText normalises like the sheet (trim, \\r\\n -> \\n, tab kept) and keeps the sheet's message order", () => {
    expect(checkProductText(good)).toEqual({
      ok: true,
      value: { title: "Planes Go", author: "Steve Light", link: LINK, description: "One.\nTwo.\tTab", category: "Books", subcategory: "Kids" },
    });
    expect(checkProductText({ title: "T", author: "A", link: LINK, description: "D" }).ok).toBe(true); // category cells are optional
    // Length is checked before markup, markup before one-line, one-line before the slug rule (the parser's order).
    expect(checkProductText({ ...good, title: "<b>", author: "" })).toMatchObject({ message: "Author is missing." });
    expect(checkProductText({ ...good, title: "a\nb", description: "<b>" })).toMatchObject({ message: expect.stringMatching(/plain text/) });
    expect(checkProductText({ ...good, title: "a\nb", category: "!!!" })).toMatchObject({ message: "Title, Author, Category and Subcategory must be one line." });
    expect(checkProductText({ ...good, category: "!!!" })).toMatchObject({ message: "Category and Subcategory need at least one letter or digit." });
  });

  it("parseBookshopLink rebuilds the link and refuses shape and checksum failures", () => {
    expect(parseBookshopLink(LINK)).toEqual({ ok: true, value: { affiliateId: "3052", isbn: ISBN, url: LINK } });
    expect(parseBookshopLink(`${LINK}?x=1`)).toMatchObject({ ok: false, message: expect.stringMatching(/not a Bookshop link/) });
    expect(parseBookshopLink("https://bookshop.org/a/3052/9781452128990")).toMatchObject({ ok: false, message: expect.stringMatching(/checksum/) });
  });
});
