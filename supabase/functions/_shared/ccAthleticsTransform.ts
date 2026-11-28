// Shared CC Athletics (ForceMate Cloud) recording -> test_data row transform.
//
// This is the SINGLE place that turns one CC Athletics "recording" object
// (jump_analysis / isometric_analysis / pogo_jump_analysis) into the
// test_data rows this app stores and renders. It is used by both:
//   - sync-cc-athletics (nightly reconciliation sweep, many athletes/recordings)
//   - cc-webhook (one recording at a time, pushed by a recording.created /
//     recording.updated webhook)
// so the two paths can never drift apart the way the force-plate report's
// phase-detection and Pogo Jump unit logic once did when duplicated.
//
// A CC Athletics "recording" has the identical shape whether it arrives
// embedded in an athlete's recordings map from /get_athletes, or as the
// recording field of a single /get_recording response (CC Athletics' own
// docs: "identical to the way that same recording appears in the recordings
// map of /get_athletes - same shaping, same numbers").

export interface TestDataRow {
  cc_athlete_id: string;
  athlete_name: string;
  team_name: string;
  team_id: string | null;
  test_date: string; // YYYY-MM-DD
  test_name: string;
  repetition_number: number;
  test_type: 'jump' | 'isometric' | 'pogo';
  leg_stance?: string;
  metrics: Record<string, unknown>;
  source: 'api';
}

export interface AthleteContext {
  ccAthleteId: string;
  athleteName: string;
  teamName: string;
  teamId: string | null;
  weightKg?: number | null;
}

/** Which family a recording belongs to, by key presence - the same signal
 * CC Athletics' own webhook payload uses in its optional analysis_type
 * field, but derived from the recording itself so it works for
 * recording.updated events too (whose payload carries no analysis_type). */
export function detectRecordingFamily(recording: any): 'jump' | 'isometric' | 'pogo' | null {
  if (!recording) return null;
  if (Array.isArray(recording.jump_analysis) && recording.jump_analysis.length > 0) return 'jump';
  if (recording.isometric_analysis?.trials) return 'isometric';
  if (recording.pogo_jump_analysis) return 'pogo';
  return null;
}

const toDateOnly = (v: unknown): string => {
  const d = new Date(v as any);
  return isNaN(d.getTime()) ? new Date().toISOString().split('T')[0] : d.toISOString().split('T')[0];
};

function buildJumpRows(ctx: AthleteContext, recording: any): TestDataRow[] {
  const rows: TestDataRow[] = [];
  const jumps = recording.jump_analysis || [];
  jumps.forEach((jump: any, index: number) => {
    const rawJumpType = (jump.plot_annotations?.jump_type || '').toUpperCase();
    const testName = rawJumpType === 'CMJ' ? 'Countermovement Jump'
      : rawJumpType === 'SJ' ? 'Squat Jump'
      : rawJumpType === 'DJ' ? 'Drop Jump'
      : 'Jump Test';

    const legStance = (jump.plot_annotations?.leg_stance || jump.metric_table?.leg_stance || '').toLowerCase();
    const isSingleLeg = legStance === 'left_leg' || legStance === 'right_leg';

    const rawCsvPath = jump.path_to_this_jump_raw_csv ?? jump.path_to_raw_csv ?? recording.path_to_raw_csv ?? null;
    const metrics = {
      ...(jump.metric_table || {}),
      ...(rawCsvPath ? { raw_csv_path: rawCsvPath } : {}),
      ...(jump.sampling_frequency ? { sampling_frequency: jump.sampling_frequency } : {}),
      ...(ctx.weightKg ? { body_mass: ctx.weightKg } : {}),
    };

    const base: TestDataRow = {
      cc_athlete_id: ctx.ccAthleteId,
      athlete_name: ctx.athleteName,
      team_name: ctx.teamName,
      team_id: ctx.teamId,
      test_date: toDateOnly(jump.date ?? recording.date),
      test_name: testName,
      repetition_number: index + 1,
      test_type: 'jump',
      leg_stance: isSingleLeg ? legStance : 'dual_leg',
      metrics,
      source: 'api',
    };
    rows.push(base);

    if (isSingleLeg) {
      const sidePrefix = legStance === 'left_leg' ? 'Left Side' : 'Right Side';
      rows.push({ ...base, test_name: `${sidePrefix} ${testName}`, leg_stance: legStance });
    }
  });
  return rows;
}

