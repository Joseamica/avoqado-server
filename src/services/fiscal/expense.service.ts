import {
  Prisma,
  type DiotTipoTercero,
  type ExpenseCategoria,
  type ExpenseMetodoPago,
  type ExpensePaymentStatus,
  type ExpenseSource,
  type ReceivedComprobanteTipo,
} from '@prisma/client'

import { BadRequestError } from '../../errors/AppError'
import { decodeCursor, encodeCursor } from '../../utils/chatCursor'
import prisma from '../../utils/prismaClient'
import { logAction } from '../dashboard/activity-log.service'
import { formatMoney } from '../shared/receiptLayout/format'
import { avisoSiNoEstaEnPesos, parseCfdiReceived } from './cfdiReceived.parser'
import { suggestsFixedAsset } from './assetTypeCatalog'
import { resolveScopeOrNull, type CatalogScope } from './chartOfAccounts.service'
import { fechaFiscal } from './fechaFiscal'
import { FORMAS_DE_PAGO_SAT } from './satCatalog'

/**
 * Gastos / CFDIs recibidos de proveedores (Buzón) — Capa B, lado de ENTRADAS.
 *
 * Es el espejo del Cfdi de ventas: aquí entran los comprobantes que NOS emiten. Habilita el
 * IVA acreditable (cash-basis), los costos/gastos reales y la DIOT. Scope = (organizationId,
 * rfc) = el contribuyente RECEPTOR (igual que el catálogo y las pólizas). Gated PREMIUM (CFDI).
 *
 * Este slice cubre la captura manual + lectura. El posteo de pólizas (postExpensePolicy), el
 * IVA acreditable (getAcreditablePagado) y la DIOT (getDiot) viven en slices aparte y leen de
 * estos registros.
 */

const YA_REGISTRADO = 'Este gasto ya fue registrado (folio fiscal o comprobante duplicado).'

/** RFC genérico de extranjeros y de "público en general" del SAT. */
const RFC_EXTRANJERO = 'XEXX010101000'
const RFC_PUBLICO_GENERAL = 'XAXX010101000'

export interface CreateExpenseInput {
  // Proveedor (emisor)
  proveedorRfc: string
  proveedorNombre: string
  proveedorRegimen?: string | null
  /** Si se omite, se deriva del RFC (extranjero / público en general / nacional). */
  tipoTercero?: DiotTipoTercero

  // Clasificación
  comprobanteTipo?: ReceivedComprobanteTipo
  usoCfdi?: string | null
  metodoPago?: ExpenseMetodoPago
  formaPago?: string | null
  categoria?: ExpenseCategoria

  // Fechas ('YYYY-MM-DD')
  fechaEmision: string
  fechaPago?: string | null

  // Money (centavos enteros)
  subtotalCents: number
  descuentoCents?: number
  ivaCents?: number
  iva16Cents?: number
  iva8Cents?: number
  /**
   * Cuánto se compró a cada tasa, sin IVA (la DIOT lo pide). A mano, las cinco suman la compra. Sin `iva16BaseCents` ni `iva8BaseCents`
   * (un panel de antes) no se sabe, y el IVA se toma como del 16 %.
   */
  iva16BaseCents?: number
  iva8BaseCents?: number
  iva0BaseCents?: number
  exentoBaseCents?: number
  /** Lo que no causa IVA (la cuota del IEPS en gasolina). Se guarda para distinguirlo de una compra que nadie dijo a qué tasa fue. */
  noObjetoBaseCents?: number
  iepsCents?: number
  isrRetenidoCents?: number
  ivaRetenidoCents?: number
  totalCents: number
  taxBreakdown?: Prisma.InputJsonValue | null

  // Deducibilidad (criterio fiscal del contribuyente; default permisivo)
  deducible?: boolean
  ivaAcreditable?: boolean

  /**
   * ¿Ya lo pagamos? Gobierna el IVA acreditable (cash-basis) y la DIOT.
   * Si se omite: PUE ⇒ pagado (al emitir), PPD ⇒ pendiente. PUE auto-pagado es lo que DICE el
   * proveedor; pásalo `false` si aún no desembolsas (MUST-FIX: no asumir pago a ciegas).
   */
  paid?: boolean

