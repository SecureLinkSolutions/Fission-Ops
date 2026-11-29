import { Router, Request, Response } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { pool } from '../db/pool';

const router = Router();

router.get('/', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const result = await pool.query(
    `SELECT id, name, key_prefix, created_at, last_used_at, revoked_at FROM platform_api_keys
     WHERE org_id = $1 ORDER BY created_at DESC`,
    [req.user!.org_id],
  );
  res.json(result.rows);
});

router.post('/', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const { name } = z.object({ name: z.string().min(1).max(200) }).parse(req.body);
  if (!req.user!.org_id) {
    res.status(400).json({ error: 'No org context', code: 'NO_ORG' });
    return;
  }
  const fullKey = `fops_${crypto.randomBytes(32).toString('hex')}`;
  const keyPrefix = fullKey.slice(0, 12);
  const keyHash = await bcrypt.hash(fullKey, 12);
  const result = await pool.query(
    `INSERT INTO platform_api_keys (org_id, name, key_hash, key_prefix, created_by)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, name, key_prefix, created_at`,
    [req.user!.org_id, name, keyHash, keyPrefix, req.user!.sub],
  );
  res.status(201).json({ ...result.rows[0], key: fullKey });
});

router.post('/:id/revoke', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const result = await pool.query(
    `UPDATE platform_api_keys SET revoked_at = NOW() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL RETURNING id`,
    [req.params.id, req.user!.org_id],
  );
  if ((result.rowCount ?? 0) === 0) {
    res.status(404).json({ error: 'API key not found', code: 'NOT_FOUND' });
    return;
  }
  res.status(204).send();
});

export default router;
