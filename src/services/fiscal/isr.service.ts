import { BadRequestError, ConflictError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import {
  conFotoDeReporte,
  estadoDeResultadosEnFoto,
  LIMITES_DEL_REPORTE,
  MENSAJE_MES_NO_CALCULADO,
} from '../dashboard/accounting.dashboard.service'
import { getSalesRetentionCents, isrRetenidoPorMes } from './salesRetention.service'
import { coeficientesDelEjercicio, esPersonaMoral, type FilaDeCoeficiente } from './profitCoefficient.service'
import { comoErrorDelMes } from './errorDelMes'
import { computePeriodCogsCentsRange } from './cogs.service'
import { getYearDepreciationCents } from './fixedAssetDepreciation.service'
import { getPendingLossCents } from './fiscalLoss.service'
import { resolveScopeOrNull } from './chartOfAccounts.service'
import { costoSinIvaCents } from './expense.service'
import { tarjetasDeRegaloEnFoto, type TarjetasEnElIsr } from './tarjetasDeRegaloEnElIsr'

/**
 * ISR — estimación de PAGO PROVISIONAL del periodo, Capa B. Read-only.
 *
 *  - **RESICO** (Régimen Simplificado de Confianza, LISR 113-E): ISR = ingresos del mes efectivamente
 *    cobrados × una tasa fija por tramo (1.00%–2.50%). SIN deducciones. Tope $3.5M anuales.
 *  - **GENERAL, persona física** (actividad empresarial, RFC de 13): acumulado del ejercicio (ingresos − deducciones
 *    autorizadas) × tarifa art-96 acumulada, menos los pagos provisionales previos y las retenciones (LISR art 106). La
 *    mercancía y los insumos se restan por la compra pagada del Buzón (hz:7dc9092c:D18).
 *  - **GENERAL, sociedad** (RFC de 12, Título II): ingresos acumulados × el coeficiente de utilidad que captura el contador −
 *    PTU pagada − pérdidas, × 30 % (LISR 14 y 9), menos lo pagado y la retención acumulada del ejercicio (`pagoDeSociedad`, D18b).
 *
 * Es una ESTIMACIÓN preliminar. La base de ingresos es SIN IVA, con el tratamiento real de cada venta, e
 * incluye lo exento y lo no objeto (LISR art 113-E excluye el IVA). En los dos regímenes resta la retención
 * de ISR en ventas que el contador capturó del periodo; en GENERAL, además, las pérdidas de ejercicios
 * anteriores topadas a la utilidad. Sólo la sociedad resta la PTU pagada. El número final lo valida el contador.
 * Importes en centavos enteros. Gated PREMIUM (CFDI).
 */

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/

export type IsrRegime = 'RESICO' | 'GENERAL'

/** RESICO PF mensual (LISR art 113-E) — tabla estable 2022-2026. `hastaCents` = tope superior del tramo. */
const RESICO_TABLE: { hastaCents: number; tasa: number }[] = [
  { hastaCents: 25_000_00, tasa: 0.01 },
  { hastaCents: 50_000_00, tasa: 0.011 },
  { hastaCents: 83_333_33, tasa: 0.015 },
  { hastaCents: 208_333_33, tasa: 0.02 },
  { hastaCents: Number.MAX_SAFE_INTEGER, tasa: 0.025 },
]
const RESICO_LIMITE_ANUAL_CENTS = 3_500_000_00

type RenglonDeTarifa = { limInfCents: number; cuotaFijaCents: number; pct: number }

/**
 * Tarifa MENSUAL del art 96 LISR de 2026 (régimen general PF y retención de sueldos): **Anexo 8 de la RMF 2026** (DOF), apartado B,
 * fracción V, copiada renglón por renglón; la fracción VI (enero, art 106) es la misma (hz:fadcb147:D31). Renglones: límite
 * inferior, cuota fija, % sobre el excedente. La del periodo ACUMULADO la da `tarifaArt96Acumulada`.
 */
export const ART96_MONTHLY: RenglonDeTarifa[] = [
  { limInfCents: 1, cuotaFijaCents: 0, pct: 0.0192 },
  { limInfCents: 844_60, cuotaFijaCents: 16_22, pct: 0.064 },
  { limInfCents: 7_168_52, cuotaFijaCents: 420_95, pct: 0.1088 },
  { limInfCents: 12_598_03, cuotaFijaCents: 1_011_68, pct: 0.16 },
  { limInfCents: 14_644_65, cuotaFijaCents: 1_339_14, pct: 0.1792 },
  { limInfCents: 17_533_65, cuotaFijaCents: 1_856_84, pct: 0.2136 },
  { limInfCents: 35_362_84, cuotaFijaCents: 5_665_16, pct: 0.2352 },
  { limInfCents: 55_736_69, cuotaFijaCents: 10_457_09, pct: 0.3 },
  { limInfCents: 106_410_51, cuotaFijaCents: 25_659_23, pct: 0.32 },
  { limInfCents: 141_880_67, cuotaFijaCents: 37_009_69, pct: 0.34 },
  { limInfCents: 425_642_00, cuotaFijaCents: 133_488_54, pct: 0.35 },
]

/** Tarifa MENSUAL del art 96 vigente de 2023 a 2025 (= anual del Anexo 8 de esos años / 12), para los periodos de antes de 2026. */
export const ART96_MONTHLY_2025: RenglonDeTarifa[] = [
  { limInfCents: 1, cuotaFijaCents: 0, pct: 0.0192 },
  { limInfCents: 746_05, cuotaFijaCents: 14_32, pct: 0.064 },
  { limInfCents: 6_332_06, cuotaFijaCents: 371_83, pct: 0.1088 },
  { limInfCents: 11_128_02, cuotaFijaCents: 893_63, pct: 0.16 },
  { limInfCents: 12_935_83, cuotaFijaCents: 1_182_88, pct: 0.1792 },
  { limInfCents: 15_487_72, cuotaFijaCents: 1_640_18, pct: 0.2136 },
  { limInfCents: 31_236_50, cuotaFijaCents: 5_004_12, pct: 0.2352 },
  { limInfCents: 49_233_01, cuotaFijaCents: 9_236_89, pct: 0.3 },
  { limInfCents: 93_993_91, cuotaFijaCents: 22_665_17, pct: 0.32 },
  { limInfCents: 125_325_21, cuotaFijaCents: 32_691_18, pct: 0.34 },
  { limInfCents: 375_975_62, cuotaFijaCents: 117_912_32, pct: 0.35 },
]

/** Tarifa ANUAL (art 152) de 2026: Anexo 8 de la RMF 2026, apartado C, fracción II. Es la tabla del pago de DICIEMBRE. */
const ART152_ANUAL_2026: RenglonDeTarifa[] = [
  { limInfCents: 1, cuotaFijaCents: 0, pct: 0.0192 },
  { limInfCents: 10_135_12, cuotaFijaCents: 194_59, pct: 0.064 },
  { limInfCents: 86_022_12, cuotaFijaCents: 5_051_37, pct: 0.1088 },
  { limInfCents: 151_176_20, cuotaFijaCents: 12_140_13, pct: 0.16 },
  { limInfCents: 175_735_67, cuotaFijaCents: 16_069_64, pct: 0.1792 },
  { limInfCents: 210_403_70, cuotaFijaCents: 22_282_14, pct: 0.2136 },
  { limInfCents: 424_353_98, cuotaFijaCents: 67_981_92, pct: 0.2352 },
  { limInfCents: 668_840_15, cuotaFijaCents: 125_485_07, pct: 0.3 },
  { limInfCents: 1_276_925_99, cuotaFijaCents: 307_910_81, pct: 0.32 },
  { limInfCents: 1_702_567_98, cuotaFijaCents: 444_116_23, pct: 0.34 },
  { limInfCents: 5_107_703_93, cuotaFijaCents: 1_601_862_46, pct: 0.35 },
]

/** Tarifa ANUAL (art 152) de 2023 a 2025: Anexo 8 de la RMF 2026, apartado C, fracción I. */
const ART152_ANUAL_2025: RenglonDeTarifa[] = [
  { limInfCents: 1, cuotaFijaCents: 0, pct: 0.0192 },
  { limInfCents: 8_952_50, cuotaFijaCents: 171_88, pct: 0.064 },
  { limInfCents: 75_984_56, cuotaFijaCents: 4_461_94, pct: 0.1088 },
  { limInfCents: 133_536_08, cuotaFijaCents: 10_723_55, pct: 0.16 },
  { limInfCents: 155_229_81, cuotaFijaCents: 14_194_54, pct: 0.1792 },
  { limInfCents: 185_852_58, cuotaFijaCents: 19_682_13, pct: 0.2136 },
  { limInfCents: 374_837_89, cuotaFijaCents: 60_049_40, pct: 0.2352 },
  { limInfCents: 590_796_00, cuotaFijaCents: 110_842_74, pct: 0.3 },
  { limInfCents: 1_127_926_85, cuotaFijaCents: 271_981_99, pct: 0.32 },
  { limInfCents: 1_503_902_47, cuotaFijaCents: 392_294_17, pct: 0.34 },
  { limInfCents: 4_511_707_38, cuotaFijaCents: 1_414_947_85, pct: 0.35 },
]

/**
 * La tarifa mensual del art 96 del AÑO del periodo: 2026 en adelante, la del Anexo 8 de 2026; antes, la de 2023-2025.
 * ponytail: un año sin tarifa propia usa la última publicada; cuando salga la de 2027, se agrega aquí con su prueba.
 */
export function tarifaArt96Mensual(anio: number): RenglonDeTarifa[] {
  return anio >= 2026 ? ART96_MONTHLY : ART96_MONTHLY_2025
}

/**
 * La tabla del pago provisional acumulado a `meses` meses (art 106), tal como la publica el Anexo 8: de enero a noviembre,
 * límite inferior = límite superior mensual del renglón anterior × meses + 1¢ y cuota = cuota mensual × meses (comprobado
 * contra las 11 tablas de 2026); diciembre = la tarifa anual (art 152), que NO es la mensual × 12 (hz:fadcb147:D31).
 */
export function tarifaArt96Acumulada(anio: number, meses: number): RenglonDeTarifa[] {
  if (meses === 12) return anio >= 2026 ? ART152_ANUAL_2026 : ART152_ANUAL_2025
  return tarifaArt96Mensual(anio).map((r, i) => ({
    limInfCents: i === 0 ? 1 : (r.limInfCents - 1) * meses + 1,
    cuotaFijaCents: r.cuotaFijaCents * meses,
    pct: r.pct,
  }))
}

const round = (n: number) => Math.round(n)

/** Aplica una tarifa progresiva (renglones límInf/cuotaFija/pct) a una base en centavos. */
export function applyTariff(baseCents: number, rows: { limInfCents: number; cuotaFijaCents: number; pct: number }[]): number {
  if (baseCents <= 0) return 0
  let row = rows[0]
  for (const r of rows) if (baseCents >= r.limInfCents) row = r
  return round(row.cuotaFijaCents + (baseCents - row.limInfCents) * row.pct)
}

/** Tasa RESICO aplicable a un ingreso mensual. */
function resicoTasa(ingresosMesCents: number): number {
  for (const r of RESICO_TABLE) if (ingresosMesCents <= r.hastaCents) return r.tasa
  return RESICO_TABLE[RESICO_TABLE.length - 1].tasa
}

export interface IsrProvisionalResult {
  needsFiscalSetup: boolean
  organizationId: string | null
  rfc: string | null
  period: string
  regime: IsrRegime
  venueIds: string[]
  /** Ingresos efectivamente cobrados del MES (neto de IVA). */
  ingresosMesCents: number
  /** Ingresos acumulados del ejercicio (ene→periodo). */
  ingresosAcumCents: number
  /** Deducciones autorizadas acumuladas (gastos deducibles pagados, ene→periodo) — sólo GENERAL. */
  deduccionesAcumCents: number
  /**
   * Costo de lo vendido RESTADO del ejercicio: siempre 0 desde D18b (se conserva para clientes viejos). La persona física deduce la
   * compra pagada (ya en `deduccionesAcumCents`; el aviso dice cuánto costo de lo vendido hubo) y la sociedad va por coeficiente.
   */
  costoVentasAcumCents: number
  /** Deducción de inversiones (depreciación de activos fijos) acumulada del ejercicio — GENERAL, 0 en RESICO. */
  deduccionInversionesAcumCents: number
  /** Pérdida fiscal de ejercicios anteriores APLICADA en el periodo (topada a la utilidad) — GENERAL, 0 en RESICO. */
  perdidasFiscalesAplicadaCents: number
  /**
   * Utilidad fiscal acumulada (GENERAL). Persona física: ingresos − deducciones − depreciación − pérdidas, sin negativos. Sociedad:
   * ingresos × coeficiente − PTU − pérdidas (D18b).
   */
  utilidadFiscalCents: number
  /** D18b · RFC de 12 caracteres (sociedad). En GENERAL su pago va por coeficiente de utilidad (LISR 14), no por la tarifa del 96. */
  personaMoral: boolean
  /** D18b · sociedad en GENERAL: el coeficiente que aplicó en el mes y desde qué mes (AAAA-MM). null en los demás. */
  coeficienteDeUtilidad: number | null
  coeficienteDesde: string | null
  /** D18b · sociedad en GENERAL: la PTU pagada en el ejercicio y la parte restada en el mes (octavos acumulados de mayo a diciembre). */
  ptuPagadaCents: number
  ptuAplicadaCents: number
  /** Tasa RESICO aplicada (sólo RESICO). */
  tasaResico: number | null
  /** ISR causado del cálculo (RESICO: del mes; GENERAL: acumulado del ejercicio). */
  isrCausadoCents: number
  /**
   * Pagos provisionales previos del ejercicio (GENERAL), ESTIMADOS. Persona física: el ISR causado al mes anterior. Sociedad: lo que
   * habría pagado cada mes si pagó lo que este cálculo decía (D18b, `pagoDeSociedad`).
   */
  pagosProvisionalesPreviosCents: number
  /** Retención de ISR capturada DEL MES (todas). La persona física y RESICO la restan; la sociedad resta la acumulada (abajo). */
  retencionesIsrCents: number
  /**
   * D18b · sociedad en GENERAL: retención de ISR ACUMULADA del ejercicio, la que se acredita (LISR 14-III). Campo aparte para que
   * `retencionesIsrCents` siga siendo la del mes para quien ya lo leía (Codex código r2 #8).
   */
  retencionesIsrAcumCents?: number
  /** ISR a pagar (estimado) del periodo. */
  isrAPagarCents: number
  /** Supera el tope de RESICO ($3.5M anuales) → ya no aplica RESICO. */
  excedeTopeResico: boolean
  zeroActivity: boolean
  computedAt16Percent: boolean
  rfcSpansMultipleOrgs: boolean
  /**
   * SIEMPRE `true`: este pago provisional es una ESTIMACIÓN, no la cifra final a declarar. Razones:
   * (1) los pagos provisionales previos del ejercicio se RE-ESTIMAN de la utilidad acumulada actual, no
   * son los realmente declarados (para ingresos disparejos difiere del cálculo legal); (2) la base sin IVA
   * es por tasa real, pero las ventas de importe libre (sin items) y productos sin `taxRate` caen al 16%
   * por defecto. El consumidor (dashboard/MCP) DEBE mostrar la leyenda de que es preliminar y confirmar
   * con el contador antes de pagar.
   */
  isEstimate: boolean
  /**
   * Tarjetas de regalo (B4 r1, fase 1; dictamen §3): el ISR se causa al COBRAR, pero la base (el estado de resultados) deja fuera la venta
   * de tarjetas e incluye lo pagado con saldo. La base NO se recalcula: estos importes sin IVA, sobre el mismo tramo que la base (el mes en
   * RESICO, el ejercicio hasta el mes en GENERAL) y netos de devoluciones, dicen la diferencia para que el contador la ajuste. 0 sin tarjetas.
   * Lo pagado con un sobre de SALDO A FAVOR no entra (spec 2026-10-30 §5.3, S8b): es venta normal y la base ya está bien.
   */
  tarjetasCobradasNoIncluidasCents: number
  pagadoConSaldoIncluidoCents: number
  /**
   * El aviso para el contador; sólo cuando alguno de los dos importes no es 0. En GENERAL lleva además, al final, el de las devoluciones
   * a saldo a favor del tramo (`avisoDeSaldoAFavor`, S8b): el mismo texto de avisos, sin campo nuevo.
   */
  avisoTarjetasDeRegalo?: string
  /**
   * Las cifras de los otros avisos que viajan en `avisoTarjetasDeRegalo` (D18): sólo cuando ese aviso va en el texto. El texto sale en
   * español; con estas cifras el panel en otro idioma los dice en el suyo, sin perderlos (antes armaba sólo el de tarjetas).
   */
  devueltoASaldoAvisadoCents?: number
  costoDeVentasNoRestadoCents?: number
}

const pesosMx = (centavos: number) => (centavos / 100).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })

