import { Controller, Get, Injectable, Module, Query } from "@nestjs/common";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { Roles } from "../auth/roles.js";
import { SessionCookieAllowed } from "../auth/session-cookie.decorator.js";
import { ZodValidationPipe } from "../common/zod-validation.pipe.js";
import { AIRPORT_PIN } from "../content/airports/airport-names.js";
import { DatabaseService } from "../database/database.module.js";
import { contentItems } from "../db/schema.js";
import { SkipClientVersion } from "../platform/client-version.js";

const emptyQuery = z.strictObject({});

const MODULES = ["airport-spotter", "code-search", "runway-identifier"] as const;

/** The airport codes an item's `data` uses: answer + wrong codes (Airport Spotter, Runway) or `targets[].code` (Code Search). */
function codesOf(module: string, data: unknown): string[] {
  const d = (data ?? {}) as { answer?: unknown; wrong?: unknown; targets?: unknown };
  const raw = module === "code-search" ? (Array.isArray(d.targets) ? d.targets.map((t) => (t as { code?: unknown } | null)?.code) : []) : [d.answer, ...(Array.isArray(d.wrong) ? d.wrong : [])];
  return raw.filter((c): c is string => typeof c === "string" && c.trim() !== "").map((c) => c.trim().toUpperCase());
}

@Injectable()
export class AirportListService {
  constructor(private readonly database: DatabaseService) {}

  /** T56: every code used by approved items of the three modules, joined with the pinned names; sorted by code. */
  async list() {
    const rows = await this.database.db
      .select({ module: contentItems.module, data: contentItems.data })
      .from(contentItems)
      .where(and(inArray(contentItems.module, [...MODULES]), eq(contentItems.status, "approved")));
    const used = new Map<string, Set<string>>();
    for (const row of rows) for (const code of codesOf(row.module, row.data)) (used.get(code) ?? used.set(code, new Set()).get(code)!).add(row.module);
    const pin = AIRPORT_PIN.airports;
    return {
      source: { snapshot: AIRPORT_PIN.sourceSnapshot, url: AIRPORT_PIN.sourceUrl, license: AIRPORT_PIN.licenseUrl },
      airports: [...used.keys()].sort().map((code) => {
        const hit = Object.hasOwn(pin, code) ? pin[code] : undefined;
        return { code, name: hit?.name ?? null, municipality: hit?.municipality ?? null, country: hit?.country ?? null, modules: [...(used.get(code) as Set<string>)].sort() };
      }),
    };
  }
}

@Roles("admin")
@SkipClientVersion()
@Controller("v1/admin")
export class AirportsController {
  constructor(private readonly airports: AirportListService) {}

  @SessionCookieAllowed()
  @Get("airports")
  list(@Query(new ZodValidationPipe(emptyQuery, "Expected no query parameters.")) _query: Record<string, never>) {
    return this.airports.list();
  }
}

@Module({ controllers: [AirportsController], providers: [AirportListService] })
export class AirportsModule {}
