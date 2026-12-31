/**
 * Fiscal Config Service — emisor metadata + per-merchant facturación toggles.
 *
 * Pure DB — NO facturapi calls (org provisioning + CSD upload is a separate founder step).
 * DI pattern mirrors cfdi.service.ts: callers inject deps; defaultDeps uses Prisma directly.
 *
 * Tenant safety guarantee:
 *   - upsertEmisor (update): verifies the stored emisor.venueId === input.venueId.
 *   - upsertMerchantFiscalConfig: verifies BOTH the merchant's venue AND the emisor's venue
 *     match the caller's venueId before any write. Mismatch → throw "…not found" → 404.
 *   - MerchantAccount has NO direct venueId; the link goes through VenuePaymentConfig
 *     (primary/secondary/tertiary slots). findMerchantVenue queries that table.
 *   - EcommerceMerchant HAS a direct venueId — simpler path.
 *
 * @see docs/superpowers/plans/2026-06-03-facturacion-phase2-fiscal-config.md
 */

import { GlobalPeriodicity, Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { motivoDePeriodicidad, satDePeriodicidad } from './globalPeriod'
import { EMISOR_SEGURO_SELECT } from './emisorSeguro'
import { interruptoresDelNegocio } from './interruptoresDelNegocio'
import { getVisibleMerchants } from '../tpv/merchantRouting.service'
import { motivosQueCierranElQr } from './autofacturaDelTicket'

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
   * Opt-in (hz:b0c28cec:D3): el cliente se factura solo con el QR del ticket cuando este es el único RFC y no tiene comercios.
   * Con comercios ligados no cuenta (manda cada comercio). Default false.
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
  facturacionEnabled: boolean
  /** hz:0e700fcf:D1: sin él, es un ALTA: nace como la tenían las ventas de ese comercio (la del negocio) y no pisa la que ya exista. */
  autofacturaEnabled?: boolean
  includeInGlobal: boolean
  /** Opt-out: excluir este merchant de los libros fiscales. Default true. */
  includeInAccounting?: boolean
}

// ─── DI interface ─────────────────────────────────────────────────────────────

export interface FiscalConfigDeps {
  /** Create or update a FiscalEmisor row. Pass emisorId to update. `db`: la transacción del candado (ver `conCandadoDelNegocio`). */
  upsertEmisorRow: (data: Record<string, unknown>, emisorId?: string, db?: Prisma.TransactionClient) => Promise<any>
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
   * Create-or-update a MerchantFiscalConfig row. hz:b0c28cec:D3: en la MISMA transacción apaga `autofacturaSinComercio` del RFC al que
   * se liga (con un comercio ya no cuenta, y así no revive solo si el comercio se borra o se mueve a otro RFC).
   * hz:0e700fcf:D1: rechaza (409) el comercio que configuró OTRA sucursal, y el alta de uno ya agregado con otra configuración.
   */
  upsertMerchantConfigRow: (data: Record<string, unknown>, venueId: string) => Promise<any>
  /** hz:b0c28cec:D3: cuántos OTROS RFC tiene el negocio y cuántos comercios tiene ligados este RFC (0 en un alta). */
  contextoDelRfc: (venueId: string, emisorId?: string, db?: Prisma.TransactionClient) => Promise<{ otrosRfc: number; comercios: number }>
  /**
   * hz:b0c28cec:D3 (Codex r2 #1): corre `fn` en una transacción con el candado de la autofactura sin comercio del negocio (el mismo que
   * toma `upsertMerchantConfigRow`): prender el interruptor y ligar un comercio se forman en fila, y quien va segundo ve lo del primero.
   */
  conCandadoDelNegocio: <T>(venueId: string, fn: (db: Prisma.TransactionClient) => Promise<T>) => Promise<T>
  /** List all emisores for a venue. */
  listEmisores: (venueId: string) => Promise<any[]>
  /** List all merchant fiscal configs whose emisor belongs to the venue. */
  listMerchantConfigs: (venueId: string) => Promise<any[]>
  /** hz:0e700fcf:D1: los comercios activos con que cobra el negocio y que nadie ha agregado AQUÍ en Facturación. */
  listComerciosSinLigar: (venueId: string) => Promise<ComercioSinLigar[]>
}

