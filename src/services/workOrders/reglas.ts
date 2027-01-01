// Reglas puras de Encargos: sin base de datos ni reloj propio.
import { Prisma, type Payment, type WorkOrder, type WorkOrderQuote } from '@prisma/client'
import { zonaValida } from '@/utils/datetime'
import { venueDayKey } from '@/utils/venueDateKeys'
import type { CotizacionVista, RenglonInput } from './tipos'

// Vive allá porque ese archivo lo carga el cliente de Prisma y no puede traer más dependencias.
export { folioDeEncargo } from '@/services/shared/cuentaDeEncargo'

export const importeDelRenglon = (quantity: Prisma.Decimal.Value, unitPrice: Prisma.Decimal.Value): Prisma.Decimal =>
  new Prisma.Decimal(quantity).mul(unitPrice).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)

// Cada renglón se redondea y después se suma: el total es la suma de lo que el cliente ve.
export const totalDeLaPieza = (lines: RenglonInput[]): Prisma.Decimal =>
  lines.reduce((total, l) => total.add(importeDelRenglon(l.quantity, l.unitPrice)), new Prisma.Decimal(0))

/** El día de calendario de la sucursal ('YYYY-MM-DD'), sin corte de madrugada. */
export const diaDe = (ahora: Date, tz: string): string => venueDayKey(ahora, zonaValida(tz))

/** Vale todo el día `validUntil`; vence a la medianoche de la sucursal. */
export const estaVencida = (validUntil: string, ahora: Date, tz: string): boolean => diaDe(ahora, tz) > validUntil

/** Un `@db.Date` es la medianoche UTC de su día: va y viene como texto, sin pasar por ninguna zona horaria. */
export const fechaDelDia = (dia: string): Date => new Date(`${dia}T00:00:00.000Z`)
export const diaDeLaFecha = (fecha: Date): string => fecha.toISOString().slice(0, 10)

export const claveDeCampo = (label: string, usadas: ReadonlySet<string>): string => {
  const base =
    label
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'dato'
  let clave = base
  for (let n = 2; usadas.has(clave); n++) clave = `${base}-${n}`
  return clave
}

export const sinRepetir = (valores: string[]): boolean => new Set(valores).size === valores.length

/** Las versiones que cuentan, o sólo sus números. `mandada` es la vigente sólo cuando no es la aprobada. */
export interface Versiones<V = number> {
  aprobada: V | null
  mandada: V | null
  borrador: V | null
}

/** Lo que aprueba «Aprobar por el cliente»: lo más nuevo que falta por aprobar. */
export const queAprueba = <V>(v: Versiones<V>): V | null => v.borrador ?? v.mandada

/**
 * Lo que retira «Quitar». `null` es «no hay nada que quitar» y nunca «cancelar»: un encargo aprobado sin cambios también da `null`.
 */
export const queQuita = (v: Versiones<unknown>): { borrador: boolean; mandada: boolean } | null => {
  const borrador = v.borrador !== null && (v.aprobada ?? v.mandada) !== null
  const mandada = v.mandada !== null && v.aprobada !== null
  return borrador || mandada ? { borrador, mandada } : null
}

export const hayCambioPendiente = (v: Versiones<unknown>): boolean => v.aprobada !== null && (v.mandada ?? v.borrador) !== null

type Punteros = Pick<WorkOrder, 'currentQuoteId' | 'acceptedQuoteId'>

/** Las versiones que cuentan (a lo más 3), para leerlas de la base. */
export const soloLasQueCuentan = ({ currentQuoteId, acceptedQuoteId }: Punteros): Prisma.WorkOrderQuoteWhereInput => ({
  OR: [{ id: { in: [currentQuoteId, acceptedQuoteId].flatMap(id => id ?? []) } }, { sentAt: null }],
})

/** Cuál es cuál entre las leídas. La vigente ya aprobada sale como `aprobada`, no como `mandada`. */
export const versionesQueCuentan = <V extends Pick<WorkOrderQuote, 'id' | 'sentAt'>>(encargo: Punteros, versiones: V[]): Versiones<V> => {
  const conId = (id: string | null) => versiones.find(v => v.id === id) ?? null
  return {
    aprobada: conId(encargo.acceptedQuoteId),
    mandada: encargo.currentQuoteId === encargo.acceptedQuoteId ? null : conId(encargo.currentQuoteId),
    borrador: versiones.find(v => !v.sentAt) ?? null,
  }
}

export const estadoDeCotizacion = (
  v: Pick<WorkOrderQuote, 'id' | 'sentAt' | 'acceptedAt' | 'withdrawnAt'>,
  currentQuoteId: string | null,
): CotizacionVista['state'] => {
  if (!v.sentAt) return 'DRAFT'
  if (v.acceptedAt) return 'ACCEPTED'
  if (v.withdrawnAt) return 'WITHDRAWN'
  return v.id === currentQuoteId ? 'SENT' : 'REPLACED'
}

/**
 * Lo que una corrección deja en su fila (`processorData`): `corrige` en el abono de menos, `correccion` en la devolución de más, y de cuánto a
 * cuánto. `debidaEn` va en la devolución que ya se debe en otra cuenta, el Adicional.
 */
interface DeLaCorreccion {
  corrige?: string
  correccion?: true
  before?: number
  after?: number
  originalPaymentId?: string
  debidaEn?: string
}
export const deLaCorreccion = (p: Pick<Payment, 'processorData'>) => (p.processorData ?? {}) as DeLaCorreccion
