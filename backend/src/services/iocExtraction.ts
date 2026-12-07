// Pulls IOCs (indicators of compromise) out of free text — a pasted report,
// an uploaded document, an e-mail, etc. Pure string-in, typed-matches-out;
// no Express/req/res here so it's independently testable.

export type ExtractedType = 'ip' | 'domain' | 'email' | 'url' | 'file';

export interface ExtractedIndicator {
  type: ExtractedType;
  value: string;
  tags: string[];
}

// Threat-intel text routinely defangs IOCs to stop accidental clicks
// (hxxp://, example[.]com, 1.2.3[.]4). Reverse the common bracket/paren forms
// before running any extraction regex. Word-form defanging ("example dot
// com", "user at example com") is deliberately not handled — too many false
// positives in ordinary English text for the gain.
export function refang(text: string): string {
  return text
    .replace(/hxxp/gi, (m) => (m[0] === 'H' ? 'Http' : 'http'))
    .replace(/\[\.\]|\(\.\)|\{\.\}/g, '.')
    .replace(/\[:\]/g, ':')
    .replace(/\[@\]|\(at\)/gi, '@');
}

const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\b/g;
// Anchored, non-global — safe for one-off membership tests. IPV4_RE itself is
// global and stateful (lastIndex); calling .test() on it would corrupt that
// state for later exec() loops in the same extractIndicators() call.
const IPV4_FULL_RE = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;
const SHA256_RE = /\b[a-fA-F0-9]{64}\b/g;
const SHA1_RE = /\b[a-fA-F0-9]{40}\b/g;
const MD5_RE = /\b[a-fA-F0-9]{32}\b/g;
const EMAIL_RE = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g;
const URL_RE = /\bhttps?:\/\/[^\s<>"'()[\]]+/gi;
const DOMAIN_RE = /\b(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}\b/g;

interface Span { start: number; end: number; }

function spansOverlap(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end;
}

function consumedBy(span: Span, consumed: Span[]): boolean {
  return consumed.some((c) => spansOverlap(span, c));
}

function stripTrailingPunctuation(value: string): string {
  return value.replace(/[.,;:!?)\]]+$/, '');
}

function hostnameFromUrl(url: string): string | null {
  try {
    const noScheme = url.replace(/^https?:\/\//i, '');
    const host = noScheme.split(/[/?#]/)[0].split(':')[0];
    return host || null;
  } catch {
    return null;
  }
}

export function extractIndicators(rawText: string): ExtractedIndicator[] {
  const text = refang(rawText);
  const consumed: Span[] = [];
  const seen = new Set<string>(); // `${type}:${value}` for within-run dedup
  const out: ExtractedIndicator[] = [];

  function add(type: ExtractedType, rawValue: string, tags: string[] = []) {
    const value = type === 'domain' || type === 'email' || type === 'file'
      ? stripTrailingPunctuation(rawValue).toLowerCase()
      : stripTrailingPunctuation(rawValue);
    if (!value) return;
    const key = `${type}:${value}`;
    if (seen.has(key)) {
      // Merge tags onto the already-queued item (e.g. a domain found both
      // bare and as a URL host) rather than adding a second row.
      const existing = out.find((o) => o.type === type && o.value === value);
      if (existing) for (const t of tags) if (!existing.tags.includes(t)) existing.tags.push(t);
      return;
    }
    seen.add(key);
    out.push({ type, value, tags: [...tags] });
  }

  function collect(re: RegExp): Span[] {
    const spans: Span[] = [];
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      spans.push({ start: m.index, end: m.index + m[0].length });
      if (m[0].length === 0) re.lastIndex++; // guard against zero-length matches
    }
    return spans;
  }

  // 1. IPv4 first, so step 6 (domains) can exclude anything that is really an IP.
  const ipSpans = collect(IPV4_RE);
  const ipValues = new Set<string>();
  for (const s of ipSpans) {
    const v = text.slice(s.start, s.end);
    ipValues.add(v);
    add('ip', v);
    consumed.push(s);
  }

  // 2-4. Hashes, longest first so a 64/40-char match isn't later re-claimed.
  for (const [re, tag] of [[SHA256_RE, 'hash:sha256'], [SHA1_RE, 'hash:sha1'], [MD5_RE, 'hash:md5']] as const) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const span = { start: m.index, end: m.index + m[0].length };
      if (!consumedBy(span, consumed)) {
        add('file', m[0], [tag]);
        consumed.push(span);
      }
    }
  }

  // 5. Emails.
  {
    EMAIL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = EMAIL_RE.exec(text))) {
      const span = { start: m.index, end: m.index + m[0].length };
      if (!consumedBy(span, consumed)) {
        add('email', m[0]);
        consumed.push(span);
      }
    }
  }

  // 6. URLs — also derive the hostname as its own domain (or ip) indicator.
  {
    URL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = URL_RE.exec(text))) {
      const span = { start: m.index, end: m.index + m[0].length };
      if (!consumedBy(span, consumed)) {
        const cleanUrl = stripTrailingPunctuation(m[0]);
        add('url', cleanUrl);
        consumed.push(span);
        const host = hostnameFromUrl(cleanUrl);
        if (host) {
          if (ipValues.has(host) || IPV4_FULL_RE.test(host)) add('ip', host);
          else add('domain', host);
        }
      }
    }
  }

  // 7. Bare domains not already covered by an email/URL/IP match.
  {
    DOMAIN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DOMAIN_RE.exec(text))) {
      const span = { start: m.index, end: m.index + m[0].length };
      const candidate = stripTrailingPunctuation(m[0]);
      if (consumedBy(span, consumed)) continue;
      if (ipValues.has(candidate)) continue; // numeric labels are valid "domain" syntax too — these are really IPs
      add('domain', candidate);
    }
  }

  return out;
}
