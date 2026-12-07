import { pool } from '../db/pool';

export interface Indicator {
  id: string;
  org_id: string;
  type: string;
  value: string;
  verdict: 'malicious' | 'suspicious' | 'harmless' | 'unreviewed';
  tlp: 'clear' | 'green' | 'amber' | 'red';
  tags: string[];
  notes: string | null;
  origin: 'incident' | 'manual' | 'import';
  expires_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

const VERDICT_FROM_IOC_STATUS: Record<string, Indicator['verdict']> = {
  confirmed: 'malicious',
  suspected: 'suspicious',
  cleared: 'harmless',
};

export function verdictFromIocStatus(status: string): Indicator['verdict'] | null {
  return VERDICT_FROM_IOC_STATUS[status] ?? null;
}

// Called whenever an entity is created on an incident. Upserts the org-wide
// indicator, links it to this incident, and — only the first time this
// particular incident touches this particular indicator — reports whether
// the indicator sits in any watched list, so the caller can notify.
export async function recordEntityIndicator(
  orgId: string,
  type: string,
  value: string,
  incidentId: string,
  entityId: string,
  createdBy: string,
): Promise<{ indicator: Indicator; isNewIncidentLink: boolean; watchedListNames: string[] }> {
  const upsert = await pool.query(
    `INSERT INTO indicators (org_id, type, value, origin, created_by)
     VALUES ($1, $2, $3, 'incident', $4)
     ON CONFLICT (org_id, type, value) DO UPDATE SET updated_at = NOW()
     RETURNING *`,
    [orgId, type, value, createdBy],
  );
  const indicator = upsert.rows[0] as Indicator;

  const existed = await pool.query(
    `SELECT 1 FROM indicator_incidents WHERE indicator_id = $1 AND incident_id = $2 LIMIT 1`,
    [indicator.id, incidentId],
  );
  const isNewIncidentLink = (existed.rowCount ?? 0) === 0;

  await pool.query(
    `INSERT INTO indicator_incidents (indicator_id, incident_id, entity_id)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [indicator.id, incidentId, entityId],
  );

  let watchedListNames: string[] = [];
  if (isNewIncidentLink) {
    const watched = await pool.query(
      `SELECT il.name FROM indicator_lists il
       JOIN indicator_list_members m ON m.list_id = il.id
       WHERE m.indicator_id = $1 AND il.watched = TRUE`,
      [indicator.id],
    );
    watchedListNames = watched.rows.map((r) => r.name as string);
  }

  return { indicator, isNewIncidentLink, watchedListNames };
}

export async function syncIndicatorVerdict(
  orgId: string,
  type: string,
  value: string,
  verdict: Indicator['verdict'],
): Promise<void> {
  await pool.query(
    `UPDATE indicators SET verdict = $1, updated_at = NOW() WHERE org_id = $2 AND type = $3 AND value = $4`,
    [verdict, orgId, type, value],
  );
}

export interface IndicatorFilters {
  q?: string;
  type?: string;
  verdict?: string;
  origin?: string;
  expired?: boolean;
  listId?: string;
  ids?: string[];
}

function buildFilterClause(orgId: string, filters: IndicatorFilters, params: unknown[]): string {
  const clauses = [`i.org_id = $${params.push(orgId)}`];
  if (filters.q) {
    const p = params.push(`%${filters.q}%`);
    clauses.push(`(i.value ILIKE $${p} OR i.notes ILIKE $${p} OR EXISTS (SELECT 1 FROM unnest(i.tags) t WHERE t ILIKE $${p}))`);
  }
  if (filters.type) clauses.push(`i.type = $${params.push(filters.type)}`);
  if (filters.verdict) clauses.push(`i.verdict = $${params.push(filters.verdict)}`);
  if (filters.origin) clauses.push(`i.origin = $${params.push(filters.origin)}`);
  if (filters.expired === true) clauses.push(`i.expires_at IS NOT NULL AND i.expires_at < NOW()`);
  if (filters.listId) {
    clauses.push(`EXISTS (SELECT 1 FROM indicator_list_members m WHERE m.list_id = $${params.push(filters.listId)} AND m.indicator_id = i.id)`);
  }
  if (filters.ids && filters.ids.length > 0) {
    clauses.push(`i.id = ANY($${params.push(filters.ids)})`);
  }
  return clauses.join(' AND ');
}

export async function listIndicators(orgId: string, filters: IndicatorFilters): Promise<(Indicator & { incident_count: number; incidents: { id: string; title: string }[] })[]> {
  const params: unknown[] = [];
  const where = buildFilterClause(orgId, filters, params);
  const result = await pool.query(
    `SELECT i.*,
       COUNT(DISTINCT ii.incident_id)::int AS incident_count,
       COALESCE(
         (SELECT json_agg(json_build_object('id', inc.id, 'title', inc.title))
          FROM (SELECT DISTINCT ii2.incident_id FROM indicator_incidents ii2 WHERE ii2.indicator_id = i.id LIMIT 5) sub
          JOIN incidents inc ON inc.id = sub.incident_id), '[]'
       ) AS incidents
     FROM indicators i
     LEFT JOIN indicator_incidents ii ON ii.indicator_id = i.id
     WHERE ${where}
     GROUP BY i.id
     ORDER BY i.updated_at DESC
     LIMIT 1000`,
    params,
  );
  return result.rows;
}

export async function getIndicatorById(id: string, orgId: string): Promise<(Indicator & { incidents: { id: string; title: string; entity_id: string | null }[]; lists: { id: string; name: string }[] }) | null> {
  const result = await pool.query(`SELECT * FROM indicators WHERE id = $1 AND org_id = $2`, [id, orgId]);
  const indicator = result.rows[0];
  if (!indicator) return null;

  const incidents = await pool.query(
    `SELECT DISTINCT inc.id, inc.title, ii.entity_id
     FROM indicator_incidents ii JOIN incidents inc ON inc.id = ii.incident_id
     WHERE ii.indicator_id = $1 ORDER BY inc.title`,
    [id],
  );
  const lists = await pool.query(
    `SELECT il.id, il.name FROM indicator_lists il
     JOIN indicator_list_members m ON m.list_id = il.id
     WHERE m.indicator_id = $1 ORDER BY il.name`,
    [id],
  );
  return { ...indicator, incidents: incidents.rows, lists: lists.rows };
}

export interface ManualIndicatorInput {
  type: string;
  value: string;
  tags?: string[];
  notes?: string;
  tlp?: string;
  expires_at?: string;
}

export async function addIndicatorsManually(
  orgId: string,
  items: ManualIndicatorInput[],
  createdBy: string,
  listId?: string,
  origin: 'manual' | 'import' = 'manual',
): Promise<{ created: number; already_existed: number; indicators: Indicator[]; results: { indicator: Indicator; wasNew: boolean }[] }> {
  let created = 0;
  let already_existed = 0;
  const indicators: Indicator[] = [];
  const results: { indicator: Indicator; wasNew: boolean }[] = [];
  for (const item of items) {
    const existing = await pool.query(
      `SELECT 1 FROM indicators WHERE org_id = $1 AND type = $2 AND value = $3`,
      [orgId, item.type, item.value],
    );
    const wasNew = (existing.rowCount ?? 0) === 0;
    if (wasNew) created++; else already_existed++;

    const result = await pool.query(
      `INSERT INTO indicators (org_id, type, value, tags, notes, tlp, expires_at, origin, created_by)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, 'amber'), $7, $9, $8)
       ON CONFLICT (org_id, type, value) DO UPDATE SET
         tags = (SELECT ARRAY(SELECT DISTINCT unnest(indicators.tags || EXCLUDED.tags))),
         notes = COALESCE(EXCLUDED.notes, indicators.notes),
         tlp = COALESCE($6, indicators.tlp),
         expires_at = COALESCE(EXCLUDED.expires_at, indicators.expires_at),
         updated_at = NOW()
       RETURNING *`,
      [orgId, item.type, item.value, item.tags ?? [], item.notes ?? null, item.tlp ?? null, item.expires_at ?? null, createdBy, origin],
    );
    const indicator = result.rows[0] as Indicator;
    indicators.push(indicator);
    results.push({ indicator, wasNew });
    if (listId) {
      await pool.query(
        `INSERT INTO indicator_list_members (list_id, indicator_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [listId, indicator.id],
      );
    }
  }
  return { created, already_existed, indicators, results };
}

