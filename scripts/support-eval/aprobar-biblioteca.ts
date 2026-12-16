/**
 * Lista de la biblioteca aprobada del soporte por WhatsApp (modo híbrido).
 *
 * Escribe `src/assets/mcp-support-help/library-approved.json` con la huella ACTUAL de cada guía (públicas y del manual interno),
 * conserva los candados (y cualquier etiqueta) ya escritos de las públicas, copia los de las internas de su frontmatter y quita
 * las guías que ya no existen y las de `retired` (públicas que una interna cubre mejor; `retired` se conserva).
 * La aprobación de cada guía es su propia entrada: el bot sólo usa una guía si su archivo y sus candados dan la huella de la lista.
 * Ya no hay una firma de toda la lista (hz:96265c93:D6), así que dos PR que cambian guías distintas se juntan sin choque (dos altas
 * que caen en el mismo renglón sí chocan: se regenera). El `--firmar` de antes no escribe: sólo comprueba que la lista está al día.
 * Falla si dos guías distintas tienen el mismo título, avisa cuántas quedan sin candado e imprime cada página de dinero que no es
 * fuente por falta de su prueba (R1-09): `fuera (NO PROBADO EN APARATO): <id>` o `fuera (NO PROBADO EN NAVEGADOR): <id>`.
 *
 * Uso: npx ts-node -r tsconfig-paths/register scripts/support-eval/aprobar-biblioteca.ts
 */
import fs from 'fs'
import {
  SUPPORT_LIBRARY_MANIFEST,
  duplicateTitles,
  libraryGuideHash,
  readLibrarySources,
  type LibrarySource,
} from '@/services/support/libraryFiles'

type Entry = Record<string, unknown> & { sha256: string; requiredPermissions: string[]; anyPermissions?: string[] }
export interface Manifest {
  version: 1
  /** Guías que ya no se usan (una interna cubre mejor su tarea): id → motivo. */
  retired: Record<string, string>
  guides: Record<string, Entry>
}
const GATE_KEYS = ['requiredPermissions', 'anyPermissions', 'featureCode', 'gateKind', 'activationKey']
/** El motivo con que readLibrarySources deja fuera una página de dinero sin su prueba → lo que se le dice a quien la genera. */
export const UNTESTED_LABELS: Record<string, string> = {
  'not-device-tested': 'NO PROBADO EN APARATO',
  'not-browser-tested': 'NO PROBADO EN NAVEGADOR',
}
/** Las líneas `fuera (NO PROBADO …): <id>` de lo que readLibrarySources dejó fuera, en su orden; otro motivo no imprime nada. */
export const outsideLines = (excluded: { id: string; reason: string }[]): string[] =>
  excluded.filter(e => UNTESTED_LABELS[e.reason]).map(e => `fuera (${UNTESTED_LABELS[e.reason]}): ${e.id}`)

/** Lo que va en la lista: las fuentes menos las de `retired`. */
export function signableSources(sources: LibrarySource[], manifest: Pick<Partial<Manifest>, 'retired'> | null): LibrarySource[] {
  const retired = new Set(Object.keys(manifest?.retired ?? {}))
  return sources.filter(s => !retired.has(s.id))
}

export function buildManifest(previous: unknown, sources: LibrarySource[]): Manifest {
  const prev = previous as Partial<Manifest> | null
  const old = (prev?.guides ?? {}) as Record<string, unknown>
  const retired = prev?.retired ?? {}
  const signable = signableSources(sources, { retired })
  // Una vez por id: los resúmenes se repiten por app con el mismo archivo.
  const byId = new Map(signable.map(s => [s.id, s]))
  const guides: Record<string, Entry> = {}
  for (const [id, { raw, gates }] of [...byId].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const kept = old[id] && typeof old[id] === 'object' ? (old[id] as object) : {}
    // Una interna: el frontmatter manda en sus candados; de la lista vieja sólo quedan las etiquetas.
    const labels = gates ? Object.fromEntries(Object.entries(kept).filter(([key]) => !GATE_KEYS.includes(key))) : kept
    const entry = Object.assign({ sha256: '', requiredPermissions: [] as string[] }, labels, { ...gates })
    entry.sha256 = libraryGuideHash(raw, Object.fromEntries(Object.entries(entry).filter(([key]) => GATE_KEYS.includes(key))))
    guides[id] = entry
  }
  return { version: 1, retired, guides }
}

/** El archivo tal cual se escribe: la prueba compara lo commiteado con esto, byte por byte. */
export const manifestText = (manifest: Manifest) => `${JSON.stringify(manifest, null, 2)}\n`

/** Guías sin ningún candado (permisos, función de plan ni ajuste): responden igual a cualquiera. */
export const ungatedGuides = (manifest: Manifest) =>
  Object.entries(manifest.guides)
    .filter(([, e]) => !e.requiredPermissions.length && !e.anyPermissions?.length && !e.featureCode && !e.gateKind && !e.activationKey)
    .map(([id]) => id)

/** El `--firmar` de antes: no escribe nada; falla si las guías cambiaron desde que se generó (y se revisó) la lista. */
export function assertUpToDate(committed: string | null, next: Manifest) {
  if (committed !== manifestText(next))
    throw new Error('Las guías cambiaron desde que se generó la lista: córrelo otra vez sin --firmar y revisa qué guías cambian.')
}

function main() {
  const committed = fs.existsSync(SUPPORT_LIBRARY_MANIFEST) ? fs.readFileSync(SUPPORT_LIBRARY_MANIFEST, 'utf8') : null
  const previous = committed ? JSON.parse(committed) : null
  const excluded: { id: string; reason: string }[] = []
  const sources = readLibrarySources(undefined, undefined, undefined, (id, reason) => excluded.push({ id, reason }))
  const repeated = duplicateTitles(signableSources(sources, previous))
  if (repeated.length) throw new Error(`Títulos repetidos entre guías distintas: ${repeated.map(ids => ids.join(' = ')).join('; ')}`)
  const next = buildManifest(previous, sources)
  if (process.argv.includes('--firmar')) {
    assertUpToDate(committed, next)
    console.log('Ya no hace falta firmar: la lista está al día con las guías.')
  } else fs.writeFileSync(SUPPORT_LIBRARY_MANIFEST, manifestText(next))
  console.log(`${Object.keys(next.guides).length} guías en la lista`)
  const open = ungatedGuides(next)
  console.log(`${open.length} sin candado (responden igual a cualquiera)${open.length ? `: ${open.join(', ')}` : ''}`)
  for (const line of outsideLines(excluded)) console.log(line)
}

if (require.main === module) {
  try {
    main()
  } catch (err) {
    console.error('aprobar-biblioteca:', (err as Error).message)
    process.exit(1)
  }
}