/**
 * El aviso de tarjetas de regalo del ISR (B4 r1), o `undefined` si no hay diferencia. ⭐ Un importe negativo (más devoluciones que
 * ventas en el tramo) se dice como devuelto y en positivo: «no descuenta $300.00 … devueltas», nunca «no incluye -$300.00 … cobradas».
 */
function avisoDeTarjetas(regime: IsrRegime, cobradasNoIncluidasCents: number, pagadoConSaldoIncluidoCents: number): string | undefined {
  if (cobradasNoIncluidasCents === 0 && pagadoConSaldoIncluidoCents === 0) return undefined
  const cuando = regime === 'RESICO' ? 'en el periodo' : 'en lo que va del ejercicio'
  const cargas =
    cobradasNoIncluidasCents < 0
      ? `no descuenta ${pesosMx(-cobradasNoIncluidasCents)} de tarjetas de regalo devueltas ${cuando}`
      : `no incluye ${pesosMx(cobradasNoIncluidasCents)} de tarjetas de regalo cobradas ${cuando}`
  const saldo =
    pagadoConSaldoIncluidoCents < 0
      ? `sí resta ${pesosMx(-pagadoConSaldoIncluidoCents)} de devoluciones de lo pagado con saldo de tarjetas`
      : `sí incluye ${pesosMx(pagadoConSaldoIncluidoCents)} pagado con saldo de tarjetas`
  return `El ISR estimado ${cargas} y ${saldo}; tu contador debe ajustarlo con el reporte de tarjetas.`
}

