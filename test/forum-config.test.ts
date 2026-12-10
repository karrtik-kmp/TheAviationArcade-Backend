import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/config.module.js";

const local = {
  APP_ENV: "local",
  DATABASE_URL: "postgres://user:s3cret-pass@127.0.0.1:5433/db",
  FIREBASE_PROJECT_ID: "demo-airplane-games",
  ALLOW_EMULATOR_TOKENS: "true",
};

describe("forum settings", () => {
  it("ASSUMPTION: posting limits are 6 an hour and 30 a day (F-2); the gate defaults off", () => {
    expect(loadConfig(local).forum).toEqual({ participationOpen: false, commentsPerHour: 6, commentsPerDay: 30, reportsPerHour: 20, likesPerHour: 300 });
  });

  it("reads FORUM_PARTICIPATION strictly: on opens it, anything but on or off stops the start", () => {
    expect(loadConfig({ ...local, FORUM_PARTICIPATION: "on" }).forum.participationOpen).toBe(true);
    expect(loadConfig({ ...local, FORUM_PARTICIPATION: "off" }).forum.participationOpen).toBe(false);
    for (const bad of ["true", "ON", "1", "yes"]) expect(() => loadConfig({ ...local, FORUM_PARTICIPATION: bad })).toThrow(/FORUM_PARTICIPATION/);
  });

  it("reads the limits as bounded integers; blank counts as unset", () => {
    expect(loadConfig({ ...local, FORUM_COMMENTS_PER_HOUR: "2", FORUM_COMMENTS_PER_DAY: "4", FORUM_REPORTS_PER_HOUR: "3", FORUM_LIKES_PER_HOUR: "9" }).forum).toMatchObject({
      commentsPerHour: 2,
      commentsPerDay: 4,
      reportsPerHour: 3,
      likesPerHour: 9,
    });
    expect(loadConfig({ ...local, FORUM_COMMENTS_PER_HOUR: "" }).forum.commentsPerHour).toBe(6);
    for (const bad of ["0", "-1", "1.5", "abc", "10001"]) expect(() => loadConfig({ ...local, FORUM_LIKES_PER_HOUR: bad })).toThrow(/FORUM_LIKES_PER_HOUR/);
  });
});
