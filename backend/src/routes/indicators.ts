import { Router, Request, Response } from 'express';
import { z } from 'zod';
import multer from 'multer';
import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { platformApiKeyAuth } from '../middleware/platformApiKey';
import * as repo from '../repositories/indicatorRepository';
import { exportIndicators } from '../services/indicatorExport';
import { extractIndicators } from '../services/iocExtraction';
import { extractFromEml, extractFromMsg } from '../services/emailIocExtraction';
import { runIndicatorEnrichment } from '../services/indicatorEnrichmentService';

const router = Router();
export const indicatorListsRouter = Router();

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

function uploadSingleFile(req: Request, res: Response, next: (err?: unknown) => void) {
  upload.single('file')(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than the 20 MB limit' : err.message;
      res.status(400).json({ error: message, code: 'UPLOAD_ERROR' });
      return;
    }
    next(err);
  });
}

async function extractTextFromFile(file: Express.Multer.File): Promise<string> {
  const ext = (file.originalname.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') {
    const parser = new PDFParse({ data: file.buffer });
    try {
      const parsed = await parser.getText();
      return parsed.text;
    } finally {
      await parser.destroy();
    }
  }
  if (ext === 'docx') {
    const parsed = await mammoth.extractRawText({ buffer: file.buffer });
    return parsed.value;
  }
  // .txt, .csv, .log, .eml, or anything unrecognized — read as plain UTF-8.
  // An .eml is MIME, not plain text, but the headers and body still contain
  // plain IOC-looking strings, which is enough for regex extraction.
  return file.buffer.toString('utf8');
}

const INDICATOR_TYPES = ['hostname', 'ip', 'email', 'domain', 'account', 'file', 'process', 'registry', 'certificate', 'url', 'custom'] as const;
const VERDICTS = ['malicious', 'suspicious', 'harmless', 'unreviewed'] as const;
const TLPS = ['clear', 'green', 'amber', 'red'] as const;

function requireOrg(req: Request, res: Response): string | null {
  if (!req.user!.org_id) {
    res.status(400).json({ error: 'No org context', code: 'NO_ORG' });
    return null;
  }
  return req.user!.org_id;
}

// --- Indicators ---

router.get('/', authenticate, async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const { q, type, verdict, origin, expired, list_id } = req.query;
  const rows = await repo.listIndicators(orgId, {
    q: typeof q === 'string' ? q : undefined,
    type: typeof type === 'string' ? type : undefined,
    verdict: typeof verdict === 'string' ? verdict : undefined,
    origin: typeof origin === 'string' ? origin : undefined,
    expired: expired === 'true',
    listId: typeof list_id === 'string' ? list_id : undefined,
  });
  res.json(rows);
});

const manualIndicatorSchema = z.object({
  type: z.enum(INDICATOR_TYPES),
  value: z.string().min(1).max(500),
  tags: z.array(z.string()).optional(),
  notes: z.string().optional(),
  tlp: z.enum(TLPS).optional(),
  expires_at: z.string().optional(),
});

const MAX_BULK_INDICATORS = 500;

router.post('/', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const body = z.object({
    indicators: z.array(manualIndicatorSchema).min(1).max(MAX_BULK_INDICATORS),
    list_id: z.string().uuid().optional(),
  }).parse(req.body);
  const result = await repo.addIndicatorsManually(orgId, body.indicators, req.user!.sub, body.list_id);
  res.status(201).json(result);
});

function sanitizeSource(source: string): string {
  return source.replace(/[\r\n\t]/g, ' ').trim().slice(0, 200);
}

router.post('/extract', authenticate, requireRole('analyst'), uploadSingleFile, async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;

  const file = req.file;
  const pastedText = typeof req.body.text === 'string' ? req.body.text : undefined;
  if (!file && !pastedText) {
    res.status(400).json({ error: 'Provide a file or pasted text', code: 'NO_INPUT' });
    return;
  }

  let rawText: string;
  try {
    rawText = file ? await extractTextFromFile(file) : pastedText!;
  } catch (err: unknown) {
    const msg = (err as Error)?.message ?? 'Could not read the document';
    res.status(400).json({ error: `Could not parse the uploaded document: ${msg}`, code: 'PARSE_ERROR' });
    return;
  }

  const source = sanitizeSource(
    typeof req.body.source === 'string' && req.body.source.trim()
      ? req.body.source
      : (file ? file.originalname : 'Pasted text'),
  );
  const listId = typeof req.body.list_id === 'string' && req.body.list_id ? req.body.list_id : undefined;

  const found = extractIndicators(rawText);
  const sourceTag = `source:${source}`;
  const items = found.map((f) => ({ type: f.type, value: f.value, tags: [sourceTag, ...f.tags] }));

  const byType: Record<string, number> = {};
  for (const f of found) byType[f.type] = (byType[f.type] ?? 0) + 1;

  if (items.length === 0) {
    res.json({ source, found: 0, created: 0, already_existed: 0, by_type: byType, results: [] });
    return;
  }

  const result = await repo.addIndicatorsManually(orgId, items, req.user!.sub, listId, 'import');
  res.status(201).json({
    source,
    found: items.length,
    created: result.created,
    already_existed: result.already_existed,
    by_type: byType,
    results: result.results.map((r) => ({
      type: r.indicator.type,
      value: r.indicator.value,
      tags: r.indicator.tags,
      verdict: r.indicator.verdict,
      tlp: r.indicator.tlp,
      wasNew: r.wasNew,
    })),
  });
});

