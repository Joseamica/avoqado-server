import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { resolveServiceCourses, serviceCourseSnapshotSchema } from '../service-courses/serviceCourseContract'

/**
 * «Ventas» del POS (founder, 5-dic-2026): el detalle de una venta de mesa agrupa sus productos por tiempo, en el orden del negocio
 * («Inmediato», «Aperitivos», «Principales», «Postres» o los que él creó). Aditivo: `courseLabel` y `courseOrder` viajan sólo si la
 * venta trae algún tiempo; si no, el detalle queda igual que antes.
 *
 * Se agrupa por el TIEMPO (su id en la foto del renglón), no por el texto (Codex r1 #3): todos los productos de un mismo tiempo
 * llevan el mismo nombre (el del primero que se mandó) y el mismo `courseOrder`, aunque el dueño lo haya renombrado a media cuenta.
 * `courseOrder` es el lugar del tiempo DENTRO de esta venta (0, 1, 2…), único por tiempo (Codex r1 #4: dos tiempos nunca empatan).
 * Ese lugar sale de: Inmediato primero; luego el catálogo actual del negocio (por id, y si el renglón es viejo y no trae foto, por
 * nombre); un tiempo que ya no existe usa la posición guardada en su foto y, si no la tiene, va al final («Plato 5», uno borrado).
 * Empates, en el orden en que aparecen.
 */
type Renglon = { id: string; course?: string | null; serviceCourse?: unknown }
type Catalogo = ReadonlyArray<{ id: string; label: string; kind: string }>
export type TiempoDelRenglon = { courseLabel: string; courseOrder: number }

const INMEDIATO = 'Inmediato'
const plegar = (texto: string) => texto.normalize('NFKC').trim().toLocaleLowerCase('es')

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
  const inmediatoDelCatalogo = catalogo.find(c => c.kind === 'IMMEDIATE')?.label ?? INMEDIATO
  const lugarPorId = new Map(catalogo.map((c, i) => [c.id, i]))
  const idPorNombre = new Map(catalogo.filter(c => c.kind === 'STANDARD').map(c => [plegar(c.label), c.id]))
  // Un grupo por tiempo, en el orden en que aparece: su nombre (el primero) y su lugar «crudo» para ordenar.
  const grupos = new Map<string, { nombre: string; crudo: number; aparicion: number }>()
  const grupoDe = new Map<string, string>()
  for (const renglon of renglones) {
    const foto = fotoDelTiempo(renglon)
    const inmediato = foto ? foto.kind === 'IMMEDIATE' : renglon.course == null
    const nombre = inmediato ? (foto?.label ?? inmediatoDelCatalogo) : (foto?.label ?? renglon.course!)
    const id = inmediato ? null : (foto?.id ?? idPorNombre.get(plegar(nombre)))
    const llave = inmediato ? 'inmediato' : id != null ? `id:${id}` : `nombre:${plegar(nombre)}`
    if (!grupos.has(llave)) {
      const crudo = inmediato ? -1 : ((id != null ? lugarPorId.get(id) : undefined) ?? foto?.sortOrder ?? Number.MAX_SAFE_INTEGER)
      grupos.set(llave, { nombre, crudo, aparicion: grupos.size })
    }
    grupoDe.set(renglon.id, llave)
  }
  const lugar = new Map(
    [...grupos.entries()].sort(([, a], [, b]) => a.crudo - b.crudo || a.aparicion - b.aparicion).map(([llave], i) => [llave, i]),
  )
  for (const [renglonId, llave] of grupoDe) {
    resultado.set(renglonId, { courseLabel: grupos.get(llave)!.nombre, courseOrder: lugar.get(llave)! })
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
