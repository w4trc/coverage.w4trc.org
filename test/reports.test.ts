import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { bulkModerate, insertReport, publicReports, type NewReport } from "../src/worker/lib/reports";
import { ulid } from "../src/worker/lib/util";

const NOW = "2026-12-24T12:00:00.000Z";
let sqlite: DatabaseSync;
let db: D1Database;

/** The parts of D1 these functions use, over an in-memory database, with D1's 100-value limit. */
function fakeD1(s: DatabaseSync): D1Database {
  const prepare = (sql: string) => {
    let args: SQLInputValue[] = [];
    const stmt = {
      bind(...a: SQLInputValue[]) {
        if (a.length > 100) throw new Error("too many SQL variables");
        args = a;
        return stmt;
      },
      all: async () => ({ results: s.prepare(sql).all(...args) }),
    };
    return stmt;
  };
  const batch = async (stmts: ReturnType<typeof prepare>[]) => {
    s.exec("BEGIN");
    try {
      const out = [];
      for (const st of stmts) out.push(await st.all());
      s.exec("COMMIT");
      return out;
    } catch (err) {
      s.exec("ROLLBACK");
      throw err;
    }
  };
  return { prepare, batch } as unknown as D1Database;
}

function addReport(status = "pending", lat = 36.5501, lon = -82.5604): string {
  const id = ulid();
  sqlite
    .prepare(
      `INSERT INTO reports (id, repeater_id, lat, lon, h3_r8, h3_r7, h3_r6, quality, radio_type, antenna_type,
                            location_context, status, submitted_at, ip_hash)
       VALUES (?, 'w4trc-vhf', ?, ?, 'a', 'b', 'c', 3, 'handheld', 'stock', 'outdoors', ?, ?, 'x')`,
    )
    .run(id, lat, lon, status, NOW);
  return id;
}
const count = (sql: string) => (sqlite.prepare(sql).get() as { n: number }).n;

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  for (const f of readdirSync("migrations").sort()) sqlite.exec(readFileSync(`migrations/${f}`, "utf8"));
  sqlite.exec(readFileSync("seeds/w4trc-vhf.sql", "utf8"));
  db = fakeD1(sqlite);
});

describe("bulk moderation", () => {
  it("approves 200 reports at once and logs each one", async () => {
    const ids = Array.from({ length: 200 }, () => addReport());
    const changed = await bulkModerate(db, ids, "approve", "officer@example.org", NOW);
    expect(changed).toHaveLength(200);
    expect(count("SELECT COUNT(*) AS n FROM reports WHERE status = 'approved' AND reviewed_by = 'officer@example.org'")).toBe(200);
    expect(count("SELECT COUNT(DISTINCT report_id) AS n FROM admin_log WHERE action = 'approve'")).toBe(200);
    const row = sqlite.prepare("SELECT detail FROM admin_log LIMIT 1").get() as { detail: string };
    expect(JSON.parse(row.detail)).toEqual({ from: "pending", bulk: true });
  });
  it("leaves reports that already have the status alone", async () => {
    const ids = [addReport("rejected"), addReport("pending")];
    expect(await bulkModerate(db, ids, "reject", "o@example.org", NOW)).toEqual(["w4trc-vhf"]);
    expect(count("SELECT COUNT(*) AS n FROM admin_log")).toBe(1);
  });
  it("deletes only the reports it was given", async () => {
    const ids = Array.from({ length: 150 }, () => addReport("approved"));
    const kept = addReport("approved");
    expect(await bulkModerate(db, [...ids, ulid()], "delete", "o@example.org", NOW)).toHaveLength(150);
    expect(sqlite.prepare("SELECT id FROM reports").all()).toEqual([{ id: kept }]);
    expect(count("SELECT COUNT(*) AS n FROM admin_log WHERE action = 'delete'")).toBe(150);
  });
});

describe("public reports", () => {
  it("rounds locations to 3 decimals and hides unapproved reports", async () => {
    addReport("approved", 36.5504, -82.5604);
    addReport("pending");
    const rows = await publicReports(db, "w4trc-vhf", { south: 36, north: 37, west: -83, east: -82 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ lat: 36.55, lon: -82.56 });
  });
  it("does not reveal the exact spot through a narrow viewport", async () => {
    addReport("approved", 36.5504, -82.5604);
    const exact = { south: 36.5503, north: 36.5505, west: -82.5605, east: -82.5603 };
    expect(await publicReports(db, "w4trc-vhf", exact)).toHaveLength(0);
  });
});

describe("saving a report", () => {
  const make = (over: Partial<NewReport> = {}): NewReport => ({
    id: ulid(), repeater_id: "w4trc-vhf", lat: 36.55, lon: -82.56, h3_r8: "a", h3_r7: "b", h3_r6: "c", quality: 3,
    radio_type: "handheld", antenna_type: "stock", location_context: "outdoors", comment: null, callsign: null,
    submitted_at: NOW, ip_hash: "sender", ...over,
  });
  it("saves a pending report", async () => {
    expect(await insertReport(db, make({ comment: "hi", callsign: "W4ABC" }), 10)).toBe("saved");
    expect(sqlite.prepare("SELECT status, comment, callsign, ip_hash FROM reports").get()).toEqual({
      status: "pending", comment: "hi", callsign: "W4ABC", ip_hash: "sender",
    });
  });
  it("refuses the same spot within ten minutes, but not another repeater or sender", async () => {
    sqlite.exec(readFileSync("seeds/w4trc-uhf.sql", "utf8"));
    await insertReport(db, make(), 10);
    expect(await insertReport(db, make(), 10)).toBe("duplicate");
    expect(await insertReport(db, make({ repeater_id: "w4trc-uhf1" }), 10)).toBe("saved");
    expect(await insertReport(db, make({ ip_hash: "other" }), 10)).toBe("saved");
    expect(await insertReport(db, make({ submitted_at: "2026-12-24T12:11:00.000Z" }), 10)).toBe("saved");
  });
  it("stops at the hourly limit", async () => {
    for (let i = 0; i < 3; i++) expect(await insertReport(db, make({ h3_r8: `cell${i}` }), 3)).toBe("saved");
    expect(await insertReport(db, make({ h3_r8: "cell9" }), 3)).toBe("limited");
    expect(await insertReport(db, make({ h3_r8: "cell9", submitted_at: "2026-12-24T13:00:01.000Z" }), 3)).toBe("saved");
  });
});