/**
 * Saldo a favor (S8b ronda 1; ruling del controlador e investigación docs/audit/2026-10-30-saldo-a-favor/isr-devolucion-a-saldo.md): la
 * devolución a saldo resta en su mes (diseño de hoy, correcto para persona moral y RESICO: el SAT resta los CFDI de egreso en su
 * prellenado). La persona física con actividad empresarial a flujo de efectivo (LISR 105 fr. I, «efectivamente erogadas») podría no
 * restarla hasta que la clienta gaste el saldo: se le avisa al contador. De los dos regímenes de `IsrRegime`, ése es GENERAL; RESICO no
 * lleva el aviso. `undefined` sin devoluciones a saldo en el tramo.
 */
function avisoDeSaldoAFavor(regime: IsrRegime, devueltoASaldoSinIvaCents: number): string | undefined {
  if (regime !== 'GENERAL' || devueltoASaldoSinIvaCents <= 0) return undefined
  return `El ISR estimado resta ${pesosMx(devueltoASaldoSinIvaCents)} de devoluciones que se dieron como saldo a favor en lo que va del ejercicio; si tributas por flujo de efectivo, tu contador puede restarlas hasta que tu cliente gaste ese saldo.`
}

/**
 * hz:7dc9092c:D18: la persona física en GENERAL no resta el costo de lo vendido (deduce la compra al pagarla, LISR 103-II y 105-I). Si
 * el ejercicio tuvo costo de lo vendido, se le dice al contador cuánto y que sólo cuentan las compras del Buzón.
 */
