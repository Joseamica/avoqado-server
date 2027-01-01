/**
 * Pure presentation helpers for the audit trail — no database, no side effects.
 *
 * They live OUTSIDE `activity-log.service` on purpose. `tests/__helpers__/setup.ts` mocks
 * that whole module globally with `{ logAction: jest.fn() }`, because in most tests the
 * audit write is fire-and-forget noise. The side effect is that ANY pure function added to
 * that file becomes untestable — the import comes back `undefined` and the failure looks
 * like "is not a function", which sends you hunting in the wrong place.
 *
 * Keeping these here is also the better split on its own merits: redaction and formatting
 * are presentation concerns with no reason to sit next to a Prisma client.
 */

/**
 * Keys whose VALUE must never leave the server in an export.
 *
 * Ported from the regex the dashboard applies at render time (`VenueActivityLog.tsx`).
 * Porting it matters: the client-side guard only ran on ONE of the two audit screens — the
 * organization one prints `JSON.stringify(log.data)` raw — and a downloaded file passes
 * through neither. An export is exactly where a token or a card number walks out unnoticed.
 *
 * Permisos 4e-3 (hz:1c2e2347:D7): `auth(?!or)`: quién autorizó (`authorizedBy…`, `authorizerRole`, `overrideAuthorizedBy`) no es
 * un secreto, el dueño tiene que poder leerlo. `authorization` se sigue tapando (y con ella `authorizationCode` y
 * `authorizationNumber`).
 */
const SENSITIVE_KEY_RE =
  /pass(word)?|secret|token|api[-_]?key|authorization|auth(?!or)|cvv|clabe|\bpan\b|card[-_]?number|account[-_]?number|private[-_]?key/i

/** Recursively replace sensitive values, preserving the shape so the row still reads. */
export function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) =>
        SENSITIVE_KEY_RE.test(k) ? [k, '••• redacted'] : [k, redactSensitive(v)],
      ),
    )
  }
  return value
}

/**
 * Permisos 4e-3 (hz:1c2e2347:D7): las llaves donde la bitácora guarda a una persona. Que case de más no estorba: sólo sale un nombre si
 * ese id ES una membresía de sus sucursales (`personasDeLaBitacora`). El filtro sólo evita mandar cada folio a la consulta.
 */
const LLAVE_DE_PERSONA_RE = /(staffVenueId|por|overrideAuthorizedBy)$/i

/** Sólo un cuid: el corte de turno de la TPV guarda el NOMBRE en `autorizadoPor`, y ése ya se lee solo. */
const ID_RE = /^c[a-z0-9]{24}$/

const esMembresia = (llave: string, valor: unknown): valor is string =>
  LLAVE_DE_PERSONA_RE.test(llave) && typeof valor === 'string' && ID_RE.test(valor)

/** Los clientes se guardan con su id, uno (`customerId`) o varios (`customerIds`). */
const LLAVE_DE_CLIENTE_RE = /customerIds?$/i

/** Los clientes de los que hablan esos renglones, sin repetir: los que traen en sus datos y la ficha del renglón (hz:2d85d6fc:D16). */
export function clientesEnLosDatos(filas: { data: unknown; entity?: string | null; entityId?: string | null }[]): string[] {
  const ids = filas.flatMap(({ data, entity, entityId }) => [
    ...(entity === 'Customer' ? [entityId] : []),
    ...Object.entries(data ?? {}).flatMap(([llave, valor]) => (LLAVE_DE_CLIENTE_RE.test(llave) ? valor : [])),
  ])
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && ID_RE.test(id)))]
}

/** Las personas que traen esos renglones, sin repetir: a quién hay que buscarle el nombre. */
export function membresiasEnLosDatos(filas: { data: unknown }[]): string[] {
  const ids = filas.flatMap(({ data }) =>
    Object.entries(data ?? {}).flatMap(([llave, valor]) => (esMembresia(llave, valor) ? [valor] : [])),
  )
  return [...new Set(ids)]
}

/**
 * The jsonb `data` column flattened to something a person can read in a spreadsheet cell.
 *
 * Dumping the raw JSON makes the file unreadable — and an audit trail nobody reads is not an
 * audit trail. Scalars become `key: value` pairs; nested structures collapse to a marker so
 * the reader knows there is more without drowning in it. The untouched JSON still travels in
 * its own column for whoever needs it.
 *
 * Permisos 4e-3 (hz:1c2e2347:D7): con `personas`, cada persona sale con su nombre en vez del id de su membresía.
 */
export function summarizeLogData(data: unknown, maxChars = 300, personas: Record<string, string> = {}): string {
  const safe = redactSensitive(data)
  if (safe === null || safe === undefined) return ''
  if (typeof safe !== 'object') return String(safe)
  const parts = Object.entries(safe as Record<string, unknown>).map(([k, v]) => {
    if (v === null || v === undefined) return `${k}: —`
    if (Array.isArray(v)) return `${k}: (${v.length})`
    if (typeof v === 'object') return `${k}: {…}`
    return `${k}: ${typeof v === 'string' && ID_RE.test(v) ? (personas[v] ?? v) : String(v)}`
  })
  const linea = parts.join(' · ')
  return linea.length > maxChars ? `${linea.slice(0, maxChars - 1)}…` : linea
}
