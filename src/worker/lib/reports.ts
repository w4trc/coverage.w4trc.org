import type { Bbox } from "./util";

/** D1 accepts at most 100 bound values per query, so long id lists are split up. */
const IDS_PER_QUERY = 90;

export type BulkActionName = "approve" | "reject" | "delete";

/**
 * Approves, rejects or deletes many reports in one transaction and logs each one.
 * Reports that already have the new status are left alone and not logged.
 * Returns the repeater id of every report that changed.
 */
export async function bulkModerate(
  db: D1Database,
  ids: string[],
  action: BulkActionName,
  adminEmail: string,
  now: string,
): Promise<string[]> {
  const unique = [...new Set(ids)];
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < unique.length; i += IDS_PER_QUERY) {
    const chunk = unique.slice(i, i + IDS_PER_QUERY);
    const marks = chunk.map(() => "?").join(",");
    const status = action === "approve" ? "approved" : action === "reject" ? "rejected" : null;
    const where = status ? `id IN (${marks}) AND status <> ?` : `id IN (${marks})`;
    const whereArgs = status ? [...chunk, status] : chunk;
    // The log row is written first, while the old status is still there to record.
    stmts.push(
      db
        .prepare(
          `INSERT INTO admin_log (at, admin_email, action, report_id, repeater_id, detail)
           SELECT ?, ?, ?, id, repeater_id, json_object('from', status, 'bulk', json('true')) FROM reports WHERE ${where}`,
        )
        .bind(now, adminEmail, action, ...whereArgs),
      status
        ? db
            .prepare(`UPDATE reports SET status = ?, reviewed_at = ?, reviewed_by = ? WHERE ${where} RETURNING repeater_id`)
            .bind(status, now, adminEmail, ...whereArgs)
        : db.prepare(`DELETE FROM reports WHERE ${where} RETURNING repeater_id`).bind(...whereArgs),
    );
  }
  const done = await db.batch<{ repeater_id: string }>(stmts);
  return done.filter((_, i) => i % 2 === 1).flatMap((r) => r.results.map((x) => x.repeater_id));
}

/**
 * Approved reports inside a viewport, as the public sees them. Locations are rounded to
 * 3 decimals (about 360 ft) so a report does not point at a house. The viewport is compared
 * with the rounded values too, or narrow viewports could be used to find the exact spot.
 */
export async function publicReports(db: D1Database, repeaterId: string, bbox: Bbox) {
  const { results } = await db
    .prepare(
      `SELECT id, ROUND(lat, 3) AS lat, ROUND(lon, 3) AS lon, quality, radio_type, antenna_type,
              location_context, comment, submitted_at
         FROM reports
        WHERE repeater_id = ? AND status = 'approved'
          AND ROUND(lat, 3) BETWEEN ? AND ? AND ROUND(lon, 3) BETWEEN ? AND ?
        ORDER BY submitted_at DESC
        LIMIT 500`,
    )
    .bind(repeaterId, bbox.south, bbox.north, bbox.west, bbox.east)
    .all();
  return results;
}

export type NewReport = {
  id: string;
  repeater_id: string;
  lat: number;
  lon: number;
  h3_r8: string;
  h3_r7: string;
  h3_r6: string;
  quality: number;
  radio_type: string;
  antenna_type: string;
  location_context: string;
  comment: string | null;
  callsign: string | null;
  submitted_at: string;
  ip_hash: string;
};

/**
 * Saves a pending report unless the sender is over the hourly limit or has just reported from
 * the same spot. The checks are part of the INSERT, so reports sent at the same moment cannot
 * slip past them together.
 */
export async function insertReport(db: D1Database, r: NewReport, hourlyLimit: number): Promise<"saved" | "limited" | "duplicate"> {
  const at = new Date(r.submitted_at).getTime();
  const hourAgo = new Date(at - 3600_000).toISOString();
  const tenMinAgo = new Date(at - 600_000).toISOString();
  const [rate, saved] = await db.batch<{ n?: number }>([
    db.prepare("SELECT COUNT(*) AS n FROM reports WHERE ip_hash = ? AND submitted_at > ?").bind(r.ip_hash, hourAgo),
    db
      .prepare(
        `INSERT INTO reports
           (id, repeater_id, lat, lon, h3_r8, h3_r7, h3_r6, quality, radio_type, antenna_type,
            location_context, comment, callsign, status, submitted_at, ip_hash)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?
          WHERE (SELECT COUNT(*) FROM reports WHERE ip_hash = ? AND submitted_at > ?) < ?
            AND NOT EXISTS (SELECT 1 FROM reports
                             WHERE ip_hash = ? AND repeater_id = ? AND h3_r8 = ? AND submitted_at > ?)
         RETURNING id`,
      )
      .bind(
        r.id, r.repeater_id, r.lat, r.lon, r.h3_r8, r.h3_r7, r.h3_r6, r.quality, r.radio_type, r.antenna_type,
        r.location_context, r.comment, r.callsign, r.submitted_at, r.ip_hash,
        r.ip_hash, hourAgo, hourlyLimit,
        r.ip_hash, r.repeater_id, r.h3_r8, tenMinAgo,
      ),
  ]);
  if (saved?.results.length) return "saved";
  return (rate?.results[0]?.n ?? 0) >= hourlyLimit ? "limited" : "duplicate";
}
