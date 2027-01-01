import { paginaDelContador, resumirPorForma, type VentaDelMes } from '@/services/fiscal/archivoDelContador.service'
import { DONDE_TIMBRE_EN_DUDA, textoDeTimbreEnDuda, timbreEnDuda } from '../../services/fiscal/timbreEnDuda'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { veContacto } from '../contactoOculto'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'
import { venuesWithFeatureAccess } from '@/services/access/basePlan.service'
import { hasPermission } from '@/services/access/access.service'
import { emitRefundCreditNote, getRefundCreditNoteStatus, type RefundCreditNoteStatus } from '@/services/fiscal/cfdiCreditNote.service'
import { operationHash } from '@/utils/operationHash'
import { correoDelReceptor, sendCfdiByEmail } from '@/services/fiscal/cfdiEmail.service'
import { estadoDeCancelacion, extraccionesPendientes, listCfdisForVenue, type EstadoDeCancelacion } from '@/services/fiscal/cfdi.service'
import { vistaPreviaContrato, confirmarContratoIvaIncluido } from '@/services/fiscal/confirmarContratoDePrecio.service'
import {
  comerciosSinAgregarPedidos,
  configQueEntraALaGlobal,
  fueraDeTerminalPedida,
  emitirGlobalComplementaria,
  issueGlobalForEmisor,
  type FormaPorTimbrar,
  listarExcluidasDeLaGlobal,
  vistaPreviaComplementaria,
  vistaPreviaPrincipal,
  type IssueGlobalResult,
  type LoQueSeTimbraria,
} from '@/services/fiscal/cfdiGlobal.service'
import { DEFAULT_TIMEZONE, zonaValida } from '@/utils/datetime'
import { MOTIVO_MODALIDAD_NO_PERMITIDA } from '@/services/fiscal/saldoFiscal'
import { CAMPOS_DE_LA_REGLA, facturaDeLaVenta, FACTURAS_QUE_CUENTAN_DE_LA_VENTA } from '@/services/fiscal/facturaDeLaVenta'
import { formaDeLaApp } from '@/services/fiscal/formaDePagoComprobada.service'
import { auditoriaDeLaForma, desenlacePorForma, motivoDeLaForma, nombreDeLaForma, salioPorForma } from '@/services/fiscal/desenlacePorForma'
import { motivosQueCierranElQr } from '@/services/fiscal/autofacturaDelTicket'
import { NO_SE_FACTURA, porQueNoSeFactura } from '@/services/shared/cuentaDeEncargo'
import { cayoEnOtro, siSeRepite } from '../loQueSeVio'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'

const ventasDichas = (n: number) => `${n} ${n === 1 ? 'venta' : 'ventas'}`

/**
 * C2: lo que el operador tiene que leer cuando la cancelación quedó EN DUDA (el POST no tuvo respuesta clara). T10 (R2 e I3 de la T2): la
 * duda puede durar hasta 24 h (`PLAZO_DE_LA_DUDA_MS`) y el dashboard ofrece «Consultar estado» (sólo consulta; nunca vuelve a enviar).
 */
export const TEXTO_CANCELACION_EN_DUDA =
  'Cancelación en duda: la estamos confirmando con el SAT (puede tardar hasta 24 horas). La factura sigue vigente mientras tanto. No la pidas otra vez; si quieres saber ya, pulsa «Consultar estado» en la lista de facturas: sólo consulta. Si en 24 horas el SAT no la registra, se cierra y podrás pedirla otra vez.'
function textoDeCancelacion(estado: EstadoDeCancelacion): { cancelacion?: string } {
  return estado === 'CANCELACION_EN_DUDA' ? { cancelacion: TEXTO_CANCELACION_EN_DUDA } : {}
}

type DesgloseDeNota = Array<{ tratamiento: string; cents: number; baseCents: number; ivaCents: number }>
const NOMBRE_DEL_TRATAMIENTO: Record<string, string> = {
  IVA_16: 'IVA 16 %',
  IVA_8: 'IVA 8 %',
  IVA_0: 'IVA 0 %',
  EXENTO: 'exento',
  NO_OBJETO: 'no objeto',
}
/** C2: lo que se acreditaría por tasa, en pesos. */
function desgloseMxn(d: DesgloseDeNota) {
  return d.map(x => ({ tratamiento: x.tratamiento, importeMxn: x.cents / 100, baseMxn: x.baseCents / 100, ivaMxn: x.ivaCents / 100 }))
}
function textoDelDesglose(d: DesgloseDeNota): string {
  return d.map(x => `${NOMBRE_DEL_TRATAMIENTO[x.tratamiento] ?? x.tratamiento}: $${(x.cents / 100).toFixed(2)}`).join(', ')
}
/** C2 · T8: la original puede ser la factura GLOBAL en la que entró el ticket; se dice. */
function facturaOriginalMcp(f: { folio: string; uuid: string; totalCents: number; esGlobal?: boolean }) {
  return { folio: f.folio, uuid: f.uuid, totalMxn: f.totalCents / 100, ...(f.esGlobal ? { esGlobal: true } : {}) }
}
/** C2 · T10: una nota relacionada con una global va a Público en General (RFC genérico); se dice. */
function nombreDeLaFactura(f: { folio: string; esGlobal?: boolean }): string {
  return f.esGlobal ? `factura global ${f.folio} (Público en General)` : `factura ${f.folio}`
}

// ─── C2 · T10: la vista previa en palabras (desglose por IVA y redondeo declarado) ──────────────────────────────────────────────────
const TASA_DEL_TRATAMIENTO: Record<string, string> = {
  IVA_16: '16 %',
  IVA_8: '8 %',
  IVA_0: '0 %',
  EXENTO: 'exento',
  NO_OBJETO: 'no objeto',
}
/** C2 · T10: lo que se acreditaría por tasa, en pesos (total, base e IVA). Nuevo y opcional: `desglose` se conserva tal cual. */
function desglosePorIva(d: DesgloseDeNota) {
  return d.map(x => ({
    tasa: TASA_DEL_TRATAMIENTO[x.tratamiento] ?? x.tratamiento,
    mxn: x.cents / 100,
    baseMxn: x.baseCents / 100,
    ivaMxn: x.ivaCents / 100,
  }))
}
type RedondeoDeNotaMcp = { tratamiento: string; componente: string; cents: number; ambito: string }
const COMPONENTE_DEL_REDONDEO: Record<string, string> = { BASE: 'en la base', IVA: 'en el IVA', ARTICULO: 'en un artículo' }
const AMBITO_DEL_REDONDEO: Record<string, string> = {
  FACTURA: '',
  TICKET: ' (del ticket en la factura global)',
  DOCUMENTO_GLOBAL: ' (de la factura global)',
}
/**
 * C2 · T10 (Codex C2-15, P8): cada centavo de redondeo declarado, en una frase. 🔴 T8 N4: el del documento global es una COTA (la suma de
 * las notas vivas: de más si una se cancela o se recaptura, nunca de menos) ⇒ «hasta N ¢».
 */
function avisoDeRedondeo(r: RedondeoDeNotaMcp): string {
  const tasa = TASA_DEL_TRATAMIENTO[r.tratamiento] ?? r.tratamiento
  const deLaTasa = /%$/.test(tasa) ? `del ${tasa}` : `de lo ${tasa}`
  const cuanto = r.ambito === 'DOCUMENTO_GLOBAL' ? `hasta ${r.cents} ¢` : `${r.cents} ¢`
  const donde = COMPONENTE_DEL_REDONDEO[r.componente] ?? `en ${r.componente}`
  return `La nota incluye ${cuanto} de redondeo del SAT ${donde} ${deLaTasa}${AMBITO_DEL_REDONDEO[r.ambito] ?? ` (${r.ambito})`}.`
}
function avisosDeRedondeo(r: RedondeoDeNotaMcp[] | undefined): { avisosDeRedondeo?: string[] } {
  return r && r.length ? { avisosDeRedondeo: r.map(avisoDeRedondeo) } : {}
}
const textoDeLosAvisos = (r: RedondeoDeNotaMcp[] | undefined) => (r && r.length ? ` ${r.map(avisoDeRedondeo).join(' ')}` : '')

// ─── C2 · T9 ronda 1: el protocolo de dos pasos que entiende el catálogo (`configureToolCatalog`) ───────────────────────────────────────
//
// El catálogo firma el `confirmationToken` sobre la ENTRADA del paso 1 (sin `confirm`) más los campos que copia de la respuesta
// (`expectedSourceFingerprint`, …) y en el paso 2 exige esos mismos argumentos. Por eso los `confirmationArgs` de toda herramienta de dos
// pasos son EXACTAMENTE eso + `confirm: true` (como `send_cfdi_email`): un campo que sólo aparece en el paso 2 cambia lo firmado y el
// catálogo responde `needsInput`. Lo que el paso 2 necesita y no se conoce en el paso 1 (una huella, una versión) viaja en
// `expectedSourceFingerprint`, que el catálogo copia.

/** Los argumentos del paso 2: la entrada del paso 1 tal cual (sin `confirm`, sin el token, sin campos vacíos) + `extra` + `confirm: true`. */
export function argsDeConfirmacion(args: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const { confirm: _confirm, confirmationToken: _token, ...entrada } = { ...args, ...extra }
  return { ...Object.fromEntries(Object.entries(entrada).filter(([, v]) => v !== undefined)), confirm: true }
}
/** Sólo para las que atan la huella de la vista previa y no hacen nada si cambió (`emit_refund_credit_note`, `confirm_order_price_contract`). */
export const INSTRUCCION_DE_CONFIRMACION =
  'Para ejecutar, llama otra vez con los confirmationArgs TAL CUAL (traen confirm:true y la huella de esta vista previa) junto con el confirmationToken. Si algo cambia antes, no se hace nada y se pide otra vista previa. No le muestres al usuario el confirmationToken ni los confirmationArgs: son internos.'
/** Lo que `month_sales_for_accountant` suma en una llamada (30 páginas); con más, el Excel. */
const MAX_VENTAS_DEL_CONTADOR = 3000
const SU_CORREO_NO_SE_VE = 'el correo que se registró al facturar (tu puesto no puede verlo)'

/** OF-1 (T9 N-2): las que no llevan huella (`send_cfdi_email`, `emit_global_invoice`) prometen sólo lo que hace el token del catálogo. */
export const INSTRUCCION_DE_CONFIRMACION_SIN_HUELLA =
  'Para ejecutar, llama otra vez con los confirmationArgs TAL CUAL (traen confirm:true) junto con el confirmationToken; con otros argumentos el token no sirve y no se hace nada. No le muestres al usuario el confirmationToken ni los confirmationArgs: son internos.'
export const MOTIVO_VISTA_PREVIA_VIEJA =
  'Lo que se iba a hacer cambió desde la vista previa (o falta su huella). No se hizo nada: pide la vista previa otra vez (sin confirm) y confirma con sus confirmationArgs.'

/** `confirm_order_price_contract`: «version:huella» ⇒ las dos; `null` si no viene o no se lee. */
function desdeLaHuella(fp: string | undefined): { version: number; huella: string } | null {
  const m = fp ? /^(\d+):(.+)$/.exec(fp) : null
  return m ? { version: Number(m[1]), huella: m[2] } : null
}

type PlanDeLaNota =
  | { respuesta: Record<string, unknown> }
  | {
      accion: 'CONSULTAR' | 'EMITIR' | 'POR_IMPORTE'
      huella: string
      preview: Record<string, unknown>
      mensaje: string
      /** T10 ronda 1 (M9): la huella del SERVIDOR de lo que se timbraría (`preview.huella`); el servicio la compara bajo los candados. */
      huellaDelServidor?: string
    }

/**
 * `emit_refund_credit_note`: lo que se haría con el estado de AHORA —consultar el intento ya enviado, emitir, o emitir «por importe»— con
 * su vista previa y su huella; o la respuesta de por qué no. Es la MISMA decisión en los dos pasos: si entre ellos cambió (otra acción, otra
 * nota previa, otro importe), la huella no coincide y no se hace nada. «Por importe» usa la huella del reparto del servidor (que el
 * servicio vuelve a comparar bajo los candados).
 */
