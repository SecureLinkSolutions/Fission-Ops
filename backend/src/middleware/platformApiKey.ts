import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { pool } from '../db/pool';

// Authenticates a request via a platform API key (X-API-Key header, or HTTP
// Basic with the key as the password) instead of the normal JWT bearer auth.
// Used only by routes meant to be polled by an external tool (a SIEM,
// firewall, etc.) that can't do an interactive login. Looks the key up by
// its stored prefix, then verifies the full value against the bcrypt hash —
// mirrors how user passwords are hashed elsewhere in this codebase
// (see userManagementRepository.ts).
export async function platformApiKeyAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  let presented = req.header('X-API-Key');
  if (!presented) {
    const authHeader = req.header('Authorization');
    if (authHeader?.startsWith('Basic ')) {
      const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
      const colonIdx = decoded.indexOf(':');
      presented = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded;
    }
  }
  if (!presented) {
    res.status(401).json({ error: 'Missing API key', code: 'UNAUTHORIZED' });
    return;
  }

  const prefix = presented.slice(0, 12);
  const candidates = await pool.query(
    `SELECT * FROM platform_api_keys WHERE key_prefix = $1 AND revoked_at IS NULL`,
    [prefix],
  );
  for (const row of candidates.rows) {
    if (await bcrypt.compare(presented, row.key_hash)) {
      pool.query(`UPDATE platform_api_keys SET last_used_at = NOW() WHERE id = $1`, [row.id]).catch(() => {});
      req.platformApiKeyOrgId = row.org_id;
      next();
      return;
    }
  }
  res.status(401).json({ error: 'Invalid or revoked API key', code: 'UNAUTHORIZED' });
}
