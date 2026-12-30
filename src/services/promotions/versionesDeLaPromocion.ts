/**
 * 🔴 DINERO (hz:2790c379:D1): la cajera cobró un combo SIN INTERNET y, antes de que la venta subiera, el dueño lo editó o lo archivó.
 * Editar recrea los grupos con ids nuevos, así que la venta se rechazaba («Falta elegir una opción…») con el efectivo ya en el cajón; con
 * otro precio, o archivado, quedaba debiendo. Regla general (founder, 28-dic): lo acordado conserva sus condiciones.
 *
 * Por eso, antes de editar o archivar una PUBLICADA se guarda cómo estaba. La busca la venta de la cola y, con internet, la que dice cuándo
 * agregó el combo ([cuandoSeAgrego], hz:afea9bc6:D8).
 */
import { Prisma } from '@prisma/client'
import { VENTANA_DEL_CATALOGO_MS } from '@/services/mobile/precioQueVioElCliente'

// ponytail: las últimas 100. Una venta más vieja que 100 ediciones se queda «por revisar» en la caja; si pasa, van en su propia tabla.
const MAXIMO = 100

const estructura = {
  id: true,
  name: true,
  type: true,
  pricingMode: true,
  priceCents: true,
  validFrom: true,
  validUntil: true,
  daysOfWeek: true,
  timeFrom: true,
  timeUntil: true,
  status: true,
  versionesAnteriores: true,
  groups: {
    select: {
      id: true,
      name: true,
      options: { select: { id: true, productId: true, quantity: true, chargedQuantity: true, priceDeltaCents: true } },
    },
  },
} satisfies Prisma.PromotionSelect

type Fila = Prisma.PromotionGetPayload<{ select: typeof estructura }>
type Condiciones = Omit<Fila, 'id' | 'status' | 'versionesAnteriores'>
export type VersionAnterior = Condiciones & { hasta: Date }

/** Guarda cómo está publicada, en la transacción que la va a cambiar. Un borrador o una archivada no se guardan: ninguna caja los vende. */
export async function guardarVersionEnTx(tx: Prisma.TransactionClient, venueId: string, promotionId: string): Promise<void> {
  // Dos personas guardando a la vez: la segunda guarda lo que dejó la primera. `NO KEY` no frena a las ventas que la están usando.
  await tx.$queryRaw`SELECT 1 FROM "Promotion" WHERE "id" = ${promotionId} AND "venueId" = ${venueId} FOR NO KEY UPDATE`
  const fila = await tx.promotion.findFirst({ where: { id: promotionId, venueId }, select: estructura })
  if (fila?.status !== 'PUBLISHED') return
  const { id: _id, status: _status, versionesAnteriores, ...condiciones } = fila
  const previas = Array.isArray(versionesAnteriores) ? versionesAnteriores : []
  await tx.promotion.update({
    where: { id: promotionId },
    data: { versionesAnteriores: [...previas, { ...condiciones, hasta: new Date() }].slice(-MAXIMO) as unknown as Prisma.InputJsonValue },
  })
}

/**
 * hz:afea9bc6:D8 · cuándo puso la caja el combo en la venta (`promotionRef.addedAt`, ISO con el reloj del aparato). Viene de afuera: vale la
 * misma ventana que el precio que vio el cliente. Lo que no se entiende, lo más viejo o lo futuro es `null`: decide la llegada, como antes.
 */
export function cuandoSeAgrego(addedAt: unknown, llegada: Date): Date | null {
  const hora = typeof addedAt === 'string' ? Date.parse(addedAt) : NaN
  return hora >= llegada.getTime() - VENTANA_DEL_CATALOGO_MS && hora < llegada.getTime() ? new Date(hora) : null
}

const fecha = (v: unknown) => (v ? new Date(v as string) : null)

function leer(json: Prisma.JsonValue): VersionAnterior[] {
  if (!Array.isArray(json)) return []
  return (json as unknown as VersionAnterior[]).map(v => ({
    ...v,
    hasta: new Date(v.hasta),
    validFrom: fecha(v.validFrom),
    validUntil: fecha(v.validUntil),
  }))
}

/** ¿Lo que eligió la caja sale de estos grupos? Cada edición del panel cambia sus ids: así se sabe qué versión tenía. */
export const loElegidoEsDe = (grupos: Condiciones['groups'], elegidas: Array<{ groupId: string; optionId: string }>) =>
  grupos.every(g => elegidas.some(e => e.groupId === g.id && g.options.some(o => o.id === e.optionId)))

/**
 * Con qué condiciones se vendió (o, con internet, se agregó). `null` = las de hoy.
 *
 * Los ids elegidos dicen qué versión tenía la caja. Si se vendió antes del cambio, es ésa. Si se vendió después, con la lista vieja en la
 * caja, también es ésa, y `tarde` la deja por revisar. Con internet, quien llama decide si todavía se respeta.
 */
export function versionConQueSeVendio(
  promocion: { status: string; versionesAnteriores: Prisma.JsonValue; groups: Condiciones['groups'] },
  elegidas: Array<{ groupId: string; optionId: string }>,
  soldAt: Date,
): (VersionAnterior & { tarde: boolean }) | null {
  const suyas = leer(promocion.versionesAnteriores).filter(v => loElegidoEsDe(v.groups, elegidas))
  const deEntonces = suyas.find(v => v.hasta > soldAt)
  if (deEntonces) return { ...deEntonces, tarde: false }
  if (promocion.status === 'PUBLISHED' && loElegidoEsDe(promocion.groups, elegidas)) return null
  const ultima = suyas.at(-1)
  return ultima ? { ...ultima, tarde: true } : null
}