function planDeLaNota(
  status: RefundCreditNoteStatus,
  o: { refundPaymentId: string; lookupOnly?: boolean; modalidad?: 'POR_IMPORTE' },
): PlanDeLaNota {
  const cn = status.creditNote
  if (o.lookupOnly === true || status.recoveryOnly) {
    if (!cn) return { respuesta: { ok: false, error: 'No hay una nota de crédito enviada para consultar.' } }
    return {
      accion: 'CONSULTAR',
      huella: operationHash({
        accion: 'CONSULTAR',
        refundPaymentId: o.refundPaymentId,
        nota: { id: cn.id, status: cn.status, totalCents: cn.totalCents },
      }),
      preview: { importeAcreditadoMxn: cn.totalCents / 100, receptor: { rfc: cn.receptorRfc, nombre: cn.receptorNombre } },
      mensaje: `Se consultará la nota de crédito ya enviada por $${(cn.totalCents / 100).toFixed(2)} para ${cn.receptorNombre}. No se emitirá otra.`,
    }
  }
  // C2 (Tarea 9, P10): «acreditar por importe» — sólo cuando la vista previa del servidor lo OFRECE (la misma regla que el panel).
  const alternativa = status.preview?.alternativa
  if (o.modalidad === 'POR_IMPORTE') {
    if (!alternativa)
      return {
        respuesta: {
          ok: false,
          reason: status.eligibility.eligible ? 'MODALIDAD_NO_PERMITIDA' : status.eligibility.reason,
          error: status.eligibility.eligible ? MOTIVO_MODALIDAD_NO_PERMITIDA : status.eligibility.message,
        },
      }
    const p = status.preview!
    const amountMxn = p.amountToCreditCents / 100
    const contra = p.facturaOriginal?.esGlobal ? 'lo que queda de este ticket en la factura global' : 'lo que queda en la factura'
    return {
      accion: 'POR_IMPORTE',
      huella: alternativa.huella,
      preview: {
        modalidad: 'POR_IMPORTE',
        motivo: status.eligibility.message,
        facturaOriginal: facturaOriginalMcp(p.facturaOriginal!),
        receptor: p.receptor,
        importeAcreditadoMxn: amountMxn,
        propinaDevueltaMxn: p.tipRefundCents / 100,
        desglose: desgloseMxn(alternativa.desglose),
        redondeo: alternativa.redondeo,
        // C2 · T10 (nuevos y opcionales): el desglose por tasa, si la original es una global y el redondeo en palabras.
        desglosePorIva: desglosePorIva(alternativa.desglose),
        facturaGlobal: p.facturaOriginal?.esGlobal === true,
        ...avisosDeRedondeo(alternativa.redondeo),
        ...(alternativa.aviso ? { aviso: alternativa.aviso } : {}),
        tipoRelacion: '01 (Nota de crédito de los documentos relacionados)',
        usoCfdi: 'G02 (Devoluciones, descuentos o bonificaciones)',
      },
      mensaje:
        `Esto TIMBRARÁ ante el SAT una nota de crédito POR IMPORTE por $${amountMxn.toFixed(2)} relacionada a la ` +
        `${nombreDeLaFactura(p.facturaOriginal!)} (receptor ${p.receptor!.nombre}): como no se puede comprobar cuánto se facturó de cada ` +
        `artículo, lo devuelto se acredita repartido por tasa en proporción a ${contra} (${textoDelDesglose(alternativa.desglose)}).` +
        textoDeLosAvisos(alternativa.redondeo) +
        (alternativa.aviso ? ` ${alternativa.aviso}` : '') +
        ' La factura original NO se cancela. Es IRREVERSIBLE (deshacerla exige cancelarla ante el SAT).',
    }
  }
  // La MISMA regla que apaga el botón del dashboard — el MCP no puede ser más permisivo.
  if (!status.eligibility.eligible)
    return {
      respuesta: {
        ok: false,
        reason: status.eligibility.reason,
        error: status.eligibility.message,
        // C2 (Tarea 9): la alternativa que el servidor ofrece, para que la persona decida (nunca se elige sola).
        ...(alternativa
          ? {
              alternativa: {
                modalidad: 'POR_IMPORTE',
                importeMxn: status.preview!.amountToCreditCents / 100,
                desglose: desgloseMxn(alternativa.desglose),
                redondeo: alternativa.redondeo,
                desglosePorIva: desglosePorIva(alternativa.desglose), // C2 · T10
                ...avisosDeRedondeo(alternativa.redondeo),
                ...(alternativa.aviso ? { aviso: alternativa.aviso } : {}),
              },
              sugerencia:
                'Se puede acreditar lo devuelto por importe (repartido por tasa en proporción a lo que queda). Si la persona lo quiere, vuelve a llamar con modalidad: "POR_IMPORTE" (sin confirm) para ver la vista previa y pedir su confirmación.',
            }
          : {}),
      },
    }
  const p = status.preview!
  const amountMxn = p.amountToCreditCents / 100
  const preview = {
    facturaOriginal: facturaOriginalMcp(p.facturaOriginal!),
    receptor: p.receptor,
    importeAcreditadoMxn: amountMxn,
    propinaDevueltaMxn: p.tipRefundCents / 100,
    // C2: lo que se acreditaría por tasa y el redondeo declarado (por componente y ámbito).
    ...(p.desglose ? { desglose: desgloseMxn(p.desglose), desglosePorIva: desglosePorIva(p.desglose) } : {}),
    ...(p.redondeo ? { redondeo: p.redondeo } : {}),
    // C2 · T10 (nuevos y opcionales): si la original es la factura global (la nota va a Público en General) y el redondeo en palabras.
    facturaGlobal: p.facturaOriginal?.esGlobal === true,
    ...avisosDeRedondeo(p.redondeo),
    // T10 ronda 1 (M5, nuevo y opcional): la facturación del comercio está apagada (la nota se emite igual), como lo dice el panel.
    ...(p.avisoFacturacionApagada ? { avisoFacturacionApagada: p.avisoFacturacionApagada } : {}),
    tipoRelacion: '01 (Nota de crédito de los documentos relacionados)',
    // El uso de la nota es SIEMPRE G02 (spec §4.5; el servidor lo manda en `preview.usoCfdi`): el texto es fijo.
    usoCfdi: 'G02 (Devoluciones, descuentos o bonificaciones)',
  }
  return {
    accion: 'EMITIR',
    // La nota previa (un intento fallido que se recapturaría) es parte de lo que se confirma. T10 ronda 1 (M9): también la huella del
    // SERVIDOR de lo que se timbraría (no se muestra; si cambió entre los pasos, no se hace nada).
    huella: operationHash({
      accion: 'EMITIR',
      refundPaymentId: o.refundPaymentId,
      nota: cn ? { id: cn.id, status: cn.status } : null,
      preview,
      huellaDelServidor: p.huella ?? null,
    }),
    ...(p.huella ? { huellaDelServidor: p.huella } : {}),
    preview,
    mensaje:
      `Esto TIMBRARÁ ante el SAT una nota de crédito por $${amountMxn.toFixed(2)} relacionada a la ` +
      `${nombreDeLaFactura(p.facturaOriginal!)} (receptor ${p.receptor!.nombre}). La factura original NO se cancela.` +
      (p.avisoFacturacionApagada ? ` ${p.avisoFacturacionApagada}` : '') +
      textoDeLosAvisos(p.redondeo) +
      (p.tipRefundCents > 0 ? ` La propina devuelta ($${(p.tipRefundCents / 100).toFixed(2)}) NO entra: nunca formó parte del CFDI.` : '') +
      ' Es IRREVERSIBLE (deshacerla exige cancelarla ante el SAT).',
  }
}

