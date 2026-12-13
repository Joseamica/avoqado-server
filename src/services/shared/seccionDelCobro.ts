/**
 * hz:80ad6cb1:D1 «El corte que cuadra con el banco»: en qué renglón del corte cae cada fila de `Payment` (cobro o devolución).
 *
 * El corte de hoy agrupa sólo por `method`: la tarjeta que cobró la terminal de Avoqado (lo que liquida el banco) y la que la cajera
 * registró a mano caen juntas en «Tarjeta de crédito», y las formas de pago propias salen como «Otros». Aquí se decide la SECCIÓN por las
 * columnas de LA FILA (una devolución resta donde salió su dinero, no donde entró el cobro; Codex r3 #3) y el NOMBRE que se imprime.
 * Pura: la usan la consulta viva del desglose y la foto que se firma, para que las dos digan lo mismo.
 */
import { PaymentFundsFlow, PaymentMethod } from '@prisma/client'
import { paymentCountsAsDrawerCash } from './tenderSemantics'

export type SeccionDelCorte = 'TERMINAL' | 'EN_LINEA' | 'PLATAFORMA' | 'MANO' | 'SALDO' | 'EFECTIVO'
export type DestinoDelEfectivo = 'GAVETA' | 'MAQUINA'

export interface FilaParaSeccion {
  method: string
  source: string | null
  fundsFlow: string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  tenderLabel: string | null
  externalSource: string | null
  /** `VenueTenderType.systemKind` de su tipo de pago (tarjeta de regalo, saldo a favor, crédito de cambio). */
  systemKind: string | null
  /** La cobró (o la devolvió) la máquina de efectivo (`cashMachineRef`). */
  esMaquina: boolean
  esDevolucion: boolean
  /** El cobro original de una devolución (`processorData.originalPaymentId`, misma sucursal); `null` si no tiene. */
  original: { method: string; tenderLabel: string | null; externalSource: string | null } | null
}

export interface SeccionDeLaFila {
  seccion: SeccionDelCorte
  etiqueta: string
  destino: DestinoDelEfectivo | null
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

const CANALES_EN_LINEA = new Set(['WEB', 'QR', 'SDK'])
const TARJETAS = new Set<string>([PaymentMethod.CREDIT_CARD, PaymentMethod.DEBIT_CARD])

const texto = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null)

function etiquetaDe(f: FilaParaSeccion): string {
  const propia = texto(f.tenderLabel) ?? texto(f.externalSource)
  if (propia) return propia
  // Sólo una devolución sin nombre propio y por el MISMO medio hereda el nombre de su cobro («Clip» devuelto como Clip; r2 N5).
  if (f.esDevolucion && f.original && f.original.method === f.method) {
    const delOriginal = texto(f.original.tenderLabel) ?? texto(f.original.externalSource)
    if (delOriginal) return delOriginal
  }
  return NOMBRE_DEL_METODO[f.method] ?? f.method
}

/**
 * @param poblacion En la foto, la consulta de la que salió la fila ya decidió el efectivo (`GAVETA`, `MAQUINA`, o `null` = «los demás»).
 *   Sin ella (consulta viva), se decide por las columnas con `paymentCountsAsDrawerCash`.
 */
export function seccionDelCobro(f: FilaParaSeccion, poblacion?: { efectivo: DestinoDelEfectivo | null }): SeccionDeLaFila {
  const efectivo: DestinoDelEfectivo | null = poblacion
    ? poblacion.efectivo
    : f.esMaquina
      ? 'MAQUINA'
      : paymentCountsAsDrawerCash(f)
        ? 'GAVETA'
        : null
  if (efectivo) return { seccion: 'EFECTIVO', etiqueta: efectivo === 'MAQUINA' ? 'Efectivo · máquina' : 'Efectivo', destino: efectivo }
  if (f.systemKind) return { seccion: 'SALDO', etiqueta: etiquetaDe(f), destino: null }
  if (f.source === 'DELIVERY_PLATFORM') {
    const plataforma = NOMBRE_DE_LA_PLATAFORMA[texto(f.externalSource) ?? '']
    return { seccion: 'PLATAFORMA', etiqueta: plataforma ?? etiquetaDe(f), destino: null }
  }
  const procesado = f.fundsFlow == null || f.fundsFlow === PaymentFundsFlow.AVOQADO_PROCESSED
  if (procesado && f.source === 'TPV' && TARJETAS.has(f.method)) return { seccion: 'TERMINAL', etiqueta: etiquetaDe(f), destino: null }
  if (procesado && CANALES_EN_LINEA.has(f.source ?? '')) return { seccion: 'EN_LINEA', etiqueta: etiquetaDe(f), destino: null }
  return { seccion: 'MANO', etiqueta: etiquetaDe(f), destino: null }
}
