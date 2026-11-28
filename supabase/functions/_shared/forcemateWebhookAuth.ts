// Verifies CC Athletics (ForceMate Cloud) webhook signatures.
// Spec: https://ccathletics.com/api-documentation/#webhooks
//   X-ForceMate-Signature: t=<unix_seconds>,v1=<hex HMAC-SHA256 digest>
//   signed content = `${timestamp}.${rawBody}` (raw, pre-parse bytes)
const encoder = new TextEncoder()

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * Verifies a ForceMate Cloud webhook delivery.
 * @param toleranceSeconds reject deliveries whose timestamp is older than this
 *   (replay protection) - CC Athletics' own docs use 300s.
 */
export async function verifyForceMateSignature(
  secret: string,
  signatureHeader: string | null,
  rawBody: string,
  toleranceSeconds = 300,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!signatureHeader) return { ok: false, reason: 'missing_signature_header' }

  const parts: Record<string, string> = {}
  for (const part of signatureHeader.split(',')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    parts[part.slice(0, idx)] = part.slice(idx + 1)
  }
  const timestamp = parts['t']
  const received = parts['v1']
  if (!timestamp || !received) return { ok: false, reason: 'malformed_signature_header' }

  const tsNum = Number(timestamp)
  if (!Number.isFinite(tsNum)) return { ok: false, reason: 'invalid_timestamp' }
  if (Math.abs(Date.now() / 1000 - tsNum) > toleranceSeconds) return { ok: false, reason: 'timestamp_outside_tolerance' }

  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${rawBody}`))
  const expected = hex(signature)

  if (!timingSafeEqual(received, expected)) return { ok: false, reason: 'signature_mismatch' }
  return { ok: true }
}
