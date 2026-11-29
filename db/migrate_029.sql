-- Cross-incident Indicator Library: org-wide, deduplicated indicators that
-- every incident's entities feed into automatically, plus named lists
-- (optionally "watched" for cross-incident alerting) and a minimal platform
-- API key mechanism so a list's feed can be polled by an external tool.

CREATE TABLE IF NOT EXISTS indicators (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  value TEXT NOT NULL,
  verdict TEXT NOT NULL DEFAULT 'unreviewed' CHECK (verdict IN ('malicious','suspicious','harmless','unreviewed')),
  tlp TEXT NOT NULL DEFAULT 'amber' CHECK (tlp IN ('clear','green','amber','red')),
  tags TEXT[] NOT NULL DEFAULT '{}',
  notes TEXT,
  origin TEXT NOT NULL DEFAULT 'incident' CHECK (origin IN ('incident','manual','import')),
  expires_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(org_id, type, value)
);
CREATE INDEX IF NOT EXISTS idx_indicators_org ON indicators(org_id);
CREATE INDEX IF NOT EXISTS idx_indicators_type_value ON indicators(type, value);

CREATE TABLE IF NOT EXISTS indicator_incidents (
  indicator_id UUID NOT NULL REFERENCES indicators(id) ON DELETE CASCADE,
  incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  entity_id UUID REFERENCES entities(id) ON DELETE SET NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (indicator_id, incident_id, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_indicator_incidents_incident ON indicator_incidents(incident_id);

CREATE TABLE IF NOT EXISTS indicator_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  tlp TEXT NOT NULL DEFAULT 'amber' CHECK (tlp IN ('clear','green','amber','red')),
  watched BOOLEAN NOT NULL DEFAULT false,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS indicator_list_members (
  list_id UUID NOT NULL REFERENCES indicator_lists(id) ON DELETE CASCADE,
  indicator_id UUID NOT NULL REFERENCES indicators(id) ON DELETE CASCADE,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (list_id, indicator_id)
);

-- Minimal platform API-key feature: the app has no general-purpose inbound
-- API key mechanism (org_api_keys only stores third-party keys like
-- Anthropic's). No scopes, no expiry — just name + hash + revoke.
CREATE TABLE IF NOT EXISTS platform_api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_platform_api_keys_org ON platform_api_keys(org_id);