const ENRICHABLE_TYPES = ['ip', 'domain', 'hostname', 'url', 'file'];

router.post('/extract-email', authenticate, requireRole('analyst'), uploadSingleFile, async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;

  const file = req.file;
  if (!file) {
    res.status(400).json({ error: 'Provide a .eml or .msg file', code: 'NO_INPUT' });
    return;
  }

  const ext = (file.originalname.split('.').pop() || '').toLowerCase();
  if (ext !== 'eml' && ext !== 'msg') {
    res.status(400).json({ error: 'Unsupported file type, expected .eml or .msg', code: 'UNSUPPORTED_TYPE' });
    return;
  }

  let parsed: { indicators: { type: string; value: string; tags: string[] }[]; from: string | null; subject: string | null; attachmentCount: number };
  try {
    parsed = ext === 'eml' ? await extractFromEml(file.buffer) : extractFromMsg(file.buffer);
  } catch (err: unknown) {
    const msg = (err as Error)?.message ?? 'Could not parse the uploaded email';
    res.status(400).json({ error: `Could not parse the uploaded email: ${msg}`, code: 'PARSE_ERROR' });
    return;
  }

  const source = sanitizeSource(
    typeof req.body.source === 'string' && req.body.source.trim() ? req.body.source : file.originalname,
  );
  const listId = typeof req.body.list_id === 'string' && req.body.list_id ? req.body.list_id : undefined;

  const sourceTag = `source:${source}`;
  const items = parsed.indicators.map((f) => ({ type: f.type, value: f.value, tags: [sourceTag, ...f.tags] }));

  const byType: Record<string, number> = {};
  for (const f of parsed.indicators) byType[f.type] = (byType[f.type] ?? 0) + 1;

  if (items.length === 0) {
    res.json({ source, found: 0, created: 0, already_existed: 0, by_type: byType, results: [], email: { from: parsed.from, subject: parsed.subject, attachmentCount: parsed.attachmentCount } });
    return;
  }

  const result = await repo.addIndicatorsManually(orgId, items, req.user!.sub, listId, 'import');

  res.status(201).json({
    source,
    found: items.length,
    created: result.created,
    already_existed: result.already_existed,
    by_type: byType,
    email: { from: parsed.from, subject: parsed.subject, attachmentCount: parsed.attachmentCount },
    results: result.results.map((r) => ({
      type: r.indicator.type,
      value: r.indicator.value,
      tags: r.indicator.tags,
      verdict: r.indicator.verdict,
      tlp: r.indicator.tlp,
      wasNew: r.wasNew,
    })),
  });

  for (const r of result.results) {
    if (r.wasNew && ENRICHABLE_TYPES.includes(r.indicator.type)) {
      runIndicatorEnrichment(r.indicator.id, orgId).catch(() => {});
    }
  }
});

