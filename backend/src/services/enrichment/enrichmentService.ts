import { recordEnrichment } from '../../repositories/enrichmentHistoryRepository';
import { pool } from '../../db/pool';
import { queryVirusTotal } from './virustotal';
import { queryAbuseIPDB } from './abuseipdb';
import { queryShodan } from './shodan';
import { queryHybridAnalysis } from './hybridAnalysis';
import { queryAbuseCh, AbuseChResult } from './abuseCh';
import { emitToIncident } from '../../socket';
import { recordCustody } from '../../repositories/custodyRepository';

// Builds a one-line summary that names which sub-service(s) hit and the
// specifics they found (ThreatFox's threat type, MalwareBazaar's malware
// family), rather than just a bare hit count — the raw_result has this detail
// already, but it shouldn't take expanding "Show raw" to see it.
function summarizeAbuseCh(result: AbuseChResult, hits: number): string {
  if (hits === 0) return 'abuse.ch: no hits found';
  const parts: string[] = [];
  if (result.urlhaus && result.urlhaus.url_count > 0) {
    parts.push(`URLhaus: ${result.urlhaus.url_count} malicious URL(s) on record`);
  }
  if (result.threatfox && result.threatfox.matches > 0) {
    const types = result.threatfox.threat_types.length > 0 ? ` (${result.threatfox.threat_types.join(', ')})` : '';
    parts.push(`ThreatFox: ${result.threatfox.matches} match(es)${types}`);
  }
  if (result.malwarebazaar?.found) {
    const sig = result.malwarebazaar.signature ? ` — ${result.malwarebazaar.signature}` : '';
    parts.push(`MalwareBazaar: known malware sample${sig}`);
  }
  return `abuse.ch: ${parts.join('; ')}`;
}

function isPrivateIP(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(isNaN)) return false;
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) || // link-local
    a === 0
  );
}

