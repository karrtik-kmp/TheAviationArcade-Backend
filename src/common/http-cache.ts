import { createHash } from "node:crypto";
import type { Request, Response } from "express";

/**
 * RFC 9110 `If-None-Match` for a GET: `*` matches any current representation, otherwise any listed tag equal to `etag`
 * under WEAK comparison (a `W/` prefix is ignored) matches. `etag` is the quoted strong tag we sent.
 */
export function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const value = header.trim();
  if (value === "*") return true;
  return value.split(",").some((part) => part.trim().replace(/^W\//, "") === etag);
}

/** 200 with a strong sha256 ETag and the given `Cache-Control`, or 304 (repeating both headers) when `If-None-Match` hits it. */
export function sendCacheable(req: Request, res: Response, body: unknown, cacheControl: string): void {
  const text = JSON.stringify(body);
  const etag = `"${createHash("sha256").update(text).digest("hex")}"`;
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("ETag", etag);
  if (ifNoneMatchHits(req.header("if-none-match"), etag)) {
    res.status(304).end();
    return;
  }
  res.status(200).type("application/json").send(text);
}