function avisoDeCostoDeVentas(costoDeLoVendidoCents: number): string | undefined {
  if (costoDeLoVendidoCents <= 0) return undefined
  return `El ISR estimado no resta el costo de lo vendido (${pesosMx(costoDeLoVendidoCents)} en lo que va del ejercicio): como persona física deduces tus compras de mercancía e insumos cuando las pagas, así que sólo cuentan las que están pagadas y deducibles en tu Buzón de CFDIs.`
}

/**
 * B4b (fallo 1 de la ronda 8; Codex r7 R7-1; T7-I1): cuánto puede durar la foto del ISR. El peor mes permitido debe correr en ≤ 60 s
 * (Tarea 8) ⇒ ≥ 5,000 órdenes/s; 90 s alcanzan 450,000 órdenes en el ejercicio, 1.25 veces el año de 30,000 órdenes al mes.
 * Queda bajo el corte de 100 s del proxy de Cloudflare, para que `REPORT_TIMEOUT` llegue al navegador (un 524 nunca trae nuestro código).
 */
export const TIEMPO_MAXIMO_DEL_ISR_MS = 90_000

/**
 * Locales del contribuyente por RFC (de Venue.rfc O FiscalEmisor.rfc), case-insensitive. B4b: trae también `name` y `timezone`, que
 * pide el estado de resultados dentro de la foto del ISR (`estadoDeResultadosEnFoto`) y el aviso del log.
 */
