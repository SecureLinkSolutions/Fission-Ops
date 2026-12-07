import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import * as orgRepo from '../repositories/organizationRepository';

const router = Router();

// GET /organizations/me — any authenticated user gets their own org
router.get('/me', authenticate, async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) {
    res.status(400).json({ error: 'No organization associated with this account', code: 'NO_ORG' });
    return;
  }
  const org = await orgRepo.getOrganizationById(orgId);
  if (!org) {
    res.status(404).json({ error: 'Organization not found', code: 'NOT_FOUND' });
    return;
  }
  const stats = await orgRepo.getOrgStats(orgId);
  res.json({ ...org, stats });
});

// PATCH /organizations/me — incident_commander can update their org name
router.patch('/me', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) {
    res.status(400).json({ error: 'No organization associated with this account', code: 'NO_ORG' });
    return;
  }
  const { name } = z.object({ name: z.string().min(1) }).parse(req.body);
  const result = await (async () => {
    const { pool } = await import('../db/pool');
    const r = await pool.query(
      `UPDATE organizations SET name = $1 WHERE id = $2 RETURNING *`,
      [name, orgId],
    );
    return r.rows[0] ?? null;
  })();
  if (!result) {
    res.status(404).json({ error: 'Organization not found', code: 'NOT_FOUND' });
    return;
  }
  res.json(result);
});

// GET /organizations — platform_admin only: list all orgs
router.get('/', authenticate, requireRole('platform_admin'), async (_req: Request, res: Response) => {
  const orgs = await orgRepo.listOrganizations();
  res.json(orgs);
});

// POST /organizations — platform_admin only: create org
router.post('/', authenticate, requireRole('platform_admin'), async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().min(1),
    slug: z.string().regex(/^[a-z0-9-]+$/, 'Slug must only contain lowercase letters, numbers, and hyphens'),
    tier: z.enum(['standard', 'enterprise']).default('standard'),
  });
  const data = schema.parse(req.body);
  const existing = await orgRepo.getOrganizationBySlug(data.slug);
  if (existing) {
    res.status(409).json({ error: 'Slug already taken', code: 'SLUG_TAKEN' });
    return;
  }
  const org = await orgRepo.createOrganization(data);
  res.status(201).json(org);
});

// GET /organizations/:id — platform_admin only: get org with stats
router.get('/:id', authenticate, requireRole('platform_admin'), async (req: Request, res: Response) => {
  const org = await orgRepo.getOrganizationById(req.params.id);
  if (!org) {
    res.status(404).json({ error: 'Organization not found', code: 'NOT_FOUND' });
    return;
  }
  const stats = await orgRepo.getOrgStats(org.id);
  res.json({ ...org, stats });
});

// PATCH /organizations/:id/deactivate — platform_admin only
router.patch('/:id/deactivate', authenticate, requireRole('platform_admin'), async (req: Request, res: Response) => {
  const org = await orgRepo.deactivateOrganization(req.params.id);
  if (!org) {
    res.status(404).json({ error: 'Organization not found', code: 'NOT_FOUND' });
    return;
  }
  res.json(org);
});

// PATCH /organizations/:id/reactivate — platform_admin only
router.patch('/:id/reactivate', authenticate, requireRole('platform_admin'), async (req: Request, res: Response) => {
  const org = await orgRepo.reactivateOrganization(req.params.id);
  if (!org) {
    res.status(404).json({ error: 'Organization not found', code: 'NOT_FOUND' });
    return;
  }
  res.json(org);
});

// GET /organizations/me/api-keys — list org API keys (masked)
router.get('/me/api-keys', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { pool } = await import('../db/pool');
  const SERVICES = ['virustotal', 'abuseipdb', 'shodan', 'anthropic', 'hybrid_analysis', 'abusech'];
  const result = await pool.query(
    `SELECT service, api_key FROM org_api_keys WHERE org_id = $1`,
    [orgId],
  );
  const keyMap = new Map(result.rows.map((r: { service: string; api_key: string }) => [r.service, r.api_key]));
  const response = SERVICES.map((service) => {
    const key = keyMap.get(service) as string | undefined;
    return {
      service,
      has_key: !!key,
      masked_key: key ? ('*'.repeat(key.length - 4) + key.slice(-4)) : null,
    };
  });
  res.json(response);
});

// PUT /organizations/me/api-keys/:service — upsert key
router.put('/me/api-keys/:service', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const service = z.enum(['virustotal', 'abuseipdb', 'shodan', 'anthropic', 'hybrid_analysis', 'abusech']).parse(req.params.service);
  const { api_key } = z.object({ api_key: z.string().min(1) }).parse(req.body);
  const { pool } = await import('../db/pool');
  await pool.query(
    `INSERT INTO org_api_keys (org_id, service, api_key)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, service) DO UPDATE SET api_key = EXCLUDED.api_key`,
    [orgId, service, api_key],
  );
  res.json({ ok: true });
});

// DELETE /organizations/me/api-keys/:service
router.delete('/me/api-keys/:service', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { pool } = await import('../db/pool');
  await pool.query('DELETE FROM org_api_keys WHERE org_id = $1 AND service = $2', [orgId, req.params.service]);
  res.status(204).send();
});

