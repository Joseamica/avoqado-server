/**
 * hz:80ad6cb1:D1 «El corte que cuadra con el banco»: en qué parte del corte cae cada fila de `Payment` (cobro o devolución).
 *
 * El corte de hoy agrupa sólo por `method`: la tarjeta que cobró la terminal de Avoqado (lo que llega en el depósito) y la que la cajera
 * registró a mano caen juntas en «Tarjeta de crédito», y las formas de pago propias salen como «Otros». Tres partes (planteamiento C):
 * el efectivo como hoy, lo que deposita Avoqado (la respuesta ÚNICA de `paymentIsAvoqadoSettled`) y todo lo demás con su nombre.
 * Cada fila se clasifica por SUS columnas: una devolución resta donde salió su dinero. Pura: la usan la consulta viva y la foto que se firma.
 */
import { PaymentMethod } from '@prisma/client'
import { paymentIsAvoqadoSettled } from './tenderSemantics'

export type SeccionDelCorte = 'EFECTIVO' | 'AVOQADO' | 'OTRAS'

export interface FilaParaSeccion {
  method: string
  type: string
  fundsFlow: string | null
  tenderTypeId: string | null
  tenderLabel: string | null
  externalSource: string | null
  /** `VenueTenderType.name` de su `tenderTypeId` (la devolución de Uber copia el tipo, no la etiqueta). */
  tenderTypeName: string | null
  /** El cobro original de una devolución (`processorData.originalPaymentId`, misma sucursal); `null` si no tiene. */
  original: { method: string; tenderLabel: string | null; externalSource: string | null; tenderTypeName: string | null } | null
}

export interface SeccionDeLaFila {
  seccion: SeccionDelCorte
  etiqueta: string
}

const NOMBRE_DEL_METODO: Record<string, string> = {
  CASH: 'Efectivo',
  CREDIT_CARD: 'Tarjeta de crédito',
  DEBIT_CARD: 'Tarjeta de débito',
  DIGITAL_WALLET: 'Billetera digital',
  BANK_TRANSFER: 'Transferencia',
  CRYPTOCURRENCY: 'Cripto',
  OTHER: 'Otro método',
}

// El mismo nombre que `deliveryTenderLabel` (`deliveryTenderProvisioning.service.ts`); copiado para que esta pieza siga pura.
const NOMBRE_DE_LA_PLATAFORMA: Record<string, string> = {
  UBER_EATS: 'Uber Eats',
  RAPPI: 'Rappi',
  DIDI_FOOD: 'DiDi Food',
  DELIVERECT: 'Deliverect',
}

const texto = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null)

type ConNombre = Pick<FilaParaSeccion, 'tenderLabel' | 'externalSource' | 'tenderTypeName'>
const nombrePropio = (f: ConNombre) =>
  NOMBRE_DE_LA_PLATAFORMA[texto(f.externalSource) ?? ''] ?? texto(f.tenderLabel) ?? texto(f.externalSource) ?? texto(f.tenderTypeName)

export function seccionDelCobro(f: FilaParaSeccion): SeccionDeLaFila {
  if (f.method === PaymentMethod.CASH) return { seccion: 'EFECTIVO', etiqueta: 'Efectivo' }
  if (f.type === 'TEST') return { seccion: 'OTRAS', etiqueta: 'Pago de prueba' }
  const metodo = NOMBRE_DEL_METODO[f.method] ?? f.method
  if (paymentIsAvoqadoSettled(f)) return { seccion: 'AVOQADO', etiqueta: metodo }
  // Sólo una devolución sin nombre propio y por el MISMO medio toma el nombre de su cobro («Clip» devuelto como Clip; r2 N5).
  const delOriginal = f.type === 'REFUND' && f.original && f.original.method === f.method ? nombrePropio(f.original) : null
  return { seccion: 'OTRAS', etiqueta: nombrePropio(f) ?? delOriginal ?? metodo }
}
