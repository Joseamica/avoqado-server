import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { resolveServiceCourses, serviceCourseSnapshotSchema } from '../service-courses/serviceCourseContract'

/**
 * «Ventas» del POS (founder, 5-dic-2026): el detalle de una venta de mesa agrupa sus productos por tiempo, en el orden del negocio
 * («Inmediato», «Aperitivos», «Principales», «Postres» o los que él creó). Aditivo: `courseLabel` y `courseOrder` viajan sólo si la
 * venta trae algún tiempo; si no, el detalle queda igual que antes.
 *
 * Nombre: el que tenía el tiempo cuando se mandó (la foto del renglón), no el de hoy. Orden: el guardado en la foto (`sortOrder`); si
 * no lo trae, el lugar del tiempo en el catálogo actual (por id y luego por nombre); si ya no existe («Plato 5», uno borrado), al
 * final, en el orden en que aparece.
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
  const tiempos = new Map<string, TiempoDelRenglon>()
  if (!tieneTiempos(renglones)) return tiempos
  const inmediatoDelCatalogo = catalogo.find(c => c.kind === 'IMMEDIATE')?.label ?? INMEDIATO
  const lugar = (i: number) => (i >= 0 ? i : undefined)
  const sinLugar: string[] = []
  for (const renglon of renglones) {
    const foto = fotoDelTiempo(renglon)
    const nombre = foto ? (foto.kind === 'STANDARD' ? foto.label : null) : (renglon.course ?? null)
    if (nombre == null) {
      tiempos.set(renglon.id, { courseLabel: foto?.label ?? inmediatoDelCatalogo, courseOrder: 0 })
      continue
    }
    let orden =
      foto?.sortOrder ??
      lugar(catalogo.findIndex(c => foto != null && c.id === foto.id)) ??
      lugar(catalogo.findIndex(c => plegar(c.label) === plegar(nombre)))
    if (orden === undefined) {
      if (!sinLugar.includes(plegar(nombre))) sinLugar.push(plegar(nombre))
      orden = Math.max(catalogo.length, 1) + sinLugar.indexOf(plegar(nombre))
    }
    tiempos.set(renglon.id, { courseLabel: nombre, courseOrder: orden })
  }
  return tiempos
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
