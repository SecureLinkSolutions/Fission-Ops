import { Indicator } from '../repositories/indicatorRepository';

function stixPatternFor(type: string, value: string): string {
  switch (type) {
    case 'ip': return `[ipv4-addr:value = '${value}']`;
    case 'domain': return `[domain-name:value = '${value}']`;
    case 'url': return `[url:value = '${value}']`;
    case 'email': return `[email-addr:value = '${value}']`;
    case 'file': {
      if (/^[a-f0-9]{64}$/i.test(value)) return `[file:hashes.'SHA-256' = '${value}']`;
      if (/^[a-f0-9]{40}$/i.test(value)) return `[file:hashes.'SHA-1' = '${value}']`;
      if (/^[a-f0-9]{32}$/i.test(value)) return `[file:hashes.'MD5' = '${value}']`;
      return `[file:name = '${value.replace(/'/g, "\\'")}']`;
    }
    default: return `[x-fission-ops-custom:value = '${value.replace(/'/g, "\\'")}']`;
  }
}

function mispTypeFor(type: string, value: string): string {
  switch (type) {
    case 'ip': return 'ip-dst';
    case 'domain': return 'domain';
    case 'url': return 'url';
    case 'email': return 'email-src';
    case 'hostname': return 'hostname';
    case 'file':
      if (/^[a-f0-9]{64}$/i.test(value)) return 'sha256';
      if (/^[a-f0-9]{40}$/i.test(value)) return 'sha1';
      if (/^[a-f0-9]{32}$/i.test(value)) return 'md5';
      return 'filename';
    default: return 'other';
  }
}

function csvEscape(v: unknown): string {
  return `"${String(v ?? '').replace(/"/g, '""')}"`;
}

export function toCsv(indicators: Indicator[]): string {
  const headers = ['type', 'value', 'verdict', 'score', 'tags', 'first_seen'];
  const rows = indicators.map((i) => [
    i.type, i.value, i.verdict,
    i.verdict === 'malicious' ? 100 : i.verdict === 'suspicious' ? 50 : i.verdict === 'harmless' ? 0 : '',
    (i.tags ?? []).join(';'), i.created_at,
  ].map(csvEscape));
  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export function toJson(indicators: Indicator[]): string {
  return JSON.stringify(indicators, null, 2);
}

export function toText(indicators: Indicator[]): string {
  return indicators.map((i) => i.value).join('\n');
}

export function toStix(indicators: Indicator[], bundleName = 'Fission Ops indicator export'): string {
  const now = new Date().toISOString();
  const objects = indicators.map((i) => ({
    type: 'indicator',
    spec_version: '2.1',
    id: `indicator--${deterministicUuidLike(i.id)}`,
    created: i.created_at,
    modified: i.updated_at,
    name: `${i.type}: ${i.value}`,
    pattern: stixPatternFor(i.type, i.value),
    pattern_type: 'stix',
    valid_from: i.created_at,
    labels: [i.verdict],
    indicator_types: i.verdict === 'malicious' ? ['malicious-activity'] : i.verdict === 'suspicious' ? ['anomalous-activity'] : [],
    description: i.notes ?? undefined,
  }));
  return JSON.stringify({
    type: 'bundle',
    id: `bundle--${deterministicUuidLike(bundleName + now)}`,
    objects,
  }, null, 2);
}

export function toMisp(indicators: Indicator[], eventInfo = 'Fission Ops indicator export'): string {
  return JSON.stringify({
    Event: {
      info: eventInfo,
      date: new Date().toISOString().slice(0, 10),
      threat_level_id: '2',
      analysis: '1',
      distribution: '0',
      Attribute: indicators.map((i) => ({
        type: mispTypeFor(i.type, i.value),
        category: 'Network activity',
        value: i.value,
        to_ids: i.verdict === 'malicious' || i.verdict === 'suspicious',
        comment: i.notes ?? '',
        Tag: (i.tags ?? []).map((t) => ({ name: t })),
      })),
    },
  }, null, 2);
}

// Not a real UUID generator (no crypto dependency pulled in here) — just a
// stable, URL-safe-ish string derived from the input so the same indicator
// always gets the same STIX/bundle id across repeated exports.
function deterministicUuidLike(input: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = (Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)) >>> 0;
  h2 = (Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)) >>> 0;
  const hex = h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  const full = (hex + hex).slice(0, 32);
  return `${full.slice(0, 8)}-${full.slice(8, 12)}-${full.slice(12, 16)}-${full.slice(16, 20)}-${full.slice(20, 32)}`;
}

export function exportIndicators(indicators: Indicator[], format: string): { body: string; contentType: string; ext: string } {
  switch (format) {
    case 'csv': return { body: toCsv(indicators), contentType: 'text/csv', ext: 'csv' };
    case 'json': return { body: toJson(indicators), contentType: 'application/json', ext: 'json' };
    case 'stix': return { body: toStix(indicators), contentType: 'application/json', ext: 'json' };
    case 'misp': return { body: toMisp(indicators), contentType: 'application/json', ext: 'json' };
    case 'text':
    case 'txt':
    default: return { body: toText(indicators), contentType: 'text/plain', ext: 'txt' };
  }
}