async function venuesOfRfc(
  venueId: string,
  rfc: string,
): Promise<{ id: string; organizationId: string; name: string; timezone: string | null }[]> {
  const venues = await prisma.venue.findMany({
    where: {
      OR: [{ rfc: { equals: rfc, mode: 'insensitive' } }, { fiscalEmisors: { some: { rfc: { equals: rfc, mode: 'insensitive' } } } }],
    },
    select: { id: true, organizationId: true, name: true, timezone: true },
  })
  if (!venues.some(v => v.id === venueId)) {
    const self = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { id: true, organizationId: true, name: true, timezone: true },
    })
    if (self) venues.push(self)
  }
  return venues
}

const monthRange = (period: string) => {
  const [y, m] = period.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return { from: `${period}-01`, to: `${period}-${String(lastDay).padStart(2, '0')}`, year: y, month: m }
}

/**
 * B4b (fallo 2 de la ronda 7, fallo 1 de la ronda 8; Codex r6 R6-2, r7 R7-1): el ingreso sin IVA de cada mes del ejercicio hasta
 * `period`, de enero en adelante, UNO TRAS OTRO y, en cada mes, local por local, TODO dentro de UNA foto. El acumulado es su suma:
 * exacto (misma versión de los datos para todos los meses; la parte de cada movimiento no depende del cierre del reporte) y cada mes
 * dentro de los topes. Un rango de enero a diciembre podría pasar de 300,000 órdenes aunque cada mes quepa. Base de ISR sin IVA: el
 * campo de 4b (`ingresosSinIvaCents`) o, sin él, la base gravable.
 *
 * La base de ISR excluye el IVA (LISR 113-E; en régimen general el IVA trasladado no es ingreso acumulable) y, desde el plan 4b
 * (criterio 3), incluye TODOS los tratamientos: gravado, tasa 0, exento y no objeto. Sacar lo exento de la base gravable del IVA no
 * lo saca del ISR. Las deducciones se toman del `subtotalCents` (sin IVA) de los gastos: los dos lados quedan consistentes.
 *
 * Una sola conexión: los locales NO se reparten con `enParaleloAcotado` (una transacción corre sus consultas una tras otra). Un mes
 * que pasa un tope da `REPORT_TOO_LARGE` y detiene todo el ISR; si la foto vence, `REPORT_TIMEOUT` con el texto mensual.
 */
async function ingresosPorMes(
  venues: Array<{ id: string; name: string; timezone: string | null }>,
  period: string,
  quien: { venueName: string },
  /** ⭐ RESICO usa las tarjetas sólo del mes pedido: los meses anteriores no las leen (quedan en 0). GENERAL las usa todas. */
  tarjetasSoloDelMes: boolean,
): Promise<Array<MesDelIsr>> {
  const { year, month, to } = monthRange(period)
  return conFotoDeReporte(
    {
      venueName: quien.venueName,
      from: `${year}-01-01`,
      to,
      tiempoMaximoMs: TIEMPO_MAXIMO_DEL_ISR_MS,
      mensajeDeTiempo: MENSAJE_MES_NO_CALCULADO,
    },
    async tx => {
      const meses: MesDelIsr[] = []
      for (let m = 1; m <= month; m++) {
        const rango = monthRange(`${year}-${String(m).padStart(2, '0')}`)
        let netCents = 0
        let sales = 0
        let cargasCents = 0
        let pagadoConSaldoSinIvaCents = 0
        let devueltoASaldoSinIvaCents = 0
        for (const v of venues) {
          // S8b: lo que la base restó por devoluciones a saldo a favor, en la MISMA lectura (para el aviso de GENERAL).
          const r = await estadoDeResultadosEnFoto(tx, v, { from: rango.from, to: rango.to }, LIMITES_DEL_REPORTE, cents => {
            devueltoASaldoSinIvaCents += cents
          })
          // Sin el campo (Ruling 4b-R9) la base gravable, que con todo al 16 % es la misma cifra.
          netCents += r.fiscalRevenue.ingresosSinIvaCents ?? r.fiscalRevenue.taxableBaseCents
          sales += r.metrics.salesCount
          // B4 r1 (fix 2): la diferencia de las tarjetas de regalo, en la misma foto y con la misma lectura que la base.
          if (tarjetasSoloDelMes && m < month) continue
          const t = await tarjetasDeRegaloEnFoto(tx, v, { from: rango.from, to: rango.to }, LIMITES_DEL_REPORTE)
          cargasCents += t.cargasCents
          pagadoConSaldoSinIvaCents += t.pagadoConSaldoSinIvaCents
        }
        meses.push({ netCents, sales, cargasCents, pagadoConSaldoSinIvaCents, devueltoASaldoSinIvaCents })
      }
      return meses
    },
  )
}
type MesDelIsr = { netCents: number; sales: number; devueltoASaldoSinIvaCents: number } & TarjetasEnElIsr
const sumaDeIngresos = (meses: Array<{ netCents: number }>) => meses.reduce((s, x) => s + x.netCents, 0)

