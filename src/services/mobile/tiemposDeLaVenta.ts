import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { resolveServiceCourses, serviceCourseSnapshotSchema } from '../service-courses/serviceCourseContract'

/**
 * «Ventas» del POS (founder, 5-dic-2026): el detalle de una venta de mesa agrupa sus productos por tiempo, en el orden del negocio
 * («Inmediato», «Aperitivos», «Principales», «Postres» o los que él creó). Aditivo: `courseLabel` y `courseOrder` viajan sólo si la
 * venta trae algún tiempo; si no, el detalle queda igual que antes.
 *
 * Cada producto va bajo el NOMBRE con que salió a cocina (founder, 5-dic, «A»): si el dueño renombró un tiempo a media cuenta, salen
 * dos encabezados, como dijeron las comandas. Juntarlos «por id» costó tres rondas de casos raros (Codex r1-r3) y no se hace.
 * - El grupo es el nombre EXACTO (sin juntar mayúsculas: «Postres» y «POSTRES» son dos, Codex r4 #2). Inmediato va aparte de los
 *   tiempos normales aunque se llamen igual, y si lo renombraron a media cuenta también salen sus dos nombres (Codex r4 #1).
 * - `courseOrder`: el lugar del grupo DENTRO de esta venta (0, 1, 2…), único por grupo. Inmediato primero; luego el lugar en el
 *   catálogo actual (por el id de la foto o, sin foto, por el nombre); si ya no existe, la menor posición guardada en sus fotos; si
 *   nada, al final. Empates, por el primero que se mandó.
 */
type Renglon = { id: string; course?: string | null; serviceCourse?: unknown; createdAt?: Date | string | null }
type Catalogo = ReadonlyArray<{ id: string; label: string; kind: string }>
export type TiempoDelRenglon = { courseLabel: string; courseOrder: number }

const INMEDIATO = 'Inmediato'
const exacto = (texto: string) => texto.normalize('NFKC').trim()
const plegar = (texto: string) => exacto(texto).toLocaleLowerCase('es')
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
  // Lo inmediato de una app vieja no guarda su nombre: toma el del primer inmediato con foto de ESTA venta y, si no hay, el de hoy
  // (Codex r5: así no se separa de lo que salió junto a cocina cuando renombraron «Inmediato» después).
  const inmediatoSinFoto =
    enviados.find(e => e.foto?.kind === 'IMMEDIATE')?.foto?.label ?? catalogo.find(c => c.kind === 'IMMEDIATE')?.label ?? INMEDIATO
  const lugarPorId = new Map(catalogo.map((c, i) => [c.id, i]))
  const lugarPorNombre = new Map<string, number>()
  catalogo.forEach((c, i) => {
    if (c.kind === 'STANDARD' && !lugarPorNombre.has(plegar(c.label))) lugarPorNombre.set(plegar(c.label), i)
  })

  const grupos = new Map<string, { nombre: string; crudo: number; aparicion: number }>()
  const grupoDe = new Map<string, string>()
  for (const { r, foto } of enviados) {
    const inmediato = foto ? foto.kind === 'IMMEDIATE' : r.course == null
    const nombre = inmediato ? (foto?.label ?? inmediatoSinFoto) : (foto?.label ?? r.course!)
    const llave = `${inmediato ? 'inmediato' : 'nombre'}:${exacto(nombre)}`
    const delCatalogo = (foto ? lugarPorId.get(foto.id) : undefined) ?? lugarPorNombre.get(plegar(nombre))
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