export interface IndicatorUpdate {
  verdict?: string;
  tlp?: string;
  tags?: string[];
  notes?: string | null;
  expires_at?: string | null;
}

export async function updateIndicator(id: string, orgId: string, patch: IndicatorUpdate): Promise<Indicator | null> {
  const fields: string[] = ['updated_at = NOW()'];
  const params: unknown[] = [];
  if (patch.verdict !== undefined) fields.push(`verdict = $${params.push(patch.verdict)}`);
  if (patch.tlp !== undefined) fields.push(`tlp = $${params.push(patch.tlp)}`);
  if (patch.tags !== undefined) fields.push(`tags = $${params.push(patch.tags)}`);
  if ('notes' in patch) fields.push(`notes = $${params.push(patch.notes)}`);
  if ('expires_at' in patch) fields.push(`expires_at = $${params.push(patch.expires_at)}`);
  params.push(id, orgId);
  const result = await pool.query(
    `UPDATE indicators SET ${fields.join(', ')} WHERE id = $${params.length - 1} AND org_id = $${params.length} RETURNING *`,
    params,
  );
  return result.rows[0] ?? null;
}

export async function updateIndicatorEnrichment(
  id: string,
  orgId: string,
  enrichmentData: Record<string, unknown>,
  verdict?: Indicator['verdict'],
): Promise<void> {
  if (verdict) {
    await pool.query(
      `UPDATE indicators SET enrichment_data = $1, enrichment_checked_at = NOW(), verdict = $4
       WHERE id = $2 AND org_id = $3`,
      [JSON.stringify(enrichmentData), id, orgId, verdict],
    );
  } else {
    await pool.query(
      `UPDATE indicators SET enrichment_data = $1, enrichment_checked_at = NOW()
       WHERE id = $2 AND org_id = $3`,
      [JSON.stringify(enrichmentData), id, orgId],
    );
  }
}