router.get('/export', authenticate, async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const { ids, format, q, type, verdict, origin } = req.query;
  const idList = typeof ids === 'string' && ids.length > 0 ? ids.split(',') : undefined;
  const rows = await repo.listIndicators(orgId, {
    ids: idList,
    q: typeof q === 'string' ? q : undefined,
    type: typeof type === 'string' ? type : undefined,
    verdict: typeof verdict === 'string' ? verdict : undefined,
    origin: typeof origin === 'string' ? origin : undefined,
  });
  const { body, contentType, ext } = exportIndicators(rows, typeof format === 'string' ? format : 'csv');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="indicators.${ext}"`);
  res.send(body);
});

router.get('/:id', authenticate, async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const indicator = await repo.getIndicatorById(req.params.id, orgId);
  if (!indicator) {
    res.status(404).json({ error: 'Indicator not found', code: 'NOT_FOUND' });
    return;
  }
  res.json(indicator);
});

const patchSchema = z.object({
  verdict: z.enum(VERDICTS).optional(),
  tlp: z.enum(TLPS).optional(),
  tags: z.array(z.string()).optional(),
  notes: z.string().nullable().optional(),
  expires_at: z.string().nullable().optional(),
});

router.patch('/:id', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const patch = patchSchema.parse(req.body);
  const indicator = await repo.updateIndicator(req.params.id, orgId, patch);
  if (!indicator) {
    res.status(404).json({ error: 'Indicator not found', code: 'NOT_FOUND' });
    return;
  }
  res.json(indicator);
});

router.delete('/:id', authenticate, requireRole('senior_analyst'), async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const deleted = await repo.deleteIndicator(req.params.id, orgId);
  if (!deleted) {
    res.status(404).json({ error: 'Indicator not found', code: 'NOT_FOUND' });
    return;
  }
  res.status(204).send();
});

const bulkActionSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(MAX_BULK_INDICATORS),
  action: z.enum(['set_verdict', 'set_tlp', 'add_tags', 'remove_tags', 'add_to_list', 'remove_from_list', 'remove']),
  verdict: z.enum(VERDICTS).optional(),
  tlp: z.enum(TLPS).optional(),
  tags: z.array(z.string()).optional(),
  list_id: z.string().uuid().optional(),
});

router.post('/bulk', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const body = bulkActionSchema.parse(req.body);

  if (body.action === 'remove' && (req.user!.role !== 'senior_analyst' && req.user!.role !== 'incident_commander' && req.user!.role !== 'platform_admin')) {
    res.status(403).json({ error: 'Insufficient permissions to remove indicators', code: 'FORBIDDEN' });
    return;
  }

  let affected = 0;
  for (const id of body.ids) {
    switch (body.action) {
      case 'set_verdict':
        if (await repo.updateIndicator(id, orgId, { verdict: body.verdict })) affected++;
        break;
      case 'set_tlp':
        if (await repo.updateIndicator(id, orgId, { tlp: body.tlp })) affected++;
        break;
      case 'add_tags': {
        const current = await repo.getIndicatorById(id, orgId);
        if (current) {
          const merged = Array.from(new Set([...(current.tags ?? []), ...(body.tags ?? [])]));
          await repo.updateIndicator(id, orgId, { tags: merged });
          affected++;
        }
        break;
      }
      case 'remove_tags': {
        const current = await repo.getIndicatorById(id, orgId);
        if (current) {
          const remaining = (current.tags ?? []).filter((t) => !(body.tags ?? []).includes(t));
          await repo.updateIndicator(id, orgId, { tags: remaining });
          affected++;
        }
        break;
      }
      case 'add_to_list':
        if (body.list_id) { await repo.addListMembers(body.list_id, [id]); affected++; }
        break;
      case 'remove_from_list':
        if (body.list_id) { await repo.removeListMember(body.list_id, id); affected++; }
        break;
      case 'remove':
        if (await repo.deleteIndicator(id, orgId)) affected++;
        break;
    }
  }
  res.json({ affected });
});

// --- Lists ---

indicatorListsRouter.get('/', authenticate, async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  res.json(await repo.listLists(orgId));
});

const listSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().optional(),
  tlp: z.enum(TLPS).optional(),
  watched: z.boolean().optional(),
});

indicatorListsRouter.post('/', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const body = listSchema.parse(req.body);
  res.status(201).json(await repo.createList(orgId, body, req.user!.sub));
});

indicatorListsRouter.get('/:id', authenticate, async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const list = await repo.getListById(req.params.id, orgId);
  if (!list) {
    res.status(404).json({ error: 'List not found', code: 'NOT_FOUND' });
    return;
  }
  res.json(list);
});

indicatorListsRouter.patch('/:id', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const patch = listSchema.partial().parse(req.body);
  const list = await repo.updateList(req.params.id, orgId, patch);
  if (!list) {
    res.status(404).json({ error: 'List not found', code: 'NOT_FOUND' });
    return;
  }
  res.json(list);
});

indicatorListsRouter.delete('/:id', authenticate, requireRole('senior_analyst'), async (req: Request, res: Response) => {
  const orgId = requireOrg(req, res);
  if (!orgId) return;
  const deleted = await repo.deleteList(req.params.id, orgId);
  if (!deleted) {
    res.status(404).json({ error: 'List not found', code: 'NOT_FOUND' });
    return;
  }
  res.status(204).send();
});

indicatorListsRouter.post('/:id/members', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  const { indicator_ids } = z.object({ indicator_ids: z.array(z.string().uuid()).min(1).max(MAX_BULK_INDICATORS) }).parse(req.body);
  await repo.addListMembers(req.params.id, indicator_ids);
  res.status(204).send();
});

indicatorListsRouter.delete('/:id/members/:indicatorId', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  await repo.removeListMember(req.params.id, req.params.indicatorId);
  res.status(204).send();
});

// External-facing feed — authenticated via platform API key, not a JWT.
indicatorListsRouter.get('/:id/feed', platformApiKeyAuth, async (req: Request, res: Response) => {
  const orgId = req.platformApiKeyOrgId!;
  const list = await repo.getListById(req.params.id, orgId);
  if (!list) {
    res.status(404).json({ error: 'List not found', code: 'NOT_FOUND' });
    return;
  }
  if (list.tlp === 'red') {
    res.status(403).json({ error: 'TLP:RED lists have no feed', code: 'FORBIDDEN' });
    return;
  }
  const types = typeof req.query.types === 'string' ? req.query.types.split(',') : undefined;
  const flagged = req.query.flagged === 'true';
  const rows = await repo.getFeedIndicators(req.params.id, types, flagged);
  const format = typeof req.query.format === 'string' ? req.query.format : 'txt';
  const { body, contentType } = exportIndicators(rows, format);
  res.setHeader('Content-Type', contentType);
  res.send(body);
});

export default router;