function buildIsometricRows(ctx: AthleteContext, recording: any): TestDataRow[] {
  const rows: TestDataRow[] = [];
  const analysis = recording.isometric_analysis;
  if (!analysis?.trials) return rows;

  const exerciseName = recording.exercise_name || 'Isometric Test';
  const isoRawPath = recording.path_to_raw_csv ?? analysis.path_to_raw_csv ?? null;
  const testDate = toDateOnly(recording.date);

  rows.push({
    cc_athlete_id: ctx.ccAthleteId,
    athlete_name: ctx.athleteName,
    team_name: ctx.teamName,
    team_id: ctx.teamId,
    test_date: testDate,
    test_name: exerciseName,
    repetition_number: 1,
    test_type: 'isometric',
    metrics: {
      isometric_analysis: analysis,
      ...(isoRawPath ? { raw_csv_path: isoRawPath } : {}),
      ...(ctx.weightKg ? { body_mass: ctx.weightKg } : {}),
    },
    source: 'api',
  });

  const baseExercise = exerciseName.replace(/[\s_]*(Left|Right)[\s_]*Leg/gi, '').trim();
  analysis.trials.forEach((trial: any, tIndex: number) => {
    const tm = trial.total_metrics || {};
    const trialRawPath = trial.path_to_raw_csv ?? trial.path_to_this_jump_raw_csv ?? isoRawPath;
    const hasLR = tm.force_50ms_left !== undefined || tm.force_peak_left !== undefined ||
      tm.force_50ms_right !== undefined || tm.force_peak_right !== undefined;
    if (!hasLR) return;

    (['left', 'right'] as const).forEach((side) => {
      rows.push({
        cc_athlete_id: ctx.ccAthleteId,
        athlete_name: ctx.athleteName,
        team_name: ctx.teamName,
        team_id: ctx.teamId,
        test_date: testDate,
        test_name: `${side === 'left' ? 'Left' : 'Right'} Side ${baseExercise}`,
        repetition_number: tIndex + 1,
        test_type: 'isometric',
        leg_stance: `${side}_leg`,
        metrics: {
          force_50ms: tm[`force_50ms_${side}`],
          force_250ms: tm[`force_250ms_${side}`],
          force_peak: tm[`force_peak_${side}`],
          steadiness_force_n: (tm.steadiness_rsme_force || 0) * 9.81,
          ...(trialRawPath ? { raw_csv_path: trialRawPath } : {}),
          ...(ctx.weightKg ? { body_mass: ctx.weightKg } : {}),
        },
        source: 'api',
      });
    });
  });

  return rows;
}

function buildPogoRows(ctx: AthleteContext, recording: any): TestDataRow[] {
  const rows: TestDataRow[] = [];
  const analysis = recording.pogo_jump_analysis;
  if (!analysis) return rows;

  const pogoLegStance = (recording.leg_stance || analysis.leg_stance || analysis.avg_metrics?.leg_stance || '').toLowerCase();
  const isSingleLeg = pogoLegStance === 'left_leg' || pogoLegStance === 'right_leg';
  const testDate = toDateOnly(recording.date);
  const sidePrefix = pogoLegStance === 'left_leg' ? 'Left Side' : 'Right Side';

  const pushPair = (testName: string, repetitionNumber: number, metrics: Record<string, unknown>) => {
    rows.push({
      cc_athlete_id: ctx.ccAthleteId, athlete_name: ctx.athleteName, team_name: ctx.teamName, team_id: ctx.teamId,
      test_date: testDate, test_name: testName, repetition_number: repetitionNumber, test_type: 'pogo',
      leg_stance: pogoLegStance || undefined, metrics, source: 'api',
    });
    if (isSingleLeg) {
      rows.push({
        cc_athlete_id: ctx.ccAthleteId, athlete_name: ctx.athleteName, team_name: ctx.teamName, team_id: ctx.teamId,
        test_date: testDate, test_name: `${sidePrefix} ${testName}`, repetition_number: repetitionNumber, test_type: 'pogo',
        leg_stance: pogoLegStance, metrics, source: 'api',
      });
    }
  };

  if (analysis.avg_metrics) {
    pushPair('Pogo Jump', 0, {
      ...analysis.avg_metrics,
      ...(ctx.weightKg ? { body_mass: ctx.weightKg } : {}),
    });
  }

  (analysis.jumps || []).forEach((jump: any, index: number) => {
    const rawPath = jump.path_to_this_jump_raw_csv ?? jump.path_to_raw_csv ?? recording.path_to_raw_csv ?? null;
    pushPair('Pogo Jump', index + 1, {
      ...jump,
      ...(rawPath ? { raw_csv_path: rawPath } : {}),
      ...(ctx.weightKg ? { body_mass: ctx.weightKg } : {}),
    });
  });

  return rows;
}

/** Build every test_data row implied by one CC Athletics recording. */
export function buildTestRowsFromRecording(ctx: AthleteContext, recording: any): TestDataRow[] {
  const family = detectRecordingFamily(recording);
  if (family === 'jump') return buildJumpRows(ctx, recording);
  if (family === 'isometric') return buildIsometricRows(ctx, recording);
  if (family === 'pogo') return buildPogoRows(ctx, recording);
  return [];
}

export function extractDemographics(athlete: any) {
  const info = athlete.player_info || {};
  let age: number | null = null;
  if (info.birth_date) {
    const birthDate = new Date(info.birth_date);
    if (!isNaN(birthDate.getTime())) {
      const today = new Date();
      age = today.getFullYear() - birthDate.getFullYear();
      const monthDiff = today.getMonth() - birthDate.getMonth();
      if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) age--;
    }
  }
  return { gender: info.gender, age, height_cm: info.height_cm, weight_kg: info.weight_kg };
}
