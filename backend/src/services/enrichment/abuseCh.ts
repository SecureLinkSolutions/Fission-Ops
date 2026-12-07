import axios from 'axios';

export interface AbuseChResult {
  urlhaus?: { url_count: number };
  threatfox?: { matches: number; threat_types: string[] };
  malwarebazaar?: { found: boolean; signature: string | null };
}

async function queryUrlhausHost(apiKey: string, host: string): Promise<{ url_count: number } | null> {
  try {
    const response = await axios.post(
      'https://urlhaus-api.abuse.ch/v1/host/',
      `host=${encodeURIComponent(host)}`,
      { headers: { 'Auth-Key': apiKey, 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10000 },
    );
    if (response.data?.query_status !== 'ok') return { url_count: 0 };
    return { url_count: Array.isArray(response.data?.urls) ? response.data.urls.length : (response.data?.url_count ?? 0) };
  } catch {
    return null;
  }
}

async function queryUrlhausUrl(apiKey: string, url: string): Promise<{ url_count: number } | null> {
  try {
    const response = await axios.post(
      'https://urlhaus-api.abuse.ch/v1/url/',
      `url=${encodeURIComponent(url)}`,
      { headers: { 'Auth-Key': apiKey, 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10000 },
    );
    return { url_count: response.data?.query_status === 'ok' ? 1 : 0 };
  } catch {
    return null;
  }
}

async function queryUrlhausPayload(apiKey: string, hash: string): Promise<{ url_count: number } | null> {
  try {
    const paramName = hash.length === 32 ? 'md5_hash' : 'sha256_hash';
    const response = await axios.post(
      'https://urlhaus-api.abuse.ch/v1/payload/',
      `${paramName}=${encodeURIComponent(hash)}`,
      { headers: { 'Auth-Key': apiKey, 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10000 },
    );
    return { url_count: response.data?.query_status === 'ok' ? 1 : 0 };
  } catch {
    return null;
  }
}

async function queryThreatFox(apiKey: string, body: Record<string, unknown>): Promise<{ matches: number; threat_types: string[] } | null> {
  try {
    const response = await axios.post('https://threatfox-api.abuse.ch/api/v1/', body, {
      headers: { 'Auth-Key': apiKey, 'Content-Type': 'application/json' },
      timeout: 10000,
    });
    if (response.data?.query_status !== 'ok') return { matches: 0, threat_types: [] };
    const data: Array<{ threat_type?: string }> = Array.isArray(response.data?.data) ? response.data.data : [];
    const threatTypes = Array.from(new Set(data.map((d) => d.threat_type).filter((t): t is string => !!t)));
    return { matches: data.length, threat_types: threatTypes };
  } catch {
    return null;
  }
}

async function queryMalwareBazaar(apiKey: string, hash: string): Promise<{ found: boolean; signature: string | null } | null> {
  try {
    const response = await axios.post(
      'https://mb-api.abuse.ch/api/v1/',
      `query=get_info&hash=${encodeURIComponent(hash)}`,
      { headers: { 'Auth-Key': apiKey, 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10000 },
    );
    if (response.data?.query_status !== 'ok') return { found: false, signature: null };
    const first = Array.isArray(response.data?.data) ? response.data.data[0] : undefined;
    return { found: true, signature: first?.signature ?? null };
  } catch {
    return null;
  }
}

export async function queryAbuseCh(apiKey: string, type: string, value: string): Promise<AbuseChResult | null> {
  const result: AbuseChResult = {};

  if (type === 'ip' || type === 'domain' || type === 'hostname') {
    const [urlhaus, threatfox] = await Promise.all([
      queryUrlhausHost(apiKey, value),
      queryThreatFox(apiKey, { query: 'search_ioc', search_term: value, exact_match: true }),
    ]);
    if (urlhaus) result.urlhaus = urlhaus;
    if (threatfox) result.threatfox = threatfox;
  } else if (type === 'url') {
    const [urlhaus, threatfox] = await Promise.all([
      queryUrlhausUrl(apiKey, value),
      queryThreatFox(apiKey, { query: 'search_ioc', search_term: value, exact_match: true }),
    ]);
    if (urlhaus) result.urlhaus = urlhaus;
    if (threatfox) result.threatfox = threatfox;
  } else if (type === 'file') {
    const [malwarebazaar, threatfox, urlhaus] = await Promise.all([
      queryMalwareBazaar(apiKey, value),
      queryThreatFox(apiKey, { query: 'search_hash', hash: value }),
      queryUrlhausPayload(apiKey, value),
    ]);
    if (malwarebazaar) result.malwarebazaar = malwarebazaar;
    if (threatfox) result.threatfox = threatfox;
    if (urlhaus) result.urlhaus = urlhaus;
  } else {
    return null;
  }

  if (Object.keys(result).length === 0) return null;
  return result;
}