export async function deleteIndicator(id: string, orgId: string): Promise<boolean> {
  const result = await pool.query(`DELETE FROM indicators WHERE id = $1 AND org_id = $2`, [id, orgId]);
  return (result.rowCount ?? 0) > 0;
}

// --- Lists ---

export interface IndicatorList {
  id: string;
  org_id: string;
  name: string;
  description: string | null;
  tlp: string;
  watched: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export async function listLists(orgId: string): Promise<(IndicatorList & { indicator_count: number })[]> {
  const result = await pool.query(
    `SELECT l.*, COUNT(m.indicator_id)::int AS indicator_count
     FROM indicator_lists l LEFT JOIN indicator_list_members m ON m.list_id = l.id
     WHERE l.org_id = $1 GROUP BY l.id ORDER BY l.name`,
    [orgId],
  );
  return result.rows;
}

export async function createList(orgId: string, data: { name: string; description?: string; tlp?: string; watched?: boolean }, createdBy: string): Promise<IndicatorList> {
  const result = await pool.query(
    `INSERT INTO indicator_lists (org_id, name, description, tlp, watched, created_by)
     VALUES ($1, $2, $3, COALESCE($4, 'amber'), COALESCE($5, false), $6) RETURNING *`,
    [orgId, data.name, data.description ?? null, data.tlp ?? null, data.watched ?? null, createdBy],
  );
  return result.rows[0];
}

export async function getListById(id: string, orgId: string): Promise<(IndicatorList & { indicators: Indicator[]; counts: Record<string, number> }) | null> {
  const list = await pool.query(`SELECT * FROM indicator_lists WHERE id = $1 AND org_id = $2`, [id, orgId]);
  if (!list.rows[0]) return null;
  const indicators = await pool.query(
    `SELECT i.* FROM indicators i JOIN indicator_list_members m ON m.indicator_id = i.id WHERE m.list_id = $1 ORDER BY i.updated_at DESC`,
    [id],
  );
  const counts: Record<string, number> = { malicious: 0, suspicious: 0, harmless: 0, unreviewed: 0 };
  for (const row of indicators.rows as Indicator[]) counts[row.verdict] = (counts[row.verdict] ?? 0) + 1;
  return { ...list.rows[0], indicators: indicators.rows, counts };
}

export async function updateList(id: string, orgId: string, patch: Partial<{ name: string; description: string; tlp: string; watched: boolean }>): Promise<IndicatorList | null> {
  const fields: string[] = ['updated_at = NOW()'];
  const params: unknown[] = [];
  if (patch.name !== undefined) fields.push(`name = $${params.push(patch.name)}`);
  if (patch.description !== undefined) fields.push(`description = $${params.push(patch.description)}`);
  if (patch.tlp !== undefined) fields.push(`tlp = $${params.push(patch.tlp)}`);
  if (patch.watched !== undefined) fields.push(`watched = $${params.push(patch.watched)}`);
  params.push(id, orgId);
  const result = await pool.query(
    `UPDATE indicator_lists SET ${fields.join(', ')} WHERE id = $${params.length - 1} AND org_id = $${params.length} RETURNING *`,
    params,
  );
  return result.rows[0] ?? null;
}

export async function deleteList(id: string, orgId: string): Promise<boolean> {
  const result = await pool.query(`DELETE FROM indicator_lists WHERE id = $1 AND org_id = $2`, [id, orgId]);
  return (result.rowCount ?? 0) > 0;
}

export async function addListMembers(listId: string, indicatorIds: string[]): Promise<void> {
  for (const id of indicatorIds) {
    await pool.query(`INSERT INTO indicator_list_members (list_id, indicator_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [listId, id]);
  }
}

export async function removeListMember(listId: string, indicatorId: string): Promise<void> {
  await pool.query(`DELETE FROM indicator_list_members WHERE list_id = $1 AND indicator_id = $2`, [listId, indicatorId]);
}

export async function getFeedIndicators(listId: string, types?: string[], flaggedOnly?: boolean): Promise<Indicator[]> {
  const params: unknown[] = [listId];
  const clauses = [`m.list_id = $1`, `(i.expires_at IS NULL OR i.expires_at > NOW())`];
  if (types && types.length > 0) clauses.push(`i.type = ANY($${params.push(types)})`);
  if (flaggedOnly) clauses.push(`i.verdict IN ('malicious', 'suspicious')`);
  const result = await pool.query(
    `SELECT i.* FROM indicators i JOIN indicator_list_members m ON m.indicator_id = i.id WHERE ${clauses.join(' AND ')} ORDER BY i.value`,
    params,
  );
  return result.rows;
}