/** Un comercio (cuenta de terminal o canal en línea) sin `MerchantFiscalConfig` de este negocio. */
export interface ComercioSinLigar {
  kind: 'merchantAccount' | 'ecommerceMerchant'
  id: string
  nombre: string
  /** ¿`upsertMerchantFiscalConfig` la acepta? No: la que otra sucursal ya configuró, ni la que llega por la terminal o la organización. */
  seAgrega: boolean
}

/**
 * hz:0e700fcf:D1: los comercios sin ligar y qué usan HOY sus ventas, con la misma regla que decide al facturar (`interruptoresDelNegocio`).
 * `motivo` nulo = se facturan con el RFC del negocio, y `autofactura` dice si el cliente también se factura solo con el QR del ticket.
 */
export interface ComerciosSinLigar {
  comercios: ComercioSinLigar[]
  autofactura: boolean
  motivo: 'SIN_RFC' | 'VARIOS_RFC' | 'FACTURACION_APAGADA' | 'SIN_CSD' | null
}

// ─── Service functions ────────────────────────────────────────────────────────

/** hz:b0c28cec:D3: textos del 400 cuando el panel manda prender la autofactura sin comercio donde no aplica. */
export const MOTIVO_SIN_COMERCIO_CON_COMERCIOS =
  'Este RFC tiene comercios ligados: la autofactura con el QR del ticket se prende en cada comercio. Recarga la página para ver la configuración al día.'
export const MOTIVO_SIN_COMERCIO_VARIOS_RFC =
  'El negocio tiene varios RFC: las ventas cobradas sin terminal no se pueden facturar con el QR del ticket. Recarga la página para ver la configuración al día.'

/**
 * hz:0e700fcf:D1: sólo cabe una configuración por comercio. La que puso una sucursal no pasa a otra, aunque ya no cobre con él: ahí está lo
 * que su dueño decidió para las ventas que ya hizo.
 */
export const COMERCIO_CONFIGURADO_EN_OTRA_SUCURSAL =
  'Otra sucursal ya configuró este comercio, así que aquí no se puede cambiar. Si en este negocio necesitas otra configuración, escríbenos a soporte.'
/** Dos paneles abiertos: el alta que llega después no pisa lo que la otra persona ya decidió. */
export const COMERCIO_YA_AGREGADO =
  'Alguien ya agregó este comercio con otra configuración. Revísala en la lista de comercios y cámbiala ahí.'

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
  if (input.autofacturaSinComercio !== undefined) data.autofacturaSinComercio = input.autofacturaSinComercio
  if (input.includeCashInAccounting !== undefined) data.includeCashInAccounting = input.includeCashInAccounting
  if (input.isnRate !== undefined) data.isnRate = input.isnRate

  // hz:b0c28cec:D3 (Codex r1 #1 y r2 #1): el SERVIDOR vuelve a decidir; no confía en lo que mandó el panel (una pestaña vieja o una
  // carga fallida pueden ofrecer el interruptor). Sólo se prende con UN RFC sin comercios, lo único que el panel deja prender. Cuenta
  // y escribe bajo el candado del negocio que también toma ligar un comercio: un vínculo guardado en el mismo instante no se pisa.
  if (input.autofacturaSinComercio !== true) return deps.upsertEmisorRow(data, input.emisorId)
  return deps.conCandadoDelNegocio(input.venueId, async db => {
    const { otrosRfc, comercios } = await deps.contextoDelRfc(input.venueId, input.emisorId, db)
    if (comercios > 0) throw new BadRequestError(MOTIVO_SIN_COMERCIO_CON_COMERCIOS)
    if (otrosRfc > 0) throw new BadRequestError(MOTIVO_SIN_COMERCIO_VARIOS_RFC)
    return deps.upsertEmisorRow(data, input.emisorId, db)
  })
}

/**
 * Create or update the MerchantFiscalConfig for one merchant.
 *
 * Enforces XOR: exactly one of merchantAccountId / ecommerceMerchantId must be set.
 * Cross-field business rules stay in the service (Zod is shape-only per critical-warnings).
 *
 * Tenant guards (both must pass before any write):
 *   1. merchant's venueId === input.venueId  (via VenuePaymentConfig for MerchantAccount)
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
  )
}

/**
 * Return all emisores + merchant fiscal configs for a venue, and the merchants nobody has added yet (`comerciosSinLigar`, additive).
 * Read-only — no tenant guard beyond the venueId filter in each query.
 */