  // IDs fiscales / provenance
  uuid?: string | null
  serie?: string | null
  folio?: string | null
  source?: ExpenseSource
  xmlUrl?: string | null
  pdfUrl?: string | null
  supplierId?: string | null

  /** Centro de costo (local que lo registró). Informativo. */
  venueId?: string | null
}

export interface ExpenseDTO {
  id: string
  proveedorRfc: string
  proveedorNombre: string
  tipoTercero: DiotTipoTercero
  comprobanteTipo: ReceivedComprobanteTipo
  metodoPago: ExpenseMetodoPago
  /** Con qué se pagó (c_FormaPago del SAT; '01' = efectivo). null = no se dijo. */
  formaPago: string | null
  categoria: ExpenseCategoria
  fechaEmision: string
  fechaPago: string | null
  subtotalCents: number
  descuentoCents: number
  ivaCents: number
  iva16Cents: number
  iva16BaseCents: number
  iva8Cents: number
  iva8BaseCents: number
  iva0BaseCents: number
  exentoBaseCents: number
  noObjetoBaseCents: number
  iepsCents: number
  isrRetenidoCents: number
  ivaRetenidoCents: number
  totalCents: number
  deducible: boolean
  ivaAcreditable: boolean
  paymentStatus: ExpensePaymentStatus
  paidCents: number
  paidPeriod: string | null
  posted: boolean
  uuid: string | null
  serie: string | null
  folio: string | null
  source: ExpenseSource
  status: string
  createdAt: string
  /** Solo al CREAR: por su importe, el gasto parece una inversión → sugerir registrarlo como activo fijo. */
  fixedAssetSuggestion?: boolean
}

async function requireScope(venueId: string): Promise<CatalogScope> {
  const scope = await resolveScopeOrNull(venueId)
  if (!scope) {
    throw new BadRequestError('Esta sucursal aún no tiene un RFC/emisor fiscal configurado. Configura la facturación (CFDI) primero.')
  }
  return scope
}

const isInt = (n: number) => Number.isInteger(n)

/** Forma de pago '01' = efectivo (catálogo SAT). Cualquier otra ⇒ banco. */
export function isCashForma(formaPago: string | null | undefined): boolean {
  return (formaPago ?? '').trim() === '01'
}

const CASH_DEDUCTION_LIMIT_CENTS = 2000_00

/**
 * LISR art. 27-III (lo que pidió el contador; no es un «efectivo = no deducible» plano). Pagado en efectivo NO es deducible si:
 *   · pasa de $2,000 (el total del comprobante, con IVA), o
 *   · es combustible, de cualquier monto.
 * Sin deducción tampoco hay IVA acreditable (LIVA art. 5-I). Se decide al PAGAR: en el alta de un gasto pagado y en `markExpensePaid`.
 */
export function efectivoNoDeducible(e: { formaPago?: string | null; categoria: ExpenseCategoria; totalCents: number }): boolean {
  return isCashForma(e.formaPago) && (e.categoria === 'COMBUSTIBLE' || e.totalCents > CASH_DEDUCTION_LIMIT_CENTS)
}

/** Deriva el tipo de tercero (para DIOT) a partir del RFC del proveedor. */
export function deriveTipoTercero(proveedorRfc: string): DiotTipoTercero {
  const rfc = proveedorRfc.toUpperCase().trim()
  if (rfc === RFC_EXTRANJERO) return 'EXTRANJERO'
  if (rfc === RFC_PUBLICO_GENERAL) return 'GLOBAL'
  return 'NACIONAL'
}

/** El subtotal y cada parte de una factura se redondean al centavo por separado. */
const REDONDEO_CENTS = 5

/** Lo que se compró, sin IVA. El IEPS también forma parte de la base del IVA (LIVA 12). */
export const compradoCents = (e: Pick<CreateExpenseInput, 'subtotalCents' | 'descuentoCents' | 'iepsCents'>) =>
  e.subtotalCents - (e.descuentoCents ?? 0) + (e.iepsCents ?? 0)

/** ¿Dice cuánto se compró a cada tasa, y todo junto es la compra? Con 1 % de holgura: un XML puede redondear cada renglón. */
export function diceSusTasas(
  e: Parameters<typeof compradoCents>[0] &
    Record<'iva16BaseCents' | 'iva8BaseCents' | 'iva0BaseCents' | 'exentoBaseCents' | 'noObjetoBaseCents', number>,
): boolean {
  const comprado = compradoCents(e)
  const repartido = e.iva16BaseCents + e.iva8BaseCents + e.iva0BaseCents + e.exentoBaseCents + e.noObjetoBaseCents
  return Math.abs(repartido - comprado) <= Math.max(REDONDEO_CENTS, comprado * 0.01)
}

