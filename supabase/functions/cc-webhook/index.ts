// Receives CC Athletics (ForceMate Cloud) webhooks - recording.created,
// recording.updated, and the dashboard's "Send test event" ping - and
// ingests just the one recording that changed, instead of the old pattern
// of live-polling /get_athletes (every athlete, every recording, no date
// filter) on a loop. See CC Athletics' own webhook docs:
// https://ccathletics.com/api-documentation/#webhooks
//
// Registration is an Organisation-Owner-only step done in ForceMate Cloud
// (Manage -> Organisation -> Webhooks), not something this function can do
// itself - point it at:
//   https://bvieqoevqkwdkphubabt.supabase.co/functions/v1/cc-webhook
// and tick recording.created (and recording.updated, for edits).
//
// Per CC Athletics' own docs, webhooks are "best-effort - keep polling as
// your backstop": delivery can fail, and an endpoint that fails repeatedly
// is auto-disabled. sync-cc-athletics' nightly tests_date_from sweep is that
// backstop here, so a missed or failed delivery is caught within 24h, not
// lost.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0'
import { logActivity, logIntegrationHealth } from '../_shared/logActivity.ts'
import { getServiceRoleKey } from '../_shared/supabaseAdmin.ts'
import { buildTestRowsFromRecording } from '../_shared/ccAthleticsTransform.ts'
import { verifyForceMateSignature } from '../_shared/forcemateWebhookAuth.ts'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const BASE_URL = 'https://europe-west1-forcemate-desktop.cloudfunctions.net'

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  const rawBody = await req.text()
  const signatureHeader = req.headers.get('X-ForceMate-Signature')
  const eventHeader = req.headers.get('X-ForceMate-Event')

  const secret = Deno.env.get('CC_ATHLETICS_WEBHOOK_SECRET')
  if (!secret) {
    console.error('CC_ATHLETICS_WEBHOOK_SECRET not configured')
    await logIntegrationHealth('cc_athletics_webhook', 'failed', { failureReason: 'missing_webhook_secret' })
    return json({ error: 'webhook_not_configured' }, 500)
  }

  const verification = await verifyForceMateSignature(secret, signatureHeader, rawBody)
  if (!verification.ok) {
    console.warn('cc-webhook: rejected delivery', verification.reason)
    await logActivity({
      eventType: 'webhook_rejected', eventSource: 'cc-webhook', severity: 'warning',
      metadata: { reason: verification.reason, event: eventHeader },
    })
    return json({ error: 'invalid_signature', reason: verification.reason }, 401)
  }

  let payload: any
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return json({ error: 'invalid_json' }, 400)
  }

  if (payload.event === 'ping') {
    return json({ ok: true, event: 'ping' })
  }

  if (payload.event !== 'recording.created' && payload.event !== 'recording.updated') {
    return json({ ok: true, ignored: payload.event })
  }

  const athleteId: string | undefined = payload.data?.athlete_id
  const recordingId: string | undefined = payload.data?.recording_id
  if (!athleteId || !recordingId) {
    return json({ error: 'missing_athlete_or_recording_id' }, 400)
  }

  const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', getServiceRoleKey())
  const startedAt = Date.now()

  try {
    const { data: athleteRow, error: athleteErr } = await admin
      .from('athletes')
      .select('name, weight_kg, team_id, teams ( name )')
      .eq('cc_athlete_id', athleteId)
      .maybeSingle()

    if (athleteErr || !athleteRow) {
      console.log('cc-webhook: athlete not yet known locally, deferring to nightly sync', { athleteId, recordingId })
      await logActivity({
        eventType: 'webhook_athlete_unknown', eventSource: 'cc-webhook', severity: 'info',
        metadata: { cc_athlete_id: athleteId, recording_id: recordingId, event: payload.event },
      })
      return json({ ok: true, deferred: 'athlete_not_yet_synced' })
    }

    const ccApiKey = Deno.env.get('CC_ATHLETICS_API_KEY')
    if (!ccApiKey) {
      await logIntegrationHealth('cc_athletics_webhook', 'failed', { failureReason: 'missing_api_key' })
      return json({ error: 'cc_athletics_api_key_not_configured' }, 500)
    }

    const recordingUrl = new URL(`${BASE_URL}/get_recording`)
    recordingUrl.searchParams.set('athlete_id', athleteId)
    recordingUrl.searchParams.set('recording_id', recordingId)
    const recordingRes = await fetch(recordingUrl.toString(), { headers: { 'X-API-Key': ccApiKey } })
    if (!recordingRes.ok) {
      const text = await recordingRes.text().catch(() => '')
      throw new Error(`get_recording failed: HTTP ${recordingRes.status} ${text.slice(0, 200)}`)
    }
    const { recording } = await recordingRes.json()

    const rows = buildTestRowsFromRecording(
      {
        ccAthleteId: athleteId,
        athleteName: athleteRow.name,
        teamName: (athleteRow as any).teams?.name || 'Unknown Team',
        teamId: athleteRow.team_id,
        weightKg: athleteRow.weight_kg,
      },
      recording,
    )

    if (rows.length === 0) {
      console.log('cc-webhook: recording matched no known test family (cop/golf/squat/unknown not yet ingested)', { athleteId, recordingId })
      await logActivity({
        eventType: 'webhook_unhandled_family', eventSource: 'cc-webhook', severity: 'info',
        metadata: { cc_athlete_id: athleteId, recording_id: recordingId, event: payload.event, analysis_type: payload.data?.analysis_type },
      })
      return json({ ok: true, ignored: 'unhandled_test_family' })
    }

    const { error: upsertErr } = await admin
      .from('test_data')
      .upsert(rows, { onConflict: 'cc_athlete_id,test_date,test_name,repetition_number' })
    if (upsertErr) throw new Error(`test_data upsert failed: ${upsertErr.message}`)

    await logActivity({
      eventType: 'test_ingest_success', eventSource: 'cc-webhook', severity: 'info', teamId: athleteRow.team_id,
      metadata: { cc_athlete_id: athleteId, recording_id: recordingId, event: payload.event, rows_written: rows.length },
    })
    await logIntegrationHealth('cc_athletics_webhook', 'success', {
      teamId: athleteRow.team_id, latencyMs: Date.now() - startedAt,
      payload: { rows_written: rows.length, event: payload.event },
    })

    return json({ ok: true, rows_written: rows.length })
  } catch (err) {
    const message = (err as Error).message || 'unknown_error'
    console.error('cc-webhook error:', message)
    await logActivity({
      eventType: 'test_ingest_failed', eventSource: 'cc-webhook', severity: 'critical',
      metadata: { failure_reason: message, cc_athlete_id: athleteId, recording_id: recordingId, event: payload.event },
    })
    await logIntegrationHealth('cc_athletics_webhook', 'failed', { failureReason: message })
    return json({ error: message }, 500)
  }
})
