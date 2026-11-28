import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { TestData } from '@/types/forcePlateTypes';
import { useEffectiveTeamId } from '@/lib/impersonation/useEffectiveTeamId';
import { useAuth } from '@/contexts/AuthContext';
import { useWorkspaceTeams } from '@/hooks/useWorkspaceTeams';

/**
 * Test data for the live dashboard, read directly from `test_data` +
 * `athletes` (tables this app already owns) instead of live-calling CC
 * Athletics via the `fetch-cc-data` edge function on a loop.
 *
 * This used to re-fetch ALL athletes/recordings from CC Athletics every 10
 * SECONDS, 24/7, from every open dashboard tab - CC Athletics flagged this
 * as ~1,000 unfiltered /get_athletes calls/day, ~7GB/month (2026-11-28).
 * Test data now lands in `test_data` via sync-cc-athletics (nightly
 * reconciliation sweep) and cc-webhook (near-real-time, pushed by CC
 * Athletics), so the dashboard reads the DB directly and stays live via a
 * Realtime subscription instead of polling.
 *
 * Scoping mirrors useAthletes.ts: filter by team_id, which is enforced
 * again server-side by test_data's own RLS policy ("team can read
 * test_data") regardless of what this hook sends.
 *
 * - Normal users / impersonated org: workspace team + its child CC teams.
 * - Super admin (no impersonation): unfiltered (global view).
 */
export const useSupabaseData = () => {
  const { profile } = useAuth();
  const { isImpersonating } = useEffectiveTeamId();
  const { data: workspaceTeams } = useWorkspaceTeams();
  const isGlobalAdmin = profile?.role === 'super_admin' && !isImpersonating;
  const queryClient = useQueryClient();

  const workspaceTeamIds = (workspaceTeams ?? []).map((t) => t.id).sort();

  const query = useQuery({
    queryKey: ['cc-athletics-live-data', isGlobalAdmin, workspaceTeamIds.join(',')],
    queryFn: async (): Promise<TestData[]> => {
      if (!isGlobalAdmin && workspaceTeamIds.length === 0) return [];

      let dataQuery = supabase
        .from('test_data')
        .select('athlete_id:cc_athlete_id, athlete_name, team_name, team_id, test_date, test_name, repetition_number, leg_stance, metrics');

      if (!isGlobalAdmin) {
        dataQuery = dataQuery.in('team_id', workspaceTeamIds);
      }

      const { data: rows, error } = await dataQuery;
      if (error) throw new Error(`Failed to fetch test data: ${error.message}`);

      // gender lives on `athletes`, not `test_data` - the nightly sync has
      // never written it there, only the live CC Athletics call attached it
      // inline. Pull it from athletes and merge so the dashboard's sex
      // filter (LiveDataSection, RegionComparison, report filters) keeps
      // working now that this no longer live-calls CC Athletics.
      const athleteIds = [...new Set((rows ?? []).map((r: any) => r.athlete_id))];
      const genderByAthleteId = new Map<string, string | undefined>();
      if (athleteIds.length > 0) {
        let athleteQuery = supabase
          .from('athletes')
          .select('cc_athlete_id, gender')
          .in('cc_athlete_id', athleteIds);
        if (!isGlobalAdmin) {
          athleteQuery = athleteQuery.in('team_id', workspaceTeamIds);
        }
        const { data: athleteRows, error: athleteErr } = await athleteQuery;
        if (athleteErr) {
          console.warn('useSupabaseData: failed to load gender from athletes', athleteErr.message);
        } else {
          (athleteRows ?? []).forEach((a: any) => genderByAthleteId.set(a.cc_athlete_id, a.gender));
        }
      }

      return (rows ?? []).map((r: any) => ({
        ...r,
        gender: genderByAthleteId.get(r.athlete_id),
      })) as TestData[];
    },
    enabled: isGlobalAdmin || workspaceTeams !== undefined,
    staleTime: 30 * 1000,
    retry: 3,
    retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30000),
  });

  // Stay live via Realtime instead of polling: any insert/update/delete on
  // test_data (nightly sync or cc-webhook landing a new test) invalidates
  // this query so the dashboard picks it up within moments, not 10 seconds.
  useEffect(() => {
    const channel = supabase
      .channel('test_data-live')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'test_data' },
        () => {
          queryClient.invalidateQueries({ queryKey: ['cc-athletics-live-data'] });
        },
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [queryClient]);

  return query;
};
