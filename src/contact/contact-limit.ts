import { Inject, Injectable } from "@nestjs/common";
import { ThrottlerStorage } from "@nestjs/throttler";
import { ApiError } from "../common/errors.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { ipBucket } from "../platform/ip-bucket.js";

const WINDOW_MS = 60 * 60 * 1000;

/**
 * Contact form limits (docs/plans/contact-form.md K5), same mechanism as GuestCreationLimit: the visitor's IP bucket first, then one global
 * counter, both in the shared throttler store over one hour. Counted before validation, so invalid bodies count. The store does not count
 * a refused call, so a flooding IP never uses up the global cap. Over either: 429 rate_limited with Retry-After.
 */
@Injectable()
export class ContactLimit {
  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "contactPerIpPerHour" | "contactGlobalPerHour">,
  ) {}

  async count(ip: string | undefined): Promise<void> {
    await this.hit(`contact-ip`, `contact:ip:${ipBucket(ip)}`, this.config.contactPerIpPerHour);
    await this.hit(`contact-global`, "contact:global", this.config.contactGlobalPerHour);
  }

  private async hit(name: string, key: string, limit: number): Promise<void> {
    const record = await this.storage.increment(key, WINDOW_MS, limit, 0, name);
    if (record.isBlocked) {
      const seconds = Math.max(1, Math.ceil(record.timeToBlockExpire));
      throw new ApiError(429, "rate_limited", "Too many messages. Retry later.", { "Retry-After": String(seconds) });
    }
  }
}