export async function getFiscalConfig(
  input: { venueId: string },
  deps: FiscalConfigDeps = defaultDeps,
): Promise<{ emisores: any[]; merchantConfigs: any[]; comerciosSinLigar: ComerciosSinLigar }> {
  const [emisores, merchantConfigs, comercios] = await Promise.all([
    deps.listEmisores(input.venueId),
    deps.listMerchantConfigs(input.venueId),
    deps.listComerciosSinLigar(input.venueId),
  ])
  const negocio =
    emisores.length === 1 ? interruptoresDelNegocio({ autofacturaSinComercio: emisores[0].autofacturaSinComercio, merchantConfigs }) : null
  const motivo = !negocio
    ? emisores.length === 0
      ? ('SIN_RFC' as const)
      : ('VARIOS_RFC' as const)
    : !negocio.facturacionEnabled
      ? ('FACTURACION_APAGADA' as const)
      : motivosQueCierranElQr(emisores[0], null).length
        ? ('SIN_CSD' as const)
        : null
  return {
    emisores,
    merchantConfigs,
    comerciosSinLigar: { comercios, autofactura: negocio !== null && motivo === null && negocio.autofacturaEnabled, motivo },
  }
}

// ─── Real default deps (tenant-filtered Prisma) ───────────────────────────────

