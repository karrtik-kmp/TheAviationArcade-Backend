import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { NextFunction, Request, Response } from "express";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type * as YamlModule from "yaml";

/**
 * Swagger UI for docs/openapi.yaml, served same-origin under /docs/ (config API_DOCS). Local by default; on the hosted dev backend only
 * with an explicit API_DOCS=true on a _dev database and a loopback HOST, behind the proxy that strips /api (so it is /api/docs/
 * there); never production (config refuses it). "Try it out" then needs no CORS and no change to the global CSP: the page loads only
 * its own files, no inline script. Every reference in the page is relative so it works under any prefix.
 *
 * It is a plain middleware, not a Nest controller, so it adds no route (the route-count tests stay as they are). Consequences, both
 * deliberate: docs requests are not throttled (not a Nest route; they are static in-memory buffers, accepted for dev by ruling
 * 2026-11-17) and the request log shows route "(unmatched)". Only the exact paths below answer, GET and HEAD only; everything else
 * falls through to the global filter's 404. The page is at /docs/ only; /docs redirects to it (relative Location, so a proxy prefix
 * is kept).
 *
 * The served spec hides the Admin's internal routes (hideInternalApi); the file on disk keeps them.
 *
 * swagger-ui-dist is a dependency: it is resolved only here, only when docs are on, and never imported at module load.
 */

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Airplane Games API</title>
<link rel="stylesheet" href="swagger-ui.css">
</head>
<body>
<div id="swagger-ui"></div>
<script src="swagger-ui-bundle.js"></script>
<script src="init.js"></script>
</body>
</html>
`;

// Options checked against swagger-ui 5.34.1 (docs/usage/configuration): url, dom_id, presets, layout, validatorUrl (null = no
// validator badge, no call to a third party), queryConfigEnabled (false = a link cannot inject config such as another spec url),
// persistAuthorization (false = a pasted token is not kept in browser storage), deepLinking.
const INIT_JS = `window.ui = SwaggerUIBundle({
  url: "openapi.yaml",
  dom_id: "#swagger-ui",
  presets: [SwaggerUIBundle.presets.apis],
  layout: "BaseLayout",
  validatorUrl: null,
  queryConfigEnabled: false,
  persistAuthorization: false,
  deepLinking: true,
});
`;

/** Drops a trailing `//# sourceMappingURL=` / `/*# sourceMappingURL= *\/` comment: the map is not served, so devtools would only 404. */
function stripSourceMap(text: string): string {
  return text.replace(/\n?(?:\/\/# sourceMappingURL=[^\n]*|\/\*# sourceMappingURL=[^\n]*?\*\/)\s*$/, "\n");
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
const SCHEMA_REF = /^#\/components\/schemas\/([^/]+)/;

function collectSchemaRefs(node: unknown, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectSchemaRefs(item, into);
  } else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") {
        const name = SCHEMA_REF.exec(value)?.[1];
        if (name !== undefined) into.add(name);
      } else collectSchemaRefs(value, into);
    }
  }
}

/**
 * The spec served to the hosted dev docs without the Admin's internal routes (docs/plans/admin-session-refresh.md R6): every operation
 * tagged `internal` (and a path left with none), the `internal` tag, the `internalKey` security scheme and every schema only those
 * operations used. docs/openapi.yaml on disk is untouched. Done once, at load.
 *
 * `yaml` is resolved here, only when docs are on (like swagger-ui-dist); it is pinned in package.json.
 */
export function hideInternalApi(specText: string): string {
  const { parse, stringify } = createRequire(import.meta.url)("yaml") as typeof YamlModule;
  const spec = parse(specText) as Record<string, any>;
  const removed: unknown[] = [];
  for (const [path, item] of Object.entries<Record<string, any>>(spec.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      if (item[method]?.tags?.includes("internal")) {
        removed.push(item[method]);
        delete item[method];
      }
    }
    if (!HTTP_METHODS.some((method) => item[method] !== undefined)) delete spec.paths[path];
  }
  if (Array.isArray(spec.tags)) spec.tags = spec.tags.filter((tag: { name?: string }) => tag.name !== "internal");
  delete spec.components?.securitySchemes?.internalKey;
  // Schemas the removed operations reached (through other schemas too), dropped unless something that stays still reaches them.
  const schemas: Record<string, unknown> = spec.components?.schemas ?? {};
  const candidates = new Set<string>();
  collectSchemaRefs(removed, candidates);
  for (let grew = true; grew; ) {
    grew = false;
    for (const name of [...candidates]) {
      const more = new Set<string>();
      collectSchemaRefs(schemas[name], more);
      for (const next of more) if (!candidates.has(next)) (candidates.add(next), (grew = true));
    }
  }
  // A candidate reached from what stays is kept, and so is whatever it reaches: repeat until nothing more is rescued.
  for (let rescued = true; rescued; ) {
    rescued = false;
    const staying = { ...spec, components: { ...spec.components, schemas: Object.fromEntries(Object.entries(schemas).filter(([name]) => !candidates.has(name))) } };
    const reached = new Set<string>();
    collectSchemaRefs(staying, reached);
    for (const name of [...candidates]) {
      if (reached.has(name)) {
        candidates.delete(name);
        rescued = true;
      }
    }
  }
  for (const name of candidates) delete schemas[name];
  return stringify(spec, { lineWidth: 0 });
}

export function mountApiDocs(app: NestExpressApplication, options: { specPath: string }): void {
  let dist: string;
  try {
    dist = dirname(createRequire(import.meta.url).resolve("swagger-ui-dist/package.json"));
  } catch {
    throw new Error("API_DOCS is on but swagger-ui-dist is not installed (it is a dependency; run npm install)");
  }
  if (!existsSync(options.specPath)) {
    throw new Error(`API_DOCS is on but docs/openapi.yaml is missing at ${options.specPath}`);
  }
  const files = new Map<string, { type: string; body: Buffer }>([
    ["/docs/", { type: "text/html; charset=utf-8", body: Buffer.from(PAGE) }],
    ["/docs/init.js", { type: "text/javascript; charset=utf-8", body: Buffer.from(INIT_JS) }],
    ["/docs/swagger-ui.css", { type: "text/css; charset=utf-8", body: Buffer.from(stripSourceMap(readFileSync(join(dist, "swagger-ui.css"), "utf8"))) }],
    ["/docs/swagger-ui-bundle.js", { type: "text/javascript; charset=utf-8", body: Buffer.from(stripSourceMap(readFileSync(join(dist, "swagger-ui-bundle.js"), "utf8"))) }],
    ["/docs/openapi.yaml", { type: "application/yaml; charset=utf-8", body: Buffer.from(hideInternalApi(readFileSync(options.specPath, "utf8"))) }],
  ]);
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.path === "/docs") {
      // Relative Location resolves to /docs/ here and /api/docs/ behind the proxy. Set by hand, not res.redirect (absolute-ises/encodes).
      res.status(302);
      res.setHeader("Location", "docs/");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", 0);
      res.end();
      return;
    }
    const file = files.get(req.path);
    if (!file) return next();
    res.status(200);
    res.setHeader("Content-Type", file.type);
    res.setHeader("Content-Length", file.body.length);
    res.setHeader("Cache-Control", "no-store");
    res.end(req.method === "HEAD" ? undefined : file.body);
  });
}
