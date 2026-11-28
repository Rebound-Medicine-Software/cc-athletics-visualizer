-- Support for CC Athletics (ForceMate Cloud) webhook-based ingestion, replacing
-- the 24/7 10-second live-polling pattern that was pulling the full
-- organisation's athlete/recording data from CC Athletics on every refresh
-- (see CC Athletics' own usage email, 2026-11-28: ~1,000 unfiltered
-- /get_athletes calls/day, ~7GB/month).

-- 1) test_data.leg_stance: the live fetch-cc-data path already returns this
--    per-row (dual_leg / left_leg / right_leg) and two real consumers already
--    read it - ComparisonChart.tsx's L/R split and SendReportsModal.tsx's
--    dual-stance de-duplication - but the DB-backed sync-cc-athletics path
--    never wrote it, so test_data has had no column for it. Adding it here so
--    the webhook/nightly-sync pipeline (ccAthleticsTransform.ts) can populate
--    it and the dashboard can read test_data directly instead of live-calling
--    CC Athletics on every poll.
ALTER TABLE public.test_data ADD COLUMN IF NOT EXISTS leg_stance text;

-- 2) SECURITY FIX: test_data's SELECT policy was `USING (true)` - any
--    authenticated caller (anyone who can reach the Supabase client, which is
--    everyone with the app open; the anon key is public by design) could
--    `supabase.from('test_data').select('*')` directly and read every
--    organisation's athlete test data, bypassing every team-scoping check in
--    the application layer entirely. This is the same class of gap already
--    closed on fetch-cc-data, vald-bridge, cal-com-proxy, generate-athlete-report
--    and others (see their PR history) - just never closed on the table itself.
--    It becomes directly relevant now because useSupabaseData.ts is moving
--    from an edge-function proxy (which checked auth, just not team scoping
--    server-side) to querying this table directly, so the table's own RLS is
--    now the only thing standing between a user and every other clinic's data.
--    Matches the predicate already used by this table's own UPDATE/DELETE
--    policies (can_access_team_row), plus the super-admin bypass used
--    elsewhere, so behaviour for existing admin/team flows is unchanged.
--    Note: ~11 legacy jump rows have a null team_id and will become invisible
--    to non-super-admins under this policy (previously they were visible to
--    everyone, which was itself the bug) - safe to backfill later if needed.
DROP POLICY IF EXISTS "Allow public read access to test_data" ON public.test_data;
CREATE POLICY "team can read test_data" ON public.test_data
  FOR SELECT
  USING (is_super_admin() OR (team_id IS NOT NULL AND can_access_team_row(team_id)));
