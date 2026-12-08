// Shared "turn an uploaded file or pasted text into IOCs" decision tree,
// used by any route that needs it (currently the incident-scoped bulk
// entity extractor). A .eml/.msg gets real MIME/OLE parsing (sender,
// attachment hashes); everything else is read as text (with PDF/DOCX
// conversion) and run through the generic regex extractor.

import mammoth from 'mammoth';
import { extractPdfText } from './pdfTextExtraction';
import { extractIndicators, ExtractedIndicator } from './iocExtraction';
import { extractFromEml, extractFromMsg } from './emailIocExtraction';

export interface FileExtractionResult {
  indicators: ExtractedIndicator[];
  email?: { from: string | null; subject: string | null; attachmentCount: number };
}

// .txt, .csv, .log, .eml-as-plain-text, or anything unrecognized — read as
// plain UTF-8. (A real .eml/.msg never reaches here — see below — this is
// only the fallback for routes that don't special-case them, or a stray
// .eml hit directly through this function.)
export async function extractTextFromFile(file: Express.Multer.File): Promise<string> {
  const ext = (file.originalname.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') return extractPdfText(file.buffer);
  if (ext === 'docx') return (await mammoth.extractRawText({ buffer: file.buffer })).value;
  return file.buffer.toString('utf8');
}

export async function extractIndicatorsFromUpload(
  file: Express.Multer.File | undefined,
  pastedText: string | undefined,
): Promise<FileExtractionResult> {
  const ext = file ? (file.originalname.split('.').pop() || '').toLowerCase() : '';

  if (file && ext === 'eml') {
    const r = await extractFromEml(file.buffer);
    return { indicators: r.indicators, email: { from: r.from, subject: r.subject, attachmentCount: r.attachmentCount } };
  }
  if (file && ext === 'msg') {
    const r = extractFromMsg(file.buffer);
    return { indicators: r.indicators, email: { from: r.from, subject: r.subject, attachmentCount: r.attachmentCount } };
  }

  const rawText = file ? await extractTextFromFile(file) : (pastedText ?? '');
  return { indicators: extractIndicators(rawText) };
}