/** Σ base deducible de gastos PAGADOS (cash-basis) del RFC en [year-01, period] (persona física; la compra de mercancía incluida). */
async function deduccionesAcum(rfc: string, year: number, period: string): Promise<number> {
  const months: string[] = []
  for (let m = 1; m <= Number(period.split('-')[1]); m++) months.push(`${year}-${String(m).padStart(2, '0')}`)
  const agg = await prisma.expense.aggregate({
    where: {
      rfc,
      status: 'REGISTERED',
      comprobanteTipo: 'INGRESO',
      deducible: true,
      paymentStatus: 'PAID',
      paidPeriod: { in: months },
    },
    _sum: { subtotalCents: true, descuentoCents: true, iepsCents: true, impuestosLocalesCents: true },
  })
  return costoSinIvaCents(agg._sum)
}

/** Costo de lo vendido del ejercicio (todas las venues del RFC) hasta `to`. */
async function cogsAcumRfc(venueIds: string[], year: number, to: string): Promise<number> {
  const perVenue = await Promise.all(venueIds.map(id => computePeriodCogsCentsRange(id, `${year}-01-01`, to)))
  return perVenue.reduce((s, c) => s + c, 0)
}

/** LISR art. 9: tasa de las personas morales (30 %), en décimos para multiplicar en enteros. */
const TASA_PERSONAS_MORALES_DECIMOS = 3

/**
 * hz:7dc9092c:D18 (D18b) · el pago provisional de una sociedad en el mes k (LISR 14-II y 9): utilidad = ingresos acumulados ×
 * coeficiente (piso en 0); menos la PTU pagada en el ejercicio en octavos acumulados de mayo a diciembre, topada (14-II-a); menos
 * las pérdidas pendientes, topadas (14-II-c); × 30 %.
 */
function pagoDeSociedad(ingresosAcumCents: number, fila: FilaDeCoeficiente, mes: number, saldoPerdidasCents: number) {
  // En enteros (diezmilésimos y décimos): $1,002.50 × 0.0180 en flotante da 1804.4999… centavos y redondeaba un centavo abajo
  // (Codex código r1 #3). Un producto de enteros es exacto y la división redondea bien el medio centavo.
  // BigInt: con $90 millones × 99.9999 el producto pasa de 2^53 y el flotante ya no es exacto (Codex código r2 #3).
  const diezmilesimos = BigInt(Math.round(fila.coefficient * 1e4))
  const utilidad = ingresosAcumCents <= 0 ? 0 : Number((BigInt(ingresosAcumCents) * diezmilesimos + 5_000n) / 10_000n)
  const ptu = mes >= 5 ? Math.min(utilidad, round((fila.ptuPaidCents * (mes - 4)) / 8)) : 0
  const perdidas = Math.min(saldoPerdidasCents, utilidad - ptu)
  const utilidadFiscal = utilidad - ptu - perdidas
  return { ptu, perdidas, utilidadFiscal, causado: round((utilidadFiscal * TASA_PERSONAS_MORALES_DECIMOS) / 10) }
}

/** Deducción de inversiones (depreciación) acumulada del ejercicio hasta `period` (AAAA-MM). Solo GENERAL. */
async function deducInversionesAcum(organizationId: string, rfc: string, period: string): Promise<number> {
  return getYearDepreciationCents(organizationId, rfc, Number(period.slice(0, 4)), period)
}

/**
 * ISR causado acumulado del ejercicio (GENERAL) hasta `period` (también para los pagos previos). B4b (fallo 2 de la ronda 7): recibe
 * el ingreso acumulado ya sumado mes por mes (`ingresosPorMes`), así el mes y el mes anterior salen de la MISMA lista, sin pedir otro.
 */
async function isrCausadoGeneralAcum(ingresoAcumCents: number, organizationId: string, rfc: string, period: string): Promise<number> {
  const { year, month } = monthRange(period)
  const deduccionesCents = await deduccionesAcum(rfc, year, period)
  const deprec = await deducInversionesAcum(organizationId, rfc, period)
  const utilAntes = Math.max(0, ingresoAcumCents - deduccionesCents - deprec)
  const perdidas = Math.min(await getPendingLossCents(organizationId, rfc), utilAntes) // topada, no la vuelve negativa
  const utilidad = utilAntes - perdidas
  return applyTariff(utilidad, tarifaArt96Acumulada(year, month))
}

