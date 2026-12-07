import axios from 'axios';

export interface HybridAnalysisResult {
  matches: number;
  top_verdict: string | null;
  top_threat_score: number | null;
  vx_family: string | null;
}

interface HAReportLike {
  verdict?: string | null;
  threat_score?: number | null;
  vx_family?: string | null;
  threat_level?: number | null;
}

function pickTop(reports: HAReportLike[]): HybridAnalysisResult {
  if (reports.length === 0) {
    return { matches: 0, top_verdict: null, top_threat_score: null, vx_family: null };
  }
  const top = reports.reduce((best, r) => ((r.threat_score ?? -1) > (best.threat_score ?? -1) ? r : best), reports[0]);
  return {
    matches: reports.length,
    top_verdict: top.verdict ?? null,
    top_threat_score: top.threat_score ?? null,
    vx_family: top.vx_family ?? null,
  };
}

export async function queryHybridAnalysis(apiKey: string, type: string, value: string): Promise<HybridAnalysisResult | null> {
  const headers = {
    'api-key': apiKey,
    'User-Agent': 'Falcon Sandbox',
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  try {
    if (type === 'file') {
      const response = await axios.post('https://hybrid-analysis.com/api/v2/search/hash', `hash=${encodeURIComponent(value)}`, {
        headers,
        timeout: 10000,
      });
      const reports: HAReportLike[] = Array.isArray(response.data) ? response.data : [];
      return pickTop(reports);
    }

    let body: string;
    if (type === 'domain' || type === 'hostname') {
      body = `domain=${encodeURIComponent(value)}`;
    } else if (type === 'ip') {
      body = `host=${encodeURIComponent(value)}`;
    } else if (type === 'url') {
      body = `url=${encodeURIComponent(value)}`;
    } else {
      return null;
    }

    const response = await axios.post('https://hybrid-analysis.com/api/v2/search/terms', body, {
      headers,
      timeout: 10000,
    });
    const reports: HAReportLike[] = Array.isArray(response.data?.result)
      ? response.data.result
      : Array.isArray(response.data)
        ? response.data
        : [];
    return pickTop(reports);
  } catch {
    return null;
  }
}