/**
 * ¿Ese IVA puede salir de esa compra? A menos de 4 puntos de su tasa: a la mitad entre 8 % y 16 %, y entre 0 % y 8 %. Redondear renglón por
 * renglón cabe (en renglones de 19¢ al 8 % lo mueve 2.5 puntos). Lo de en medio lo avisa la pantalla, que sí tiene a quién preguntarle.
 */
const ivaVaConLaCompra = (ivaCents: number, baseCents: number, tasa: number) =>
  baseCents === 0 ? ivaCents === 0 : Math.abs(ivaCents - baseCents * tasa) <= Math.max(REDONDEO_CENTS, baseCents * 0.04)

/**
 * El IVA de un gasto por tasa, con cuánto se compró a cada una (hz:45f9fb9c:D1). Nada se deduce del IVA: $86.21 al 16 % más $50 al 0 %
 * da el mismo que $86.19 más $50.02. Lo que se captura a mano tiene que sumar la compra; con el XML manda la factura.
 */
function ivaPorTasa(input: CreateExpenseInput, delXml: boolean) {
  const { ivaCents = 0, iva16BaseCents = 0, iva8BaseCents = 0, iva0BaseCents = 0, exentoBaseCents = 0, noObjetoBaseCents = 0 } = input
  const bases = { iva16BaseCents, iva8BaseCents, iva0BaseCents, exentoBaseCents, noObjetoBaseCents }
  const comprado = compradoCents(input)
  const conTasa = iva16BaseCents + iva8BaseCents + iva0BaseCents + exentoBaseCents

  const diceSuTasa = [input.iva16BaseCents, input.iva8BaseCents, input.noObjetoBaseCents].some(base => base !== undefined)
  if (delXml || !diceSuTasa) {
    // El XML trae el IVA de cada tasa. Un panel de antes no la dice: se toma como 16 %, igual que siempre.
    const { iva16Cents = 0, iva8Cents = 0 } = input
    const iva = { iva16Cents: iva16Cents + iva8Cents === 0 ? ivaCents : iva16Cents, iva8Cents }
    if (!delXml) return { ...iva, ...bases }

    // Lo que la factura deja sin tasa no causa IVA. Si se pasa de la compra (un XML editado) o un IVA no trae la suya (CFDI 3.3), no se usa nada.
    const completas = { ...bases, noObjetoBaseCents: Math.max(0, comprado - conTasa) }
    const sirven = diceSusTasas({ ...input, ...completas }) && !(iva16Cents && !iva16BaseCents) && !(iva8Cents && !iva8BaseCents)
    const ninguna = { iva16BaseCents: 0, iva8BaseCents: 0, iva0BaseCents: 0, exentoBaseCents: 0, noObjetoBaseCents: 0 }
    return { ...iva, ...(sirven ? completas : ninguna) }
  }

  const repartido = conTasa + noObjetoBaseCents
  if (Math.abs(repartido - comprado) > REDONDEO_CENTS) {
    throw new BadRequestError(
      `Entre las tasas de IVA repartiste ${formatMoney(repartido)}, pero la compra fue de ${formatMoney(comprado)} (subtotal − descuento + IEPS). Tienen que sumar lo mismo.`,
    )
  }
  // Con compras a las dos tasas, cuánto IVA fue a cada una sólo lo dice la factura. Con una, todo es de ésa.
  const lasDos = iva16BaseCents > 0 && iva8BaseCents > 0
  if (lasDos && input.iva8Cents === undefined) {
    throw new BadRequestError('Compraste al 16 % y al 8 %: di también cuánto IVA fue al 8 %, como viene en tu factura.')
  }
  const iva8Cents = lasDos ? (input.iva8Cents ?? 0) : iva8BaseCents ? ivaCents : 0
  const iva16Cents = ivaCents - iva8Cents
  if (!ivaVaConLaCompra(iva16Cents, iva16BaseCents, 0.16) || !ivaVaConLaCompra(iva8Cents, iva8BaseCents, 0.08)) {
    const seria = Math.round(iva16BaseCents * 0.16) + Math.round(iva8BaseCents * 0.08)
    throw new BadRequestError(
      `Con lo que compraste a cada tasa, el IVA sería ${formatMoney(seria)} y pusiste ${formatMoney(ivaCents)}${
        lasDos ? ` (${formatMoney(iva8Cents)} al 8 %)` : ''
      }. Revisa el IVA o cuánto compraste a cada tasa. Si así viene en tu factura, importa su XML.`,
    )
  }
  return { iva16Cents, iva8Cents, ...bases }
}