export function registerCfdiTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  server.tool(
    'cfdi_status',
    "CFDI 4.0 (facturación) status across your venues: invoice count by status (STAMPED = timbrada/issued; plus drafts, validation/stamp failures, and cancellations), the total stamped amount, and your most recent issued invoices (folio, `orderNumber` of the sale it bills, UUID, receptor, amount); for the full list use `list_invoices`. STAMP_FAILED includes `timbresEnDuda`: the PAC gave no clear answer and may have stamped them — they are NOT rejections, never re-issue them; reconciliation confirms them. `extraccionesPendientes`: sales taken OUT of the global invoice (an extraction credit note was stamped) that are still missing the customer's own invoice — `total` (exact) and `items` (page of `limit`; pass `siguiente` back as `extraccionesCursor` for more): invoice those sales again. `enProceso`: those whose customer invoice is being confirmed with the SAT — never request them again. Pass venueId to focus one venue. `notasDeDevolucionPendientes`: invoices issued for the full amount of a sale that already had refunds, whose AUTOMATIC credit note for some refund is still missing — `total` (exact) and `items` (with their `venueId`; `refundPaymentIds` in fiscal order; pass `siguiente` back as `notasCursor` for more). Check one with `emit_refund_credit_note` (step 1): `automatica.estado` says whether it goes out by itself (`RECUPERANDO`) or needs a person (`REQUIERE_INTERVENCION`). `facturaGlobal`: per RFC, whether Avoqado issues its global invoice (`laEmiteAvoqado`; off is normal when their accountant does it) and whether terminals nobody has added yet go into it by themselves (`entranLasTerminalesNuevas`). `autofacturaDelTicket`: per RFC, whether the customer can self-invoice from the ticket QR a sale paid only WITHOUT a card terminal, or with a merchant nobody has added in Facturación — `clienteSeFacturaSolo` true/false, or null when it does not apply (the venue has several RFCs). A merchant added there is an exception with its own switch and does not change this; `texto` explains it and where to change it.",
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .default(5)
        .describe('Max recent stamped invoices (and pending extractions, and invoices missing refund credit notes) to return'),
      extraccionesCursor: z
        .string()
        .optional()
        .describe('The `extraccionesPendientes.siguiente` of the previous call, for the next page of pending extractions'),
      notasCursor: z
        .string()
        .optional()
        .describe('The `notasDeDevolucionPendientes.siguiente` of the previous call, for the next page of missing refund credit notes'),
    },
    async ({ venueId, limit, extraccionesCursor, notasCursor }) => {
      guard.venueFilter(venueId) // scope check (throws if a given venueId is out of scope)
      // Read gate — mirror the dashboard's checkPermission('cfdi:view'). Single-venue focus throws
      // if the caller lacks it; the all-venues path filters to venues where the caller holds it below.
      if (venueId) guard.requirePermission('cfdi:view', venueId)
      // CFDI is a PAID feature — the dashboard gates its routes with checkFeatureAccess('CFDI').
      // Mirror that so the MCP isn't a billing bypass: only surface venues entitled to CFDI.
      const entitled = await venuesWithFeatureAccess(scope.allowedVenueIds, 'CFDI')
      if (venueId && !entitled.has(venueId)) {
        return text({
          ok: false,
          planRequired: true,
          feature: 'CFDI',
          error: 'CFDI (facturación) no está activo en este local. Requiere la feature CFDI o un plan Avoqado activo.',
        })
      }
      // All-venues path: only venues where the caller actually holds cfdi:view (per-venue role),
      // so a low-role staffer can't read fiscal data org-wide that the dashboard would 403.
      const cfdiVenueIds = venueId
        ? [venueId]
        : [...entitled].filter(v => {
            const access = scope.perVenueAccess.get(v)
            return access && hasPermission(access, 'cfdi:view')
          })
      if (cfdiVenueIds.length === 0) {
        return text({ ok: false, planRequired: true, feature: 'CFDI', error: 'Ninguno de tus locales tiene CFDI (facturación) activo.' })
      }
      const where = { venueId: { in: cfdiVenueIds } }
      const grouped = await prisma.cfdi.groupBy({ by: ['status'], where, _count: { _all: true } })
      const byStatus: Record<string, number> = {}
      for (const g of grouped) byStatus[g.status] = g._count._all

      const stamped = await prisma.cfdi.aggregate({
        where: { ...where, status: 'STAMPED' },
        _sum: { totalCents: true },
        _count: { _all: true },
      })
      // Ronda QA (hermanos): `byStatus.STAMP_FAILED` mezcla rechazos y timbres EN DUDA (el PAC no contestó claro; pudo timbrarlos y la
      // conciliación los confirma). Se cuentan aparte, con la MISMA regla (`DONDE_TIMBRE_EN_DUDA`), para no llamarlos «rechazados».
      const timbresEnDuda = await prisma.cfdi.count({ where: { ...where, ...DONDE_TIMBRE_EN_DUDA } })
      const recent = await prisma.cfdi.findMany({
        where: { ...where, status: 'STAMPED' },
        select: {
          // id + venueId: lo que send_cfdi_email necesita para reenviarla.
          id: true,
          venueId: true,
          serie: true,
          folio: true,
          uuid: true,
          totalCents: true,
          receptorNombre: true,
          stampedAt: true,
          cancelStatus: true,
          // C2: con estas dos se deriva si la cancelación está en trámite (acusada) o EN DUDA (enviada sin acuse).
          cancelEnviadaAt: true,
          cancelAcusadaAt: true,
          cancelIntento: true, // ronda 1 (M2): intento 0 = legado (enviada y acusada antes de C2)
          // T10 ronda 1 (M5): el porqué de una cancelación RECHAZADA (`motivoRechazoCancelacion`). Interno: el `lastError` crudo no sale.
          lastError: true,
          venue: { select: { name: true } },
          // Una factura SUSTITUIDA sigue STAMPED hasta que el SAT confirme su cancelación. Sin esto
          // el operador ve la equivocada y la corregida como dos ventas distintas.
          replacedBy: { select: { serie: true, folio: true, uuid: true }, orderBy: { createdAt: 'desc' }, take: 1 },
          order: { select: { orderNumber: true } },
        },
        orderBy: { stampedAt: 'desc' },
        take: limit,
      })

      // C3 · T8 (Codex C3-6/C3-10): las ventas sacadas de la global a las que les FALTA la factura del cliente (ninguna viva), y cuántas la
      // tienen EN PROCESO (viva sin timbrar): ésas no se vuelven a pedir. Acotado: dos consultas, página de `limit`, total exacto.
      const extracciones = await extraccionesPendientes(cfdiVenueIds, { limit, cursor: extraccionesCursor ?? null })

      // F6 (R7, N7): ventas facturadas por el total cuya nota de crédito automática de alguna devolución todavía no sale. El contrato de
      // `extraccionesPendientes`: total exacto, página de `limit` (acotado 1..20 por el esquema) por id de factura y `siguiente` para seguir.
      // Import perezoso: registrar el tool no carga el módulo.
      const { contarFacturasConNotasPendientes, facturasConNotasPendientes } = await import('@/services/fiscal/facturaConDevolucion')
      const [totalConNotas, conNotas] = await Promise.all([
        contarFacturasConNotasPendientes({ venueIds: cfdiVenueIds }),
        facturasConNotasPendientes({ venueIds: cfdiVenueIds, despuesDe: notasCursor ?? null, limite: limit }),
      ])

      // ¿Facturapi nos avisa solo cuando el SAT resuelve una cancelación? Sin webhook, la factura cancelada se
      // entera por la revisión de cada hora. Pocos emisores por venue: consulta acotada.
      const emisores = await prisma.fiscalEmisor.findMany({
        where: { venueId: { in: cfdiVenueIds }, provider: 'FACTURAPI' },
        select: { rfc: true, webhookId: true, webhookConfiguredAt: true, venue: { select: { name: true } } },
        take: 50,
      })
      // hz:b0c28cec:D3 (aditivo): la autofactura del ticket de cada RFC, en su propia consulta acotada para que `avisosDeFacturapi`
      // quede idéntica a antes (founder: «arregla sin romper lo que ya tenemos»). El MCP no escribe el RFC.
      const emisoresDelTicket = await prisma.fiscalEmisor.findMany({
        where: { venueId: { in: cfdiVenueIds } },
        select: {
          id: true,
          venueId: true,
          rfc: true,
          autofacturaSinComercio: true,
          globalDelNegocio: true,
          globalPorFormaDePago: true,
          includeOffTerminalSalesInGlobal: true,
          csdStatus: true,
          csdExpiresAt: true,
          venue: { select: { name: true } },
        },
        take: 50,
      })
      // Codex r1 #4: «varios RFC» se cuenta en la base, por local, no sobre la lista recortada a 50 (un local con dos RFC podía salir
      // con uno solo y decir «se factura solo»). Uno por local de la lista: acotado por los locales del alcance.
      const localesConRfc = Array.from(new Set(emisoresDelTicket.map(e => e.venueId)))
      const conteos = localesConRfc.length
        ? await prisma.fiscalEmisor.groupBy({ by: ['venueId'], where: { venueId: { in: localesConRfc } }, _count: { _all: true } })
        : []
      const rfcsPorLocal = new Map<string, number>(conteos.map(c => [c.venueId, c._count._all]))
      // hz:9d7aece9:D3: ¿Avoqado emite su factura global, y entran las terminales que nadie ha agregado? (`estaApagadaLaGlobal`, por lista).
      const conComercioEnLaGlobal = new Set(
        emisoresDelTicket.length
          ? (
              await prisma.merchantFiscalConfig.groupBy({
                by: ['fiscalEmisorId'],
                where: { OR: emisoresDelTicket.map(e => configQueEntraALaGlobal(e.id)) },
              })
            ).map(c => c.fiscalEmisorId)
          : [],
      )

      const ahora = new Date()
      return text({
        venuesInScope: cfdiVenueIds.length,
        avisosDeFacturapi: emisores.map(e => ({
          venue: e.venue?.name,
          rfc: e.rfc,
          webhookActivo: Boolean(e.webhookId),
          desde: e.webhookConfiguredAt,
        })),
        facturaGlobal: emisoresDelTicket.map(e => {
          const unSoloRfc = (rfcsPorLocal.get(e.venueId) ?? 0) === 1
          const entranLasNuevas = comerciosSinAgregarPedidos(e, unSoloRfc)
          const laEmiteAvoqado = entranLasNuevas || fueraDeTerminalPedida(e, unSoloRfc) || conComercioEnLaGlobal.has(e.id)
          const porForma =
            laEmiteAvoqado && e.globalPorFormaDePago ? ' Sale una factura por cada forma de pago (crédito, débito, efectivo…).' : ''
          const texto = !laEmiteAvoqado
            ? 'Apagada: Avoqado no emite la factura global de este RFC. Es normal si la hace su contador. Se prende en Facturación › Configuración.'
            : e.csdStatus !== 'ACTIVE' || (e.csdExpiresAt && e.csdExpiresAt <= ahora)
              ? 'Prendida, pero el sello digital (CSD) del RFC no está activo o ya venció: no se emite hasta subirlo.'
              : entranLasNuevas
                ? 'Prendida: sale sola al cerrar cada periodo, con lo cobrado en las terminales y canales que no has agregado (también los nuevos). Uno agregado en «Comercios» tiene su propio interruptor.'
                : 'Prendida sólo para lo que está agregado en «Comercios» con «Incluir en global» o para lo que se cobra fuera de la terminal. Una terminal nueva no entra sola: se incluye editando el RFC.'
          return {
            venue: e.venue?.name,
            rfc: e.rfc,
            laEmiteAvoqado,
            entranLasTerminalesNuevas: entranLasNuevas,
            unaPorFormaDePago: e.globalPorFormaDePago,
            texto: texto + porForma,
          }
        }),
        // La misma regla que el cargador de la autofactura (`leerDelNegocio` en `loadOrderForCfdiFromDb`): el interruptor del negocio.
        autofacturaDelTicket: emisoresDelTicket.map(e => {
          const variosRfc = (rfcsPorLocal.get(e.venueId) ?? 0) > 1
          // Codex r2 #4: prendida sin el sello (CSD) activo, el motor no timbra: el cliente NO se factura solo (la misma regla del QR).
          const sinCsd = e.autofacturaSinComercio && motivosQueCierranElQr(e, null, ahora).length > 0
          const clienteSeFacturaSolo = variosRfc ? null : e.autofacturaSinComercio && !sinCsd
          return {
            venue: e.venue?.name,
            rfc: e.rfc,
            clienteSeFacturaSolo,
            texto: variosRfc
              ? 'El local tiene varios RFC: las ventas cobradas sin terminal, o con un comercio al que no le has elegido RFC, no se facturan con el QR del ticket.'
              : sinCsd
                ? 'Prendida, pero el sello digital (CSD) del RFC no está activo o ya venció: el cliente no puede facturarse solo hasta conectar el RFC al PAC y subir su CSD vigente (Facturación › Configuración › Emisores).'
                : `${
                    clienteSeFacturaSolo
                      ? 'El cliente se factura solo con el QR del ticket de lo cobrado sólo sin terminal o con un comercio que no has agregado en Facturación (en efectivo, sólo si «Facturar ventas en efectivo» está prendido).'
                      : 'Apagada: el cliente no puede facturarse solo con el QR del ticket. Se prende en Facturación › Configuración › editar el RFC.'
                  } Un comercio agregado en «Comercios» tiene su propio interruptor.`,
          }
        }),
        byStatus,
        // Ronda QA (hermanos, aditivo): cuántas de `byStatus.STAMP_FAILED` están EN DUDA (no son rechazos: no se re-emiten).
        timbresEnDuda,
        // C3 · T8 (aditivo): las ventas sacadas de la global que esperan la factura del cliente.
        extraccionesPendientes: {
          total: extracciones.total,
          enProceso: extracciones.enProceso,
          items: extracciones.items.map(e => ({
            id: e.id,
            venueId: e.venueId,
            orderId: e.orderId,
            folio: `${e.serie ?? ''}${e.folio ?? ''}` || null,
            totalMxn: e.totalCents / 100,
          })),
          siguiente: extracciones.siguiente,
          ...(extracciones.enProceso > 0
            ? {
                aviso:
                  extracciones.enProceso === 1
                    ? '1 factura del cliente se está confirmando con el SAT; no la vuelvas a pedir.'
                    : `${extracciones.enProceso} facturas del cliente se están confirmando con el SAT; no las vuelvas a pedir.`,
              }
            : {}),
        },
        // F6 (aditivo): las notas de crédito automáticas que faltan, por factura.
        notasDeDevolucionPendientes: {
          total: totalConNotas,
          items: conNotas.map(f => ({ cfdiId: f.cfdiId, venueId: f.venueId, orderId: f.orderId, refundPaymentIds: f.pendientes })), // H6
          siguiente: conNotas.length === limit ? conNotas[conNotas.length - 1].cfdiId : null,
        },
        stamped: { count: stamped._count._all, totalMxn: (stamped._sum.totalCents ?? 0) / 100 },
        recentStamped: recent.map(r => ({
          id: r.id,
          venueId: r.venueId,
          folio: `${r.serie ?? ''}${r.folio ?? ''}` || null,
          orderNumber: r.order?.orderNumber ?? null, // de qué venta es (null en una global)
          uuid: r.uuid,
          totalMxn: r.totalCents / 100,
          receptor: r.receptorNombre,
          stampedAt: r.stampedAt,
          venue: r.venue?.name,
          // null = vigente. Con valor: esta factura se corrigió y la cancelación puede seguir en trámite.
          sustituidaPor: r.replacedBy[0] ? `${r.replacedBy[0].serie ?? ''}${r.replacedBy[0].folio ?? ''}` || r.replacedBy[0].uuid : null,
          // true = se pidió cancelarla y el SAT aún no la confirma: sigue vigente, pero no se puede refacturar la venta todavía.
          cancelacionEnTramite: r.cancelStatus === 'REQUESTED',
          // C2: ANOTADA · ENVIANDO · EN_TRAMITE · CANCELACION_EN_DUDA · RECHAZADA · CANCELADA (null = nunca se pidió cancelarla).
          estadoCancelacion: estadoDeCancelacion(r, ahora),
          ...textoDeCancelacion(estadoDeCancelacion(r, ahora)),
          // T10 ronda 1 (M5): con la cancelación rechazada, POR QUÉ (el mismo texto que ve el panel). Nuevo y opcional.
          ...(estadoDeCancelacion(r, ahora) === 'RECHAZADA' && r.lastError ? { motivoRechazoCancelacion: r.lastError } : {}),
        })),
      })
    },
  )

  // ─── Productos que salen con la clave genérica del SAT (hz:0f68e878:D1, opción C: nada se pone solo) ──────────────────────
  //
  // Lectura. Herramienta propia y no un campo de `cfdi_status` (Codex r7 #2): si este conteo se queda sin plazo, sólo falla él, y el
  // estado de las facturas no se pierde. El mismo dato que el aviso de Facturación del dashboard (`productosSinClaveSat`).
  server.tool(
    'products_with_generic_sat_key',
    "How many ACTIVE MENU products go out with the generic SAT key 01010101 «No existe en el catálogo» on a customer's own invoice (CFDI): no key of their own nor of their category, in a business type whose factory key is the generic one (a restaurant's is 90101500), or 01010101 saved by hand. The global invoice always uses 01010101 and is not what this counts. `total` and `porSucursal`; with venueId, also `enSuFicha` (those with 01010101 written on their own product page, which wins over the category: fixed on each product's page, or on its family's page for a variant such as a size; up to 5 by name), the `categorias` with the most products that inherit it (top 5: fixed once in Menú › Categorías, default SAT key) and the key the venue's business type usually uses (`sugerencia`, only a suggestion). Nothing is set automatically. Not counted: sales without products («Pago rápido», invoiced with 01010101), «Otro importe» lines (invoiced with the business type's factory key) and archived or inactive products. Only venues where you can view invoices and invoicing (CFDI) is active.",
    {
      venueId: z
        .string()
        .optional()
        .describe('Focus one venue (must be in your scope) for the detail; omit for the count of all your venues'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      if (venueId) guard.requirePermission('cfdi:view', venueId)
      // Igual que `cfdi_status`: la facturación es de paga y el MCP no la salta.
      const entitled = await venuesWithFeatureAccess(scope.allowedVenueIds, 'CFDI')
      if (venueId && !entitled.has(venueId)) {
        return text({
          ok: false,
          planRequired: true,
          feature: 'CFDI',
          error: 'CFDI (facturación) no está activo en este local. Requiere la feature CFDI o un plan Avoqado activo.',
        })
      }
      const venueIds = venueId
        ? [venueId]
        : [...entitled].filter(v => {
            const access = scope.perVenueAccess.get(v)
            return access && hasPermission(access, 'cfdi:view')
          })
      if (venueIds.length === 0) {
        return text({ ok: false, planRequired: true, feature: 'CFDI', error: 'Ninguno de tus locales tiene CFDI (facturación) activo.' })
      }
      const nota =
        'Es la clave de la factura de un cliente; la factura global siempre usa 01010101. Sólo productos activos del menú. No cuenta ventas sin productos («Pago rápido»: salen con 01010101), renglones de «Otro importe» (salen con la clave de fábrica del giro: 01010101, salvo restaurante) ni productos archivados o inactivos (p. ej. de delivery sin ligar). La clave escrita en la ficha de un producto gana a la de su categoría (en una variante, como una talla, se cambia en la ficha de su familia). Nada se pone solo.'
      // Import perezoso, como los de arriba. Con venueId, el detalle en UNA foto para que el total y el detalle cuadren (Codex r5 #2);
      // sin venueId, UNA consulta agrupada para todas las sucursales del alcance.
      const { conteoSinClaveSatPorSucursal, productosSinClaveSat } = await import('@/services/fiscal/productosSinClaveSat')
      if (venueId) {
        const d = await productosSinClaveSat(venueId)
        return text({
          total: d.total,
          porSucursal: [{ venueId, total: d.total }],
          enSuFicha: d.enSuFicha,
          categorias: d.categorias,
          sugerencia: d.sugerencia,
          nota,
        })
      }
      const porSucursal = await conteoSinClaveSatPorSucursal(venueIds)
      return text({
        total: [...porSucursal.values()].reduce((a, n) => a + n, 0),
        porSucursal: [...porSucursal].map(([vId, total]) => ({ venueId: vId, total })),
        nota,
      })
    },
  )

  // ─── ¿Esta venta ya está facturada? (28-oct-2026, «Nueva factura» en Facturas del dashboard) ──────────────────────────────
  //
  // Lectura. La regla es la del candado de emisión (`facturaDeLaVenta.ts`), la misma que marca el buscador del dashboard.
  server.tool(
    'order_invoice_status',
    "Is this sale already invoiced (CFDI)? Find ONE sale by its human order number (e.g. ORD-5454) or its internal id and say whether it already has its own invoice. `estado`: VIGENTE = it has a current individual invoice (issuing another one is refused); EN_CANCELACION = the cancellation of its invoice was requested and only a new issuing attempt confirms with the SAT whether it can be invoiced again; SIN_FACTURA = no current individual invoice (being inside a global invoice does not prevent invoicing it). When there is an invoice it returns its folio, UUID, recipient and total in pesos. Only venues where you can view invoices and invoicing (CFDI) is active. If several sales match, ask which venue or sale; never pick the newest automatically. `factura.formaDePago`: the SAT payment method the current invoice actually carries. `pagadoEnApp`: when a delivery app (Rappi, Uber Eats, DiDi Food) charged the sale, the SAT payment method a NEW invoice or a replacement of this sale would carry — 31 «Intermediario de pagos» by default; 04 or 28 once the owner verified the card with the customer's receipt (that change is made in the dashboard, Facturar or Sustituir). When it differs from the current invoice, `pagadoEnApp.aviso` says so: the current invoice does not change until it is replaced.",
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); ask for it when several sales match'),
      orderNumber: z.string().optional().describe('The human order number shown on receipts/screens (e.g. ORD-5454) — case-insensitive'),
      orderId: z.string().optional().describe('The internal sale id; operators rarely have it, prefer orderNumber'),
    },
    async ({ venueId, orderNumber, orderId }) => {
      if ([orderNumber, orderId].filter(v => v?.trim()).length !== 1) {
        return text({
          found: false,
          needsInput: true,
          field: 'orderNumber',
          question: '¿Cuál es el número de la venta (o su identificador)? Indica sólo uno.',
        })
      }
      guard.venueFilter(venueId)
      if (venueId) guard.requirePermission('cfdi:view', venueId)
      // Igual que `cfdi_status`: la facturación es de paga y el MCP no la salta.
      const entitled = await venuesWithFeatureAccess(scope.allowedVenueIds, 'CFDI')
      if (venueId && !entitled.has(venueId)) {
        return text({
          ok: false,
          planRequired: true,
          feature: 'CFDI',
          error: 'CFDI (facturación) no está activo en este local. Requiere la feature CFDI o un plan Avoqado activo.',
        })
      }
      const venueIds = venueId
        ? [venueId]
        : [...entitled].filter(v => {
            const access = scope.perVenueAccess.get(v)
            return access && hasPermission(access, 'cfdi:view')
          })
      if (venueIds.length === 0) {
        return text({ ok: false, planRequired: true, feature: 'CFDI', error: 'Ninguno de tus locales tiene CFDI (facturación) activo.' })
      }
      const matches = await prisma.order.findMany({
        where: {
          venueId: { in: venueIds },
          ...(orderId?.trim() ? { id: orderId.trim() } : { orderNumber: { equals: orderNumber!.trim(), mode: 'insensitive' as const } }),
        },
        select: {
          id: true,
          venueId: true,
          orderNumber: true,
          status: true,
          paymentStatus: true,
          workOrderId: true,
          invoicedOutsideAt: true,
          total: true,
          createdAt: true,
          venue: { select: { name: true, timezone: true } },
          cfdis: {
            where: FACTURAS_QUE_CUENTAN_DE_LA_VENTA,
            select: {
              ...CAMPOS_DE_LA_REGLA,
              serie: true,
              folio: true,
              uuid: true,
              receptorNombre: true,
              receptorRfc: true,
              totalCents: true,
              stampedAt: true,
              formaPago: true,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 11,
      })
      if (!matches.length) {
        return text({ found: false, reason: 'No encontré esa venta en tus locales con facturación activa.' })
      }
      if (matches.length > 1) {
        return text({
          found: false,
          needsInput: true,
          field: venueId ? 'orderId' : 'venueId',
          question: venueId ? '¿Cuál de estas ventas buscas?' : '¿De qué sucursal es la venta?',
          candidates: matches.slice(0, 10).map(m => ({
            orderId: m.id,
            orderNumber: m.orderNumber,
            venueId: m.venueId,
            venueName: m.venue?.name,
            fecha: formatInTimeZone(m.createdAt, m.venue?.timezone ?? DEFAULT_TIMEZONE, 'yyyy-MM-dd HH:mm'),
          })),
          hasMore: matches.length > 10,
          instruction: 'Pide elegir una coincidencia o acotar la sucursal. No elijas la más reciente automáticamente.',
        })
      }
      const venta = matches[0]
      const tz = venta.venue?.timezone ?? DEFAULT_TIMEZONE
      // La que manda es la que el candado de emisión contestaría (con sustitución hay dos; Codex código r1 #1).
      const resultado = facturaDeLaVenta(venta.cfdis)
      const estado = resultado?.estado ?? 'SIN_FACTURA'
      const factura = resultado?.factura ?? null
      const noTodavia = porQueNoSeFactura(venta)
      const explicacion = {
        VIGENTE:
          'La venta ya tiene su factura vigente: facturarla otra vez se rechaza. Para corregirla se sustituye o se cancela desde Facturas.',
        EN_CANCELACION:
          'La cancelación de su factura está pedida. Si el SAT ya la aceptó, se puede volver a facturar: al intentarlo, el sistema lo confirma.',
        SIN_FACTURA: noTodavia
          ? NO_SE_FACTURA[noTodavia]
          : 'La venta no tiene factura individual vigente: se puede facturar desde Facturas › Nueva factura o desde Pedidos.',
      }[estado]
      // hz:9509ef76:D2: con qué forma sale la factura de lo que cobró una app (sólo lectura; cambiarla pide el comprobante y va en el panel).
      const app = await formaDeLaApp(venta.venueId, venta.id)
      return text({
        found: true,
        orderId: venta.id,
        orderNumber: venta.orderNumber,
        venueId: venta.venueId,
        venueName: venta.venue?.name,
        status: venta.status,
        paymentStatus: venta.paymentStatus,
        totalMxn: Number(venta.total),
        fecha: formatInTimeZone(venta.createdAt, tz, 'yyyy-MM-dd HH:mm'),
        estado,
        explicacion,
        factura: factura
          ? {
              folio: [factura.serie, factura.folio].filter(Boolean).join('-') || null,
              uuid: factura.uuid,
              receptorNombre: factura.receptorNombre,
              receptorRfc: factura.receptorRfc,
              totalMxn: (factura.totalCents ?? 0) / 100,
              timbrada: factura.stampedAt ? formatInTimeZone(factura.stampedAt, tz, 'yyyy-MM-dd HH:mm') : null,
              formaDePago: factura.formaPago ?? null,
            }
          : null,
        // Codex código r1 #5: la de la PRÓXIMA factura (o la sustituta); la vigente no cambia hasta sustituirla.
        pagadoEnApp: app
          ? {
              app: app.app,
              formaDePago: app.clave,
              nombre: nombreDeLaForma(app.clave),
              ...(factura?.formaPago && factura.formaPago !== app.clave
                ? {
                    aviso: `La factura vigente salió con ${factura.formaPago}. Para que diga ${app.clave} hay que sustituirla en Facturas.`,
                  }
                : {}),
            }
          : null,
      })
    },
  )

  // ─── Las facturas con su ticket (hz:eebc2dd4:D1) ────────────────────────────────────────────────────────────────────────────
  //
  // Lectura. La misma lista de Facturas del dashboard: sirve para restar de la global de un contador externo lo que ya tiene factura.
  server.tool(
    'list_invoices',
    "Page through ONE venue's invoices (CFDI) with the sale each one bills: `orderNumber` and `ticket` (its last digits, as printed), `saleDate`, invoice folio, UUID, recipient, amounts in pesos and status. Use it for «which tickets are already invoiced?», e.g. when an outside accountant issues the global invoice and must subtract them. 🔴 `from`/`to` filter by the date the INVOICE was stamped, not by the sale: a December sale may be invoiced in January, so to subtract a month's sales ask up to today and look at `saleDate`. Only type `factura` with status STAMPED covers a sale: `nota_de_credito` and `global` rows are not customer invoices, and a CANCELLED one no longer covers it. `total` is exact; ask for the next `page` while `hasMore`. To check a single sale use `order_invoice_status`.",
    {
      venueId: z.string().optional().describe('The venue (must be in your scope); only needed when you have several'),
      search: z.string().trim().max(100).optional().describe('Ticket or order number, customer name, RFC, invoice folio or UUID'),
      status: z.enum(['STAMPED', 'CANCELLED']).optional().describe('Omit for every status'),
      from: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('First day the invoice was stamped, YYYY-MM-DD in the venue timezone'),
      to: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Last day the invoice was stamped, YYYY-MM-DD in the venue timezone'),
      page: z.number().int().min(1).default(1),
      pageSize: z.number().int().min(1).max(50).default(25),
    },
    async ({ venueId, search, status, from, to, page, pageSize }) => {
      guard.venueFilter(venueId)
      if (venueId) guard.requirePermission('cfdi:view', venueId)
      // Igual que `cfdi_status`: la facturación es de paga y el MCP no la salta.
      const entitled = await venuesWithFeatureAccess(scope.allowedVenueIds, 'CFDI')
      const venueIds = (venueId ? [venueId] : scope.allowedVenueIds).filter(v => {
        const access = scope.perVenueAccess.get(v)
        return entitled.has(v) && (venueId || (access && hasPermission(access, 'cfdi:view')))
      })
      if (venueIds.length === 0) {
        return text({ ok: false, planRequired: true, feature: 'CFDI', error: 'CFDI (facturación) no está activo en este local.' })
      }
      const venues = await prisma.venue.findMany({
        where: { id: { in: venueIds } },
        select: { id: true, name: true, timezone: true },
        orderBy: { name: 'asc' },
        take: 50,
      })
      if (venues.length !== 1) {
        return text({
          ok: false,
          needsInput: true,
          field: 'venueId',
          question: '¿De qué sucursal quieres las facturas?',
          candidates: venues,
        })
      }
      const [venue] = venues
      const tz = zonaValida(venue.timezone)
      const fecha = (d: Date | null) => (d ? formatInTimeZone(d, tz, 'yyyy-MM-dd HH:mm') : null)
      const lista = await listCfdisForVenue({ venueId: venue.id, search, status, from, to, page, pageSize, venueTimezone: tz })
      return text({
        venueId: venue.id,
        venueName: venue.name,
        total: lista.total,
        page,
        hasMore: page * pageSize < lista.total,
        invoices: lista.cfdis.map(f => ({
          ticket: f.orderNumber?.slice(-6) ?? null,
          orderNumber: f.orderNumber,
          saleDate: fecha(f.saleDate),
          type: f.type === 'EGRESO' ? 'nota_de_credito' : f.isGlobal ? 'global' : 'factura',
          ...(f.globalDeLaForma ? { formaDePago: nombreDeLaForma(f.globalDeLaForma) } : {}),
          status: f.status,
          cancelacion: f.estadoCancelacion,
          folio: [f.serie, f.folio].filter(Boolean).join('-') || null,
          uuid: f.uuid,
          stampedAt: fecha(f.stampedAt),
          receptorNombre: f.receptorNombre,
          receptorRfc: f.receptorRfc,
          subtotalMxn: f.subtotalCents / 100,
          taxMxn: f.taxCents / 100,
          totalMxn: f.totalCents / 100,
        })),
      })
    },
  )

  // ─── Nota de crédito (CFDI de EGRESO) por un reembolso ──────────────────────
  //
  // 🔴 Write IRREVERSIBLE: timbrar crea un documento fiscal real ante el SAT; deshacerlo
  // exige una cancelación (que el SAT puede rechazar). Por eso va con confirm de DOS pasos
  // con vista previa legible — regla `mcp-write-safety-confirm-gating`.
  //
  // C2 · T9 ronda 1 (I-2 y sus hermanos): el catálogo (`configureToolCatalog`) firma el token sobre la ENTRADA del paso 1 más los campos
  // que copia de la respuesta (`expectedSourceFingerprint`). Por eso los `confirmationArgs` son EXACTAMENTE eso + `confirm: true`, y lo que
  // se iba a hacer (consultar el intento enviado, emitir, emitir «por importe») queda atado a esa huella: si cambió entre los pasos, no se
  // hace nada y se pide otra vista previa (nunca una vista previa sin token: el bucle de antes).
  server.tool(
    'emit_refund_credit_note',
    'Emite la NOTA DE CRÉDITO (CFDI de Egreso) que ampara un reembolso ya hecho. La venta original NO se modifica y su factura NO se cancela: se emite un comprobante nuevo relacionado a ella (TipoRelacion 01, uso G02) por el importe devuelto. Irreversible: dos pasos. Paso 1, sin confirm: la vista previa con sus confirmationArgs. Paso 2: esos confirmationArgs TAL CUAL (traen confirm:true y la huella de lo que se vio) con el confirmationToken. Requiere que la venta YA tenga factura (CFDI de ingreso) timbrada y vigente.',
    {
      venueId: z.string().describe('El local del reembolso (debe estar en tu alcance)'),
      refundPaymentId: z.string().describe('Id del pago de tipo REFUND que se va a amparar'),
      confirm: z.boolean().optional().describe('true para ejecutar; sin él sólo devuelve la vista previa'),
      lookupOnly: z.boolean().optional().describe('Opcional, en el paso 1: true sólo consulta el intento ya enviado (nunca emite otro).'),
      modalidad: z
        .literal('POR_IMPORTE')
        .optional()
        .describe(
          '«Acreditar por importe», en el paso 1: sólo cuando la devolución por artículos no tiene evidencia de lo facturado. La vista previa devuelve el reparto por tasa.',
        ),
      expectedSourceFingerprint: z
        .string()
        .min(1)
        .optional()
        .describe('La huella de la vista previa, tal cual: la ponen los confirmationArgs (no se escribe a mano).'),
    },
    async args => {
      const { venueId, refundPaymentId, confirm, lookupOnly, modalidad, expectedSourceFingerprint } = args
      guard.venueFilter(venueId)
      // Mismo permiso que el botón del dashboard: emitir un CFDI.
      guard.requirePermission('cfdi:issue', venueId)
      // CFDI es feature de pago — el MCP no puede ser un atajo al paywall.
      const entitled = await venuesWithFeatureAccess([venueId], 'CFDI')
      if (!entitled.has(venueId)) {
        return text({
          ok: false,
          planRequired: true,
          feature: 'CFDI',
          error: 'CFDI (facturación) no está activo en este local. Requiere la feature CFDI o un plan Avoqado activo.',
        })
      }

      // Estado real (resolver, no adivinar): ya emitida + si procede + vista previa.
      const status = await getRefundCreditNoteStatus(venueId, refundPaymentId)
      if (!status) return text({ ok: false, error: 'No encontré ese reembolso en tus locales.' })

      // Idempotencia VISIBLE antes de pedir confirmación: nunca se emite una segunda.
      if (status.creditNote && status.creditNote.status === 'STAMPED') {
        const cn = status.creditNote
        return text({
          ok: true,
          alreadyIssued: true,
          creditNote: { uuid: cn.uuid, folio: `${cn.serie ?? ''}${cn.folio ?? ''}` || null, totalMxn: cn.totalCents / 100 },
          message: 'Ese reembolso YA tiene su nota de crédito timbrada. No se emitió otra.',
        })
      }

      // Lo que se haría con el estado de AHORA (la misma decisión en los dos pasos): consultar el intento enviado, emitir, o emitir «por
      // importe»; o por qué no.
      const plan = planDeLaNota(status, { refundPaymentId, lookupOnly, modalidad })
      // F6 (R7, nuevo y opcional): si la nota automática de este reembolso sale sola o requiere a una persona.
      const automatica = status.automatica ? { automatica: status.automatica } : {}
      if ('respuesta' in plan) return text({ ...plan.respuesta, ...automatica })
      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          ...automatica,
          // El catálogo copia este campo a confirmationArguments: el token queda atado a lo que se vio.
          expectedSourceFingerprint: plan.huella,
          confirmationArgs: argsDeConfirmacion(args, { expectedSourceFingerprint: plan.huella }),
          preview: plan.preview,
          message: `${plan.mensaje} ${INSTRUCCION_DE_CONFIRMACION}`,
        })
      }
      // Paso 2: sólo si lo que se va a hacer es lo que se vio. «Por importe» compara su huella del reparto en el servicio, bajo los
      // candados (si cambió: «El reparto cambió…» y no reserva nada).
      if (plan.accion !== 'POR_IMPORTE' && expectedSourceFingerprint !== plan.huella)
        return text({ ok: false, error: MOTIVO_VISTA_PREVIA_VIEJA })

      try {
        const result = await emitRefundCreditNote({
          venueId,
          refundPaymentId,
          // `process.env` a propósito y NO `@/config/env`: importar ese módulo desde un tool
          // corre la validación de entorno (y su `process.exit(1)`) dentro del worker de Jest.
          sandbox: process.env.NODE_ENV !== 'production',
          requestedByStaffId: scope.staffId,
          lookupOnly: plan.accion === 'CONSULTAR',
          ...(plan.accion === 'POR_IMPORTE' ? { modalidad: 'POR_IMPORTE' as const, huellaDelReparto: expectedSourceFingerprint } : {}),
          // T10 ronda 1 (M9): la emisión normal también ata lo que se vio hasta los candados (la huella del servidor, firmada en el paso 1
          // dentro de `expectedSourceFingerprint`). Un servidor que no la manda emite como siempre.
          ...(plan.accion === 'EMITIR' && plan.huellaDelServidor ? { huellaDelReparto: plan.huellaDelServidor } : {}),
        })
        if (result.status !== 'STAMPED') {
          // Ronda QA (hermanos): el PAC no contestó claro ⇒ EN DUDA, no «rechazó» ni el error crudo («fetch failed»).
          if (timbreEnDuda(result.cfdi))
            return text({ ok: false, status: result.status, enDuda: true, error: textoDeTimbreEnDuda('la nota de crédito') })
          return text({
            ok: false,
            status: result.status,
            error: result.reasons?.join(' | ') ?? result.cfdi?.lastError ?? 'No se pudo timbrar la nota de crédito.',
          })
        }
        await auditMcpWrite(scope, {
          action: 'CFDI_CREDIT_NOTE_ISSUED',
          entity: 'Cfdi',
          entityId: result.cfdi.id,
          venueId,
          data: {
            refundPaymentId,
            uuid: result.cfdi.uuid,
            amount: result.cfdi.totalCents / 100,
            ...(plan.accion === 'POR_IMPORTE' ? { modalidad: 'POR_IMPORTE_ELEGIDO' } : {}),
          },
        })
        return text({
          ok: true,
          creditNote: {
            uuid: result.cfdi.uuid,
            folio: `${result.cfdi.serie ?? ''}${result.cfdi.folio ?? ''}` || null,
            totalMxn: result.cfdi.totalCents / 100,
            pdfUrl: result.cfdi.pdfUrl,
            xmlUrl: result.cfdi.xmlUrl,
          },
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  // ─── Reenviar por correo una factura timbrada (H24, auditoría 2026-09-30) ─────────
  server.tool(
    'send_cfdi_email',
    'Envía por correo una factura (CFDI) ya timbrada: el PDF y el XML al correo del receptor que se registró al facturar, o a otro correo que indiques. No cambia la factura. Pide confirmación en dos pasos.',
    {
      venueId: z.string().describe('El local de la factura (debe estar en tu alcance)'),
      cfdiId: z.string().describe('Id de la factura'),
      email: z
        .string()
        .trim()
        .email('El correo no es válido')
        .optional()
        .describe('Correo al que mandarla; sin él, al del receptor registrado'),
      confirm: z.boolean().optional().describe('true para enviar; sin él sólo devuelve la vista previa'),
    },
    async args => {
      const { venueId, cfdiId, email, confirm } = args
      guard.venueFilter(venueId)
      // Mismo permiso que el botón «Reenviar por correo» del dashboard.
      guard.requirePermission('cfdi:issue', venueId)
      const entitled = await venuesWithFeatureAccess([venueId], 'CFDI')
      if (!entitled.has(venueId)) {
        return text({ ok: false, planRequired: true, feature: 'CFDI', error: 'La facturación no está activa en este local.' })
      }
      const cfdi = await prisma.cfdi.findFirst({
        where: { id: cfdiId, venueId },
        select: { status: true, serie: true, folio: true, uuid: true, receptorNombre: true, receptorRfc: true, entrada: true },
      })
      if (!cfdi) return text({ ok: false, error: 'No encontré esa factura en tus locales.' })
      if (cfdi.status !== 'STAMPED') return text({ ok: false, error: 'Sólo se puede enviar por correo una factura timbrada.' })

      const folio = [cfdi.serie, cfdi.folio].filter(Boolean).join('-') || cfdi.uuid
      if (!confirm) {
        // El mismo que usa el envío; sin él (facturas viejas) va al que tiene guardado el proveedor de facturación, y aquí no se conoce.
        const suCorreo = email ?? (await correoDelReceptor(cfdi.entrada, venueId))
        const destino =
          (email || veContacto(guard, venueId) ? suCorreo : suCorreo && SU_CORREO_NO_SE_VE) ??
          'el correo que el proveedor de facturación tiene de ese cliente (aquí no lo puedo ver; para elegirlo tú, pásame uno)'
        siSeRepite()
        return text({
          ok: false,
          requiresConfirmation: true,
          // T9 ronda 1: exactamente lo que firma el catálogo + confirm (la entrada del paso 1).
          confirmationArgs: argsDeConfirmacion(args),
          preview: { folio, receptor: { nombre: cfdi.receptorNombre, rfc: cfdi.receptorRfc }, destino },
          message: `Se enviará la factura ${folio} (${cfdi.receptorNombre}) a ${destino}. ${INSTRUCCION_DE_CONFIRMACION_SIN_HUELLA}`,
        })
      }
      try {
        const result = await sendCfdiByEmail({
          cfdiId,
          venueId,
          // `process.env` y no `@/config/env`: ver la nota de emit_refund_credit_note.
          sandbox: process.env.NODE_ENV !== 'production',
          origin: 'MCP',
          staffId: scope.staffId,
          email,
        })
        await auditMcpWrite(scope, {
          action: 'CFDI_EMAIL_SENT_MCP',
          entity: 'Cfdi',
          entityId: cfdiId,
          venueId,
          data: { folio: result.folio, destination: result.destination },
        })
        return text({
          ok: true,
          folio: result.folio,
          destino: email || veContacto(guard, venueId) ? result.destination : SU_CORREO_NO_SE_VE,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  // ─── Emitir la factura GLOBAL a mano: la principal de un periodo reciente, o la complementaria de una principal (C1, Tarea 11) ─────────
  server.tool(
    'emit_global_invoice',
    'Emite una factura global (CFDI a público en general). PRINCIPAL: la de un periodo cerrado RECIENTE (desde = su inicio). COMPLEMENTARIA: la de las ventas que ninguna global vigente de su periodo documenta, por el id de su global principal. Si el negocio eligió «Una por forma de pago» (o ese periodo ya salió así), se timbra una factura por cada forma: crédito, débito, efectivo… Pide confirmación en dos pasos.',
    {
      venueId: z.string().describe('El local (debe estar en tu alcance)'),
      emisorId: z.string().optional().describe('El RFC emisor; sin él, el único del local'),
      tipo: z.enum(['PRINCIPAL', 'COMPLEMENTARIA']).describe('PRINCIPAL o COMPLEMENTARIA'),
      desde: z.string().optional().describe('PRINCIPAL: el inicio del periodo (ISO, tal como lo da el panel de periodos)'),
      principalCfdiId: z.string().optional().describe('COMPLEMENTARIA: el id de la factura global principal'),
      confirm: z.boolean().optional().describe('true para emitir; sin él sólo devuelve la vista previa'),
    },
    async args => {
      const { venueId, emisorId, tipo, desde, principalCfdiId, confirm } = args
      guard.venueFilter(venueId)
      // Mismo permiso que el botón «Emitir» del panel de la factura global (OWNER/ADMIN).
      guard.requirePermission('cfdi:configure', venueId)
      // CFDI es feature de pago — el MCP no puede ser un atajo al paywall.
      const entitled = await venuesWithFeatureAccess([venueId], 'CFDI')
      if (!entitled.has(venueId)) {
        return text({
          ok: false,
          planRequired: true,
          feature: 'CFDI',
          error: 'CFDI (facturación) no está activo en este local. Requiere la feature CFDI o un plan Avoqado activo.',
        })
      }
      if (tipo === 'COMPLEMENTARIA' && !principalCfdiId)
        return text({ ok: false, error: 'Para una complementaria indica principalCfdiId (el id de la factura global principal).' })
      if (tipo === 'PRINCIPAL' && !desde)
        return text({ ok: false, error: 'Para la principal indica desde: el inicio del periodo, tal como lo da el panel de periodos.' })
      // El RFC: el indicado, o el único del local (con varios, se pregunta cuál).
      const emisores = await prisma.fiscalEmisor.findMany({
        where: { venueId, ...(emisorId ? { id: emisorId } : {}) },
        select: { id: true, rfc: true, legalName: true, csdStatus: true, globalDesde: true },
        orderBy: { id: 'asc' },
        take: 20,
      })
      if (!emisores.length)
        return text({ ok: false, error: emisorId ? 'No encontré ese RFC emisor en este local.' : 'Este local no tiene RFC emisor.' })
      if (emisores.length > 1)
        return text({
          ok: false,
          needsInput: true,
          field: 'emisorId',
          question: '¿Con cuál RFC emisor?',
          opciones: emisores.map(e => ({ emisorId: e.id, rfc: e.rfc, nombre: e.legalName })),
        })
      const emisor = emisores[0]
      const now = new Date()
      // La vista previa sale del mismo servicio que la emisión: el periodo GUARDADO de la principal (complementaria) o uno reciente (principal).
      // `revisar`: cuántas ventas suma a lo más para decir el total; al confirmar sólo hace falta saber si algo cambió.
      const revisar = confirm ? 1 : 5000
      let vista: {
        periodo: { desde: string; hasta: string }
        estado: string
        ventas: { n: number; completo: boolean }
        motivo: string | null
        hoy?: LoQueSeTimbraria
        /** COMPLEMENTARIA: cuál toca (null = ya no caben más) y de cuál global. */
        llave?: string | null
        principal?: string | null
        /** hz:eebc2dd4:D2: el periodo sale por forma de pago: las facturas que se timbrarían. */
        facturas?: FormaPorTimbrar[]
      }
      /** De cuál forma es la complementaria (las demás de `facturas` todavía no tienen factura). */
      let formaDeLaPrincipal: string | null = null
      try {
        if (tipo === 'COMPLEMENTARIA') {
          const v = await vistaPreviaComplementaria({ venueId, emisorId: emisor.id, principalId: principalCfdiId!, now, revisar })
          vista = {
            periodo: v.periodo,
            estado: v.estadoPrincipal,
            ventas: v.corregidasPendientes,
            motivo: v.motivo,
            hoy: v.hoy,
            llave: v.siguienteLlave,
            principal: v.folioPrincipal,
          }
          if (v.forma) {
            formaDeLaPrincipal = v.forma
            const suya: FormaPorTimbrar[] =
              v.hoy && (v.hoy.ventas || v.hoy.intento) ? [{ ...v.hoy, forma: v.forma, estado: v.estadoPrincipal, cfdiId: null }] : []
            vista.facturas = [...suya, ...(v.formasSinFactura ?? [])]
          }
        } else {
          const v = await vistaPreviaPrincipal({ venueId, emisorId: emisor.id, desde: desde!, now, revisar })
          // Ronda 1 de la T11 (I3): el periodo ya tiene su principal (timbrada o cancelada): emitirla otra vez no timbra nada (o se queda
          // «procesando»); lo que falta va en una COMPLEMENTARIA. Ni vista previa ni emisión.
          if (v.porForma && (v.estado === 'TIMBRADA' || v.estado === 'CANCELADA'))
            return text({
              ok: false,
              error:
                'Ese periodo ya tiene su factura global de cada forma de pago; para las ventas que no entraron usa tipo COMPLEMENTARIA con el principalCfdiId de su forma de pago.',
              principales: v.porForma.map(f => ({ formaDePago: nombreDeLaForma(f.forma), principalCfdiId: f.cfdiId })),
            })
          if (v.estado === 'TIMBRADA' || v.estado === 'CANCELADA')
            return text({
              ok: false,
              error:
                'Ese periodo ya tiene su factura global principal; para las ventas que no entraron usa tipo COMPLEMENTARIA con principalCfdiId.',
              principalCfdiId: v.cfdiId,
            })
          vista = {
            periodo: v.periodo,
            estado: v.estado,
            ventas: v.ventas,
            motivo: v.motivo,
            hoy: v.hoy,
            facturas: v.porForma?.filter(f => f.estado === 'SIN_TIMBRAR' || f.estado === 'SIN_GLOBAL'),
          }
        }
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
      if (vista.motivo) return text({ ok: false, error: vista.motivo })
      const { facturas } = vista
      if (vista.llave === null && !facturas?.length)
        return text({ ok: false, error: 'Este periodo ya tiene 20 facturas globales complementarias; pide ayuda a soporte.' })
      if (emisor.csdStatus !== 'ACTIVE')
        return text({
          ok: false,
          error: `Tu RFC ${emisor.rfc} no tiene activo su certificado de sello digital: sin él no se puede timbrar.`,
        })
      const { hoy } = vista
      const otra = cayoEnOtro([
        emisor.id,
        emisor.rfc,
        vista.periodo,
        vista.estado,
        vista.llave ?? null,
        hoy?.intento ?? null,
        ...(facturas ? [facturas.map(f => [f.forma, f.estado, f.intento])] : []),
      ])
      if (otra) return otra
      if (!confirm) {
        const salen = facturas?.filter(f => !f.motivo)
        const noSalen = facturas?.filter(f => f.motivo).map(f => `${nombreDeLaForma(f.forma)}: ${f.motivo}`) ?? []
        if (noSalen.length && !salen?.length) return text({ ok: false, error: noSalen.join(' ') })
        if (!facturas && hoy?.motivo) return text({ ok: false, error: hoy.motivo })
        const ninguna = facturas ? !facturas.length : vista.ventas.completo && vista.ventas.n === 0
        if (ninguna && (facturas || !hoy?.intento)) return text({ ok: false, error: 'No hay ventas por facturar en este periodo.' })
        const dia = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: hoy?.zona ?? DEFAULT_TIMEZONE })
        const [primero, ultimo] = [new Date(vista.periodo.desde), new Date(Date.parse(vista.periodo.hasta) - 1)].map(d => dia.format(d))
        const lasFechas = primero === ultimo ? `del ${primero}` : `del ${primero} al ${ultimo}`
        const deQuien = `de tu RFC ${emisor.rfc} (${emisor.legalName})`
        const cancelada = vista.estado === 'CANCELADA' ? ', que está cancelada' : ''
        const cual =
          tipo === 'COMPLEMENTARIA'
            ? `la factura global complementaria de la ${vista.principal ?? 'principal'}${cancelada} (ventas ${lasFechas})`
            : `la factura global ${lasFechas}`
        const [totalMxn, ivaMxn] = [(hoy?.totalCents ?? 0) / 100, (hoy?.taxCents ?? 0) / 100]
        const alMenos = vista.ventas.completo ? '' : 'al menos '
        const cuantas = `${alMenos}${ventasDichas(vista.ventas.n)} por ${alMenos}${formatoPesos(totalMxn)}, con ${alMenos}${formatoPesos(ivaMxn)} de IVA`
        // hz:9d7aece9:D3: lo que cerró antes de prender la global (o de agregarle ventas) lo pudo facturar ya el contador.
        const cerroAntes = !!emisor.globalDesde && Date.parse(vista.periodo.hasta) <= emisor.globalDesde.getTime()
        const irreversible = `Ya timbrada no se puede deshacer: sólo se cancela ante el SAT.${
          cerroAntes
            ? ' Ojo: ese periodo cerró antes de que prendieras tu factura global, cambiaras qué ventas entran o renovaras tu sello. Si tu contador ya facturó esas ventas, no la timbres.'
            : ''
        }`
        if (salen) {
          const importes = (f: { ventas: number; totalCents: number; taxCents: number }) =>
            `${ventasDichas(f.ventas)} por ${formatoPesos(f.totalCents / 100)}, con ${formatoPesos(f.taxCents / 100)} de IVA`
          const cada = salen.map(f => {
            const deLaPrincipal =
              f.forma === formaDeLaPrincipal ? ` (complementaria de la ${vista.principal ?? 'principal'}${cancelada})` : ''
            const antes =
              f.intento === 'ENVIADA'
                ? ' (ya se había mandado y no se supo si quedó timbrada: se pregunta, y si todavía no se sabe no se manda otra)'
                : f.intento === 'POR_PREGUNTAR'
                  ? ' (es otro intento: primero se pregunta por el anterior, y si sí quedó se termina ése)'
                  : ''
            return `${nombreDeLaForma(f.forma)}${deLaPrincipal}, ${importes(f)}${antes}`
          })
          const total = salen.reduce(
            (t, f) => ({ ventas: t.ventas + f.ventas, totalCents: t.totalCents + f.totalCents, taxCents: t.taxCents + f.taxCents }),
            { ventas: 0, totalCents: 0, taxCents: 0 },
          )
          return text({
            ok: true,
            requiresConfirmation: true,
            tipo,
            periodo: vista.periodo,
            estado: vista.estado,
            ventas: { n: total.ventas, completo: true },
            totalMxn: total.totalCents / 100,
            ivaMxn: total.taxCents / 100,
            porForma: salen.map(f => ({
              formaDePago: nombreDeLaForma(f.forma),
              ventas: f.ventas,
              totalMxn: f.totalCents / 100,
              ivaMxn: f.taxCents / 100,
            })),
            confirmationArgs: argsDeConfirmacion(args),
            message: [
              salen.length === 1
                ? `Se timbra ante el SAT 1 factura global de una forma de pago (ventas ${lasFechas}) ${deQuien}: ${cada[0]}.`
                : `Se timbran ante el SAT ${salen.length} facturas globales, una por forma de pago (ventas ${lasFechas}), ${deQuien}: ${cada.join('; ')}. En total, ${importes(total)}.`,
              ...(noSalen.length ? [`Hoy no se podría timbrar ${noSalen.join(' ')}`] : []),
              'Al confirmar entran las que ya estén pagadas en esas fechas, sean de ese RFC y no tengan otra factura.',
              irreversible,
            ].join(' '),
          })
        }
        const seToman = ninguna
          ? 'Hoy no hay ventas por facturar en ese periodo.'
          : `Hoy ${vista.ventas.n === 1 && !alMenos ? 'es' : 'son'} ${cuantas}. Al confirmar entran las que ya estén pagadas en esas fechas, sean de ese RFC y no tengan otra factura.`
        const mensaje =
          hoy?.intento === 'ENVIADA'
            ? [
                `Ya se había mandado al SAT ${cual} ${deQuien}: ${cuantas}. No se supo si quedó timbrada.`,
                'Al confirmar se pregunta: si quedó, se termina ésa; si todavía no se sabe, no se manda otra.',
              ]
            : hoy?.intento === 'POR_PREGUNTAR'
              ? [
                  `Se vuelve a intentar ${cual} ${deQuien}. Primero se pregunta por el intento anterior: si sí quedó timbrado, se termina ése.`,
                  `Si no, se timbra una nueva. ${seToman}`,
                  irreversible,
                ]
              : [`Se timbra ante el SAT ${cual} ${deQuien}.`, seToman, irreversible]
        return text({
          ok: true,
          requiresConfirmation: true,
          tipo,
          periodo: vista.periodo,
          estado: vista.estado,
          ventas: vista.ventas,
          totalMxn,
          ivaMxn,
          ...(alMenos ? { importesParciales: true } : {}),
          // T9 ronda 1: exactamente lo que firma el catálogo + confirm (la entrada del paso 1).
          confirmationArgs: argsDeConfirmacion(args),
          message: mensaje.join(' '),
        })
      }
      let r: IssueGlobalResult
      try {
        r =
          tipo === 'COMPLEMENTARIA'
            ? await emitirGlobalComplementaria({
                venueId,
                emisorId: emisor.id,
                principalId: principalCfdiId!,
                now,
                // `process.env` y no `@/config/env`: ver la nota de emit_refund_credit_note.
                sandbox: process.env.NODE_ENV !== 'production',
              })
            : await issueGlobalForEmisor({ emisorId: emisor.id, now, sandbox: process.env.NODE_ENV !== 'production', desde: desde! })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
      const excluidas = r.excluidas ?? {}
      // hz:eebc2dd4:D2: una factura por forma de pago: cuáles salieron y cuáles no. Una auditoría por cada una nueva.
      if (salioPorForma(r)) {
        const { salieron, reasons } = desenlacePorForma(r)
        for (const f of salieron) await auditMcpWrite(scope, { ...auditoriaDeLaForma(r, f, emisor.id), venueId })
        const dichas = salieron.map(f => {
          const folio = `${f.cfdi.serie ?? ''}${f.cfdi.folio ?? ''}`
          return `${nombreDeLaForma(f.forma)}${folio ? ` ${folio}` : ''}${f.candidateCount ? ` con ${ventasDichas(f.candidateCount)}` : ''} por ${formatoPesos((f.cfdi.totalCents ?? 0) / 100)}, con ${formatoPesos((f.cfdi.taxCents ?? 0) / 100)} de IVA`
        })
        const fuera = Object.values(excluidas).reduce((t, n) => t + n, 0)
        const ok = salieron.length > 0 || !reasons.length
        const enDuda = r.porForma.some(f => timbreEnDuda(f.cfdi))
        return text({
          ok,
          status: salieron.length ? 'STAMPED' : r.status,
          ...(ok && !salieron.length ? { yaTimbrada: true } : {}),
          ...(enDuda ? { enDuda: true } : {}),
          porForma: r.porForma.map(f => ({
            formaDePago: nombreDeLaForma(f.forma),
            timbrada: f.status === 'STAMPED',
            ...(f.yaTimbrada ? { yaTimbrada: true } : {}),
            ...(f.status === 'STAMPED'
              ? {
                  folio: `${f.cfdi.serie ?? ''}${f.cfdi.folio ?? ''}` || null,
                  uuid: f.cfdi.uuid,
                  totalMxn: (f.cfdi.totalCents ?? 0) / 100,
                  ivaMxn: (f.cfdi.taxCents ?? 0) / 100,
                }
              : { motivo: motivoDeLaForma(f) }),
          })),
          ...(ok ? {} : { motivo: reasons.join(' ') }),
          message: [
            dichas.length
              ? `${dichas.length === 1 ? 'Se timbró 1 factura global' : `Se timbraron ${dichas.length} facturas globales`}: ${dichas.join('; ')}.`
              : ok
                ? 'Las facturas globales de este periodo ya estaban timbradas; no se emitió otra.'
                : 'No se timbró ninguna factura global.',
            ...(reasons.length ? [`${dichas.length ? 'Faltó' : 'Motivo:'} ${reasons.join(' ')}`] : []),
            ...(fuera ? [`${fuera === 1 ? 'Quedó' : 'Quedaron'} fuera ${ventasDichas(fuera)}; te puedo decir cuáles y por qué.`] : []),
          ].join(' '),
          excluidas,
          ...(r.complementariaDe ? { complementariaDe: r.complementariaDe } : {}),
        })
      }
      // Ronda 1 (m4): ya estaba timbrada (otra solicitud llegó antes): no se audita ni se reporta como emisión nueva.
      if (r.status === 'STAMPED' && r.yaTimbrada)
        return text({
          ok: true,
          status: r.status,
          yaTimbrada: true,
          folio: `${r.cfdi.serie ?? ''}${r.cfdi.folio ?? ''}` || null,
          uuid: r.cfdi.uuid,
          totalMxn: (r.cfdi.totalCents ?? 0) / 100,
          ivaMxn: (r.cfdi.taxCents ?? 0) / 100,
          message: `Esta factura global ya estaba timbrada por ${formatoPesos((r.cfdi.totalCents ?? 0) / 100)}, con ${formatoPesos((r.cfdi.taxCents ?? 0) / 100)} de IVA; no se emitió otra.`,
          excluidas,
          ...(r.complementariaDe ? { complementariaDe: r.complementariaDe } : {}),
        })
      if (r.status !== 'STAMPED') {
        // Ronda QA (hermanos): una global EN DUDA (el PAC no contestó claro) no es «el PAC rechazó».
        const enDuda = r.status === 'STAMP_FAILED' && timbreEnDuda(r.cfdi)
        const motivo =
          r.status === 'NOTHING_TO_INVOICE'
            ? 'No hay ventas por facturar en este periodo.'
            : enDuda
              ? textoDeTimbreEnDuda('la factura global')
              : r.status === 'STAMP_FAILED'
                ? (r.cfdi?.lastError ?? 'El PAC rechazó el timbrado.')
                : (r.reasons?.join(' | ') ?? r.reason ?? null)
        return text({ ok: false, status: r.status, ...(enDuda ? { enDuda: true } : {}), motivo, excluidas })
      }
      await auditMcpWrite(scope, {
        action: 'CFDI_GLOBAL_ISSUED',
        entity: 'Cfdi',
        entityId: r.cfdi.id,
        venueId,
        data: {
          emisorId: emisor.id,
          period: r.period ? `${r.period.meses}/${r.period.anio}` : null,
          count: r.candidateCount ?? 0,
          uuid: r.cfdi.uuid,
          excluidas,
          ajustes: r.cfdi.entrada?.ajustes ?? [],
          complementariaDe: r.cfdi.entrada?.complementariaDe ?? r.complementariaDe ?? null,
        },
      })
      const folio = `${r.cfdi.serie ?? ''}${r.cfdi.folio ?? ''}` || null
      const [totalMxn, ivaMxn] = [(r.cfdi.totalCents ?? 0) / 100, (r.cfdi.taxCents ?? 0) / 100]
      const ventas = r.candidateCount ?? 0
      const fuera = Object.values(excluidas).reduce((t, n) => t + n, 0)
      return text({
        ok: true,
        status: r.status,
        folio,
        uuid: r.cfdi.uuid,
        // Lo que de verdad se timbró: la vista previa sólo podía decir «hoy» (hz:39ee10e9:D9).
        ...(ventas ? { ventas } : {}),
        totalMxn,
        ivaMxn,
        message:
          `Se timbró la factura global${folio ? ` ${folio}` : ''}${ventas ? ` con ${ventasDichas(ventas)}` : ''} por ${formatoPesos(totalMxn)}, con ${formatoPesos(ivaMxn)} de IVA.` +
          (fuera ? ` ${fuera === 1 ? 'Quedó' : 'Quedaron'} fuera ${ventasDichas(fuera)}; te puedo decir cuáles y por qué.` : ''),
        excluidas,
        ...(r.complementariaDe ? { complementariaDe: r.complementariaDe } : {}),
      })
    },
  )

  // ─── Las ventas que no entraron a la factura global, y por qué (C1, Tarea 12) ─────────
  server.tool(
    'global_invoice_excluded_sales',
    'Lista las ventas de un periodo que NO entraron a la factura global (CFDI a público en general) y por qué (motivo, texto y detalle de cada una, con su folio y lo cobrado). Periodo: el de una global que ya existe (principalCfdiId, aunque la periodicidad haya cambiado), uno reciente (desde = su inicio, tal como lo da el panel de periodos) o, sin nada, el último cerrado. totales y corregidasPendientes (las que irían en una complementaria) sólo en la primera página; completo: false = «al menos N». ultimaCaptura es la estadística de cuando se capturó la global, aparte. globalApagada: true = la factura global de Avoqado está apagada para este RFC (ningún comercio suyo con «Incluir en global», y apagados el de los comercios que no ha agregado y el de las ventas fuera de la terminal): normal si su contador la emite por su cuenta. Sólo lectura.',
    {
      venueId: z.string().describe('El local (debe estar en tu alcance)'),
      emisorId: z.string().optional().describe('El RFC emisor; sin él, el único del local'),
      principalCfdiId: z.string().optional().describe('El id de una factura global principal que ya existe (su periodo guardado)'),
      desde: z.string().optional().describe('El inicio de un periodo reciente (ISO, tal como lo da el panel de periodos)'),
      cursor: z.string().optional().describe('El `siguiente` de la página anterior'),
      limite: z.number().int().min(1).max(50).optional().describe('Ventas por página (1 a 50; por omisión 50)'),
    },
    async ({ venueId, emisorId, principalCfdiId, desde, cursor, limite }) => {
      guard.venueFilter(venueId)
      // Mismo permiso que la lista del panel de la factura global (lectura).
      guard.requirePermission('cfdi:view', venueId)
      // CFDI es feature de pago — el MCP no puede ser un atajo al paywall.
      const entitled = await venuesWithFeatureAccess([venueId], 'CFDI')
      if (!entitled.has(venueId)) {
        return text({
          ok: false,
          planRequired: true,
          feature: 'CFDI',
          error: 'CFDI (facturación) no está activo en este local. Requiere la feature CFDI o un plan Avoqado activo.',
        })
      }
      // El RFC: el indicado, o el único del local (con varios, se pregunta cuál).
      const emisores = await prisma.fiscalEmisor.findMany({
        where: { venueId, ...(emisorId ? { id: emisorId } : {}) },
        select: { id: true, rfc: true, legalName: true },
        orderBy: { id: 'asc' },
        take: 20,
      })
      if (!emisores.length)
        return text({ ok: false, error: emisorId ? 'No encontré ese RFC emisor en este local.' : 'Este local no tiene RFC emisor.' })
      if (emisores.length > 1)
        return text({
          ok: false,
          needsInput: true,
          field: 'emisorId',
          question: '¿Con cuál RFC emisor?',
          opciones: emisores.map(e => ({ emisorId: e.id, rfc: e.rfc, nombre: e.legalName })),
        })
      try {
        const r = await listarExcluidasDeLaGlobal({
          venueId,
          emisorId: emisores[0].id,
          now: new Date(),
          ...(principalCfdiId ? { principalId: principalCfdiId } : {}),
          ...(desde ? { desde } : {}),
          ...(cursor ? { cursor } : {}),
          ...(limite !== undefined ? { limite } : {}),
        })
        return text({
          ok: true,
          periodo: r.periodo,
          estadoDelPeriodo: r.estadoDelPeriodo,
          totales: r.totales,
          corregidasPendientes: r.corregidasPendientes,
          ultimaCaptura: r.ultimaCaptura,
          ventas: r.excluidas.map(x => ({ ...x, cobradoMxn: x.cobradoCents / 100 })),
          siguiente: r.siguiente,
          // Ola final de C1: true ⇒ la factura global de Avoqado está APAGADA para este RFC (ningún comercio suyo en la global y el
          // interruptor de las ventas fuera de la terminal apagado): lo que no entró es por eso, no un error.
          globalApagada: r.globalApagada,
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  // ─── Las ventas del mes para el contador que hace la global por fuera (hz:eebc2dd4:D1) ───────
  server.tool(
    'month_sales_for_accountant',
    'What an outside accountant needs to issue the monthly global invoice themselves (público en general) for ONE RFC: by SAT payment form (01 cash, 04 credit card, 28 debit card, 03 transfer…), how much was collected, how much is already invoiced, how much is LEFT TO INVOICE split by VAT rate (16 %, 8 %, 0 %, exempt) and how much needs a person to check it, with the reason for up to 20 of those sales. Collected = invoiced + left + to check, without tips. Same rules as the Avoqado global invoice (a sale belongs to the month of its last payment; a split payment counts whole in the form with the most money), but it ignores the «Incluir en global» switches, because here the accountant issues it. Fully refunded sales (`devueltas`) and gift cards sold (`tarjetasDeRegalo`, invoiced when used) are apart and not in those totals; `cobradoPorAdelantadoMxn` = class packs and booking deposits paid online, not sales yet, for the whole venue. When the Avoqado global invoice is ON for this RFC, the sales it will stamp come as to-check: the accountant must not invoice them too. `mesEnCurso: true` = the month has not ended, so later sales are missing. «Already invoiced» is what was COLLECTED on those sales: after a refund the invoice may be for less. Anything left to invoice can still be invoiced to a customer later: run it again the day the accountant issues the global. A month with more than 3,000 sales is not summed here (`demasiadasVentas`): send them to the Excel. The Excel with every sale, its ticket and the products is in Facturación › Configuración › Factura global › «Descargar para mi contador». Read-only: it stamps nothing.',
    {
      venueId: z.string().describe('The venue (must be in your scope)'),
      emisorId: z.string().optional().describe('The issuing RFC; omit it when the venue has only one'),
      month: z
        .string()
        .regex(/^20[2-9]\d-(0[1-9]|1[0-2])$/)
        .describe('YYYY-MM'),
    },
    async ({ venueId, emisorId, month }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('cfdi:view', venueId)
      const entitled = await venuesWithFeatureAccess([venueId], 'CFDI')
      if (!entitled.has(venueId))
        return text({ ok: false, planRequired: true, feature: 'CFDI', error: 'CFDI (facturación) no está activo en este local.' })
      const emisores = await prisma.fiscalEmisor.findMany({
        where: { venueId, ...(emisorId ? { id: emisorId } : {}) },
        select: { id: true, rfc: true, legalName: true },
        orderBy: { id: 'asc' },
        take: 20,
      })
      if (!emisores.length)
        return text({ ok: false, error: emisorId ? 'No encontré ese RFC emisor en este local.' : 'Este local no tiene RFC emisor.' })
      if (emisores.length > 1)
        return text({
          ok: false,
          needsInput: true,
          field: 'emisorId',
          question: '¿De cuál RFC?',
          opciones: emisores.map(e => ({ emisorId: e.id, rfc: e.rfc, nombre: e.legalName })),
        })
      try {
        const now = new Date()
        const ventas: VentaDelMes[] = []
        const primera = await paginaDelContador({ venueId, emisorId: emisores[0].id, mes: month, now })
        if ((primera.total ?? 0) > MAX_VENTAS_DEL_CONTADOR)
          return text({
            ok: false,
            demasiadasVentas: primera.total,
            error:
              'Ese mes tiene demasiadas ventas para sumarlas aquí. Baja el Excel en Facturación › Configuración › Factura global › «Descargar para mi contador».',
          })
        let pagina = primera
        ventas.push(...pagina.ventas)
        while (pagina.siguiente) {
          pagina = await paginaDelContador({
            venueId,
            emisorId: emisores[0].id,
            mes: month,
            now,
            corte: pagina.corte,
            cursor: pagina.siguiente,
          })
          ventas.push(...pagina.ventas)
        }
        const { resumen, devueltas, tarjetasDeRegalo } = resumirPorForma(ventas)
        const porRevisar = ventas.filter(v => v.estado === 'REVISAR')
        return text({
          ok: true,
          mes: month,
          rfc: pagina.rfc,
          variosRfc: pagina.variosRfc,
          mesEnCurso: now < new Date(pagina.hasta),
          porFormaDePago: resumen.map(r => ({
            formaSat: r.forma,
            ventas: r.ventas,
            ventasSinFactura: r.faltan,
            cobradoMxn: r.cobradoCents / 100,
            facturadoMxn: r.facturadoCents / 100,
            faltaFacturarMxn: r.faltaCents / 100,
            porRevisarMxn: r.revisarCents / 100,
            iva: Object.fromEntries(
              Object.entries(r.iva).map(([t, i]) => [
                t,
                { baseMxn: i.baseCents / 100, ivaMxn: i.ivaCents / 100, totalMxn: i.totalCents / 100 },
              ]),
            ),
          })),
          devueltas: { ventas: devueltas.ventas, mxn: devueltas.cents / 100 },
          tarjetasDeRegalo: { ventas: tarjetasDeRegalo.ventas, mxn: tarjetasDeRegalo.cents / 100 },
          cobradoPorAdelantadoMxn: {
            paquetes: (primera.porAdelantado?.paquetesCents ?? 0) / 100,
            depositos: (primera.porAdelantado?.depositosCents ?? 0) / 100,
          },
          porRevisar: {
            total: porRevisar.length,
            primeras: porRevisar
              .slice(0, 20)
              .map(v => ({ orderNumber: v.folio, ticket: v.folio.slice(-6), cobradoMxn: v.cobradoCents / 100, motivo: v.motivo })),
          },
        })
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
    },
  )

  // ─── Confirmar el contrato de precio de una venta VIEJA (IVA por producto, plan 2) ─────────
  //
  // Sólo corrige el DATO que la facturación va a leer: no emite, cancela ni toca ningún CFDI. Dos
  // pasos, igual que la nota de crédito de arriba, porque otra persona puede tocar la venta entre
  // la vista previa y la confirmación — el candado es la versión Y la huella que la persona vio
  // (B3b: hay escritores que cambian la venta sin subir la versión). La huella es OBLIGATORIA: si
  // fuera opcional, esta puerta conservaría el hueco que la huella cierra en el dashboard.
  server.tool(
    'confirm_order_price_contract',
    'Confirma que una venta VIEJA — de antes de que este negocio empezara a marcar el IVA por producto — se cobró con el IVA YA incluido en el precio (como se cobra normalmente en México). Sólo aplica a ventas cuyo tratamiento de IVA se desconoce; una vez confirmada, esa venta se puede facturar con el IVA de cada producto. NO emite, cancela ni modifica ninguna factura — sólo corrige el dato. Dos pasos. Paso 1, sin confirm y CON el motivo: la vista previa (con su version y su huella, que quedan en expectedSourceFingerprint) y sus confirmationArgs. Paso 2: esos confirmationArgs TAL CUAL con el confirmationToken. Sin motivo, la vista previa lo pide. Si la venta cambió desde la vista previa no se escribe nada.',
    {
      venueId: z.string().describe('El local de la venta (debe estar en tu alcance)'),
      orderId: z.string().describe('Id de la venta a confirmar'),
      confirm: z.boolean().optional().describe('true para ejecutar; sin él sólo devuelve la vista previa'),
      motivo: z
        .string()
        .optional()
        .describe('Por qué se sabe que esta venta cobró el IVA incluido. Va en el PASO 1 (la vista previa lo pide si falta)'),
      expectedSourceFingerprint: z
        .string()
        .optional()
        .describe('«version:huella» de la vista previa, tal cual: la ponen los confirmationArgs (no se escribe a mano)'),
      version: z.number().int().optional().describe('Compatibilidad: la versión que viste en la vista previa (usa confirmationArgs)'),
      huella: z.string().optional().describe('Compatibilidad: la huella que te devolvió la vista previa, tal cual (usa confirmationArgs)'),
    },
    async args => {
      const { venueId, orderId, confirm, motivo, expectedSourceFingerprint } = args
      guard.venueFilter(venueId)
      // Revisión final (F4): corregir el contrato de precio de una venta VIEJA es una decisión de
      // configuración fiscal del negocio (no un timbrado del día a día) — el spec la reserva al
      // dueño (OWNER/ADMIN) o al superadmin. `cfdi:configure` es exactamente ese permiso; MANAGER
      // NO lo tiene (ver src/lib/permissions.ts).
      guard.requirePermission('cfdi:configure', venueId)
      // CFDI es feature de pago — el MCP no puede ser un atajo al paywall.
      const entitled = await venuesWithFeatureAccess([venueId], 'CFDI')
      if (!entitled.has(venueId)) {
        return text({
          ok: false,
          planRequired: true,
          feature: 'CFDI',
          error: 'CFDI (facturación) no está activo en este local. Requiere la feature CFDI o un plan Avoqado activo.',
        })
      }

      // C2 · T9 ronda 1 (medido en la revisión: rota desde el 1-oct por el catálogo): la versión y la huella que se VIERON viajan juntas en
      // `expectedSourceFingerprint` («version:huella»), un campo que el catálogo copia de la respuesta al token; el motivo va en el paso 1
      // (el catálogo firma la entrada del paso 1). Los campos sueltos `version`/`huella` siguen valiendo para quien llama directo.
      const vista = desdeLaHuella(expectedSourceFingerprint) ?? { version: args.version, huella: args.huella }

      // B3b: sin huella no se escribe nada — ni con confirm:true. Sale la vista previa (con su versión y su huella).
      if (!confirm || !vista.huella) {
        const preview = await vistaPreviaContrato(venueId, orderId)
        if (!preview) return text({ ok: false, error: 'No encontré esa venta en este negocio.' })
        if (!preview.confirmable) return text({ ok: false, error: preview.motivo })

        const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
        // El servicio no conoce el timezone del venue (F3) — se calcula aquí y se agrega al
        // objeto que se devuelve, para que quien lea `preview` tenga la fecha local sin tener
        // que parsear el mensaje.
        const fechaLocal = formatInTimeZone(preview.createdAt, venue?.timezone ?? DEFAULT_TIMEZONE, 'dd/MM/yyyy')

        // F3: nunca decir «cobrada» de una venta que no se ha cobrado — el monto y la palabra
        // dependen de `paymentStatus`, no del total de la orden.
        const montoTexto =
          preview.paymentStatus === 'PAID'
            ? `pagada $${preview.paidAmountMxn.toFixed(2)}`
            : `sin cobrar (total $${preview.totalMxn.toFixed(2)})`
        const queHace =
          `Esto marcará la venta #${preview.orderNumber} (${montoTexto}, ${fechaLocal}) con el IVA YA incluido en el precio. ` +
          'Con eso podrá facturarse con el IVA de cada producto. No emite ni cancela ninguna factura.'
        const huellaVista = `${preview.version}:${preview.huella}`

        // C2 · OF-2 (T9 N-1): quien manda version/huella de una vista ANTERIOR en el paso 1 (el rodeo viejo) no confirma en silencio contra
        // la venta de ahora: se le dice que cambió, con la vista nueva y sin token.
        if ((vista.version !== undefined && vista.version !== preview.version) || (vista.huella && vista.huella !== preview.huella)) {
          return text({
            ok: false,
            preview: { ...preview, fechaLocal },
            error: `La venta cambió desde la vista previa que mandaste (version: ${vista.version ?? '—'}). No se hizo nada: revisa esta vista nueva y, si sigue siendo correcto, pide la vista previa otra vez con el motivo y sin version ni huella.`,
          })
        }

        // Sin motivo no se ofrece una confirmación que no podría terminar (el motivo no se puede agregar en el paso 2): se pide.
        if (!motivo || !motivo.trim()) {
          return text({
            ok: false,
            needsInput: true,
            field: 'motivo',
            preview: { ...preview, fechaLocal },
            question: 'Para confirmar, ¿por qué se sabe que esta venta cobró el IVA incluido?',
            message: `${queHace} Para confirmar, pide la vista previa otra vez con un motivo.`,
          })
        }
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { ...preview, fechaLocal },
          // El catálogo copia este campo a confirmationArguments: el token queda atado a la versión y la huella que se vieron.
          expectedSourceFingerprint: huellaVista,
          confirmationArgs: argsDeConfirmacion(args, { expectedSourceFingerprint: huellaVista }),
          message: `${queHace} Se confirmará con version: ${preview.version} y huella: "${preview.huella}". ${INSTRUCCION_DE_CONFIRMACION}`,
        })
      }

      if (vista.version === undefined) {
        return text({
          ok: false,
          error: 'Falta version: pide la vista previa primero (sin confirm) y usa sus confirmationArgs tal cual.',
        })
      }
      if (!motivo || !motivo.trim()) {
        return text({ ok: false, error: 'Falta motivo: di en una frase por qué se sabe que esta venta cobró el IVA incluido.' })
      }

      // F9: si el servicio lanza (p. ej. la escritura de auditoría revienta por FK, o se cae la
      // conexión a media transacción), el tool no debe tronar — responde ok:false, como hace
      // `emit_refund_credit_note` arriba.
      let result: Awaited<ReturnType<typeof confirmarContratoIvaIncluido>>
      try {
        result = await confirmarContratoIvaIncluido({
          venueId,
          orderId,
          versionVista: vista.version,
          huellaVista: vista.huella,
          staffId: scope.staffId,
          motivo,
        })
      } catch (err) {
        logger.error('[mcp] confirm_order_price_contract: fallo inesperado al confirmar el contrato', {
          venueId,
          orderId,
          error: (err as Error).message,
        })
        return text({ ok: false, error: 'No se pudo confirmar el contrato de precio de esta venta. Intenta de nuevo.' })
      }
      if (!result.ok) return text({ ok: false, error: result.message })

      await auditMcpWrite(scope, {
        action: 'ORDER_PRICE_CONTRACT_CONFIRMED_MCP',
        entity: 'Order',
        entityId: orderId,
        venueId,
        data: { motivo, version: vista.version },
      })
      return text({ ok: true })
    },
  )
}
