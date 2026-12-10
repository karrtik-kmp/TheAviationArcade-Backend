import { describe, expect, it } from "vitest";
import { ApiError } from "../src/common/errors.js";
import { commentCursor, decodeCursor, encodeCursor, idCursor, topicCursor } from "../src/forum/forum-cursor.js";

const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const bad = (raw: string, shape: Parameters<typeof decodeCursor>[1]) => {
  try {
    decodeCursor(raw, shape);
  } catch (error) {
    return error instanceof ApiError ? [error.status, error.code] : "other";
  }
  return "accepted";
};

describe("forum cursors (G8)", () => {
  it("round-trips each shape, keeping the microsecond text key exact", () => {
    expect(decodeCursor(encodeCursor({ s: 42 }), commentCursor)).toEqual({ s: 42 });
    expect(decodeCursor(encodeCursor({ i: 7 }), idCursor)).toEqual({ i: 7 });
    const topic = { a: "2026-12-10 12:00:00.123456+00", i: 9 };
    expect(decodeCursor(encodeCursor(topic), topicCursor)).toEqual(topic);
  });

  it("refuses every malformed form with 400 invalid_request", () => {
    const refused = [400, "invalid_request"];
    expect(bad("", commentCursor)).toEqual(refused);
    expect(bad("not base64 !", commentCursor)).toEqual(refused);
    expect(bad(b64("not json"), commentCursor)).toEqual(refused);
    expect(bad(b64('{"s":0}'), commentCursor)).toEqual(refused);
    expect(bad(b64('{"s":1.5}'), commentCursor)).toEqual(refused);
    expect(bad(b64('{"s":"1"}'), commentCursor)).toEqual(refused);
    expect(bad(b64('{"s":9007199254740993}'), commentCursor)).toEqual(refused);
    expect(bad(b64('{"s":1,"x":2}'), commentCursor)).toEqual(refused);
    expect(bad(b64('{"s":1,"s":2}'), commentCursor)).toEqual(refused);
    expect(bad(b64('{"i":1}'), commentCursor)).toEqual(refused);
    expect(bad(b64('{"a":"yesterday","i":1}'), topicCursor)).toEqual(refused);
    expect(bad(b64("[1]"), commentCursor)).toEqual(refused);
    expect(bad("a".repeat(600), commentCursor)).toEqual(refused);
  });

  it("refuses a cursor that is not in the canonical form we issue (padding, reordered keys)", () => {
    expect(bad(b64('{"i":1,"a":"2026-12-10 12:00:00+00"}'), topicCursor)).toEqual([400, "invalid_request"]);
    expect(bad(encodeCursor({ s: 5 }) + "=", commentCursor)).toEqual([400, "invalid_request"]);
  });
});
