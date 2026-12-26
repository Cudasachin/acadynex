-- ============================================================================
-- 077_vps_capacity_4vcpu.sql
-- Size default media node viewer_capacity and default tenant concurrency for
-- the 4 ARM64 vCPU / 15 GiB RAM production VPS without shrinking existing
-- higher limits. Idempotent & forward-only.
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'media_nodes') THEN
    UPDATE media_nodes
       SET viewer_capacity = GREATEST(COALESCE(viewer_capacity, 0), 350),
           notes = COALESCE(notes, '') || CASE WHEN COALESCE(notes, '') LIKE '%4-vCPU%' THEN '' ELSE ' | 4-vCPU 15GiB capacity baseline (077)' END
     WHERE tenant_id IS NULL;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'tenants') THEN
    UPDATE tenants
       SET max_concurrent_rooms = GREATEST(COALESCE(max_concurrent_rooms, 0), 6)
     WHERE id = 1;
  END IF;
END $$;

COMMIT;
