import { Router, Request, Response } from 'express';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { auditLog } from '../middleware/audit';
import { createEntitySchema } from '../schemas/entity';
import * as repo from '../repositories/entityRepository';
import * as incidentRepo from '../repositories/incidentRepository';
import { runEnrichment } from '../services/enrichment/enrichmentService';
import { getEnrichmentHistory, recordEnrichment } from '../repositories/enrichmentHistoryRepository';
import * as checklistRepo from '../repositories/checklistRepository';
import { logAudit } from '../repositories/auditRepository';
import { emitToIncident } from '../socket';
import { z } from 'zod';
import { pool } from '../db/pool';
import { Entity } from '../types';
import { recordEntityIndicator } from '../repositories/indicatorRepository';
import { createNotification } from '../repositories/notificationRepository';

const router = Router({ mergeParams: true });

// Feeds every new entity into the cross-incident indicator library, and —
// only the first time THIS incident touches an indicator already sitting in
// a watched list — notifies the incident's assignees. Never throws: a
// library-sync failure must not affect entity creation itself.
async function syncEntityToIndicatorLibrary(entity: Entity, incidentId: string, orgId: string): Promise<void> {
  const { indicator, isNewIncidentLink, watchedListNames } = await recordEntityIndicator(
    orgId, entity.type, entity.value, incidentId, entity.id, entity.created_by,
  );
  if (!isNewIncidentLink || watchedListNames.length === 0) return;

  const assignees = await pool.query(
    `SELECT u.id, u.email, u.org_id FROM incident_assignments ia
     JOIN users u ON u.id = ia.user_id WHERE ia.incident_id = $1`,
    [incidentId],
  );
  for (const assignee of assignees.rows) {
    await createNotification({
      user_id: assignee.id,
      org_id: assignee.org_id,
      type: 'indicator_watch_hit',
      title: `Watched indicator seen: ${indicator.value}`,
      body: `In list(s): ${watchedListNames.join(', ')}`,
      incident_id: incidentId,
      entity_id: entity.id,
    }).catch(() => {});
  }
  emitToIncident(incidentId, 'indicator:watch_hit', { entityId: entity.id, value: indicator.value, lists: watchedListNames });
}

router.get('/', authenticate, async (req: Request, res: Response) => {
  const entities = await repo.listEntitiesByIncident(req.params.incidentId);
  res.json(entities);
});

router.post('/', authenticate, requireRole('analyst'), auditLog('entity', 'CREATE'), async (req: Request, res: Response) => {
  const incident = await incidentRepo.getIncidentById(req.params.incidentId);
  if (!incident) {
    res.status(404).json({ error: 'Incident not found', code: 'NOT_FOUND' });
    return;
  }
  const body = createEntitySchema.parse(req.body);
  const entity = await repo.createEntity({ ...body, incident_id: req.params.incidentId, created_by: req.user!.sub });
  res.status(201).json(entity);
  // Fire-and-forget enrichment and indicator-library sync
  if (req.user!.org_id) {
    runEnrichment(entity.id, req.user!.org_id).catch(() => {});
    syncEntityToIndicatorLibrary(entity, req.params.incidentId, req.user!.org_id).catch(() => {});
  }
  emitToIncident(req.params.incidentId, 'entity:created', entity);
});

const MAX_BULK_ENTITIES = 500;

const bulkEntitySchema = z.object({
  entities: z.array(z.object({
    type: z.enum(['hostname', 'ip', 'email', 'domain', 'account', 'file', 'process', 'registry', 'certificate', 'url', 'custom']),
    value: z.string().min(1).max(255),
    notes: z.string().optional(),
  })).min(1).max(MAX_BULK_ENTITIES),
});

