import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { resolveServiceCourses, serviceCourseSnapshotSchema } from '../service-courses/serviceCourseContract'

/**
 * «Ventas» del POS (founder, 5-dic-2026): el detalle de una venta de mesa agrupa sus productos por tiempo, en el orden del negocio
 * («Inmediato», «Aperitivos», «Principales», «Postres» o los que él creó). Aditivo: `courseLabel` y `courseOrder` viajan sólo si la
 * venta trae algún tiempo; si no, el detalle queda igual que antes.
 *
 * Un grupo por TIEMPO, no por texto (Codex r1 #3): la llave es el id de la foto del renglón. Un renglón sin foto (app vieja) toma el
 * id por su nombre, primero con las fotos de ESTA venta y luego con el catálogo actual (Codex r2 #1: así no se separa si el dueño ya
 * lo renombró).
 * - Nombre: el del primer producto que se MANDÓ (por su hora, no por el orden en que lo devuelve la base; Codex r2 #2).
 * - `courseOrder`: el lugar del tiempo DENTRO de esta venta (0, 1, 2…), único por tiempo (Codex r1 #4). Inmediato primero; luego su
 *   lugar en el catálogo actual; si el tiempo ya no existe, la menor posición guardada en sus fotos; si nada, al final. Empates, por el
 *   primero que se mandó.
 */
type Renglon = { id: string; course?: string | null; serviceCourse?: unknown; createdAt?: Date | string | null }
type Catalogo = ReadonlyArray<{ id: string; label: string; kind: string }>
export type TiempoDelRenglon = { courseLabel: string; courseOrder: number }

const INMEDIATO = 'Inmediato'
const plegar = (texto: string) => texto.normalize('NFKC').trim().toLocaleLowerCase('es')
const hora = (r: Renglon) => (r.createdAt == null ? Number.MAX_SAFE_INTEGER : new Date(r.createdAt).getTime() || Number.MAX_SAFE_INTEGER)

function fotoDelTiempo(renglon: Renglon) {
  if (renglon.serviceCourse == null) return null
  const leida = serviceCourseSnapshotSchema.safeParse(renglon.serviceCourse)
  return leida.success ? leida.data : null
}

export function tieneTiempos(renglones: Renglon[]): boolean {
  return renglones.some(r => {
    const foto = fotoDelTiempo(r)
    return foto ? foto.kind === 'STANDARD' : r.course != null
  })
}

export function tiempoDeCadaRenglon(renglones: Renglon[], catalogo: Catalogo): Map<string, TiempoDelRenglon> {
  const resultado = new Map<string, TiempoDelRenglon>()
  if (!tieneTiempos(renglones)) return resultado
  // En el orden en que se mandaron (hora y, si empatan, como vienen).
  const enviados = renglones.map((r, i) => ({ r, i, foto: fotoDelTiempo(r) })).sort((a, b) => hora(a.r) - hora(b.r) || a.i - b.i)
  const inmediatoDelCatalogo = catalogo.find(c => c.kind === 'IMMEDIATE')?.label ?? INMEDIATO
  const lugarPorId = new Map(catalogo.map((c, i) => [c.id, i]))
  const idPorNombre = new Map<string, string>()
  for (const { foto } of enviados)
    if (foto?.kind === 'STANDARD' && !idPorNombre.has(plegar(foto.label))) idPorNombre.set(plegar(foto.label), foto.id)
  for (const c of catalogo) if (c.kind === 'STANDARD' && !idPorNombre.has(plegar(c.label))) idPorNombre.set(plegar(c.label), c.id)

  const grupos = new Map<string, { nombre: string; crudo: number; aparicion: number }>()
  const grupoDe = new Map<string, string>()
  for (const { r, foto } of enviados) {
    const inmediato = foto ? foto.kind === 'IMMEDIATE' : r.course == null
    const nombre = inmediato ? (foto?.label ?? inmediatoDelCatalogo) : (foto?.label ?? r.course!)
    const id = inmediato ? null : (foto?.id ?? idPorNombre.get(plegar(nombre)))
    const llave = inmediato ? 'inmediato' : id != null ? `id:${id}` : `nombre:${plegar(nombre)}`
    const delCatalogo = id != null ? lugarPorId.get(id) : undefined
    const crudo = inmediato ? -1 : (delCatalogo ?? foto?.sortOrder ?? Number.MAX_SAFE_INTEGER)
    const grupo = grupos.get(llave)
    if (!grupo) grupos.set(llave, { nombre, crudo, aparicion: grupos.size })
    else grupo.crudo = Math.min(grupo.crudo, crudo)
    grupoDe.set(r.id, llave)
  }
  const lugar = new Map(
    [...grupos.entries()].sort(([, a], [, b]) => a.crudo - b.crudo || a.aparicion - b.aparicion).map(([llave], i) => [llave, i]),
  )
  for (const r of renglones) {
    const llave = grupoDe.get(r.id)!
    resultado.set(r.id, { courseLabel: grupos.get(llave)!.nombre, courseOrder: lugar.get(llave)! })
  }
  return resultado
}

const guardado = { serviceCourses: true, serviceCoursesRevision: true } as const

/** Lee el catálogo del negocio sólo si la venta trae tiempos. Nunca tumba el detalle: sin catálogo, van en el orden en que aparecen. */
export async function tiemposDeLaVenta(venueId: string, renglones: Renglon[]): Promise<Map<string, TiempoDelRenglon>> {
  if (!tieneTiempos(renglones)) return new Map()
  let catalogo: Catalogo = []
  try {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { organization: { select: guardado }, settings: { select: guardado } },
    })
    if (venue) catalogo = resolveServiceCourses(venue.organization, venue.settings).courses
  } catch (error) {
    logger.warn('[Ventas] No se pudo leer el catálogo de tiempos; el detalle los ordena como aparecen', { error })
  }
  return tiempoDeCadaRenglon(renglones, catalogo)
}