/** Estimación del pago provisional de ISR del periodo. */
export async function getIsrProvisional(venueId: string, period: string, regime: IsrRegime = 'RESICO'): Promise<IsrProvisionalResult> {
  if (!PERIOD_RE.test(period)) throw new BadRequestError('El periodo debe tener formato AAAA-MM (mes 01-12).')

  const scope = await resolveScopeOrNull(venueId)
  const base: IsrProvisionalResult = {
    needsFiscalSetup: scope === null,
    organizationId: scope?.organizationId ?? null,
    rfc: scope?.rfc ?? null,
    period,
    regime,
    venueIds: [],
    ingresosMesCents: 0,
    ingresosAcumCents: 0,
    deduccionesAcumCents: 0,
    costoVentasAcumCents: 0,
    deduccionInversionesAcumCents: 0,
    perdidasFiscalesAplicadaCents: 0,
    utilidadFiscalCents: 0,
    personaMoral: !!scope && esPersonaMoral(scope.rfc),
    coeficienteDeUtilidad: null,
    coeficienteDesde: null,
    ptuPagadaCents: 0,
    ptuAplicadaCents: 0,
    tasaResico: null,
    isrCausadoCents: 0,
    pagosProvisionalesPreviosCents: 0,
    retencionesIsrCents: 0,
    isrAPagarCents: 0,
    excedeTopeResico: false,
    zeroActivity: true,
    computedAt16Percent: false, // base ISR sin IVA por tasa real; solo importe-libre/sin-taxRate cae al 16%
    rfcSpansMultipleOrgs: false,
    isEstimate: true,
    tarjetasCobradasNoIncluidasCents: 0,
    pagadoConSaldoIncluidoCents: 0,
  }
  if (!scope) return base

  const venues = await venuesOfRfc(venueId, scope.rfc)
  const venueIds = venues.map(v => v.id)
  base.venueIds = venueIds
  base.rfcSpansMultipleOrgs = new Set(venues.map(v => v.organizationId)).size > 1

  const { year, month } = monthRange(period)
  // D18b: la sociedad en GENERAL necesita su coeficiente de enero; sin él no hay número. Se revisa ANTES de la consulta pesada.
  const sociedad = regime === 'GENERAL' && base.personaMoral
  let filas: FilaDeCoeficiente[] = []
  if (sociedad) {
    if (base.rfcSpansMultipleOrgs)
      throw new ConflictError(
        'Este RFC está en más de un negocio de Avoqado, así que no sabemos qué coeficiente de utilidad usar. Escríbenos a soporte para dejarlo en uno solo.',
        'RFC_EN_VARIAS_ORGANIZACIONES',
      )
    filas = await coeficientesDelEjercicio(scope.organizationId, scope.rfc, period)
    if (filas[0]?.period !== `${year}-01`)
      throw new ConflictError(
        `Falta el coeficiente de utilidad de enero de ${year}. Captúralo en ISR › Régimen general: es el que aplicas en tus pagos provisionales (el SAT lo precarga de tu última declaración anual). Si ese mes no te tocaba pago provisional (primer año de operaciones, o enero y febrero del segundo), captura 0; cuando cambie (por ejemplo, al presentar tu anual), captura el nuevo desde ese mes.`,
        'FALTA_COEFICIENTE_DE_UTILIDAD',
        { periodo: `${year}-01` },
      )
  }
  // B4b: cada mes del ejercicio, uno tras otro, en UNA foto; el mes pedido es el último y el acumulado, la suma. T6 M5: si no se
  // puede calcular, el texto es el mensual (aquí no hay rango que acortar), salvo el de una venta que pasa un tope (nombra su folio).
  const meses = await ingresosPorMes(
    venues,
    period,
    { venueName: venues.find(v => v.id === venueId)?.name ?? venueId },
    regime === 'RESICO',
  ).catch((e: unknown) => {
    throw comoErrorDelMes(e)
  })
  const mes = meses[meses.length - 1]
  const acumIngreso = { netCents: sumaDeIngresos(meses) }
  base.ingresosMesCents = mes.netCents
  base.ingresosAcumCents = acumIngreso.netCents
  base.excedeTopeResico = acumIngreso.netCents > RESICO_LIMITE_ANUAL_CENTS
  // B4 r1 (fix 2): las tarjetas de regalo sobre el mismo tramo que la base (RESICO: el mes; GENERAL: el ejercicio hasta el mes).
  const tramo = regime === 'RESICO' ? [mes] : meses
  base.tarjetasCobradasNoIncluidasCents = tramo.reduce((s, x) => s + x.cargasCents, 0)
  base.pagadoConSaldoIncluidoCents = tramo.reduce((s, x) => s + x.pagadoConSaldoSinIvaCents, 0)
  const devueltoASaldoCents = tramo.reduce((s, x) => s + x.devueltoASaldoSinIvaCents, 0)
  const avisoSaldo = avisoDeSaldoAFavor(regime, devueltoASaldoCents)
  if (avisoSaldo) base.devueltoASaldoAvisadoCents = devueltoASaldoCents
  const aviso = [avisoDeTarjetas(regime, base.tarjetasCobradasNoIncluidasCents, base.pagadoConSaldoIncluidoCents), avisoSaldo]
    .filter(Boolean)
    .join(' ')
  if (aviso) base.avisoTarjetasDeRegalo = aviso

  if (regime === 'RESICO') {
    const tasa = resicoTasa(mes.netCents)
    base.tasaResico = tasa
    base.isrCausadoCents = round(mes.netCents * tasa)
    base.isrAPagarCents = base.isrCausadoCents
  } else if (sociedad) {
    // D18b: cada mes del ejercicio con SU coeficiente (la última fila hasta ese mes). Lo pagado sigue la regla del SAT pagando lo
    // que el cálculo decía: P_k = max(P_k−1, causado_k − retención acumulada_k). ponytail: re-estima los meses anteriores con los
    // datos de HOY (pérdidas, PTU, coeficiente); si el contador cambió un dato ya presentado, lo «pagado» difiere de lo real.
    const saldoPerdidas = await getPendingLossCents(scope.organizationId, scope.rfc)
    const retenido = await isrRetenidoPorMes(scope.organizationId, scope.rfc, period)
    let acum = 0
    let retenidoAcum = 0
    let pagado = 0
    for (let k = 1; k <= month; k++) {
      const periodoK = `${year}-${String(k).padStart(2, '0')}`
      acum += meses[k - 1].netCents
      retenidoAcum += retenido[periodoK] ?? 0
      const fila = filas.filter(f => f.period <= periodoK).pop()! // hay fila de enero
      const pago = pagoDeSociedad(acum, fila, k, saldoPerdidas)
      if (k < month) {
        pagado = Math.max(pagado, pago.causado - retenidoAcum)
        continue
      }
      base.coeficienteDeUtilidad = fila.coefficient
      base.coeficienteDesde = fila.period
      base.ptuPagadaCents = fila.ptuPaidCents
      base.ptuAplicadaCents = pago.ptu
      base.perdidasFiscalesAplicadaCents = pago.perdidas
      base.utilidadFiscalCents = pago.utilidadFiscal
      base.isrCausadoCents = pago.causado
      base.pagosProvisionalesPreviosCents = pagado
      base.retencionesIsrCents = retenido[periodoK] ?? 0
      base.retencionesIsrAcumCents = retenidoAcum
      base.isrAPagarCents = Math.max(0, pago.causado - retenidoAcum - pagado)
    }
    // D30 bajo el coeficiente: «sin ventas» sólo si no queda ISR (un coeficiente nuevo desde un mes sin ventas sí deja ISR).
    base.zeroActivity = mes.sales === 0 && base.isrAPagarCents === 0
    return base
  } else {
    const deduccionesCents = await deduccionesAcum(scope.rfc, year, period)
    base.deduccionesAcumCents = deduccionesCents
    // D18: la persona física deduce la compra pagada, no el costo de lo vendido; el aviso dice cuánto costo hubo.
    const costoDeLoVendidoCents = await cogsAcumRfc(venueIds, year, monthRange(period).to)
    const avisoCosto = avisoDeCostoDeVentas(costoDeLoVendidoCents)
    if (avisoCosto) {
      base.avisoTarjetasDeRegalo = [base.avisoTarjetasDeRegalo, avisoCosto].filter(Boolean).join(' ')
      base.costoDeVentasNoRestadoCents = costoDeLoVendidoCents
    }
    const deprecAcum = await deducInversionesAcum(scope.organizationId, scope.rfc, period)
    base.deduccionInversionesAcumCents = deprecAcum
    const utilAntesPerdidas = Math.max(0, acumIngreso.netCents - deduccionesCents - deprecAcum)
    base.perdidasFiscalesAplicadaCents = Math.min(await getPendingLossCents(scope.organizationId, scope.rfc), utilAntesPerdidas)
    base.utilidadFiscalCents = utilAntesPerdidas - base.perdidasFiscalesAplicadaCents
    base.isrCausadoCents = await isrCausadoGeneralAcum(acumIngreso.netCents, scope.organizationId, scope.rfc, period)
    // Pagos provisionales previos = ISR causado acumulado al mes ANTERIOR (si lo hay), con los mismos meses menos el último.
    base.pagosProvisionalesPreviosCents =
      month > 1
        ? await isrCausadoGeneralAcum(
            sumaDeIngresos(meses.slice(0, -1)),
            scope.organizationId,
            scope.rfc,
            `${year}-${String(month - 1).padStart(2, '0')}`,
          )
        : 0
    base.isrAPagarCents = Math.max(0, base.isrCausadoCents - base.pagosProvisionalesPreviosCents)
  }

  // Retención de ISR en ventas capturada del periodo (clientes morales que nos retuvieron) → reduce el
  // ISR a pagar. Si el contador no la capturó, es 0 (no se resta).
  const salesRet = await getSalesRetentionCents(scope.organizationId, scope.rfc, period)
  base.retencionesIsrCents = salesRet?.isrRetenidoCents ?? 0
  base.isrAPagarCents = Math.max(0, base.isrAPagarCents - base.retencionesIsrCents)
  // «Sin ventas: no se causa ISR» sólo si de verdad no queda ISR: un mes sin ventas al que le REGRESA mercancía de otro mes baja su
  // costo de ventas y puede dejar un estimado (hz:fadcb147:D30, Codex r2 #6).
  base.zeroActivity = mes.sales === 0 && base.isrAPagarCents === 0

  return base
}