// POST /organizations/me/api-keys/:service/test
router.post('/me/api-keys/:service/test', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const service = z.enum(['virustotal', 'abuseipdb', 'shodan', 'anthropic', 'hybrid_analysis', 'abusech']).parse(req.params.service);
  const { pool } = await import('../db/pool');
  const keyResult = await pool.query(
    `SELECT api_key FROM org_api_keys WHERE org_id = $1 AND service = $2`,
    [orgId, service],
  );
  if (!keyResult.rows[0]) {
    res.json({ success: false, message: 'No API key configured' });
    return;
  }
  const key = keyResult.rows[0].api_key as string;
  try {
    let testUrl: string;
    let headers: Record<string, string> = {};
    let method = 'GET';
    let body: string | undefined;
    if (service === 'virustotal') {
      testUrl = 'https://www.virustotal.com/api/v3/ip_addresses/8.8.8.8';
      headers = { 'x-apikey': key };
    } else if (service === 'abuseipdb') {
      testUrl = 'https://api.abuseipdb.com/api/v2/check?ipAddress=8.8.8.8&maxAgeInDays=90';
      headers = { 'Key': key };
    } else if (service === 'anthropic') {
      testUrl = 'https://api.anthropic.com/v1/models';
      headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
    } else if (service === 'hybrid_analysis') {
      testUrl = 'https://hybrid-analysis.com/api/v2/key/current';
      headers = { 'api-key': key, 'User-Agent': 'Falcon Sandbox' };
    } else if (service === 'abusech') {
      testUrl = 'https://threatfox-api.abuse.ch/api/v1/';
      headers = { 'Auth-Key': key, 'Content-Type': 'application/json' };
      method = 'POST';
      body = JSON.stringify({ query: 'get_iocs', days: 1 });
    } else {
      testUrl = `https://api.shodan.io/api-info?key=${encodeURIComponent(key)}`;
    }
    const resp = await fetch(testUrl, { method, headers, body });
    if (resp.ok) {
      res.json({ success: true, message: 'API key is valid' });
    } else {
      res.json({ success: false, message: `API returned status ${resp.status}` });
    }
  } catch (err) {
    res.json({ success: false, message: 'Connection failed' });
  }
});

// GET /organizations/me/settings
router.get('/me/settings', authenticate, async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { pool } = await import('../db/pool');
  const result = await pool.query(
    `SELECT threat_intel_mode FROM organizations WHERE id = $1`,
    [orgId],
  );
  if (!result.rows[0]) { res.status(404).json({ error: 'Org not found' }); return; }
  res.json({ threat_intel_mode: result.rows[0].threat_intel_mode });
});

// PUT /organizations/me/settings
router.put('/me/settings', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { threat_intel_mode } = z.object({
    threat_intel_mode: z.enum(['automatic', 'manual']),
  }).parse(req.body);
  const { pool } = await import('../db/pool');
  await pool.query(
    `UPDATE organizations SET threat_intel_mode = $1 WHERE id = $2`,
    [threat_intel_mode, orgId],
  );
  res.json({ threat_intel_mode });
});

