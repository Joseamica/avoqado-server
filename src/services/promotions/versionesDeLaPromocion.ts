/**
 * 🔴 DINERO (hz:2790c379:D1): la cajera cobró un combo SIN INTERNET y, antes de que la venta subiera, el dueño lo editó o lo archivó.
 * Editar recrea los grupos con ids nuevos, así que la venta se rechazaba («Falta elegir una opción…») con el efectivo ya en el cajón; con
 * otro precio, o archivado, quedaba debiendo. Regla general (founder, 28-dic): lo acordado conserva sus condiciones.
 *
 * Por eso, antes de editar o archivar una PUBLICADA se guarda cómo estaba. La busca la venta de la cola y, con internet, la que dice cuándo
 * agregó el combo ([cuandoSeAgrego], hz:afea9bc6:D8).
 */
import { Prisma } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { VENTANA_DEL_CATALOGO_MS } from '@/services/mobile/precioQueVioElCliente'
import { isWithinVenueSchedule, zonaValida } from '@/utils/datetime'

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
type Vigencia = Pick<Condiciones, 'validFrom' | 'validUntil' | 'daysOfWeek' | 'timeFrom' | 'timeUntil'>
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

/** Vigencia = FECHAS (validFrom/validUntil) ∧ horario (días/horas), en la hora del negocio. */
export const valiaA = (p: Vigencia, hora: Date, zona: string) =>
  (!p.validFrom || hora >= p.validFrom) && (!p.validUntil || hora <= p.validUntil) && isWithinVenueSchedule(p, hora, zona)

/**
 * ¿Esta versión se pudo vender en algún momento de la ventana del catálogo que termina en `llegada`, antes de que la quitaran?
 *
 * Una vigencia sólo empieza en `validFrom`, al empezar un día o a su hora de inicio. Si hubo un momento bueno, también lo fue el primero de la
 * ventana o uno de esos: con mirarlos basta, y no se escapa ningún horario (Codex r3 #2 y #3: el que cruza la medianoche y el de días sueltos).
 */
export function sePudoVender(
  version: Vigencia & { desde: Date | null; hasta: Date },
  llegada: Date,
  zonaDelNegocio: string | null | undefined,
): boolean {
  const zona = zonaValida(zonaDelNegocio)
  const inicio = new Date(Math.max(llegada.getTime() - VENTANA_DEL_CATALOGO_MS, version.desde?.getTime() ?? 0))
  const dias = [0, 1, 2, 3, 4].map(d => formatInTimeZone(new Date(version.hasta.getTime() - d * 24 * 60 * 60 * 1000), zona, 'yyyy-MM-dd'))
  const arranques = dias.flatMap(dia => ['00:00', version.timeFrom ?? '00:00'].map(hora => fromZonedTime(`${dia}T${hora}:00`, zona)))
  return [inicio, version.validFrom ?? inicio, ...arranques].some(
    hora => hora >= inicio && hora <= version.hasta && valiaA(version, hora, zona),
  )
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
): (VersionAnterior & { desde: Date | null; tarde: boolean }) | null {
  const todas = leer(promocion.versionesAnteriores)
  const suyas = todas.filter(v => loElegidoEsDe(v.groups, elegidas))
  // Desde cuándo las cajas la podían tener: al guardar la última con otros ids (cambiar sólo el nombre no los cambia). `null` = no consta.
  const desde = todas[todas.indexOf(suyas[0]) - 1]?.hasta ?? null
  const deEntonces = suyas.find(v => v.hasta > soldAt)
  if (deEntonces) return { ...deEntonces, desde, tarde: false }
  if (promocion.status === 'PUBLISHED' && loElegidoEsDe(promocion.groups, elegidas)) return null
  const ultima = suyas.at(-1)
  return ultima ? { ...ultima, desde, tarde: true } : null
}