router.post('/bulk', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  const incident = await incidentRepo.getIncidentById(req.params.incidentId);
  if (!incident) {
    res.status(404).json({ error: 'Incident not found', code: 'NOT_FOUND' });
    return;
  }

  const { entities } = bulkEntitySchema.parse(req.body);

  const created: Entity[] = [];
  const errors: { index: number; value: string; error: string }[] = [];

  for (let i = 0; i < entities.length; i++) {
    const row = entities[i];
    try {
      const entity = await repo.createEntity({
        type: row.type,
        value: row.value,
        notes: row.notes,
        incident_id: req.params.incidentId,
        created_by: req.user!.sub,
      });
      created.push(entity);
    } catch (err) {
      errors.push({ index: i, value: row.value, error: err instanceof Error ? err.message : 'Insert failed' });
    }
  }

  res.status(201).json({ created, errors, total: entities.length, succeeded: created.length, failed: errors.length });

  if (created.length > 0) {
    logAudit({
      user_id: req.user!.sub,
      user_email: req.user!.email,
      action: 'BULK_CREATE',
      resource_type: 'entity',
      resource_id: req.params.incidentId,
      new_values: { count: created.length, entity_ids: created.map((e) => e.id) },
      ip_address: req.ip,
    }).catch(() => {});

    if (req.user!.org_id) {
      for (const entity of created) {
        runEnrichment(entity.id, req.user!.org_id).catch(() => {});
        syncEntityToIndicatorLibrary(entity, req.params.incidentId, req.user!.org_id).catch(() => {});
      }
    }
    emitToIncident(req.params.incidentId, 'entity:bulk_created', { count: created.length });
  }
});


router.post('/:id/enrich', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  const entity = await repo.getEntityById(req.params.id);
  if (!entity) {
    res.status(404).json({ error: 'Entity not found', code: 'NOT_FOUND' });
    return;
  }
  if (!req.user!.org_id) {
    res.status(400).json({ error: 'No org context', code: 'NO_ORG' });
    return;
  }
  // Run enrichment with triggered_by context via wrapping
  const triggeredBy = req.user!.sub;
  const triggeredByName = req.user!.email;
  runEnrichment(entity.id, req.user!.org_id, triggeredBy, triggeredByName).catch(() => {});
  res.json({ success: true });
});

router.get('/:id/enrichment-history', authenticate, async (req: Request, res: Response) => {
  const history = await getEnrichmentHistory(req.params.id);
  res.json(history);
});

export default router;

// Checklist routes
router.get('/:id/checklist', authenticate, async (req: Request, res: Response) => {
  const entityId = req.params.id;
  let items = await checklistRepo.getChecklist(entityId);
  if (items.length === 0) {
    // Auto-init from entity type defaults
    const entityResult = await pool.query('SELECT type FROM entities WHERE id = $1', [entityId]);
    if (entityResult.rowCount === 0) {
      res.status(404).json({ error: 'Entity not found', code: 'NOT_FOUND' });
      return;
    }
    const entityType = entityResult.rows[0].type as string;
    const defaults = checklistRepo.DEFAULT_CHECKLIST_ITEMS[entityType] ?? [];
    items = await checklistRepo.initChecklist(
      entityId,
      defaults,
      req.user!.sub,
      req.user!.email,
    );
  }
  res.json(items);
});

router.post('/:id/checklist', authenticate, requireRole('senior_analyst'), async (req: Request, res: Response) => {
  const { item_text } = z.object({ item_text: z.string().min(1) }).parse(req.body);
  const item = await checklistRepo.addCustomItem(
    req.params.id,
    item_text,
    req.user!.sub,
    req.user!.email,
  );
  res.status(201).json(item);
});

router.patch('/:id/checklist/:itemId', authenticate, requireRole('analyst'), async (req: Request, res: Response) => {
  const { checked } = z.object({ checked: z.boolean() }).parse(req.body);
  const item = await checklistRepo.checkItem(
    req.params.itemId,
    req.user!.sub,
    req.user!.email,
    checked,
  );
  if (!item) {
    res.status(404).json({ error: 'Item not found', code: 'NOT_FOUND' });
    return;
  }
  res.json(item);
});

router.delete('/:id/checklist/:itemId', authenticate, requireRole('senior_analyst'), async (req: Request, res: Response) => {
  const deleted = await checklistRepo.deleteCustomItem(req.params.itemId);
  if (!deleted) {
    res.status(404).json({ error: 'Item not found or not a custom item', code: 'NOT_FOUND' });
    return;
  }
  res.status(204).send();
});
