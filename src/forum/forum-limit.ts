import { Inject, Injectable } from "@nestjs/common";
import { ThrottlerStorage } from "@nestjs/throttler";
import { ApiError } from "../common/errors.js";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Per-account forum limits (docs/plans/community-forum.md section 3.10, F-2 ASSUMPTION), in the shape of ContactLimit: named buckets on the shared
 * throttler store, keyed by principal. Counted BEFORE the write transaction (G13), so a 409 refusal burns one unit; a 422 or a gate refusal
 * never reaches here. The store does not count a refused call. Over a bucket: 429 `rate_limited` with `Retry-After`, `extra.bucket`
 * (`hour` or `day`) and `extra.retryAfterSeconds`.
 */
@Injectable()
export class ForumLimit {
  constructor(
    @Inject(ThrottlerStorage) private readonly storage: ThrottlerStorage,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, "forum">,
  ) {}

  async countComment(principal: string): Promise<void> {
    await this.hit("forum-comment-hour", `forum:comment:hour:${principal}`, HOUR_MS, this.config.forum.commentsPerHour, "hour");
    await this.hit("forum-comment-day", `forum:comment:day:${principal}`, DAY_MS, this.config.forum.commentsPerDay, "day");
  }

  countReport(principal: string): Promise<void> {
    return this.hit("forum-report-hour", `forum:report:hour:${principal}`, HOUR_MS, this.config.forum.reportsPerHour, "hour");
  }

  countLike(principal: string): Promise<void> {
    return this.hit("forum-like-hour", `forum:like:hour:${principal}`, HOUR_MS, this.config.forum.likesPerHour, "hour");
  }

  private async hit(name: string, key: string, windowMs: number, limit: number, bucket: "hour" | "day"): Promise<void> {
    const record = await this.storage.increment(key, windowMs, limit, 0, name);
    if (!record.isBlocked) return;
    const seconds = Math.max(1, Math.ceil(record.timeToBlockExpire));
    throw new ApiError(429, "rate_limited", "Too many forum actions. Retry later.", { "Retry-After": String(seconds) }, { extra: { bucket, retryAfterSeconds: seconds } });
  }
}