/** hz:b0c28cec:D3 (Codex r2 #1): candado del negocio para la autofactura sin comercio (se suelta solo al terminar la transacción). */
const candadoAutofacturaSinComercio = (tx: Prisma.TransactionClient, venueId: string) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`autofactura-sin-comercio:${venueId}`}, 0))::text`

const defaultDeps: FiscalConfigDeps = {
  upsertEmisorRow: (data, emisorId, db = prisma) =>
    emisorId ? db.fiscalEmisor.update({ where: { id: emisorId }, data: data as any }) : db.fiscalEmisor.create({ data: data as any }),

  conCandadoDelNegocio: (venueId, fn) =>
    prisma.$transaction(async tx => {
      await candadoAutofacturaSinComercio(tx, venueId)
      return fn(tx)
    }),

  findEmisor: id =>
    prisma.fiscalEmisor.findUnique({
      where: { id },
      select: { id: true, venueId: true },
    }),

  /**
   * Confirm a merchant belongs to the caller's venue (existence check, scoped).
   *
   * MerchantAccount path:
   *   MerchantAccount has NO direct venueId. It links to a venue via VenuePaymentConfig
   *   in one of three slots (primaryAccountId / secondaryAccountId / tertiaryAccountId).
   *   Query scopes to BOTH the caller's venueId AND the OR across those three FK columns —
   *   so a merchant shared across venues never returns a foreign venue's id.
   *   Returns the caller's venueId when confirmed, null otherwise.
   *
   * EcommerceMerchant path:
   *   Has a direct venueId column. We scope the findUnique by (id, venueId) and confirm
   *   the record's venueId matches the caller's before returning.
   */
  findMerchantVenue: async (venueId: string, merchantAccountId?: string, ecommerceMerchantId?: string) => {
    if (merchantAccountId) {
      const config = await prisma.venuePaymentConfig.findFirst({
        where: {
          venueId,
          OR: [
            { primaryAccountId: merchantAccountId },
            { secondaryAccountId: merchantAccountId },
            { tertiaryAccountId: merchantAccountId },
          ],
        },
        select: { venueId: true },
      })
      return config ? venueId : null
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

  upsertMerchantConfigRow: (data, venueId) => {
    const merchantAccountId = data.merchantAccountId as string | null
    const ecommerceMerchantId = data.ecommerceMerchantId as string | null
    const where = merchantAccountId ? { merchantAccountId } : ({ ecommerceMerchantId: ecommerceMerchantId! } as any)
    return prisma.$transaction(async tx => {
      // Codex r2 #1: el mismo candado que prender el interruptor; sin él, un guardado del RFC que contó «sin comercios» antes de este
      // vínculo podía escribir su `true` después del apagado de abajo.
      await candadoAutofacturaSinComercio(tx, venueId)
      // hz:0e700fcf:D1: la cuenta puede ser de varias sucursales y sólo cabe una fila; el candado del comercio forma a dos a la vez.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`comercio-fiscal:${merchantAccountId ?? ecommerceMerchantId}`}, 0))::text`
      const previa = await tx.merchantFiscalConfig.findUnique({ where, include: { fiscalEmisor: { select: { venueId: true } } } })
      if (previa && previa.fiscalEmisor.venueId !== venueId) throw new ConflictError(COMERCIO_CONFIGURADO_EN_OTRA_SUCURSAL)
      if (data.autofacturaEnabled === undefined) {
        if (previa) {
          const { fiscalEmisor: _, ...fila } = previa
          if (Object.entries(data).some(([campo, v]) => v !== undefined && fila[campo as keyof typeof fila] !== v))
            throw new ConflictError(COMERCIO_YA_AGREGADO)
          return fila // el mismo alta otra vez (respuesta perdida, doble toque)
        }
        // Nace como la tenían sus ventas AHORA: apagada, quitaba también el QR de lo cobrado sin terminal.
        const rfcs = await tx.fiscalEmisor.findMany({
          where: { venueId },
          select: {
            autofacturaSinComercio: true,
            merchantConfigs: { select: { facturacionEnabled: true, autofacturaEnabled: true }, take: 50 },
          },
          take: 2,
        })
        data = { ...data, autofacturaEnabled: rfcs.length === 1 && interruptoresDelNegocio(rfcs[0]).autofacturaEnabled }
      }
      const fila = await tx.merchantFiscalConfig.upsert({
        where,
        create: data as any,
        update: data as any,
      })
      await tx.fiscalEmisor.updateMany({
        where: { id: data.fiscalEmisorId as string, autofacturaSinComercio: true },
        data: { autofacturaSinComercio: false },
      })
      return fila
    })
  },

  contextoDelRfc: async (venueId, emisorId, db = prisma) => {
    const otrosRfc = await db.fiscalEmisor.count({ where: { venueId, ...(emisorId ? { id: { not: emisorId } } : {}) } })
    const comercios = emisorId ? await db.merchantFiscalConfig.count({ where: { fiscalEmisorId: emisorId } }) : 0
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
      where: { fiscalEmisor: { venueId } },
      include: {
        merchantAccount: { select: { id: true, alias: true, displayName: true } },
        ecommerceMerchant: { select: { id: true, channelName: true } },
      },
    }),

  // Con qué puede cobrar HOY la sucursal, la misma fuente que alimenta a sus terminales (las asignadas a cada una, las del negocio o las de su
  // organización), y sus canales en línea.
  listComerciosSinLigar: async venueId => {
    const [cuentas, propias, canales] = await Promise.all([
      getVisibleMerchants(venueId),
      prisma.venuePaymentConfig.findUnique({
        where: { venueId },
        select: { primaryAccountId: true, secondaryAccountId: true, tertiaryAccountId: true },
      }),
      prisma.ecommerceMerchant.findMany({
        where: { venueId, active: true, fiscalConfig: null },
        select: { id: true, channelName: true },
        orderBy: { createdAt: 'asc' },
        take: 50,
      }),
    ])
    const filas = cuentas.length
      ? await prisma.merchantFiscalConfig.findMany({
          where: { merchantAccountId: { in: cuentas.map(c => c.id) } },
          select: { merchantAccountId: true, fiscalEmisor: { select: { venueId: true } } },
        })
      : []
    const dueno = new Map(filas.map(f => [f.merchantAccountId, f.fiscalEmisor.venueId]))
    const delNegocio = Object.values(propias ?? {})
    return [
      ...cuentas
        .filter(c => dueno.get(c.id) !== venueId)
        .map(c => ({
          kind: 'merchantAccount' as const,
          id: c.id,
          nombre: c.displayName,
          seAgrega: delNegocio.includes(c.id) && !dueno.has(c.id),
        })),
      ...canales.map(e => ({ kind: 'ecommerceMerchant' as const, id: e.id, nombre: e.channelName, seAgrega: true })),
    ]
  },
}