/** Clave de deduplicación: el folio fiscal (UUID) si existe; si no, una composición estable. */
function buildDedupeKey(input: {
  uuid?: string | null
  proveedorRfc: string
  fechaEmision: string
  totalCents: number
  folio?: string | null
}): string {
  if (input.uuid && input.uuid.trim()) return input.uuid.trim().toUpperCase()
  return [input.proveedorRfc, input.fechaEmision, String(input.totalCents), input.folio ?? ''].join('|')
}

function mapExpense(e: {
  id: string
  proveedorRfc: string
  proveedorNombre: string
  tipoTercero: DiotTipoTercero
  comprobanteTipo: ReceivedComprobanteTipo
  metodoPago: ExpenseMetodoPago
  formaPago: string | null
  categoria: ExpenseCategoria
  fechaEmision: Date
  fechaPago: Date | null
  subtotalCents: number
  descuentoCents: number
  ivaCents: number
  iva16Cents: number
  iva16BaseCents: number
  iva8Cents: number
  iva8BaseCents: number
  iva0BaseCents: number
  exentoBaseCents: number
  noObjetoBaseCents: number
  iepsCents: number
  isrRetenidoCents: number
  ivaRetenidoCents: number
  totalCents: number
  deducible: boolean
  ivaAcreditable: boolean
  paymentStatus: ExpensePaymentStatus
  paidCents: number
  paidPeriod: string | null
  posted: boolean
  uuid: string | null
  serie: string | null
  folio: string | null
  source: ExpenseSource
  status: string
  createdAt: Date
}): ExpenseDTO {
  return {
    id: e.id,
    proveedorRfc: e.proveedorRfc,
    proveedorNombre: e.proveedorNombre,
    tipoTercero: e.tipoTercero,
    comprobanteTipo: e.comprobanteTipo,
    metodoPago: e.metodoPago,
    formaPago: e.formaPago,
    categoria: e.categoria,
    fechaEmision: e.fechaEmision.toISOString().slice(0, 10),
    fechaPago: e.fechaPago ? e.fechaPago.toISOString().slice(0, 10) : null,
    subtotalCents: e.subtotalCents,
    descuentoCents: e.descuentoCents,
    ivaCents: e.ivaCents,
    iva16Cents: e.iva16Cents,
    iva16BaseCents: e.iva16BaseCents,
    iva8Cents: e.iva8Cents,
    iva8BaseCents: e.iva8BaseCents,
    iva0BaseCents: e.iva0BaseCents,
    exentoBaseCents: e.exentoBaseCents,
    noObjetoBaseCents: e.noObjetoBaseCents,
    iepsCents: e.iepsCents,
    isrRetenidoCents: e.isrRetenidoCents,
    ivaRetenidoCents: e.ivaRetenidoCents,
    totalCents: e.totalCents,
    deducible: e.deducible,
    ivaAcreditable: e.ivaAcreditable,
    paymentStatus: e.paymentStatus,
    paidCents: e.paidCents,
    paidPeriod: e.paidPeriod,
    posted: e.posted,
    uuid: e.uuid,
    serie: e.serie,
    folio: e.folio,
    source: e.source,
    status: e.status,
    createdAt: e.createdAt.toISOString(),
  }
}

/**
 * Registra un gasto / CFDI recibido. Valida el cuadre del comprobante al centavo, normaliza el
 * RFC del proveedor, deriva el tipo de tercero y deduplica por folio fiscal. Idempotente por
 * (org, rfc, uuid) y (org, rfc, dedupeKey).
 */
