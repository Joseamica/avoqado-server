/**
 * hz:80ad6cb1:D1 «El corte que cuadra con el banco»: en qué parte del corte cae cada fila de `Payment` (cobro o devolución).
 *
 * El corte de hoy agrupa sólo por `method`: la tarjeta que cobró la terminal de Avoqado y la que la cajera registró a mano caen juntas
 * en «Tarjeta de crédito», y las formas de pago propias salen como «Otros». Tres partes (planteamiento C): el efectivo como hoy, lo que
 * cobró Avoqado y todo lo demás con su nombre. «Lo cobró Avoqado» es la MISMA regla del Resumen de ventas (`destinationOf`: terminal o
 * en línea, con evidencia de comercio): sin comercio ni sello en línea no va ahí (la venta importada del panel, Codex r5 #1).
 * Cada fila se clasifica por SUS columnas: una devolución resta donde salió su dinero. Pura: la usan la consulta viva y la foto que se firma.
 */
import { PaymentMethod } from '@prisma/client'
import { destinationOf } from '@/services/dashboard/sales-summary.dashboard.service'

export type SeccionDelCorte = 'EFECTIVO' | 'AVOQADO' | 'OTRAS'

export interface FilaParaSeccion {
  method: string
  type: string
  fundsFlow: string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  merchantAccountId: string | null
  ecommerceMerchantId: string | null
  tenderLabel: string | null
  externalSource: string | null
  /** `VenueTenderType.name` de su `tenderTypeId`, el nombre de HOY: el cobro y su devolución lo comparten aunque lo renombren (r5 #3). */
  tenderTypeName: string | null
  /** El cobro original de una devolución (`processorData.originalPaymentId`, misma sucursal); `null` si no tiene. */
  original: {
    method: string
    /** Codex r6 #8: la devolución de un pago de prueba también es de prueba. */
    type?: string | null
    /** Codex r6 #2: la evidencia en línea del original (el Resumen de ventas también la toma de él). */
    fundsFlow?: string | null
    ecommerceMerchantId?: string | null
    tenderLabel: string | null
    externalSource: string | null
    tenderTypeName: string | null
  } | null
}

export interface SeccionDeLaFila {
  seccion: SeccionDelCorte
  etiqueta: string
}

export const NOMBRE_DEL_METODO: Record<string, string> = {
  CASH: 'Efectivo',
  CREDIT_CARD: 'Tarjeta de crédito',
  DEBIT_CARD: 'Tarjeta de débito',
  DIGITAL_WALLET: 'Billetera digital',
  BANK_TRANSFER: 'Transferencia',
  CRYPTOCURRENCY: 'Cripto',
  OTHER: 'Otro método',
}

// El mismo nombre que `deliveryTenderLabel` (`deliveryTenderProvisioning.service.ts`); copiado para que esta pieza siga pura.
// La tarjeta de otra terminal, como el botón del POS y el detalle de la venta (`order.mobile.service.ts`).
// `Map` y no un objeto: la fuente la escribe el gerente, y «constructor» en un objeto contesta una función (hz:801a9cf9:D9, Codex r3).
const NOMBRE_DE_LA_FUENTE = new Map(
  Object.entries({
    UBER_EATS: 'Uber Eats',
    RAPPI: 'Rappi',
    DIDI_FOOD: 'DiDi Food',
    DELIVERECT: 'Deliverect',
    'Tarjeta (terminal externa)': 'Tarjeta (otra terminal)',
  }),
)

const texto = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null)
// Marcas internas de procedencia en `externalSource`, no nombres que la cajera reconozca.
const NO_ES_NOMBRE = new Set(['DASHBOARD_MANUAL'])

type ConNombre = Pick<FilaParaSeccion, 'tenderLabel' | 'externalSource' | 'tenderTypeName'>
export const nombrePropio = (f: ConNombre) => {
  const fuente = texto(f.externalSource)
  return (
    texto(f.tenderTypeName) ??
    NOMBRE_DE_LA_FUENTE.get(fuente ?? '') ??
    texto(f.tenderLabel) ??
    (fuente && !NO_ES_NOMBRE.has(fuente) ? fuente : null)
  )
}

// `sqlEnLineaDeAvoqado` del Resumen: sello en línea o comercio en línea.
const enLineaDeAvoqado = (x: { fundsFlow?: string | null; ecommerceMerchantId?: string | null }) =>
  x.fundsFlow === 'AVOQADO_PROCESSED' || x.ecommerceMerchantId != null

export function seccionDelCobro(f: FilaParaSeccion): SeccionDeLaFila {
  if (f.method === PaymentMethod.CASH) return { seccion: 'EFECTIVO', etiqueta: 'Efectivo' }
  const original = f.type === 'REFUND' ? f.original : null
  if (f.type === 'TEST' || original?.type === 'TEST') return { seccion: 'OTRAS', etiqueta: 'Pago de prueba' }
  const metodo = NOMBRE_DEL_METODO[f.method] ?? f.method
  const destino = destinationOf({
    method: f.method,
    fundsFlow: f.fundsFlow,
    tenderCountsAsCash: f.tenderCountsAsCash,
    hasTender: f.tenderTypeId != null,
    hasMerchant: f.merchantAccountId != null,
    // Como el Resumen (`sqlEnLineaDeAvoqado` de `p` O de `orig`): la devolución de una liga resta donde entró su cobro (r6 #2).
    enLinea: enLineaDeAvoqado(f) || (!!original && enLineaDeAvoqado(original)),
  })
  if (destino === 'terminal' || destino === 'online') return { seccion: 'AVOQADO', etiqueta: metodo }
  // Sólo una devolución sin nombre propio y por el MISMO medio toma el nombre de su cobro («Clip» devuelto como Clip; r2 N5).
  const delOriginal = original && original.method === f.method ? nombrePropio(original) : null
  return { seccion: 'OTRAS', etiqueta: nombrePropio(f) ?? delOriginal ?? metodo }
}

/** Un renglón del corte separado (`porOrigen`): `total` con propina y con las devoluciones restando, como `tenderBreakdown`. */
export interface RenglonPorOrigen {
  seccion: SeccionDelCorte
  etiqueta: string
  method: string
  total: number
  tips: number
}

/** Un grupo de cobros con las mismas columnas de clasificación: `monto` sin propina, `tips` la propina. */
export interface FilaConDinero extends FilaParaSeccion {
  monto: number
  tips: number
}

const pesos = (v: number) => Number(v.toFixed(2))
const ORDEN: Record<SeccionDelCorte, number> = { EFECTIVO: 0, AVOQADO: 1, OTRAS: 2 }

/**
 * Suma los grupos en renglones (sección, nombre, método). Por construcción, por cada `method` la suma de sus renglones es la de su
 * renglón de `tenderBreakdown` cuando los dos salen de las mismas filas (r1 #3).
 */
export function porOrigenDe(filas: FilaConDinero[]): RenglonPorOrigen[] {
  const renglones = new Map<string, RenglonPorOrigen>()
  for (const f of filas) {
    const { seccion, etiqueta } = seccionDelCobro(f)
    const method = f.method || 'OTHER'
    const llave = `${seccion}\u0000${etiqueta}\u0000${method}`
    const r = renglones.get(llave) ?? { seccion, etiqueta, method, total: 0, tips: 0 }
    r.total = pesos(r.total + f.monto + f.tips)
    r.tips = pesos(r.tips + f.tips)
    renglones.set(llave, r)
  }
  return [...renglones.values()].sort((a, b) => ORDEN[a.seccion] - ORDEN[b.seccion] || b.total - a.total)
}
