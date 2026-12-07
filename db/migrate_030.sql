-- Add hybrid_analysis/abusech as valid org_api_keys services, and give
-- indicators a place to record their own (lightweight, non-entity) enrichment
-- results from those two providers.

ALTER TABLE org_api_keys DROP CONSTRAINT IF EXISTS org_api_keys_service_check;
ALTER TABLE org_api_keys ADD CONSTRAINT org_api_keys_service_check
  CHECK (service IN ('virustotal', 'abuseipdb', 'shodan', 'anthropic', 'hybrid_analysis', 'abusech'));

ALTER TABLE indicators ADD COLUMN IF NOT EXISTS enrichment_data JSONB;
ALTER TABLE indicators ADD COLUMN IF NOT EXISTS enrichment_checked_at TIMESTAMPTZ;