export async function createExpense(
  venueId: string,
  input: CreateExpenseInput,
  actor: { staffId?: string | null },
  /** El contribuyente contra el que ya se validó el comprobante; sin él, el de la sucursal en este momento. */
  contribuyente?: CatalogScope,
  /** Lo leyó `importExpenseFromXml`. No sale de `source`, que lo escribe quien llama. */
  delXml = false,
): Promise<ExpenseDTO> {
  const scope = contribuyente ?? (await requireScope(venueId))

  // --- Validación de forma ---
  const proveedorRfc = (input.proveedorRfc ?? '').toUpperCase().trim()
  if (!proveedorRfc) throw new BadRequestError('El RFC del proveedor es requerido.')
  if (!input.proveedorNombre || !input.proveedorNombre.trim()) throw new BadRequestError('El nombre del proveedor es requerido.')
  const fechaEmision = fechaFiscal(input.fechaEmision, 'La fecha de emisión')
  if (input.fechaPago != null && input.fechaPago !== '') fechaFiscal(input.fechaPago, 'La fecha de pago')

  // --- Money (centavos enteros, no negativos) ---
  const subtotalCents = input.subtotalCents
  const descuentoCents = input.descuentoCents ?? 0
  const ivaCents = input.ivaCents ?? 0
  const iepsCents = input.iepsCents ?? 0
  const isrRetenidoCents = input.isrRetenidoCents ?? 0
  const ivaRetenidoCents = input.ivaRetenidoCents ?? 0
  const totalCents = input.totalCents
  const money = {
    subtotalCents,
    descuentoCents,
    ivaCents,
    iva16Cents: input.iva16Cents ?? 0,
    iva16BaseCents: input.iva16BaseCents ?? 0,
    iva8Cents: input.iva8Cents ?? 0,
    iva8BaseCents: input.iva8BaseCents ?? 0,
    iva0BaseCents: input.iva0BaseCents ?? 0,
    exentoBaseCents: input.exentoBaseCents ?? 0,
    noObjetoBaseCents: input.noObjetoBaseCents ?? 0,
    iepsCents,
    isrRetenidoCents,
    ivaRetenidoCents,
    totalCents,
  }
  for (const [k, v] of Object.entries(money)) {
    if (!isInt(v)) throw new BadRequestError(`El monto '${k}' debe ser un entero en centavos.`)
    if (v < 0) throw new BadRequestError(`El monto '${k}' no puede ser negativo.`)
  }
  if (subtotalCents <= 0) throw new BadRequestError('El subtotal del gasto debe ser mayor a cero.')
  if (totalCents <= 0) throw new BadRequestError('El total del gasto debe ser mayor a cero.')
  if (descuentoCents > subtotalCents) throw new BadRequestError('El descuento no puede ser mayor que el subtotal.')

  if ((input.iva16Cents ?? 0) + (input.iva8Cents ?? 0) > ivaCents) {
    throw new BadRequestError('La suma del IVA por tasa (16% + 8%) no puede exceder el IVA total.')
  }

  // --- Invariante de cuadre del comprobante (tolerancia 1¢) ---
  const computedTotal = subtotalCents - descuentoCents + ivaCents + iepsCents - ivaRetenidoCents - isrRetenidoCents
  if (Math.abs(computedTotal - totalCents) > 1) {
    throw new BadRequestError(
      `El comprobante no cuadra: subtotal − descuento + IVA + IEPS − retenciones = ${computedTotal}¢, pero el total es ${totalCents}¢.`,
    )
  }

  const porTasa = ivaPorTasa(input, delXml)

  // --- Clasificación / derivaciones ---
  const tipoTercero = input.tipoTercero ?? deriveTipoTercero(proveedorRfc)
  const metodoPago: ExpenseMetodoPago = input.metodoPago ?? 'PUE'
  const uuid = input.uuid && input.uuid.trim() ? input.uuid.trim().toUpperCase() : null

  const categoria = input.categoria ?? 'GASTO_GENERAL'

  // --- Estado de pago (cash-basis) ---
  const paid = input.paid ?? metodoPago === 'PUE'

  // Deducibilidad por DEFAULT (LISR 27-III, ver `efectivoNoDeducible`). Siempre se puede forzar con `deducible`/`ivaAcreditable`
  // explícitos. Sin deducción no hay IVA acreditable (LIVA 5-I), aunque lo pidan suelto.
  const deducible = input.deducible ?? !(paid && efectivoNoDeducible({ formaPago: input.formaPago, categoria, totalCents }))

  let paymentStatus: ExpensePaymentStatus = 'UNPAID'
  let fechaPagoStr: string | null = null
  let paidCents = 0
  let paidPeriod: string | null = null
  if (paid) {
    paymentStatus = 'PAID'
    fechaPagoStr = input.fechaPago && input.fechaPago !== '' ? input.fechaPago : input.fechaEmision
    paidCents = totalCents
    paidPeriod = fechaPagoStr.slice(0, 7) // 'YYYY-MM' directo del string (sin parse → sin drift de zona)
  }

  const fechaPago = fechaPagoStr ? fechaFiscal(fechaPagoStr, 'La fecha de pago') : null

  const dedupeKey = buildDedupeKey({ uuid, proveedorRfc, fechaEmision: input.fechaEmision, totalCents, folio: input.folio })

  try {
    const created = await prisma.expense.create({
      data: {
        organizationId: scope.organizationId,
        rfc: scope.rfc,
        venueId: input.venueId ?? venueId,
        proveedorRfc,
        proveedorNombre: input.proveedorNombre.trim(),
        proveedorRegimen: input.proveedorRegimen ?? null,
        tipoTercero,
        comprobanteTipo: input.comprobanteTipo ?? 'INGRESO',
        usoCfdi: input.usoCfdi ?? null,
        metodoPago,
        formaPago: input.formaPago ?? null,
        categoria,
        fechaEmision,
        fechaPago,
        subtotalCents,
        descuentoCents,
        ivaCents,
        ...porTasa,
        iepsCents,
        isrRetenidoCents,
        ivaRetenidoCents,
        totalCents,
        taxBreakdown: input.taxBreakdown ?? Prisma.JsonNull,
        deducible,
        ivaAcreditable: deducible && (input.ivaAcreditable ?? true),
        paymentStatus,
        paidCents,
        paidPeriod,
        uuid,
        serie: input.serie ?? null,
        folio: input.folio ?? null,
        source: input.source ?? 'MANUAL',
        xmlUrl: input.xmlUrl ?? null,
        pdfUrl: input.pdfUrl ?? null,
        supplierId: input.supplierId ?? null,
        dedupeKey,
        createdById: actor.staffId ?? null,
      },
    })

    await logAction({
      action: 'EXPENSE_CREATED',
      entity: 'Expense',
      entityId: created.id,
      staffId: actor.staffId ?? null,
      venueId,
      data: { proveedorRfc, totalCents, metodoPago, formaPago: created.formaPago, paymentStatus, uuid },
    })

    // Sugerencia por monto (decisión del founder: "sugerir por monto, confirmar a mano"): si por su
    // importe el gasto parece una INVERSIÓN (bien duradero), se sugiere registrarlo como activo fijo.
    // Solo en categorías donde cabría un bien (general/otro); NUNCA decide solo — el usuario confirma.
    const fixedAssetSuggestion = (categoria === 'GASTO_GENERAL' || categoria === 'OTRO') && suggestsFixedAsset(subtotalCents)
    return { ...mapExpense(created), fixedAssetSuggestion }
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      throw new BadRequestError(YA_REGISTRADO)
    }
    throw e
  }
}

