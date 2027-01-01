/**
 * A qué cuenta se cobró, de VARIAS sucursales en una lectura: el reparto del «Estado del periodo» del Resumen de ventas
 * (`statementDestinations` y «Por comercio» de `getSalesSummary`), al centavo. El enunciado es copia de su `completedGroups` y el destino
 * lo decide la misma `destinationOf`; los compara `tests/integration/negocios/cuentasPorSucursal.integration.test.ts`.
 *
 * Los importes llevan propina, ya tienen restados los reembolsos y van ANTES de comisiones: no son lo que deposita el banco.
 */
import type { Prisma } from '@prisma/client'

import { destinationOf, SQL_MONEDA_DEL_COBRO, sqlEnLineaDeAvoqado } from '@/services/dashboard/sales-summary.dashboard.service'
import { sqlPaymentIsNotExchangeCredit } from '@/services/exchanges/exchangeMarks'
import { sqlCobroNoEsSaldoDeRegaloTexto } from '@/services/giftCards/giftCardMarks'
import { forEachLegacyPaymentPage, sumsLegacyQrPayments } from '@/services/legacy/qrPayments.legacy.service'
import { sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'
import { sqlRangoHoraReal } from '@/services/shared/horaRealDelAparato'
import { sqlNoEsDelMedioSaldoAFavor } from '@/services/storeCredit/saldoAFavorEnLectores'
import prisma from '@/utils/prismaClient'
import { utcTsParam } from '@/utils/sqlDates'

/** Importes en pesos con dos decimales. */
export interface PanelAccounts {
  /** De la que más cobró a la que menos. `transactions` = como `chargedCount` del Resumen: sin reembolsos ni cobros de $0. */
  accounts: {
    id: string
    name: string
    affiliation: string | null
    /** Sólo si todas las sucursales donde cobró dan la misma; `null` si a una le falta, tiene otra o no se puede ver. */
    legalName: string | null
    collected: number
    transactions: number
    venueIds: string[]
  }[]
  /** Ya con `cashRounding`: lo que la sucursal enseña en «Ya en tu mano». */
  cash: number
  /** Con signo; informativo, ya va dentro de `cash`. */
  cashRounding: number
  online: number
  other: number
  /** `accounts` + `cash` + `online` + `other`. */
  total: number
  /** Lo cobrado en otra moneda no se suma ni se convierte. */
  foreign: { currency: string; collected: number }[]
}

const centavos = (pesos: string | number | Prisma.Decimal) => Math.round(Number(pesos) * 100)

/** Un cobro de $0 (cortesía o descuento) no es dinero. */
const MUEVE_DINERO = `NOT (p."amount" = 0 AND p."tipAmount" = 0)`

/**
 * `sesiones_extranjeras` es `sqlSesionesExtranjeras` del Resumen con su sucursal: el mismo folio en dos sucursales no presta su moneda.
 * Es función y no constante para armarse al llamarla: al importar, tronaría en las pruebas que simulan el Resumen.
 */
const sqlCobrado = () => `
  WITH sesiones_extranjeras AS MATERIALIZED (
    SELECT DISTINCT ON (em."venueId", e.tipo, e.enlace) em."venueId", e.tipo, e.enlace, e.moneda
    FROM "CheckoutSession" cs
    JOIN "EcommerceMerchant" em ON em.id = cs."ecommerceMerchantId"
    CROSS JOIN LATERAL (VALUES
      ('pago', cs."paymentId", UPPER(TRIM(cs."currency"))),
      ('cobro', CASE WHEN cs."paymentId" IS NULL THEN cs."sessionId" END, UPPER(TRIM(cs."currency"))),
      ('cobro', CASE WHEN cs."paymentId" IS NULL THEN cs."blumonCheckoutId" END, UPPER(TRIM(cs."currency"))),
      ('cobro', CASE WHEN cs."paymentId" IS NULL THEN cs."metadata" ->> 'stripePaymentIntentId' END, UPPER(TRIM(cs."currency")))
    ) AS e(tipo, enlace, moneda)
    WHERE em."venueId" = ANY($1::text[])
      AND cs."status" = 'COMPLETED'
      AND UPPER(TRIM(cs."currency")) NOT IN ('MXN', '484')
      AND e.enlace IS NOT NULL
    ORDER BY em."venueId", e.tipo, e.enlace, cs."createdAt"
  )
  SELECT p."venueId", p."method"::text AS "method", p."fundsFlow"::text AS "fundsFlow", p."tenderTypeId", p."tenderCountsAsCash",
         p."merchantAccountId",
         (${sqlEnLineaDeAvoqado('p')} OR ${sqlEnLineaDeAvoqado('orig')}) AS "enLinea",
         ${SQL_MONEDA_DEL_COBRO} AS "moneda",
         SUM(p."amount" + p."tipAmount")::text AS "cobrado",
         SUM(p."cashRoundingAmount")::text AS "redondeo",
         (COUNT(*) FILTER (WHERE ${MUEVE_DINERO}))::int AS "movimientos",
         (COUNT(*) FILTER (WHERE p."type" IS DISTINCT FROM 'REFUND' AND ${MUEVE_DINERO}))::int AS "cobros"
  FROM "Payment" p
  LEFT JOIN "Payment" orig ON p."type" = 'REFUND' AND orig.id = p."processorData" ->> 'originalPaymentId' AND orig."venueId" = p."venueId"
  LEFT JOIN sesiones_extranjeras sx_pago ON sx_pago."venueId" = p."venueId" AND sx_pago.tipo = 'pago'
    AND sx_pago.enlace = (CASE WHEN orig.id IS NOT NULL THEN orig.id ELSE p.id END)
  LEFT JOIN sesiones_extranjeras sx_cobro ON sx_cobro."venueId" = p."venueId" AND sx_cobro.tipo = 'cobro'
    AND sx_cobro.enlace = (CASE WHEN orig.id IS NOT NULL THEN orig."processorId" ELSE p."processorId" END)
  WHERE p."venueId" = ANY($1::text[])
    AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))}
    AND p."status" = 'COMPLETED'
    AND ${sqlCobroNoEsSaldoDeRegaloTexto('p')}
    AND ${sqlPaymentIsNotExchangeCredit('p').sql}
    AND ${sqlNoEsDelMedioSaldoAFavor('p').sql}
    AND ${sqlPaymentIsNotReservationPrepayment('p').sql}
  GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`

type Puede = (permiso: string, venueId: string) => boolean
/** En centavos, por cuenta. */
type Cuentas = Map<string, { collected: number; transactions: number; venueIds: Set<string> }>

interface Fila {
  venueId: string
  method: string
  fundsFlow: string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  merchantAccountId: string | null
  enLinea: boolean
  moneda: string
  cobrado: string
  redondeo: string
  movimientos: number
  cobros: number
}

/** En centavos. Si el puente no contesta completo, truena: lo leído sería una suma corta. */
async function cobradoPorElQrAnterior(desde: Date, hasta: Date): Promise<number> {
  let suma = 0
  const { unavailable } = await forEachLegacyPaymentPage({ startDate: desde.toISOString(), endDate: hasta.toISOString() }, cobros => {
    for (const c of cobros) if (c.status === 'COMPLETED' && c.type !== 'REFUND') suma += centavos(c.amount) + centavos(c.tipAmount)
  })
  if (unavailable) throw new Error('el puente no contestó')
  return suma
}

/** Una cuenta puede tener una razón social en cada sucursal, y su importe es el de todas donde cobró: el nombre de una sola mentiría. */
async function conNombre(cuentas: Cuentas, puede: Puede): Promise<PanelAccounts['accounts']> {
  if (cuentas.size === 0) return []
  const ids = [...cuentas.keys()]
  const dondeSeVe = [...new Set([...cuentas.values()].flatMap(c => [...c.venueIds]))].filter(id => puede('cfdi:view', id))
  const [fichas, emisores] = await Promise.all([
    prisma.merchantAccount.findMany({
      where: { id: { in: ids } },
      select: { id: true, displayName: true, alias: true, angelpayAffiliation: true },
      take: ids.length,
    }),
    prisma.merchantFiscalConfig.findMany({
      where: { merchantAccountId: { in: ids }, venueId: { in: dondeSeVe } },
      select: { merchantAccountId: true, venueId: true, fiscalEmisor: { select: { legalName: true } } },
      take: ids.length * dondeSeVe.length, // una por cuenta y sucursal (llave única): nunca corta
    }),
  ])
  const fichaDe = new Map(fichas.map(f => [f.id, f]))
  return [...cuentas]
    .map(([id, { collected, transactions, venueIds }]) => {
      const ficha = fichaDe.get(id)
      const suyos = emisores.filter(e => e.merchantAccountId === id && venueIds.has(e.venueId)).map(e => e.fiscalEmisor.legalName)
      return {
        id,
        name: ficha?.displayName || ficha?.alias || 'Comercio',
        affiliation: ficha?.angelpayAffiliation ?? null,
        legalName: suyos.length === venueIds.size && new Set(suyos).size === 1 ? suyos[0] : null,
        collected: collected / 100,
        transactions,
        venueIds: [...venueIds],
      }
    })
    .sort((a, b) => b.collected - a.collected || a.name.localeCompare(b.name, 'es') || (a.id < b.id ? -1 : 1))
}

/**
 * `porZona`: las sucursales de cada zona con su rango, incluido por los dos lados. `puede` decide en qué sucursales se lee la razón social
 * (`cfdi:view`); sin él, en todas.
 */
export async function cuentasPorSucursal(
  porZona: { sucursales: { id: string; currency: string }[]; desde: Date; hasta: Date }[],
  puede: Puede = () => true,
): Promise<PanelAccounts> {
  // Todo en centavos enteros: en pesos, 0.1 + 0.2 ya no es 0.3.
  const suma = { cash: 0, cashRounding: 0, online: 0, other: 0 }
  const cuentas: Cuentas = new Map()
  const foreign = new Map<string, number>()

  // Zona por zona, y no todas a la vez.
  for (const { sucursales, desde, hasta } of porZona) {
    const monedaDe = new Map(sucursales.map(s => [s.id, s.currency]))
    const filas = await prisma.$queryRawUnsafe<Fila[]>(sqlCobrado(), [...monedaDe.keys()], desde, hasta)
    for (const f of filas) {
      const cobrado = centavos(f.cobrado)
      const moneda = f.moneda === 'MXN' ? monedaDe.get(f.venueId)! : f.moneda
      if (moneda !== 'MXN') {
        if (f.movimientos > 0) foreign.set(moneda, (foreign.get(moneda) ?? 0) + cobrado)
        continue
      }
      const destino = destinationOf({ ...f, hasTender: f.tenderTypeId != null, hasMerchant: f.merchantAccountId != null })
      if (destino === 'terminal') {
        if (f.movimientos === 0) continue // puros cobros de $0 no abren la cuenta, como en «Por comercio»
        const cuenta = cuentas.get(f.merchantAccountId!) ?? { collected: 0, transactions: 0, venueIds: new Set() }
        cuenta.collected += cobrado
        cuenta.transactions += f.cobros
        cuenta.venueIds.add(f.venueId)
        cuentas.set(f.merchantAccountId!, cuenta)
      } else if (destino === 'drawer') {
        suma.cashRounding += centavos(f.redondeo)
        suma.cash += cobrado + centavos(f.redondeo)
      } else suma[destino] += cobrado
    }
    for (const s of sucursales) if (sumsLegacyQrPayments(s.id)) suma.other += await cobradoPorElQrAnterior(desde, hasta)
  }

  const deLasCuentas = [...cuentas.values()].reduce((n, c) => n + c.collected, 0)
  return {
    accounts: await conNombre(cuentas, puede),
    cash: suma.cash / 100,
    cashRounding: suma.cashRounding / 100,
    online: suma.online / 100,
    other: suma.other / 100,
    total: (deLasCuentas + suma.cash + suma.online + suma.other) / 100,
    foreign: [...foreign].sort(([a], [b]) => (a < b ? -1 : 1)).map(([currency, collected]) => ({ currency, collected: collected / 100 })),
  }
}
