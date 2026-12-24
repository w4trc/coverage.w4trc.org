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