export interface ListExpensesFilters {
  /** Mes 'YYYY-MM' — filtra por fecha de EMISIÓN. */
  period?: string
  paymentStatus?: ExpensePaymentStatus
  proveedorRfc?: string
  /** Incluye cancelados (default: solo REGISTERED). */
  includeCancelled?: boolean
  limit?: number
  /** El `nextCursor` de la página anterior. */
  cursor?: string
}

export interface ListExpensesResult {
  needsFiscalSetup: boolean
  organizationId: string | null
  rfc: string | null
  /** Una página, de la más nueva a la más vieja. */
  expenses: ExpenseDTO[]
  /** De TODO lo que cumple el filtro, no sólo de esta página. */
  summary: { count: number; totalCents: number; ivaCents: number; deducibleCents: number }
  /** Con qué pedir la página que sigue; null si ya no hay más. */
  nextCursor: string | null
}

/** Por fecha y, el mismo día, por id: guarda la posición y no la fila, así que aguanta que esa fila cambie entre dos páginas. */
function despuesDe(cursor: string): Prisma.ExpenseWhereInput {
  try {
    const { createdAt: fechaEmision, id } = decodeCursor(cursor)
    return { OR: [{ fechaEmision: { lt: fechaEmision } }, { fechaEmision, id: { lt: id } }] }
  } catch {
    throw new BadRequestError('No se pudo seguir la lista de gastos desde ahí. Vuelve a abrirla.')
  }
}

