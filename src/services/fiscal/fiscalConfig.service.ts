/**
 * Fiscal Config Service — emisor metadata + per-merchant facturación toggles.
 *
 * Pure DB — NO facturapi calls (org provisioning + CSD upload is a separate founder step).
 * DI pattern mirrors cfdi.service.ts: callers inject deps; defaultDeps uses Prisma directly.
 *
 * Tenant safety guarantee:
 *   - upsertEmisor (update): verifies the stored emisor.venueId === input.venueId.
 *   - upsertMerchantFiscalConfig: verifies that the venue charges with that merchant AND the emisor's venue
 *     match the caller's venueId before any write. Mismatch → throw "…not found" → 404.
 *   - MerchantAccount has NO direct venueId and may be shared: `cuentasConQueCobra` and `conLasQueCobroVentas` say which ones are this venue's.
 *   - EcommerceMerchant HAS a direct venueId — simpler path.
 *   - Each MerchantFiscalConfig belongs to ONE venue (hz:9d7aece9:D2); a composite FK keeps it on an RFC of that venue.
 *
 * @see docs/superpowers/plans/2026-06-03-facturacion-phase2-fiscal-config.md
 */

import { GlobalPeriodicity, Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { motivoDePeriodicidad, satDePeriodicidad } from './globalPeriod'
import { EMISOR_SEGURO_SELECT } from './emisorSeguro'
import { comerciosSinAgregarPedidos, fueraDeTerminalPedida } from './cfdiGlobal.service'
import { getEffectivePaymentConfig } from '../organization-payment-config.service'

// ─── Input shapes ─────────────────────────────────────────────────────────────

export interface EmisorInput {
  venueId: string
  /** Present → update; absent → create */
  emisorId?: string
  rfc: string
  legalName: string
  regimenFiscal: string
  lugarExpedicion: string
  serie?: string
  defaultUsoCfdi?: string
  globalPeriodicity?: GlobalPeriodicity
  /** Opt-in: permitir facturar ventas en efectivo (QR + global). Default false. */
  invoiceCashSales?: boolean
  /**
   * Opt-in (ajuste del founder, 7-oct): incluir en la factura global las ventas cobradas fuera de la terminal (efectivo, transferencia,
   * vales y tipos de pago propios). Default false.
   */
  includeOffTerminalSalesInGlobal?: boolean
  /**
   * Opt-in (hz:9d7aece9:D3): incluir en la factura global lo cobrado con todo comercio que nadie haya agregado (una terminal nueva). Es el
   * interruptor del NEGOCIO: el comercio agregado sigue el suyo. Default false.
   */
  globalDelNegocio?: boolean
  /** Opt-in (hz:eebc2dd4:D2): una factura global por cada forma de pago, en vez de una sola por periodo. Default false. */
  globalPorFormaDePago?: boolean
  /**
   * Opt-in: el cliente se factura solo con el QR del ticket. Es el interruptor del NEGOCIO: vale para lo cobrado sin terminal y para todo
   * comercio que nadie haya agregado (columna `autofacturaSinComercio`; hz:b0c28cec:D3 y hz:9d7aece9:D2). Default false.
   */
  autofacturaDelNegocio?: boolean
  /**
   * El nombre con que lo mandan los paneles anteriores a hz:9d7aece9:D2. Con comercios agregados mandan `false` en CADA guardado del RFC,
   * sin que nadie lo haya tocado, así que ahí se ignora (como entonces); sin comercios es el mismo interruptor.
   */
  autofacturaSinComercio?: boolean
  /** Opt-in: que el efectivo cuente en los libros fiscales (IVA/ISR/pólizas). Default false. */
  includeCashInAccounting?: boolean
  /** Tasa de ISN (impuesto sobre nómina, estatal), fracción 0-0.10. Default 0. */
  isnRate?: number
}

export interface MerchantFiscalConfigInput {
  venueId: string
  /** Exactly one of merchantAccountId / ecommerceMerchantId must be set (XOR). */
  merchantAccountId?: string
  ecommerceMerchantId?: string
  fiscalEmisorId: string
  /** La fila que se está EDITANDO (paneles desde hz:9d7aece9:D2). Si alguien ya la quitó, 409: editarla no la vuelve a crear. */
  configId?: string
  facturacionEnabled: boolean
  /** hz:0e700fcf:D1: sin él, es un ALTA: nace como la tenían las ventas de ese comercio (la del negocio) y no pisa la que ya exista. */
  autofacturaEnabled?: boolean
  /** hz:9d7aece9:D3: sin él, un alta nace con lo del negocio (`globalDelNegocio`), y en un cambio se queda como está. */
  includeInGlobal?: boolean
  /** hz:9d7aece9:D3: la casilla «también las que no has agregado» del aviso: prende o apaga el del NEGOCIO en el mismo guardado. */
  globalDelNegocio?: boolean
  /** Opt-out: excluir este merchant de los libros fiscales. Default true. */
  includeInAccounting?: boolean
}

// ─── DI interface ─────────────────────────────────────────────────────────────

export interface FiscalConfigDeps {
  /** Create or update a FiscalEmisor row. Pass emisorId to update. */
  upsertEmisorRow: (data: Record<string, unknown>, emisorId?: string) => Promise<any>
  /** Load a FiscalEmisor for tenant-guard checks (id + venueId only). */
  findEmisor: (emisorId: string) => Promise<{ id: string; venueId: string } | null>
  /**
   * Confirm that a merchant belongs to the caller's venue.
   * Scoped to venueId — never returns a different venue's id.
   * Returns the caller's venueId when confirmed, null otherwise.
   *
   * Accepts either merchantAccountId (→ VenuePaymentConfig path) or
   * ecommerceMerchantId (→ direct venueId path).
   */
  findMerchantVenue: (venueId: string, merchantAccountId?: string, ecommerceMerchantId?: string) => Promise<string | null>
  /**
   * Create-or-update this venue's MerchantFiscalConfig row. Rechaza (409) el alta de uno ya agregado con otra configuración, y la edición
   * (`configId`) de uno que alguien ya regresó a «Igual que tu negocio». `globalDelNegocio` cambia el del negocio en la misma transacción.
   */
  upsertMerchantConfigRow: (data: Record<string, unknown>, venueId: string, configId?: string, globalDelNegocio?: boolean) => Promise<any>
  /** Cuántos OTROS RFC tiene el negocio y cuántos comercios tiene agregados este RFC (0 en un alta). */
  contextoDelRfc: (venueId: string, emisorId?: string) => Promise<{ otrosRfc: number; comercios: number }>
  /** List all emisores for a venue. */
  listEmisores: (venueId: string) => Promise<any[]>
  /** List all merchant fiscal configs whose emisor belongs to the venue. */
  listMerchantConfigs: (venueId: string) => Promise<any[]>
  /** hz:0e700fcf:D1: los comercios con que cobra o cobró ventas el negocio y que nadie ha agregado AQUÍ en Facturación. */
  listComerciosSinLigar: (venueId: string) => Promise<ComercioSinLigar[]>
}

/**
 * Un comercio (cuenta de terminal o canal en línea) sin `MerchantFiscalConfig` de este negocio: sus ventas usan la configuración del negocio,
 * con su único RFC. Con varios RFC no se facturan hasta que se le elija uno.
 */
export interface ComercioSinLigar {
  kind: 'merchantAccount' | 'ecommerceMerchant'
  id: string
  nombre: string
  /** Siempre `true` desde hz:9d7aece9:D2 (toda cuenta con que cobra la sucursal se puede agregar): lo leen los paneles de antes. */
  seAgrega: true
  /** `false`: hoy ya no se cobra con él aquí (cambiaron la terminal o lo desactivaron); sale por sus ventas pasadas. */
  enUso: boolean
}

// ─── Service functions ────────────────────────────────────────────────────────

/** El 400 de prender el QR del negocio con varios RFC: no se sabe con cuál facturar lo cobrado sin terminal. */
export const MOTIVO_SIN_COMERCIO_VARIOS_RFC =
  'El negocio tiene varios RFC: las ventas cobradas sin terminal no se pueden facturar con el QR del ticket. Recarga la página para ver la configuración al día.'
/** El 400 de prender la global del negocio con varios RFC: no se sabe a cuál global va una terminal que nadie ha agregado. */
export const MOTIVO_GLOBAL_VARIOS_RFC =
  'Tu negocio tiene varios RFC: cada terminal o canal necesita el suyo para entrar a la factura global. Recarga la página para ver la configuración al día.'
/** El 400 de regresar un comercio a «Igual que tu negocio» con varios RFC. */
export const QUITAR_COMERCIO_VARIOS_RFC =
  'Tu negocio tiene varios RFC, así que este comercio necesita el suyo: sin él, sus ventas no se podrían facturar.'

/** Dos paneles abiertos: el alta que llega después no pisa lo que la otra persona ya decidió. */
export const COMERCIO_YA_AGREGADO =
  'Alguien ya agregó este comercio con otra configuración. Revísala en la lista de comercios y cámbiala ahí.'
export const COMERCIO_YA_QUITADO =
  'Alguien ya regresó este comercio a «Igual que tu negocio», así que tu cambio no se guardó. Si quieres que tenga lo suyo, agrégalo otra vez.'

/**
 * Create or update a FiscalEmisor for a venue.
 *
 * Create: no tenant guard needed (the venueId is set from the caller's authContext).
 * Update (emisorId present): fetches the stored row and asserts venueId matches → 404
 * on mismatch to prevent cross-tenant writes.
 *
 * A new emisor starts with csdStatus=NONE — the CSD upload step (founder-involved,
 * separate phase) is what advances it to ACTIVE.
 */
export async function upsertEmisor(input: EmisorInput, deps: FiscalConfigDeps = defaultDeps): Promise<any> {
  // C1 · Tarea 9 (Codex C1-4): regla del SAT entre dos campos (la bimestral sólo con el régimen 621), antes de leer o escribir nada, como el
  // XOR de `upsertMerchantFiscalConfig`. Se mira la periodicidad que se va a GUARDAR (la que manda el cliente o el default de abajo).
  const globalPeriodicity = input.globalPeriodicity ?? 'MENSUAL'
  const motivo = motivoDePeriodicidad(satDePeriodicidad(globalPeriodicity), input.regimenFiscal)
  if (motivo) throw new BadRequestError(motivo)

  if (input.emisorId) {
    const existing = await deps.findEmisor(input.emisorId)
    if (!existing || existing.venueId !== input.venueId) {
      throw new Error(`Emisor ${input.emisorId} not found`) // tenant guard → 404
    }
  }

  const data: Record<string, unknown> = {
    venueId: input.venueId,
    rfc: input.rfc,
    legalName: input.legalName,
    regimenFiscal: input.regimenFiscal,
    lugarExpedicion: input.lugarExpedicion,
    serie: input.serie ?? null,
    defaultUsoCfdi: input.defaultUsoCfdi ?? 'G03',
    globalPeriodicity,
  }
  // Solo se escribe cuando viene definido: en create aplica el default false de la DB; en update no
  // resetea el valor si el cliente no lo mandó (a diferencia de los campos de arriba).
  if (input.invoiceCashSales !== undefined) data.invoiceCashSales = input.invoiceCashSales
  if (input.includeOffTerminalSalesInGlobal !== undefined) data.includeOffTerminalSalesInGlobal = input.includeOffTerminalSalesInGlobal
  if (input.globalPorFormaDePago !== undefined) data.globalPorFormaDePago = input.globalPorFormaDePago
  if (input.includeCashInAccounting !== undefined) data.includeCashInAccounting = input.includeCashInAccounting
  if (input.isnRate !== undefined) data.isnRate = input.isnRate

  // El SERVIDOR vuelve a decidir: no confía en lo que mandó el panel (una pestaña vieja o una carga fallida).
  if ([input.globalDelNegocio, input.autofacturaDelNegocio, input.autofacturaSinComercio].some(v => v !== undefined)) {
    const { otrosRfc, comercios } = await deps.contextoDelRfc(input.venueId, input.emisorId)
    if (input.globalDelNegocio && otrosRfc > 0) throw new BadRequestError(MOTIVO_GLOBAL_VARIOS_RFC)
    if (input.globalDelNegocio !== undefined) data.globalDelNegocio = input.globalDelNegocio
    const prendido = input.autofacturaDelNegocio ?? (comercios > 0 ? undefined : input.autofacturaSinComercio)
    if (prendido && otrosRfc > 0) throw new BadRequestError(MOTIVO_SIN_COMERCIO_VARIOS_RFC)
    if (prendido !== undefined) data.autofacturaSinComercio = prendido
  }
  return deps.upsertEmisorRow(data, input.emisorId)
}

/**
 * Create or update the MerchantFiscalConfig for one merchant.
 *
 * Enforces XOR: exactly one of merchantAccountId / ecommerceMerchantId must be set.
 * Cross-field business rules stay in the service (Zod is shape-only per critical-warnings).
 *
 * Tenant guards (both must pass before any write):
 *   1. the venue charges with that merchant, or already added it
 *   2. emisor's venueId   === input.venueId
 */
export async function upsertMerchantFiscalConfig(input: MerchantFiscalConfigInput, deps: FiscalConfigDeps = defaultDeps): Promise<any> {
  const hasAcct = !!input.merchantAccountId
  const hasEcom = !!input.ecommerceMerchantId
  if (hasAcct === hasEcom) {
    throw new Error('Debe especificar exactamente un merchant (merchantAccountId o ecommerceMerchantId)')
  }

  // Guard 1: merchant belongs to the caller's venue (scoped query — no cross-venue leak)
  const merchantVenue = await deps.findMerchantVenue(input.venueId, input.merchantAccountId, input.ecommerceMerchantId)
  if (merchantVenue !== input.venueId) {
    throw new Error('Merchant not found') // tenant guard → 404
  }

  // Guard 2: emisor belongs to the caller's venue
  const emisor = await deps.findEmisor(input.fiscalEmisorId)
  if (!emisor || emisor.venueId !== input.venueId) {
    throw new Error(`Emisor ${input.fiscalEmisorId} not found`) // tenant guard → 404
  }

  return deps.upsertMerchantConfigRow(
    {
      merchantAccountId: input.merchantAccountId ?? null,
      ecommerceMerchantId: input.ecommerceMerchantId ?? null,
      fiscalEmisorId: input.fiscalEmisorId,
      facturacionEnabled: input.facturacionEnabled,
      autofacturaEnabled: input.autofacturaEnabled,
      includeInGlobal: input.includeInGlobal,
      // Solo se escribe si viene definido: en create aplica el default true de la DB; en update no resetea.
      ...(input.includeInAccounting !== undefined ? { includeInAccounting: input.includeInAccounting } : {}),
    },
    input.venueId,
    input.configId,
    input.globalDelNegocio,
  )
}

/** Qué ventas entran a la global de cada RFC de la sucursal: la regla de `dondePertenece`, por clase de venta. */
async function loQueEntra(tx: Prisma.TransactionClient, venueId: string) {
  const rfcs = await tx.fiscalEmisor.findMany({
    where: { venueId },
    select: { id: true, invoiceCashSales: true, includeOffTerminalSalesInGlobal: true, globalDelNegocio: true },
    take: TOPE_POR_SUCURSAL,
  })
  const filas = await tx.merchantFiscalConfig.findMany({
    where: { venueId },
    select: { merchantAccountId: true, ecommerceMerchantId: true, fiscalEmisorId: true, facturacionEnabled: true, includeInGlobal: true },
    take: TOPE_POR_SUCURSAL,
  })
  const porComercio = new Map(filas.map(f => [f.merchantAccountId ?? f.ecommerceMerchantId, f]))
  const unSolo = rfcs.length === 1
  const entra = (rfcId: string, venta: string | null): boolean => {
    const e = rfcs.find(x => x.id === rfcId)
    if (!e) return false
    if (venta === EN_EFECTIVO) return e.invoiceCashSales
    if (venta === FUERA_DE_TERMINAL) return fueraDeTerminalPedida(e, unSolo)
    const f = porComercio.get(venta)
    return f ? f.fiscalEmisorId === rfcId && f.facturacionEnabled && f.includeInGlobal : comerciosSinAgregarPedidos(e, unSolo)
  }
  return { rfcs, ventas: [EN_EFECTIVO, FUERA_DE_TERMINAL, SIN_AGREGAR, ...porComercio.keys()], entra }
}
const EN_EFECTIVO = 'efectivo'
const FUERA_DE_TERMINAL = 'fuera-de-terminal'
/** Cualquier comercio sin fila (no está en `porComercio`). */
const SIN_AGREGAR = 'sin-agregar'

/**
 * hz:9d7aece9:D3: todo guardado de un RFC o de sus comercios pasa por aquí, uno a la vez por sucursal, y si con él entran ventas NUEVAS a la
 * factura global queda anotado desde cuándo (`cerroAntesDePrenderla`). El candado va antes de leer: dos guardados a la vez no se verían.
 */
async function conLaGlobalAlDia<T>(venueId: string, guardar: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`fiscal-config:${venueId}`}, 0))::text`
    const antes = await loQueEntra(tx, venueId)
    const guardado = await guardar(tx)
    const ahora = await loQueEntra(tx, venueId)
    const ventas = [...antes.ventas, ...ahora.ventas]
    const crecieron = ahora.rfcs.filter(e => ventas.some(v => ahora.entra(e.id, v) && !antes.entra(e.id, v))).map(e => e.id)
    if (crecieron.length) await tx.fiscalEmisor.updateMany({ where: { id: { in: crecieron } }, data: { globalDesde: new Date() } })
    return guardado
  })
}

/**
 * hz:9d7aece9:D2: el comercio vuelve a «Igual que tu negocio», que es no tener fila. Contesta la que quitó, o `null` si aquí ya no estaba (otra
 * vez el mismo toque, o la de otra sucursal). Con varios RFC no: sus ventas se quedarían sin saber con cuál facturar.
 */
export async function quitarComercio({ venueId, configId }: { venueId: string; configId: string }) {
  return conLaGlobalAlDia(venueId, async tx => {
    const fila = await tx.merchantFiscalConfig.findFirst({ where: { id: configId, venueId } })
    if (!fila) return null
    if ((await tx.fiscalEmisor.count({ where: { venueId } })) > 1) throw new BadRequestError(QUITAR_COMERCIO_VARIOS_RFC)
    const { count } = await tx.merchantFiscalConfig.deleteMany({ where: { id: configId, venueId } })
    return count > 0 ? fila : null
  })
}

/**
 * Return all emisores + merchant fiscal configs for a venue, and the merchants nobody has added yet (`comerciosSinLigar`, additive).
 * Read-only — no tenant guard beyond the venueId filter in each query.
 */
export async function getFiscalConfig(
  input: { venueId: string },
  deps: FiscalConfigDeps = defaultDeps,
): Promise<{ emisores: any[]; merchantConfigs: any[]; comerciosSinLigar: ComercioSinLigar[] }> {
  const [emisores, merchantConfigs, comerciosSinLigar] = await Promise.all([
    deps.listEmisores(input.venueId),
    deps.listMerchantConfigs(input.venueId),
    deps.listComerciosSinLigar(input.venueId),
  ])
  return { emisores, merchantConfigs, comerciosSinLigar }
}

/** Muy por encima de lo que cabe en una sucursal: sólo evita leer sin límite. */
const TOPE_POR_SUCURSAL = 500

const CINCO_ANIOS_MS = 5 * 366 * 24 * 60 * 60 * 1000

/**
 * Las cuentas y canales con que la sucursal cobró ventas en los últimos 5 años (lo que se guarda de contabilidad). Sin esto, la cuenta de una terminal que ya cambiaron no se podría
 * volver a agregar tras regresarla a «Igual que tu negocio», y sus ventas del mes se quedarían fuera de la factura global.
 */
async function conLasQueCobroVentas(venueId: string): Promise<{ cuentas: string[]; canales: string[] }> {
  const filas = await prisma.payment.groupBy({
    by: ['merchantAccountId', 'ecommerceMerchantId'],
    where: { venueId, status: 'COMPLETED', createdAt: { gte: new Date(Date.now() - CINCO_ANIOS_MS) } },
  })
  return {
    cuentas: filas.flatMap(f => f.merchantAccountId ?? []),
    canales: filas.flatMap(f => f.ecommerceMerchantId ?? []),
  }
}

/** Las cuentas con que puede cobrar HOY la sucursal: lo asignado a sus terminales, y las suyas o las de su organización. */
async function cuentasConQueCobra(venueId: string): Promise<string[]> {
  const [efectiva, terminales] = await Promise.all([
    getEffectivePaymentConfig(venueId),
    prisma.terminal.findMany({
      where: { venueId, status: { not: 'RETIRED' }, assignedMerchantIds: { isEmpty: false } },
      select: { assignedMerchantIds: true },
      take: TOPE_POR_SUCURSAL,
    }),
  ])
  const c = efectiva?.config
  const lugares = [c?.primaryAccountId, c?.secondaryAccountId, c?.tertiaryAccountId].flatMap(id => (id ? [id] : []))
  return [...new Set([...lugares, ...terminales.flatMap(t => t.assignedMerchantIds)])]
}

async function listComerciosSinLigar(venueId: string): Promise<ComercioSinLigar[]> {
  const sinFila = { fiscalConfigs: { none: { venueId } } }
  const [deHoy, cobraron] = await Promise.all([cuentasConQueCobra(venueId), conLasQueCobroVentas(venueId)])
  const [cuentas, canales] = await Promise.all([
    prisma.merchantAccount.findMany({
      where: { ...sinFila, OR: [{ id: { in: deHoy }, active: true }, { id: { in: cobraron.cuentas } }] },
      select: { id: true, displayName: true, alias: true, externalMerchantId: true, active: true },
      orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
      take: TOPE_POR_SUCURSAL,
    }),
    prisma.ecommerceMerchant.findMany({
      where: { venueId, ...sinFila, OR: [{ active: true }, { id: { in: cobraron.canales } }] },
      select: { id: true, channelName: true, active: true },
      orderBy: { createdAt: 'asc' },
      take: TOPE_POR_SUCURSAL,
    }),
  ])
  return [
    ...cuentas.map(m => ({
      kind: 'merchantAccount' as const,
      id: m.id,
      nombre: m.displayName || m.alias || m.externalMerchantId,
      seAgrega: true as const,
      enUso: m.active && deHoy.includes(m.id),
    })),
    ...canales.map(e => ({
      kind: 'ecommerceMerchant' as const,
      id: e.id,
      nombre: e.channelName,
      seAgrega: true as const,
      enUso: e.active,
    })),
  ]
}

// ─── Real default deps (tenant-filtered Prisma) ───────────────────────────────

const defaultDeps: FiscalConfigDeps = {
  upsertEmisorRow: (data, emisorId) =>
    conLaGlobalAlDia<any>(data.venueId as string, tx =>
      emisorId ? tx.fiscalEmisor.update({ where: { id: emisorId }, data: data as any }) : tx.fiscalEmisor.create({ data: data as any }),
    ),

  findEmisor: id =>
    prisma.fiscalEmisor.findUnique({
      where: { id },
      select: { id: true, venueId: true },
    }),

  /**
   * Confirm a merchant belongs to the caller's venue; never returns another venue's id.
   *
   * MerchantAccount path: it has NO direct venueId and may be shared. It is this venue's if the venue already added it (it stays editable
   * after the terminal stops using it), can charge with it today, or charged sales with it in the last 5 years.
   * EcommerceMerchant path: has a direct venueId column.
   */
  findMerchantVenue: async (venueId: string, merchantAccountId?: string, ecommerceMerchantId?: string) => {
    if (merchantAccountId) {
      const yaAgregado = await prisma.merchantFiscalConfig.count({ where: { venueId, merchantAccountId } })
      if (yaAgregado > 0 || (await cuentasConQueCobra(venueId)).includes(merchantAccountId)) return venueId
      return (await conLasQueCobroVentas(venueId)).cuentas.includes(merchantAccountId) ? venueId : null
    }
    if (ecommerceMerchantId) {
      const merchant = await prisma.ecommerceMerchant.findUnique({
        where: { id: ecommerceMerchantId },
        select: { venueId: true },
      })
      // Confirm the merchant's own venueId matches the caller's
      return merchant?.venueId === venueId ? venueId : null
    }
    return null
  },

  upsertMerchantConfigRow: (data, venueId, configId, globalDelNegocio) =>
    conLaGlobalAlDia(venueId, async tx => {
      const rfcs = await tx.fiscalEmisor.findMany({
        where: { venueId },
        select: { autofacturaSinComercio: true, globalDelNegocio: true },
        take: 2,
      })
      if (globalDelNegocio && rfcs.length > 1) throw new BadRequestError(MOTIVO_GLOBAL_VARIOS_RFC)
      if (globalDelNegocio !== undefined)
        await tx.fiscalEmisor.update({ where: { id: data.fiscalEmisorId as string }, data: { globalDelNegocio } })
      if (configId) {
        const [fila] = await tx.merchantFiscalConfig.updateManyAndReturn({ where: { id: configId, venueId }, data: data as any })
        if (!fila) throw new ConflictError(COMERCIO_YA_QUITADO)
        return fila
      }
      const merchantAccountId = data.merchantAccountId as string | null
      const ecommerceMerchantId = data.ecommerceMerchantId as string | null
      const where: Prisma.MerchantFiscalConfigWhereUniqueInput = merchantAccountId
        ? { venueId_merchantAccountId: { venueId, merchantAccountId } }
        : { venueId_ecommerceMerchantId: { venueId, ecommerceMerchantId: ecommerceMerchantId! } }
      if (data.autofacturaEnabled === undefined) {
        // Un panel de antes de hz:9d7aece9:D3 manda `false` en TODA alta, sin que nadie lo eligiera: sacaría de la global a la terminal que se agrega.
        if (data.includeInGlobal === false) data = { ...data, includeInGlobal: undefined }
        const previa = await tx.merchantFiscalConfig.findUnique({ where })
        if (previa) {
          if (Object.entries(data).some(([campo, v]) => v !== undefined && previa[campo as keyof typeof previa] !== v))
            throw new ConflictError(COMERCIO_YA_AGREGADO)
          return previa // el mismo alta otra vez (respuesta perdida, doble toque)
        }
      }
      // Lo que el alta no dice nace como lo tenían sus ventas AHORA: con lo del negocio.
      const delNegocio = rfcs.length === 1 ? rfcs[0] : null
      const create = {
        ...data,
        venueId,
        autofacturaEnabled: data.autofacturaEnabled ?? delNegocio?.autofacturaSinComercio ?? false,
        includeInGlobal: data.includeInGlobal ?? globalDelNegocio ?? delNegocio?.globalDelNegocio ?? false,
      }
      return tx.merchantFiscalConfig.upsert({ where, create: create as any, update: data as any })
    }),

  contextoDelRfc: async (venueId, emisorId) => {
    const otrosRfc = await prisma.fiscalEmisor.count({ where: { venueId, ...(emisorId ? { id: { not: emisorId } } : {}) } })
    const comercios = emisorId ? await prisma.merchantFiscalConfig.count({ where: { fiscalEmisorId: emisorId } }) : 0
    return { otrosRfc, comercios }
  },

  // Explicit safe select: surface CSD health (csdStatus/csdExpiresAt) for the dashboard badge,
  // but NEVER ship providerKeyEnc (the encrypted per-emisor PAC key) nor webhookSecretEnc to the client.
  // La lista vive en `emisorSeguro.ts` (I1, ola final C1): la MISMA que recortan los controladores que responden un emisor.
  listEmisores: venueId =>
    prisma.fiscalEmisor.findMany({
      where: { venueId },
      orderBy: { createdAt: 'asc' },
      select: EMISOR_SEGURO_SELECT,
    }),

  listMerchantConfigs: venueId =>
    prisma.merchantFiscalConfig.findMany({
      where: { venueId },
      // Sin orden, Postgres los devuelve por el último que se guardó: la tarjeta cambiaba de lugar bajo el dedo.
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: {
        merchantAccount: { select: { id: true, alias: true, displayName: true } },
        ecommerceMerchant: { select: { id: true, channelName: true } },
      },
    }),

  listComerciosSinLigar,
}
