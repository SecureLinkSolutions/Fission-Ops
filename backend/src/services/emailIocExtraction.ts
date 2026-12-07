// Parses a dropped .eml (RFC822 MIME) or Outlook .msg file into IOCs:
// sender address, links/domains/IPs/hashes found in the subject+body, and a
// sha256 for every attachment. Reuses extractIndicators() for free-text
// scanning rather than reimplementing regex extraction here.

import { createHash } from 'crypto';
import { simpleParser } from 'mailparser';
import MsgReader from '@kenjiuno/msgreader';
import { extractIndicators, ExtractedIndicator, ExtractedType } from './iocExtraction';

export interface ParsedEmailIndicators {
  indicators: ExtractedIndicator[];
  from: string | null;
  subject: string | null;
  attachmentCount: number;
}

function mergeDedup(items: ExtractedIndicator[]): ExtractedIndicator[] {
  const out: ExtractedIndicator[] = [];
  const index = new Map<string, ExtractedIndicator>();
  for (const item of items) {
    const key = `${item.type}:${item.value}`;
    const existing = index.get(key);
    if (existing) {
      for (const t of item.tags) if (!existing.tags.includes(t)) existing.tags.push(t);
      continue;
    }
    const copy: ExtractedIndicator = { type: item.type, value: item.value, tags: [...item.tags] };
    index.set(key, copy);
    out.push(copy);
  }
  return out;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function addHash(items: ExtractedIndicator[], buffer: Uint8Array, filename: string | undefined): void {
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  items.push({ type: 'file' as ExtractedType, value: sha256, tags: ['email:attachment', `filename:${filename ?? 'unknown'}`] });
}

export async function extractFromEml(buffer: Buffer): Promise<ParsedEmailIndicators> {
  const parsed = await simpleParser(buffer);

  const fromAddr = parsed.from?.value?.[0]?.address ?? null;
  const subject = parsed.subject ?? null;
  const bodyText = [subject ?? '', parsed.text ?? '', parsed.html ? stripHtmlTags(parsed.html) : ''].join('\n');

  let items: ExtractedIndicator[] = extractIndicators(bodyText);
  if (fromAddr) items.push({ type: 'email', value: fromAddr.toLowerCase(), tags: ['email:sender'] });

  for (const attachment of parsed.attachments) {
    addHash(items, attachment.content, attachment.filename);
  }

  items = mergeDedup(items);

  return { indicators: items, from: fromAddr, subject, attachmentCount: parsed.attachments.length };
}

export function extractFromMsg(buffer: Buffer): ParsedEmailIndicators {
  const arrayBuffer = new Uint8Array(buffer).buffer;
  const reader = new MsgReader(arrayBuffer);
  const data = reader.getFileData();

  const fromAddr = data.senderEmail ?? null;
  const subject = data.subject ?? null;
  const bodyText = [subject ?? '', data.body ?? ''].join('\n');

  let items: ExtractedIndicator[] = extractIndicators(bodyText);
  if (fromAddr) items.push({ type: 'email', value: fromAddr.toLowerCase(), tags: ['email:sender'] });

  const attachments = data.attachments ?? [];
  for (const attach of attachments) {
    try {
      const attachmentData = reader.getAttachment(attach);
      addHash(items, attachmentData.content, attach.fileName ?? attach.fileNameShort);
    } catch {
      // Unreadable/embedded attachment — skip rather than fail the whole upload.
    }
  }

  items = mergeDedup(items);

  return { indicators: items, from: fromAddr, subject, attachmentCount: attachments.length };
}
