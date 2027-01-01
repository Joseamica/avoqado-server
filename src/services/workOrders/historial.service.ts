/** El historial de un encargo: los pasos que cada escritura dejó en la bitácora. */
import prisma from '@/utils/prismaClient'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import { encargoNoEncontrado } from './candado'

const TOPE = 100

/** Lo único que sale de un paso, a cualquier nivel: si alguno llegara a guardar la llave de la liga, un costo o la ruta de una foto, aquí se queda. */
const SE_ENSENA = [
  ...'folio quoteNumber draftNumber via name photoId piece from to before after promisedOn promisedTime'.split(' '),
  ...'amount method register dueOn reopened reason kept'.split(' '),
]

interface Paso {
  id: string
  action: string
  at: string
  /** La persona, «Cliente» si fue desde la liga, o `null` si no fue nadie del negocio. */
  by: string | null
  data: Record<string, unknown>
}

/** Lo más nuevo primero. */
export async function historialDe(venueId: string, id: string, page: number, pageSize: number): Promise<{ events: Paso[]; total: number }> {
  if (!(await prisma.workOrder.findUnique({ where: { id, venueId }, select: { id: true } }))) throw encargoNoEncontrado()
  const where = { venueId, entity: 'WorkOrder', entityId: id }
  const porPagina = Math.min(pageSize, TOPE)
  const [pasos, total] = await Promise.all([
    prisma.activityLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * porPagina,
      take: porPagina,
      select: { id: true, action: true, createdAt: true, data: true, staff: { select: { firstName: true, lastName: true } } },
    }),
    prisma.activityLog.count({ where }),
  ])
  return {
    events: pasos.map(({ id, action, createdAt, data, staff }) => {
      const suyo = JSON.parse(JSON.stringify(data ?? {}, SE_ENSENA))
      return { id, action, at: createdAt.toISOString(), by: suyo.via === 'LINK' ? 'Cliente' : nombreDeLaClienta(staff), data: suyo }
    }),
    total,
  }
}
