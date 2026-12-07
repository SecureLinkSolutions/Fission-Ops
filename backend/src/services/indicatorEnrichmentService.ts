// Lightweight enrichment for indicator-library entries (as opposed to
// incident entities, which have their own richer runEnrichment() pipeline
// with history/custody tracking). Only the two intel-API providers that
// don't have an entity-level equivalent reason to run here are used —
// VirusTotal/AbuseIPDB/Shodan enrichment already happens at the entity
// level when an indicator is linked to one.
import { pool } from '../db/pool';
import { updateIndicatorEnrichment } from '../repositories/indicatorRepository';
import { queryHybridAnalysis } from './enrichment/hybridAnalysis';
import { queryAbuseCh, AbuseChResult } from './enrichment/abuseCh';

const HA_TYPES = ['file', 'url'];
const ABUSECH_TYPES = ['ip', 'domain', 'hostname', 'url', 'file'];

export async function runIndicatorEnrichment(indicatorId: string, orgId: string): Promise<void> {
  const indicatorResult = await pool.query('SELECT * FROM indicators WHERE id = $1 AND org_id = $2', [indicatorId, orgId]);
  const indicator = indicatorResult.rows[0];
  if (!indicator) return;

  const keysResult = await pool.query(
    `SELECT service, api_key FROM org_api_keys WHERE org_id = $1 AND service IN ('hybrid_analysis', 'abusech')`,
    [orgId],
  );
  const keys: Record<string, string> = {};
  for (const row of keysResult.rows) keys[row.service] = row.api_key;

  if (!keys['hybrid_analysis'] && !keys['abusech']) return;

  const enrichmentData: Record<string, unknown> = {};
  let signalsMalicious = false;
  let signalsSuspicious = false;

  if (keys['hybrid_analysis'] && HA_TYPES.includes(indicator.type)) {
    const haResult = await queryHybridAnalysis(keys['hybrid_analysis'], indicator.type, indicator.value);
    if (haResult) {
      enrichmentData.hybrid_analysis = haResult;
      if (haResult.top_verdict === 'malicious') signalsMalicious = true;
      else if (haResult.matches > 0) signalsSuspicious = true;
    }
  }

  if (keys['abusech'] && ABUSECH_TYPES.includes(indicator.type)) {
    const abusechResult = await queryAbuseCh(keys['abusech'], indicator.type, indicator.value);
    if (abusechResult) {
      enrichmentData.abusech = abusechResult;
      const hits = abuseChHitCount(abusechResult);
      if (hits > 0) signalsSuspicious = true;
    }
  }

  if (Object.keys(enrichmentData).length === 0) return;

  let verdict: 'malicious' | 'suspicious' | undefined;
  if (indicator.verdict === 'unreviewed') {
    if (signalsMalicious) verdict = 'malicious';
    else if (signalsSuspicious) verdict = 'suspicious';
  }

  await updateIndicatorEnrichment(indicatorId, orgId, enrichmentData, verdict);
}

function abuseChHitCount(result: AbuseChResult): number {
  return (result.urlhaus?.url_count ?? 0) + (result.threatfox?.matches ?? 0) + (result.malwarebazaar?.found ? 1 : 0);
}