// PATCH /organizations/me/platform-admin-access — incident_commander can toggle platform admin access
router.patch('/me/platform-admin-access', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { allow } = z.object({ allow: z.boolean() }).parse(req.body);
  const { pool } = await import('../db/pool');
  let expiresAt: string | null = null;
  if (allow) {
    const r = await pool.query(
      `UPDATE organizations
       SET platform_admin_access = TRUE, platform_admin_access_expires_at = NOW() + INTERVAL '7 days'
       WHERE id = $1
       RETURNING platform_admin_access_expires_at`,
      [orgId],
    );
    expiresAt = r.rows[0]?.platform_admin_access_expires_at ?? null;
  } else {
    await pool.query(
      `UPDATE organizations SET platform_admin_access = FALSE, platform_admin_access_expires_at = NULL WHERE id = $1`,
      [orgId],
    );
  }
  await pool.query(
    `INSERT INTO platform_admin_access_log (org_id, action, actor_id, actor_name, actor_role, actor_ip, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [orgId, allow ? 'granted' : 'revoked', req.user!.sub, req.user!.email, req.user!.role, req.ip ?? null, allow ? expiresAt : null],
  );
  res.json({ platform_admin_access: allow, platform_admin_access_expires_at: expiresAt });
});

// GET /organizations/me/platform-admin-access-log — incident_commander can view the access log
router.get('/me/platform-admin-access-log', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { pool } = await import('../db/pool');
  const result = await pool.query(
    `SELECT id, action, actor_id, actor_name, actor_role, actor_ip, expires_at, created_at
     FROM platform_admin_access_log
     WHERE org_id = $1
     ORDER BY created_at DESC
     LIMIT 50`,
    [orgId],
  );
  res.json(result.rows);
});

// GET /organizations/:id/api-keys (platform_admin / for specific org)
router.get('/:id/api-keys', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.role === 'platform_admin' ? req.params.id : req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { pool } = await import('../db/pool');
  const SERVICES = ['virustotal', 'abuseipdb', 'shodan', 'anthropic', 'hybrid_analysis', 'abusech'];
  const result = await pool.query(
    `SELECT service, api_key FROM org_api_keys WHERE org_id = $1`,
    [orgId],
  );
  const keyMap = new Map(result.rows.map((r: { service: string; api_key: string }) => [r.service, r.api_key]));
  const response = SERVICES.map((service) => {
    const key = keyMap.get(service) as string | undefined;
    return {
      service,
      has_key: !!key,
      masked_key: key ? ('*'.repeat(Math.max(0, key.length - 4)) + key.slice(-4)) : null,
    };
  });
  res.json(response);
});

// PUT /organizations/:id/api-keys/:service
router.put('/:id/api-keys/:service', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.role === 'platform_admin' ? req.params.id : req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const service = z.enum(['virustotal', 'abuseipdb', 'shodan', 'anthropic', 'hybrid_analysis', 'abusech']).parse(req.params.service);
  const { api_key } = z.object({ api_key: z.string().min(1) }).parse(req.body);
  const { pool } = await import('../db/pool');
  await pool.query(
    `INSERT INTO org_api_keys (org_id, service, api_key) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, service) DO UPDATE SET api_key = EXCLUDED.api_key`,
    [orgId, service, api_key],
  );
  res.json({ ok: true });
});

// DELETE /organizations/:id/api-keys/:service
router.delete('/:id/api-keys/:service', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.role === 'platform_admin' ? req.params.id : req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { pool } = await import('../db/pool');
  await pool.query('DELETE FROM org_api_keys WHERE org_id = $1 AND service = $2', [orgId, req.params.service]);
  res.status(204).send();
});

// POST /organizations/:id/api-keys/:service/test
router.post('/:id/api-keys/:service/test', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.role === 'platform_admin' ? req.params.id : req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const service = z.enum(['virustotal', 'abuseipdb', 'shodan', 'anthropic', 'hybrid_analysis', 'abusech']).parse(req.params.service);
  const { pool } = await import('../db/pool');
  const keyResult = await pool.query(
    `SELECT api_key FROM org_api_keys WHERE org_id = $1 AND service = $2`,
    [orgId, service],
  );
  if (!keyResult.rows[0]) {
    res.json({ success: false, message: 'No API key configured' });
    return;
  }
  const key = keyResult.rows[0].api_key as string;
  try {
    let testUrl: string;
    let headers: Record<string, string> = {};
    let method = 'GET';
    let body: string | undefined;
    if (service === 'virustotal') {
      testUrl = 'https://www.virustotal.com/api/v3/ip_addresses/8.8.8.8';
      headers = { 'x-apikey': key };
    } else if (service === 'abuseipdb') {
      testUrl = 'https://api.abuseipdb.com/api/v2/check?ipAddress=8.8.8.8&maxAgeInDays=90';
      headers = { 'Key': key };
    } else if (service === 'anthropic') {
      testUrl = 'https://api.anthropic.com/v1/models';
      headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
    } else if (service === 'hybrid_analysis') {
      testUrl = 'https://hybrid-analysis.com/api/v2/key/current';
      headers = { 'api-key': key, 'User-Agent': 'Falcon Sandbox' };
    } else if (service === 'abusech') {
      testUrl = 'https://threatfox-api.abuse.ch/api/v1/';
      headers = { 'Auth-Key': key, 'Content-Type': 'application/json' };
      method = 'POST';
      body = JSON.stringify({ query: 'get_iocs', days: 1 });
    } else {
      testUrl = `https://api.shodan.io/api-info?key=${encodeURIComponent(key)}`;
    }
    const resp = await fetch(testUrl, { method, headers, body });
    if (resp.ok) {
      res.json({ success: true, message: 'API key is valid' });
    } else {
      res.json({ success: false, message: `API returned status ${resp.status}` });
    }
  } catch (err) {
    res.json({ success: false, message: 'Connection failed' });
  }
});

// GET /organizations/:id/settings
router.get('/:id/settings', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.role === 'platform_admin' ? req.params.id : req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { pool } = await import('../db/pool');
  const result = await pool.query(
    `SELECT threat_intel_mode FROM organizations WHERE id = $1`,
    [orgId],
  );
  if (!result.rows[0]) { res.status(404).json({ error: 'Org not found' }); return; }
  res.json({ threat_intel_mode: result.rows[0].threat_intel_mode });
});

// PUT /organizations/:id/settings
router.put('/:id/settings', authenticate, requireRole('incident_commander'), async (req: Request, res: Response) => {
  const orgId = req.user!.role === 'platform_admin' ? req.params.id : req.user!.org_id;
  if (!orgId) { res.status(400).json({ error: 'No org', code: 'NO_ORG' }); return; }
  const { threat_intel_mode } = z.object({
    threat_intel_mode: z.enum(['automatic', 'manual']),
  }).parse(req.body);
  const { pool } = await import('../db/pool');
  await pool.query(
    `UPDATE organizations SET threat_intel_mode = $1 WHERE id = $2`,
    [threat_intel_mode, orgId],
  );
  res.json({ threat_intel_mode });
});

export default router;