export async function runEnrichment(entityId: string, orgId: string, triggeredBy?: string, triggeredByName?: string): Promise<void> {
  // Mark as running
  await pool.query(
    `UPDATE entities SET enrichment_status = 'running' WHERE id = $1`,
    [entityId],
  );

  const entityResult = await pool.query('SELECT * FROM entities WHERE id = $1', [entityId]);
  const entity = entityResult.rows[0];
  if (!entity) return;

  if (entity.type === 'ip' && isPrivateIP(entity.value)) {
    await pool.query(
      `UPDATE entities SET enrichment_status = 'skipped', enrichment_updated_at = NOW() WHERE id = $1`,
      [entityId],
    );
    return;
  }

  // Fetch API keys for this org
  const keysResult = await pool.query(
    'SELECT service, api_key FROM org_api_keys WHERE org_id = $1',
    [orgId],
  );
  const keys: Record<string, string> = {};
  for (const row of keysResult.rows) {
    keys[row.service] = row.api_key;
  }

  if (!keys['virustotal'] && !keys['abuseipdb'] && !keys['shodan'] && !keys['hybrid_analysis'] && !keys['abusech']) {
    await pool.query(
      `UPDATE entities SET enrichment_status = 'skipped', enrichment_updated_at = NOW() WHERE id = $1`,
      [entityId],
    );
    await recordEnrichment({ entity_id: entityId, source: 'virustotal', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
    await recordEnrichment({ entity_id: entityId, source: 'abuseipdb', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
    await recordEnrichment({ entity_id: entityId, source: 'shodan', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
    await recordEnrichment({ entity_id: entityId, source: 'hybrid_analysis', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
    await recordEnrichment({ entity_id: entityId, source: 'abusech', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
    return;
  }

  const enrichmentData: Record<string, unknown> = {};

  // VirusTotal — ip, domain, hostname, file (hash), url
  if (keys['virustotal'] && ['ip', 'domain', 'hostname', 'file', 'url'].includes(entity.type)) {
    try {
      const vtResult = await queryVirusTotal(keys['virustotal'], entity.type, entity.value);
      if (vtResult) {
        enrichmentData.virustotal = vtResult;
        const vtVerdict = vtResult.malicious > 2 ? 'malicious' : vtResult.suspicious > 0 ? 'suspicious' : 'clean';
        await recordEnrichment({
          entity_id: entityId,
          source: 'virustotal',
          verdict: vtVerdict,
          raw_result: vtResult as unknown as Record<string, unknown>,
          summary: `VT: ${vtResult.malicious}/${vtResult.engines_total} engines flagged, verdict: ${vtVerdict}`,
        });
      } else {
        await recordEnrichment({ entity_id: entityId, source: 'virustotal', summary: 'Skipped: no result returned', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordEnrichment({ entity_id: entityId, source: 'virustotal', summary: `Failed: ${msg}` });
    }
  } else if (!keys['virustotal'] && ['ip', 'domain', 'hostname', 'file', 'url'].includes(entity.type)) {
    await recordEnrichment({ entity_id: entityId, source: 'virustotal', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
  }

  // AbuseIPDB — ip only
  if (keys['abuseipdb'] && entity.type === 'ip') {
    try {
      const abuseResult = await queryAbuseIPDB(keys['abuseipdb'], entity.value);
      if (abuseResult) {
        enrichmentData.abuseipdb = abuseResult;
        const abuseVerdict = (abuseResult.abuse_confidence_score ?? 0) > 25 ? 'suspicious' : 'clean';
        await recordEnrichment({
          entity_id: entityId,
          source: 'abuseipdb',
          verdict: abuseVerdict,
          raw_result: abuseResult as unknown as Record<string, unknown>,
          summary: `AbuseIPDB: confidence ${abuseResult.abuse_confidence_score}%, verdict: ${abuseVerdict}`,
        });
      } else {
        await recordEnrichment({ entity_id: entityId, source: 'abuseipdb', summary: 'Skipped: no result returned', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordEnrichment({ entity_id: entityId, source: 'abuseipdb', summary: `Failed: ${msg}` });
    }
  } else if (!keys['abuseipdb'] && entity.type === 'ip') {
    await recordEnrichment({ entity_id: entityId, source: 'abuseipdb', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
  }

  // Shodan — ip only
  if (keys['shodan'] && entity.type === 'ip') {
    try {
      const shodanResult = await queryShodan(keys['shodan'], entity.value);
      if (shodanResult) {
        enrichmentData.shodan = shodanResult;
        const openPorts = (shodanResult.ports ?? []).length;
        const isp = shodanResult.org ?? 'unknown';
        await recordEnrichment({
          entity_id: entityId,
          source: 'shodan',
          raw_result: shodanResult as unknown as Record<string, unknown>,
          summary: `Shodan: ${openPorts} open ports, ISP: ${isp}`,
        });
      } else {
        await recordEnrichment({ entity_id: entityId, source: 'shodan', summary: 'Skipped: no result returned', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordEnrichment({ entity_id: entityId, source: 'shodan', summary: `Failed: ${msg}` });
    }
  } else if (!keys['shodan'] && entity.type === 'ip') {
    await recordEnrichment({ entity_id: entityId, source: 'shodan', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
  }

  // Hybrid Analysis — ip, domain, hostname, url, file (its query function
  // already dispatches on all five; the gate here just has to match)
  if (keys['hybrid_analysis'] && ['ip', 'domain', 'hostname', 'url', 'file'].includes(entity.type)) {
    try {
      const haResult = await queryHybridAnalysis(keys['hybrid_analysis'], entity.type, entity.value);
      if (haResult) {
        enrichmentData.hybrid_analysis = haResult;
        await recordEnrichment({
          entity_id: entityId,
          source: 'hybrid_analysis',
          verdict: haResult.top_verdict ?? undefined,
          raw_result: haResult as unknown as Record<string, unknown>,
          summary: haResult.matches > 0
            ? `Hybrid Analysis: ${haResult.matches} report(s), top verdict: ${haResult.top_verdict ?? 'unknown'}`
            : 'Hybrid Analysis: no existing reports found',
        });
      } else {
        await recordEnrichment({ entity_id: entityId, source: 'hybrid_analysis', summary: 'Skipped: no result returned', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordEnrichment({ entity_id: entityId, source: 'hybrid_analysis', summary: `Failed: ${msg}` });
    }
  } else if (!keys['hybrid_analysis'] && ['ip', 'domain', 'hostname', 'url', 'file'].includes(entity.type)) {
    await recordEnrichment({ entity_id: entityId, source: 'hybrid_analysis', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
  }

  // abuse.ch (URLhaus / ThreatFox / MalwareBazaar) — ip, domain, hostname, url, file
  if (keys['abusech'] && ['ip', 'domain', 'hostname', 'url', 'file'].includes(entity.type)) {
    try {
      const abusechResult = await queryAbuseCh(keys['abusech'], entity.type, entity.value);
      if (abusechResult) {
        enrichmentData.abusech = abusechResult;
        const hits = (abusechResult.urlhaus?.url_count ?? 0) + (abusechResult.threatfox?.matches ?? 0) + (abusechResult.malwarebazaar?.found ? 1 : 0);
        // URLhaus/ThreatFox/MalwareBazaar only list confirmed-malicious
        // indicators (unlike e.g. AbuseIPDB's probabilistic confidence
        // score) — any hit is a definite verdict, not a maybe.
        const abusechVerdict = hits > 0 ? 'malicious' : 'clean';
        await recordEnrichment({
          entity_id: entityId,
          source: 'abusech',
          verdict: abusechVerdict,
          raw_result: abusechResult as unknown as Record<string, unknown>,
          summary: summarizeAbuseCh(abusechResult, hits),
        });
      } else {
        await recordEnrichment({ entity_id: entityId, source: 'abusech', summary: 'Skipped: no result returned', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordEnrichment({ entity_id: entityId, source: 'abusech', summary: `Failed: ${msg}` });
    }
  } else if (!keys['abusech'] && ['ip', 'domain', 'hostname', 'url', 'file'].includes(entity.type)) {
    await recordEnrichment({ entity_id: entityId, source: 'abusech', summary: 'Skipped: no API key configured', triggered_by: triggeredBy, triggered_by_name: triggeredByName });
  }

  // Determine verdict
  const vt = enrichmentData.virustotal as { malicious?: number; suspicious?: number } | undefined;
  const abuse = enrichmentData.abuseipdb as { abuse_confidence_score?: number } | undefined;
  const ha = enrichmentData.hybrid_analysis as { top_verdict?: string | null; matches?: number } | undefined;
  const abusech = enrichmentData.abusech as AbuseChResult | undefined;
  const abusechHits = abusech
    ? (abusech.urlhaus?.url_count ?? 0) + (abusech.threatfox?.matches ?? 0) + (abusech.malwarebazaar?.found ? 1 : 0)
    : 0;

  let verdict = 'unknown';
  if (vt) {
    if ((vt.malicious ?? 0) > 2) verdict = 'malicious';
    else if ((vt.suspicious ?? 0) > 0 || (abuse?.abuse_confidence_score ?? 0) > 25) verdict = 'suspicious';
    else verdict = 'clean';
  } else if (abuse) {
    if ((abuse.abuse_confidence_score ?? 0) > 25) verdict = 'suspicious';
    else verdict = 'clean';
  }

  if (ha?.top_verdict === 'malicious') verdict = 'malicious';
  // Same reasoning as the per-source verdict above: a hit from these
  // curated feeds is a confirmed detection, not a mere signal to weigh.
  if (abusechHits > 0) verdict = 'malicious';

  enrichmentData.verdict = verdict;

  // --- Auto-populate entity_details from enrichment results ---
  const currentDetailsResult = await pool.query('SELECT entity_details FROM entities WHERE id = $1', [entityId]);
  const currentDetails: Record<string, unknown> = currentDetailsResult.rows[0]?.entity_details ?? {};
  const tiFields: Record<string, unknown> = {};

  const vtTyped = enrichmentData.virustotal as { malicious?: number; suspicious?: number; engines_total?: number } | undefined;
  const abuseTyped = enrichmentData.abuseipdb as { country?: string; isp?: string; asn?: string } | undefined;
  const shodanTyped = enrichmentData.shodan as { ports?: number[]; org?: string } | undefined;
  const haTyped = enrichmentData.hybrid_analysis as { top_verdict?: string | null; top_threat_score?: number | null; vx_family?: string | null } | undefined;
  const abusechTyped = enrichmentData.abusech as AbuseChResult | undefined;

  if (entity.type === 'ip') {
    if (abuseTyped?.country != null) tiFields['ti_country'] = abuseTyped.country;
    if (abuseTyped?.isp != null) tiFields['ti_isp'] = abuseTyped.isp;
    if (abuseTyped?.asn != null) tiFields['ti_asn'] = abuseTyped.asn;
    if (shodanTyped?.ports != null) tiFields['ti_ports'] = shodanTyped.ports.join(', ');
    if (shodanTyped?.org != null) tiFields['ti_org'] = shodanTyped.org;
    if (vtTyped?.malicious != null) tiFields['ti_vt_malicious'] = vtTyped.malicious;
    if (vtTyped?.suspicious != null) tiFields['ti_vt_suspicious'] = vtTyped.suspicious;
    if (haTyped?.top_verdict != null) tiFields['ti_ha_verdict'] = haTyped.top_verdict;
    if (haTyped?.top_threat_score != null) tiFields['ti_ha_threat_score'] = haTyped.top_threat_score;
    if (abusechTyped?.urlhaus?.url_count != null) tiFields['ti_abusech_urlhaus_hits'] = abusechTyped.urlhaus.url_count;
    if (abusechTyped?.threatfox?.matches != null) tiFields['ti_abusech_threatfox_hits'] = abusechTyped.threatfox.matches;
  } else if (entity.type === 'domain') {
    if (vtTyped?.malicious != null) tiFields['ti_vt_malicious'] = vtTyped.malicious;
    if (vtTyped?.suspicious != null) tiFields['ti_vt_suspicious'] = vtTyped.suspicious;
    if (haTyped?.top_verdict != null) tiFields['ti_ha_verdict'] = haTyped.top_verdict;
    if (haTyped?.top_threat_score != null) tiFields['ti_ha_threat_score'] = haTyped.top_threat_score;
    if (abusechTyped?.urlhaus?.url_count != null) tiFields['ti_abusech_urlhaus_hits'] = abusechTyped.urlhaus.url_count;
    if (abusechTyped?.threatfox?.matches != null) tiFields['ti_abusech_threatfox_hits'] = abusechTyped.threatfox.matches;
  } else if (entity.type === 'url') {
    if (vtTyped?.malicious != null) tiFields['ti_vt_malicious'] = vtTyped.malicious;
    if (vtTyped?.suspicious != null) tiFields['ti_vt_suspicious'] = vtTyped.suspicious;
    if (haTyped?.top_verdict != null) tiFields['ti_ha_verdict'] = haTyped.top_verdict;
    if (haTyped?.top_threat_score != null) tiFields['ti_ha_threat_score'] = haTyped.top_threat_score;
    if (abusechTyped?.urlhaus?.url_count != null) tiFields['ti_abusech_urlhaus_hits'] = abusechTyped.urlhaus.url_count;
    if (abusechTyped?.threatfox?.matches != null) tiFields['ti_abusech_threatfox_hits'] = abusechTyped.threatfox.matches;
  } else if (entity.type === 'file') {
    if (vtTyped?.malicious != null) tiFields['ti_vt_malicious'] = vtTyped.malicious;
    if (vtTyped?.suspicious != null) tiFields['ti_vt_suspicious'] = vtTyped.suspicious;
    if (vtTyped?.engines_total != null) tiFields['ti_vt_total_engines'] = vtTyped.engines_total;
    if (haTyped?.top_verdict != null) tiFields['ti_ha_verdict'] = haTyped.top_verdict;
    if (haTyped?.top_threat_score != null) tiFields['ti_ha_threat_score'] = haTyped.top_threat_score;
    if (haTyped?.vx_family != null) tiFields['ti_ha_vx_family'] = haTyped.vx_family;
    if (abusechTyped?.malwarebazaar?.found != null) tiFields['ti_abusech_malwarebazaar_hit'] = abusechTyped.malwarebazaar.found;
    if (abusechTyped?.threatfox?.matches != null) tiFields['ti_abusech_threatfox_hits'] = abusechTyped.threatfox.matches;
  } else if (entity.type === 'hostname') {
    // Shodan is IP-only (its host lookup takes an address, not a hostname —
    // see shodan.ts) so it never runs here; VirusTotal and Hybrid Analysis do.
    if (vtTyped?.malicious != null) tiFields['ti_vt_malicious'] = vtTyped.malicious;
    if (vtTyped?.suspicious != null) tiFields['ti_vt_suspicious'] = vtTyped.suspicious;
    if (haTyped?.top_verdict != null) tiFields['ti_ha_verdict'] = haTyped.top_verdict;
    if (haTyped?.top_threat_score != null) tiFields['ti_ha_threat_score'] = haTyped.top_threat_score;
    if (abusechTyped?.urlhaus?.url_count != null) tiFields['ti_abusech_urlhaus_hits'] = abusechTyped.urlhaus.url_count;
    if (abusechTyped?.threatfox?.matches != null) tiFields['ti_abusech_threatfox_hits'] = abusechTyped.threatfox.matches;
  }

  const mergedDetails = { ...currentDetails, ...tiFields };

  await pool.query(
    `UPDATE entities
     SET enrichment_status = 'complete', enrichment_data = $1, enrichment_updated_at = NOW(), entity_details = $3
     WHERE id = $2`,
    [JSON.stringify(enrichmentData), entityId, JSON.stringify(mergedDetails)],
  );

  // Emit to incident room
  if (entity.incident_id) {
    emitToIncident(entity.incident_id, 'entity:enriched', { entityId, verdict, enrichmentData });
  }

  recordCustody({
    entity_id: entityId,
    incident_id: entity.incident_id,
    action: 'enrichment_retrieved',
    actor_id: triggeredBy,
    actor_name: triggeredByName,
    details: { sources: ['virustotal', 'abuseipdb', 'shodan', 'hybrid_analysis', 'abusech'], verdict },
  }).catch(() => {});
}