/** Lista los gastos del contribuyente (todos los locales del RFC), por páginas, con el resumen de todos. */
export async function listExpenses(venueId: string, filters: ListExpensesFilters = {}): Promise<ListExpensesResult> {
  const scope = await resolveScopeOrNull(venueId)
  if (!scope) {
    return {
      needsFiscalSetup: true,
      organizationId: null,
      rfc: null,
      expenses: [],
      summary: { count: 0, totalCents: 0, ivaCents: 0, deducibleCents: 0 },
      nextCursor: null,
    }
  }

  const where: Prisma.ExpenseWhereInput = { organizationId: scope.organizationId, rfc: scope.rfc }
  if (!filters.includeCancelled) where.status = 'REGISTERED'
  if (filters.paymentStatus) where.paymentStatus = filters.paymentStatus
  if (filters.proveedorRfc) where.proveedorRfc = filters.proveedorRfc.toUpperCase().trim()
  if (filters.period) {
    if (!/^\d{4}-\d{2}$/.test(filters.period)) throw new BadRequestError("El periodo debe tener formato 'AAAA-MM'.")
    // Rango UTC [primer día 00:00Z, primer día del mes siguiente 00:00Z): captura todos los
    // fechaEmision (almacenados a mediodía UTC) del mes sin drift de zona horaria.
    const start = new Date(`${filters.period}-01T00:00:00.000Z`)
    const end = new Date(start)
    end.setUTCMonth(end.getUTCMonth() + 1)
    where.fechaEmision = { gte: start, lt: end }
  }

  const limit = filters.limit && filters.limit > 0 ? Math.min(filters.limit, 500) : 200
  // En la misma foto: una factura que entra entre las dos lecturas saldría en el resumen y no en la lista.
  // La suma va aparte porque dentro del arreglo TypeScript pierde su tipo; no se manda a la base hasta la transacción.
  const sumaPorDeducible = prisma.expense.groupBy({
    by: ['deducible'],
    where,
    orderBy: { deducible: 'asc' },
    _sum: { totalCents: true, ivaCents: true, subtotalCents: true, descuentoCents: true, iepsCents: true },
    _count: { _all: true },
  })
  const [filas, grupos] = await prisma.$transaction(
    [
      prisma.expense.findMany({
        where: filters.cursor ? { ...where, AND: despuesDe(filters.cursor) } : where,
        orderBy: [{ fechaEmision: 'desc' }, { id: 'desc' }],
        take: limit + 1, // la de sobra sólo dice si hay más
      }),
      sumaPorDeducible,
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )

  const summary = grupos.reduce(
    (acc, { deducible, _count, _sum }) => {
      acc.count += _count._all
      acc.totalCents += _sum.totalCents ?? 0
      acc.ivaCents += _sum.ivaCents ?? 0
      if (deducible) acc.deducibleCents += (_sum.subtotalCents ?? 0) - (_sum.descuentoCents ?? 0) + (_sum.iepsCents ?? 0)
      return acc
    },
    { count: 0, totalCents: 0, ivaCents: 0, deducibleCents: 0 },
  )

  const rows = filas.slice(0, limit)
  const ultima = rows[rows.length - 1]
  return {
    needsFiscalSetup: false,
    organizationId: scope.organizationId,
    rfc: scope.rfc,
    expenses: rows.map(mapExpense),
    summary,
    nextCursor: filas.length > limit ? encodeCursor({ createdAt: ultima.fechaEmision, id: ultima.id }) : null,
  }
}

/** c_ClaveProdServ de lo que mueve un vehículo: diésel, gasolina regular y premium. El gas LP no: es el de la cocina. */
const CLAVES_DE_COMBUSTIBLE = new Set(['15101505', '15101514', '15101515'])

/**
 * Importa un gasto desde el XML de un CFDI recibido. Resuelve el RFC del contribuyente (receptor),
 * parsea el CFDI (valida que el receptor seamos nosotros), y crea el gasto. Reusa toda la validación
 * de createExpense (cuadre, dedupe por UUID, estado de pago).
 */
export async function importExpenseFromXml(venueId: string, xml: string, actor: { staffId?: string | null }): Promise<ExpenseDTO> {
  const scope = await requireScope(venueId)
  const cfdi = parseCfdiReceived(xml, scope.rfc)
  const { expense, conceptos } = cfdi
  const aviso = avisoSiNoEstaEnPesos(cfdi)
  if (aviso) {
    // Si ya la registraron a mano con su UUID, se dice eso: el aviso les pediría registrarla otra vez.
    // Sin UUID no se busca: la clave llevaría el importe en la otra moneda.
    const yaEsta =
      expense.uuid &&
      (await prisma.expense.findFirst({
        where: { organizationId: scope.organizationId, rfc: scope.rfc, dedupeKey: buildDedupeKey(expense) },
        select: { id: true },
      }))
    throw new BadRequestError(yaEsta ? YA_REGISTRADO : aviso)
  }
  const categoria = conceptos.some(c => CLAVES_DE_COMBUSTIBLE.has(c.claveProdServ ?? '')) ? ('COMBUSTIBLE' as const) : expense.categoria
  // Una compra de contado que no dice con qué se pagó queda pendiente y al marcarla pagada se pregunta; pagada, saldría del banco.
  const sinForma = expense.comprobanteTipo === 'INGRESO' && !FORMAS_DE_PAGO_SAT.has(expense.formaPago ?? '')
  return createExpense(venueId, { ...expense, categoria, venueId, ...(sinForma ? { paid: false } : {}) }, actor, scope, true)
}

export interface AcreditableResult {
  organizationId: string
  rfc: string
  period: string
  /** IVA acreditable PAGADO en el periodo (LIVA art 5-I + 1-B, cash-basis). Reduce el IVA a cargo. */
  acreditablePagadoCents: number
  /** IVA que NOSOTROS retuvimos a proveedores en el periodo — obligación SEPARADA a enterar (no resta al IVA a cargo). */
  ivaRetenidoTercerosCents: number
  /** ISR que NOSOTROS retuvimos a proveedores en el periodo — obligación separada (informativo). */
  isrRetenidoTercerosCents: number
  /** Gastos PAGADOS y acreditables contados en el periodo. */
  expenseCount: number
}

/**
 * IVA acreditable pagado del contribuyente en el periodo (cash-basis). Suma `ivaCents` sobre los
 * gastos de TODOS los locales del RFC que son INGRESO, deducibles, con IVA acreditable, PAGADOS y
 * cuyo `paidPeriod` (mes de PAGO, no de emisión) == period, no cancelados. Llena el placeholder del
 * IVA-flujo. Devuelve null si el local aún no tiene RFC fiscal.
 */
export async function getAcreditablePagado(venueId: string, period: string): Promise<AcreditableResult | null> {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new BadRequestError("El periodo debe tener formato 'AAAA-MM'.")
  const scope = await resolveScopeOrNull(venueId)
  if (!scope) return null

  // Filtra por RFC (no por org): la declaración cubre TODOS los locales del contribuyente, aun en
  // otra organización Avoqado. El rfc se guarda normalizado (mayúsculas) al crear, igual que el scope.
  // Una sola lectura: dos podían mezclar el antes y el después de un pago.
  const pagados = await prisma.expense.groupBy({
    by: ['deducible', 'ivaAcreditable'],
    where: { rfc: scope.rfc, status: 'REGISTERED', comprobanteTipo: 'INGRESO', paymentStatus: 'PAID', paidPeriod: period },
    _sum: { ivaCents: true, ivaRetenidoCents: true, isrRetenidoCents: true },
    _count: { _all: true },
  })
  const acreditable = pagados.find(g => g.deducible && g.ivaAcreditable)

  return {
    organizationId: scope.organizationId,
    rfc: scope.rfc,
    period,
    acreditablePagadoCents: acreditable?._sum.ivaCents ?? 0,
    // Lo que se le retuvo al proveedor se entera al SAT aunque el gasto no sea deducible (honorarios pagados en efectivo).
    ivaRetenidoTercerosCents: pagados.reduce((n, g) => n + (g._sum.ivaRetenidoCents ?? 0), 0),
    isrRetenidoTercerosCents: pagados.reduce((n, g) => n + (g._sum.isrRetenidoCents ?? 0), 0),
    expenseCount: acreditable?._count._all ?? 0,
  }
}
