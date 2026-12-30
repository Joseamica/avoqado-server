import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

import { getBankAndCashSummary, getBusinessSummary, getIncomeStatement } from '@/services/dashboard/accounting.dashboard.service'
import { createAccount, getCatalog, resolveScopeOrNull, seedBaseChart } from '@/services/fiscal/chartOfAccounts.service'
import { getMappings, setMapping } from '@/services/fiscal/accountMapping.service'
import { createManualEntry, listEntries } from '@/services/fiscal/journalEntry.service'
import { currentPeriod, getTrialBalance } from '@/services/fiscal/trialBalance.service'
import { getAccountingReports } from '@/services/fiscal/accountingReports.service'
import { getIvaCashflow } from '@/services/fiscal/ivaFlujo.service'
import { getAccountLedger } from '@/services/fiscal/accountLedger.service'
import { generatePoliciesForVenue } from '@/services/fiscal/autoPosting.service'
import { createExpense, importExpenseFromXml, listExpenses, compradoCents } from '@/services/fiscal/expense.service'
import { FORMAS_DE_PAGO_SAT } from '@/services/fiscal/satCatalog'
import { generateExpensePoliciesForVenue, markExpensePaid } from '@/services/fiscal/expensePosting.service'
import { getDiot } from '@/services/fiscal/diot.service'
import { getAccountsPayableAging } from '@/services/fiscal/accountsPayable.service'
import { getCatalogoXml, getBalanzaXml, getPolizasXml } from '@/services/fiscal/contabilidadElectronica.service'
import { getIsrProvisional } from '@/services/fiscal/isr.service'
import { getSalesRetention, setSalesRetention } from '@/services/fiscal/salesRetention.service'
import { setFiscalLoss } from '@/services/fiscal/fiscalLoss.service'
import {
  getProfitCoefficient,
  huellaDelCoeficiente,
  setProfitCoefficient,
  validarCoeficiente,
} from '@/services/fiscal/profitCoefficient.service'
import AppError from '@/errors/AppError'
import {
  disposeFixedAsset,
  listAssetTypes,
  listFixedAssets,
  registerFixedAsset,
  updateFixedAsset,
} from '@/services/fiscal/fixedAsset.service'
import { generateDepreciationForVenue } from '@/services/fiscal/fixedAssetDepreciation.service'
import {
  corridaConSuPoliza,
  createEmployee,
  listEmployees,
  type NominaPorGuardar,
  runPayroll,
  type RunPayrollResult,
} from '@/services/fiscal/nomina.service'
import { getFiscalReadiness } from '@/services/fiscal/fiscalReadiness.service'
import { contabilidadPausada, MOTIVO_CONTABILIDAD_IVA_MIXTO } from '@/services/fiscal/exclusionContable'
import { estadoIvaPorProducto } from '@/services/fiscal/encendidoIva.service'
import { listarExcluidasDeLaGlobal } from '@/services/fiscal/cfdiGlobal.service'
import { enLista } from '@/services/credits/coberturaDelSaldo'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { listStatements } from '@/services/dashboard/bankReconciliation.service'
import { closePeriod, isPeriodLocked, listPeriodLocks, reopenPeriod } from '@/services/fiscal/accountingPeriodLock.service'
import type { McpScope } from '../scope'
import { auditMcpWrite } from '../audit'
import { createGuard } from '../guard'
import { isUserFacingError } from '../instrument'
import { planGateMessage } from '../planGate'
import { cayoEnOtro } from '../loQueSeVio'
import { text } from '../respond'

/**
 * Plan 6b (D20): cuántas ventas del último periodo cerrado quedaron fuera de la factura global. Sólo con UN emisor (con varios RFC, el
 * asistente usa `global_invoice_excluded_sales` y elige); una falla del listado no tumba el diagnóstico.
 */
async function ventasFueraDeLaGlobal(venueId: string) {
  try {
    const emisores = await prisma.fiscalEmisor.findMany({ where: { venueId }, select: { id: true }, take: 2 })
    if (emisores.length !== 1) return null
    const fuera = await listarExcluidasDeLaGlobal({ venueId, emisorId: emisores[0].id, now: new Date(), limite: 1 })
    return { periodo: fuera.periodo, totales: fuera.totales, globalApagada: fuera.globalApagada }
  } catch (err) {
    // T9-a: sin rastro, una falla de esquema se confundiría con «0 o varios emisores» (también `null`).
    logger.warn('[MCP] fiscal_readiness: no se pudieron contar las ventas fuera de la global', { venueId, error: (err as Error).message })
    return null
  }
}

/** Centavos enteros → pesos con 2 decimales (para lectura humana/LLM). */
const pesos = (cents: number): number => Math.round(cents) / 100
const alMediodia = (dia: string) => new Date(`${dia}T12:00:00Z`)
const esFecha = (dia: string) => !isNaN(alMediodia(dia).getTime()) && alMediodia(dia).toISOString().startsWith(dia)
const diaLargo = (dia: string) => new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: 'UTC' }).format(alMediodia(dia))
const mesLargo = (mes: string) =>
  new Intl.DateTimeFormat('es-MX', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(alMediodia(`${mes}-01`))
const cuantas = (n: number) => `${n} ${n === 1 ? 'persona' : 'personas'}`

/**
 * Mapa de IVA por tasa (clave = tasa string "0.16"/"0.08", valor en centavos) → objeto legible
 * con la tasa como porcentaje y el monto en pesos: `{ "16%": 160, "8%": 80 }`. La declaración de
 * IVA reporta cada tasa por separado, por eso el MCP lo expone desglosado, no solo el total.
 */
const porTasa = (map: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(map).map(([rate, cents]) => [`${Math.round(Number(rate) * 100)}%`, pesos(cents)]))

/** Plan 4b · las bases fuera del 16/8 (en pesos): tasa 0, exenta, no objeto, y todo el ingreso sin IVA. */
const basesAparte = (r: {
  tasa0BaseCents?: number
  exentoBaseCents?: number
  noObjetoBaseCents?: number
  ingresosSinIvaCents?: number
  taxableBaseCents: number
}) => ({
  baseTasa0: pesos(r.tasa0BaseCents ?? 0),
  baseExenta: pesos(r.exentoBaseCents ?? 0),
  baseNoObjeto: pesos(r.noObjetoBaseCents ?? 0),
  ingresoSinIva: pesos(r.ingresosSinIvaCents ?? r.taxableBaseCents),
})

/** A cuántas personas nombra el mensaje de la nómina; todas van siempre en `preview.personas`. */
const EN_EL_MENSAJE_DE_NOMINA = 10
/** Lo que hoy impide registrar la póliza de una nómina, en llano; `null` si nada. */
async function porQueNoEntraLaPoliza({ organizationId, rfc, fechaPago }: NominaPorGuardar): Promise<string | null> {
  if (await contabilidadPausada(organizationId)) return MOTIVO_CONTABILIDAD_IVA_MIXTO
  const mes = fechaPago.slice(0, 7)
  return (await isPeriodLocked(organizationId, rfc, mes))
    ? `La contabilidad de ${mesLargo(mes)} está cerrada: primero hay que abrirla.`
    : null
}

const FORMA_PAGO_SAT =
  'Con qué se pagó, clave SAT de 2 dígitos: 01 efectivo, 02 cheque, 03 transferencia, 04 tarjeta de crédito, 28 tarjeta de débito, 05 monedero electrónico'
const formaPagoSat = z.string().refine(f => FORMAS_DE_PAGO_SAT.has(f), 'Usa la clave SAT de 2 dígitos con que se pagó: "01" es efectivo.')
const FALTA_FORMA_DE_PAGO = {
  ok: false,
  faltaFormaDePago: true,
  error:
    'No se guardó nada: falta con qué se pagó (formaPago). Pregúntaselo al usuario, no lo supongas: el efectivo sale de la caja y lo demás, del banco. En efectivo, si pasa de $2,000 o es combustible, dile antes de guardarlo que no es deducible y que su IVA no se acredita.',
}
const compradoA = (tasa: string) =>
  z.number().int().min(0).optional().describe(`Cuánto se compró ${tasa}, sin IVA, en centavos enteros (la DIOT lo pide)`)
const FALTA_TASA_DE_IVA = {
  ok: false,
  faltaTasaDeIva: true,
  error:
    'No se guardó nada: el IVA no es el 16 % de toda la compra. Pregúntale al usuario cuánto compró a cada tasa, no lo supongas, y mándalo sin IVA en iva16BaseCents, iva8BaseCents (frontera), iva0BaseCents (alimentos, medicinas), exentoBaseCents y noObjetoBaseCents (no causa IVA). Entre todas suman la compra: subtotal − descuento + IEPS. En gasolina, la base del IVA que trae la factura va en iva16BaseCents (o en iva8BaseCents si es de frontera) y el resto en noObjetoBaseCents, porque parte del IEPS no causa IVA.',
}

export function registerAccountingTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'accounting_income_statement',
    'Estado de resultados (ingresos) de un local en un periodo — Capa A, gerencial (no fiscal). Devuelve: ventas brutas, devoluciones, ingreso neto cobrado, base gravable e IVA trasladado (precios IVA-incluido). La base gravable es la de 16 %, 8 % y 0 %; lo exento y lo no objeto de IVA se reportan aparte (baseExenta, baseNoObjeto). Si una venta o devolución mezcla productos de distinto IVA y no se sabe a qué producto le tocó un descuento o una devolución, o viene de un sistema que no dice si su precio ya incluía el IVA, su IVA se calcula en proporción; movimientosConIvaAproximado dice cuántos fueron (0 = todo se pudo atribuir; null = no se sabe). El IVA se calcula por tasa sobre lo cobrado y puede diferir por centavos del desglose de las facturas. También: propinas (informativas, NO son ingreso) y conteo de ventas. Responde "¿cuánto gané este mes/periodo?". Pasa venueId y el rango from/to en formato YYYY-MM-DD (zona horaria del local).',
    {
      venueId: z.string().describe('Local a reportar (debe estar en tu alcance)'),
      from: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha inicial YYYY-MM-DD (zona del local)'),
      to: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha final YYYY-MM-DD (zona del local)'),
    },
    async ({ venueId, from, to }) => {
      guard.venueFilter(venueId) // lanza ScopeError si el venue está fuera de alcance
      guard.requirePermission('accounting:read', venueId) // mismo gate que el dashboard

      const data = await getIncomeStatement(venueId, { from, to })

      return text({
        venue: data.venueName,
        venueId: data.venueId,
        currency: data.currency,
        timezone: data.timezone,
        period: data.period,
        ivaRateAssumed: data.taxRateAssumed,
        ingresos: {
          ventasBrutas: pesos(data.revenue.grossSalesCents),
          devoluciones: pesos(data.revenue.refundsCents),
          ingresoNeto: pesos(data.revenue.netRevenueCents),
          baseGravable: pesos(data.revenue.taxableBaseCents),
          ivaTrasladado: pesos(data.revenue.ivaCents),
          ivaPorTasa: porTasa(data.revenue.taxByRate), // IVA por tasa (16 %/8 %); tasa 0, exento y no objeto no llevan IVA
          ...basesAparte(data.revenue),
          movimientosConIvaAproximado: data.revenue.movimientosConIvaAproximado ?? null, // conteo (no dinero); null = no se sabe
        },
        // Subconjunto que SÍ entra a los libros fiscales (respeta los toggles: efectivo/merchant excluidos).
        // `ingresos` arriba es el TOTAL gerencial; esto es lo que realmente se declara.
        ingresoFiscal: {
          ingresoNeto: pesos(data.fiscalRevenue.netRevenueCents),
          baseGravable: pesos(data.fiscalRevenue.taxableBaseCents),
          ivaTrasladado: pesos(data.fiscalRevenue.ivaCents),
          ivaPorTasa: porTasa(data.fiscalRevenue.taxByRate),
          ...basesAparte(data.fiscalRevenue),
          movimientosConIvaAproximado: data.fiscalRevenue.movimientosConIvaAproximado ?? null, // conteo; null = no se sabe
        },
        propinas: pesos(data.tips.totalCents),
        metricas: {
          ventas: data.metrics.salesCount,
          devoluciones: data.metrics.refundCount,
          ticketPromedio: pesos(data.metrics.averageTicketCents),
        },
      })
    },
  )

  server.tool(
    'accounting_business_summary',
    'Resumen del negocio (Capa A, gerencial — portada de Contabilidad) de un local en un periodo. Reúne: ingreso neto cobrado (base + IVA), facturación del periodo (CFDIs timbrados, % del ingreso ya facturado y cuánto falta por facturar), cómo cobró (efectivo/caja vs banco/electrónico), comisiones de procesamiento, propinas y el estatus de la conciliación bancaria. Responde "¿cómo me fue este mes/periodo?". Si una venta o devolución mezcla productos de distinto IVA y no se sabe a qué producto le tocó un descuento o una devolución, o viene de un sistema que no dice si su precio ya incluía el IVA, su IVA se calcula en proporción; movimientosConIvaAproximado dice cuántos fueron (0 = todo se pudo atribuir; null = no se sabe). El IVA se calcula por tasa sobre lo cobrado y puede diferir por centavos del desglose de las facturas. Pasa venueId y el rango from/to en formato YYYY-MM-DD (zona horaria del local).',
    {
      venueId: z.string().describe('Local a reportar (debe estar en tu alcance)'),
      from: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha inicial YYYY-MM-DD (zona del local)'),
      to: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha final YYYY-MM-DD (zona del local)'),
    },
    async ({ venueId, from, to }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)

      const d = await getBusinessSummary(venueId, { from, to })
      return text({
        venue: d.venueName,
        venueId: d.venueId,
        currency: d.currency,
        period: d.period,
        ingresos: {
          ventasBrutas: pesos(d.revenue.grossSalesCents),
          devoluciones: pesos(d.revenue.refundsCents),
          ingresoNeto: pesos(d.revenue.netRevenueCents),
          baseGravable: pesos(d.revenue.taxableBaseCents),
          ivaTrasladado: pesos(d.revenue.ivaCents),
          ivaPorTasa: porTasa(d.revenue.taxByRate), // IVA por tasa (16 %/8 %); tasa 0, exento y no objeto no llevan IVA
          ...basesAparte(d.revenue),
          movimientosConIvaAproximado: d.revenue.movimientosConIvaAproximado ?? null, // conteo (no dinero); null = no se sabe
        },
        facturacion: {
          cfdisTimbrados: d.invoicing.stampedCount,
          nominativos: d.invoicing.nominativeCount,
          globales: d.invoicing.globalCount,
          totalFacturado: pesos(d.invoicing.invoicedApproxCents),
          sinFacturar: pesos(d.invoicing.uninvoicedApproxCents),
          porcentajeFacturado: d.invoicing.invoicedPct,
        },
        cobro: {
          efectivo: pesos(d.collection.cashCents),
          electronico: pesos(d.collection.electronicCents),
          porcentajeEfectivo: d.collection.cashPct,
        },
        comisiones: pesos(d.costs.processingFeesCents),
        ingresoMenosComisiones: pesos(d.result.netAfterFeesCents),
        costoDeVentas: pesos(d.result.cogsCents), // COGS: costo del inventario consumido (FIFO)
        utilidadBruta: pesos(d.result.grossProfitCents), // ingreso neto − costo de ventas (NO resta gastos/nómina)
        propinas: pesos(d.tips.totalCents),
        conciliacionBancaria: {
          estadosDeCuenta: d.reconciliation.statements,
          movimientos: d.reconciliation.lineCount,
          conciliados: d.reconciliation.matchedCount,
        },
        metricas: {
          ventas: d.metrics.salesCount,
          devoluciones: d.metrics.refundCount,
          ticketPromedio: pesos(d.metrics.averageTicketCents),
        },
      })
    },
  )

  server.tool(
    'accounting_banks_summary',
    'Bancos y cajas (Capa A) de un local en un periodo: cuánto entró por cada forma de cobro (efectivo, tarjetas, transferencias, monederos, cripto…), separando lo que se quedó en CAJA (efectivo) de lo que va al BANCO (electrónico, neto de comisiones). Responde "¿cuánto tengo en efectivo y cuánto me deposita el banco?". Pasa venueId y el rango from/to en formato YYYY-MM-DD (zona horaria del local).',
    {
      venueId: z.string().describe('Local a reportar (debe estar en tu alcance)'),
      from: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha inicial YYYY-MM-DD (zona del local)'),
      to: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha final YYYY-MM-DD (zona del local)'),
    },
    async ({ venueId, from, to }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)

      const d = await getBankAndCashSummary(venueId, { from, to })
      return text({
        venue: d.venueName,
        venueId: d.venueId,
        currency: d.currency,
        period: d.period,
        cuentas: d.accounts.map(a => ({
          cuenta: a.key,
          tipo: a.kind === 'cash' ? 'caja' : 'banco',
          metodos: a.methods,
          entradas: pesos(a.inflowCents),
          ventas: a.count,
        })),
        totales: {
          efectivoCaja: pesos(d.totals.cashInflowCents),
          electronicoBruto: pesos(d.totals.electronicInflowCents),
          propinaElectronica: pesos(d.totals.electronicTipsCents),
          comisiones: pesos(d.totals.feesCents),
          netoAlBanco: pesos(d.totals.netToBankCents),
        },
        conciliacionBancaria: {
          estadosDeCuenta: d.reconciliation.statements,
          movimientos: d.reconciliation.lineCount,
          conciliados: d.reconciliation.matchedCount,
        },
      })
    },
  )

  server.tool(
    'chart_of_accounts',
    'Catálogo de cuentas (contabilidad fiscal, Capa B — PREMIUM, bundle con CFDI) de un local: las cuentas contables con su código agrupador del SAT (c_CuentasSAT / Anexo 24), tipo (activo/pasivo/capital/ingreso/costo/gasto), naturaleza (deudora/acreedora) y jerarquía. Responde "¿qué cuentas tengo en mi contabilidad?". Si el local aún no tiene RFC/emisor fiscal devuelve needsFiscalSetup. Pasa venueId.',
    {
      venueId: z.string().describe('Local a reportar (debe estar en tu alcance)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El catálogo de cuentas (contabilidad fiscal)')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const catalog = await getCatalog(venueId)
      if (catalog.needsFiscalSetup) {
        return text({ ok: true, needsFiscalSetup: true, mensaje: 'Este local aún no tiene RFC/emisor fiscal configurado.' })
      }
      return text({
        ok: true,
        rfc: catalog.rfc,
        sembrado: catalog.seeded,
        totalCuentas: catalog.accounts.length,
        cuentas: catalog.accounts.map(a => ({
          codigo: a.code,
          nombre: a.name,
          codigoAgrupadorSat: a.satGroupingCode,
          tipo: a.type,
          naturaleza: a.nature,
          nivel: a.level,
          afectable: a.isPostable,
          activa: a.isActive,
        })),
      })
    },
  )

  server.tool(
    'seed_chart_of_accounts',
    'Genera (siembra) el catálogo de cuentas BASE de un local, ya mapeado al código agrupador del SAT y adaptado a su giro. Idempotente: solo inserta las cuentas que falten, NUNCA sobrescribe lo que el usuario editó. Úsalo cuando el local aún no tiene catálogo (chart_of_accounts → sembrado:false). Escritura: requiere permiso accounting:manage y la feature CFDI (PREMIUM). Pasa venueId.',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId) // write gate
      const gate = await planGateMessage(venueId, 'CFDI', 'El catálogo de cuentas (contabilidad fiscal)')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const result = await seedBaseChart(venueId, { staffId: scope.staffId }) // el servicio se auto-audita
      return text({ ok: true, rfc: result.rfc, totalCuentas: result.accounts.length })
    },
  )

  server.tool(
    'add_ledger_account',
    'Agrega UNA cuenta nueva al catálogo de cuentas de un local. La naturaleza (deudora/acreedora) se asigna sola por el tipo; si das un código padre, la subcuenta hereda el tipo del padre. Escritura: requiere permiso accounting:manage y la feature CFDI (PREMIUM). Pasa venueId, code (NumCta SAT, p.ej. "102.01.01"), name, satGroupingCode (código agrupador) y type; opcionalmente parentCode y nature.',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      code: z.string().describe('Número de cuenta SAT, p.ej. 102.01.01'),
      name: z.string().describe('Nombre de la cuenta'),
      satGroupingCode: z.string().describe('Código agrupador del SAT, p.ej. 102'),
      type: z.enum(['ACTIVO', 'PASIVO', 'CAPITAL', 'INGRESO', 'COSTO', 'GASTO', 'ORDEN']).describe('Tipo de cuenta'),
      parentCode: z.string().optional().describe('Código de la cuenta padre (opcional; omite para cuenta de mayor)'),
      nature: z.enum(['DEUDORA', 'ACREEDORA']).optional().describe('Naturaleza (opcional; default por tipo)'),
    },
    async ({ venueId, code, name, satGroupingCode, type, parentCode, nature }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId) // write gate
      const gate = await planGateMessage(venueId, 'CFDI', 'El catálogo de cuentas (contabilidad fiscal)')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const a = await createAccount(
        venueId,
        { code, name, satGroupingCode, type, parentCode: parentCode ?? null, nature },
        { staffId: scope.staffId },
      )
      return text({
        ok: true,
        cuenta: {
          codigo: a.code,
          nombre: a.name,
          codigoAgrupadorSat: a.satGroupingCode,
          tipo: a.type,
          naturaleza: a.nature,
          nivel: a.level,
          afectable: a.isPostable,
        },
      })
    },
  )

  server.tool(
    'account_mapping',
    'Configuración contable (Capa B fiscal, PREMIUM): el mapa "tipo de movimiento → cuenta del catálogo" que hace que el sistema postee los asientos solo (ventas, costo de venta, comisiones, propinas por pagar, IVA, gastos, retenciones, etc.). Devuelve los 24 movimientos con la cuenta que tienen asignada (o sin asignar). Responde "¿a qué cuenta cae cada cosa?". Pasa venueId.',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La configuración contable')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await getMappings(venueId)
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: r.rfc,
        catalogoSembrado: r.catalogSeeded,
        mapeos: r.mappings.map(m => ({
          movimiento: m.movementType,
          concepto: m.label,
          cuenta: m.account ? `${m.account.code} ${m.account.name}` : null,
          cuentaDefault: m.defaultCode,
        })),
      })
    },
  )

  server.tool(
    'set_account_mapping',
    'Reasigna UN movimiento contable a una cuenta del catálogo (Configuración contable, PREMIUM). Solo se puede mapear a cuentas afectables (hojas). Escritura: requiere accounting:manage + feature CFDI. Pasa venueId, movementType (p.ej. SALES_REVENUE, COST_OF_GOODS_SOLD) y ledgerAccountId (o null para limpiar).',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      movementType: z.string().describe('Tipo de movimiento, p.ej. SALES_REVENUE / COST_OF_GOODS_SOLD'),
      ledgerAccountId: z.string().nullable().describe('Id de la cuenta del catálogo (o null para dejar sin asignar)'),
    },
    async ({ venueId, movementType, ledgerAccountId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId) // write gate
      const gate = await planGateMessage(venueId, 'CFDI', 'La configuración contable')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const row = await setMapping(venueId, movementType, ledgerAccountId, { staffId: scope.staffId })
      return text({
        ok: true,
        mapeo: {
          movimiento: row.movementType,
          concepto: row.label,
          cuenta: row.account ? `${row.account.code} ${row.account.name}` : null,
        },
      })
    },
  )

  server.tool(
    'journal_entries',
    'Libro diario — las pólizas (asientos de doble partida) de un local (Capa B fiscal, PREMIUM). Cada póliza está balanceada (Σcargo = Σabono). Devuelve folio, fecha, concepto, total y sus líneas (cuenta, cargo, abono). Responde "¿qué asientos tengo?". Pasa venueId y opcionalmente period (YYYY-MM).',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional)'),
    },
    async ({ venueId, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El libro diario')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await listEntries(venueId, { period })
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: r.rfc,
        polizas: r.entries.map(e => ({
          folio: e.folio,
          fecha: e.date,
          tipo: e.type,
          origen: e.source,
          concepto: e.concept,
          total: pesos(e.totalDebitCents),
          lineas: e.lines.map(l => ({
            cuenta: `${l.accountCode} ${l.accountName}`,
            cargo: pesos(l.debitCents),
            abono: pesos(l.creditCents),
          })),
        })),
      })
    },
  )

  server.tool(
    'add_journal_entry',
    'Crea una póliza MANUAL (asiento de doble partida) en el libro diario (Capa B, PREMIUM). DEBE cuadrar: Σcargo = Σabono (en centavos enteros) y cada cuenta debe ser afectable. Escritura: requiere accounting:manage + feature CFDI. Pasa venueId, date (AAAA-MM-DD), concept y lines (≥2; cada una con ledgerAccountId y UNO de debitCents/creditCents > 0).',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha del asiento AAAA-MM-DD'),
      concept: z.string().describe('Concepto / descripción de la póliza'),
      lines: z
        .array(
          z.object({
            ledgerAccountId: z.string(),
            debitCents: z.number().int().min(0).describe('Cargo en centavos enteros (0 si es abono)'),
            creditCents: z.number().int().min(0).describe('Abono en centavos enteros (0 si es cargo)'),
            description: z.string().optional(),
          }),
        )
        .min(2)
        .describe('Líneas de la póliza (mínimo 2; Σcargo = Σabono)'),
    },
    async ({ venueId, date, concept, lines }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId) // write gate
      const gate = await planGateMessage(venueId, 'CFDI', 'El libro diario')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const e = await createManualEntry(venueId, { date, concept, lines }, { staffId: scope.staffId })
      return text({
        ok: true,
        poliza: { folio: e.folio, fecha: e.date, concepto: e.concept, total: pesos(e.totalDebitCents), lineas: e.lines.length },
      })
    },
  )

  server.tool(
    'trial_balance',
    'Balanza de comprobación de un local para un periodo (Capa B fiscal, PREMIUM). Sale de las pólizas: por cuenta da saldo inicial, cargos, abonos y saldo final, y verifica el CUADRE (Σcargos=Σabonos y saldo deudor=saldo acreedor). Responde "¿cuadra mi contabilidad este mes?". Pasa venueId y opcionalmente period (YYYY-MM; default = mes actual).',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
    },
    async ({ venueId, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La balanza de comprobación')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const b = await getTrialBalance(venueId, period || currentPeriod())
      if (b.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: b.rfc,
        periodo: b.period,
        cuadra: b.balanced.movements && b.balanced.balances,
        totales: {
          cargos: pesos(b.totals.debeCents),
          abonos: pesos(b.totals.haberCents),
          saldoFinalDeudor: pesos(b.totals.saldoFinalDeudorCents),
          saldoFinalAcreedor: pesos(b.totals.saldoFinalAcreedorCents),
        },
        cuentas: b.rows.map(r => ({
          cuenta: `${r.code} ${r.name}`,
          saldoInicial: pesos(r.saldoInicialCents),
          cargos: pesos(r.debeCents),
          abonos: pesos(r.haberCents),
          saldoFinal: pesos(r.saldoFinalCents),
        })),
      })
    },
  )

  server.tool(
    'account_ledger',
    'Auxiliar de cuenta (libro mayor por cuenta, Capa B fiscal, PREMIUM): el DRILL-DOWN de la balanza. Para UNA cuenta y un periodo da el saldo inicial, cada movimiento (fecha, folio, concepto, cargo, abono) con su SALDO CORRIDO, y el saldo final. Responde "¿qué movimientos tuvo la cuenta de Bancos este mes?". Mismo universo que la balanza (sólo pólizas posteadas). Pasa venueId, accountCode (p.ej. "102.01") y opcionalmente period (YYYY-MM; default mes actual).',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      accountCode: z.string().describe('Código de la cuenta a auditar, p.ej. 102.01'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
    },
    async ({ venueId, accountCode, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El auxiliar de cuenta')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await getAccountLedger(venueId, accountCode, period || currentPeriod())
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      if (r.notFound) return text({ ok: false, notFound: true, error: `No existe la cuenta ${accountCode} en el catálogo.` })
      return text({
        ok: true,
        rfc: r.rfc,
        periodo: r.period,
        cuenta: `${r.account!.code} ${r.account!.name}`,
        saldoInicial: pesos(r.saldoInicialCents),
        cargos: pesos(r.totalDebeCents),
        abonos: pesos(r.totalHaberCents),
        saldoFinal: pesos(r.saldoFinalCents),
        movimientos: r.movements.map(m => ({
          fecha: m.date,
          folio: m.folio,
          concepto: m.description || m.concept,
          cargo: pesos(m.debitCents),
          abono: pesos(m.creditCents),
          saldo: pesos(m.saldoCents),
        })),
      })
    },
  )

  server.tool(
    'accounting_reports',
    'Reportes contables fiscales de un local (Capa B, PREMIUM): Estado de resultados del ejercicio (ingresos − costos − gastos = utilidad/pérdida) + Balance general al cierre (activo = pasivo + capital). Salen de las pólizas. Responde "¿cuánto gané según mis libros?" y "¿cómo está mi balance?". Pasa venueId y opcionalmente period (YYYY-MM; default = mes actual).',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
    },
    async ({ venueId, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'Los reportes contables')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await getAccountingReports(venueId, period || currentPeriod())
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      const is = r.incomeStatement
      const bs = r.balanceSheet
      return text({
        ok: true,
        rfc: r.rfc,
        periodo: r.period,
        estadoDeResultados: {
          ingresos: pesos(is.ingresos.totalCents),
          costos: pesos(is.costos.totalCents),
          utilidadBruta: pesos(is.utilidadBrutaCents),
          gastos: pesos(is.gastos.totalCents),
          resultado: pesos(is.resultadoCents),
        },
        balanceGeneral: {
          activo: pesos(bs.activo.totalCents),
          pasivo: pesos(bs.pasivo.totalCents),
          capital: pesos(bs.capital.totalCents),
          resultadoDelEjercicio: pesos(bs.resultadoEjercicioCents),
          resultadoEjerciciosAnteriores: pesos(bs.resultadoEjerciciosAnterioresCents),
          cuadra: bs.balanced,
        },
      })
    },
  )

  server.tool(
    'accounting_iva_cashflow',
    'IVA en flujo de efectivo de un contribuyente (Capa B, PREMIUM): el IVA del mes calculado sobre flujo (LIVA art 1-B), sumando TODOS los locales del mismo RFC. Da el IVA TRASLADADO COBRADO (ventas) MENOS el IVA ACREDITABLE (gastos pagados del Buzón de CFDIs) MENOS el IVA que le RETUVIERON sus clientes = IVA a pagar (o saldo a favor). Responde "¿cuánto IVA debo este mes?". Reporta APARTE el IVA que retuviste a proveedores (obligación a enterar): ese IVA no se acredita en el mes del pago, sino en el siguiente, cuando ya se enteró (LIVA 5-IV), y sólo el de gastos deducibles: lo que sí se acreditará es retenidoQueSeAcreditaElMesSiguiente. ivaAcreditablePagado ya incluye incluyeRetenidoDelMesAnterior y no incluye retenidoQueSeAcreditaElMesSiguiente; supone que las retenciones se enteraron a tiempo, dilo si no es 0. ⚠️ Sigue siendo preliminar: ivaRetenidoPorClientes es lo capturado en ESTE negocio (null = no se ha capturado y no se restó nada; se captura con set_sales_retention): si el RFC opera más de un negocio de Avoqado, las de los otros no están aquí. El IVA sale de la tasa de cada venta (16 %, 8 %, 0 %); lo exento y lo no objeto no llevan IVA y se reportan aparte. Si una venta o devolución mezcla productos de distinto IVA y no se sabe a qué producto le tocó un descuento o una devolución, o viene de un sistema que no dice si su precio ya incluía el IVA, su IVA se calcula en proporción; movimientosConIvaAproximado dice cuántos fueron (0 = todo se pudo atribuir; null = no se sabe). El IVA se calcula por tasa sobre lo cobrado y puede diferir por centavos del desglose de las facturas. devoluciones dice cuántas devoluciones hubo en el periodo (un conteo, no pesos; null = no se sabe). sinVentasRecuerdaDeclararEnCeros es true sólo si Avoqado no tiene nada de ese mes: ni ventas, ni devoluciones, ni gastos pagados, ni retenciones; antes de decirle que declare en ceros, pregúntale si tuvo algo por fuera. Pasa venueId y opcionalmente period (YYYY-MM; default = mes actual).',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
    },
    async ({ venueId, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El resumen de IVA en flujo de efectivo')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await getIvaCashflow(venueId, period || currentPeriod())
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: r.rfc,
        periodo: r.period,
        localesIncluidos: r.venueIds.length,
        ivaTrasladadoCobrado: pesos(r.ivaTrasladadoCobradoCents),
        ivaTrasladadoPorTasa: porTasa(r.ivaTrasladadoPorTasaCents), // desglose 16%/8% que pide la declaración
        baseGravable: pesos(r.baseGravableCents),
        baseTasa0: pesos(r.tasa0BaseCents ?? 0),
        baseExenta: pesos(r.exentoBaseCents ?? 0),
        baseNoObjeto: pesos(r.noObjetoBaseCents ?? 0),
        ivaAmparadoPorCfdiContraste: pesos(r.ivaAmparadoPorCfdiCents),
        ivaAcreditablePagado: r.acreditablePagadoCents === null ? null : pesos(r.acreditablePagadoCents),
        incluyeRetenidoDelMesAnterior: pesos(r.retenidoMesAnteriorCents ?? 0), // ya sumado en ivaAcreditablePagado
        retenidoQueSeAcreditaElMesSiguiente: pesos(r.retenidoPorAcreditarCents ?? 0), // aún no sumado
        ivaRetenidoPorClientes: r.retencionesCents === null ? null : pesos(r.retencionesCents), // null = sin capturar, no se restó
        ivaRetenidoAProveedores: r.ivaRetenidoTercerosCents === null ? null : pesos(r.ivaRetenidoTercerosCents),
        ivaAPagarPreliminar: pesos(r.ivaAPagarPreliminarCents),
        saldoAFavorDelPeriodo: pesos(r.saldoAFavorDelPeriodoCents),
        // Banderas de honestidad fiscal
        estimadoAl16Pct: r.computedAt16Percent, // false: IVA por tasa real (solo importe-libre/sin-taxRate cae al 16%)
        movimientosConIvaAproximado: r.movimientosConIvaAproximado ?? null, // conteo (no dinero); null = no se sabe
        devoluciones: r.refundCount ?? null, // conteo; null = no se sabe
        acreditableDisponible: r.acreditableDisponible,
        sinVentasRecuerdaDeclararEnCeros: r.zeroActivity,
        diotDisponible: r.diotDisponible,
        nota:
          'Ya descuenta tu IVA acreditable de gastos pagados (Buzón de CFDIs) y el IVA que te retuvieron tus clientes, si se capturó. El IVA retenido a proveedores se entera APARTE. De ése, sólo retenidoQueSeAcreditaElMesSiguiente se acredita el mes que sigue; lo retenido en gastos no deducibles, nunca. Lo del mes anterior que ya se sumó está en incluyeRetenidoDelMesAnterior. El libro diario y la DIOT llevan todo el IVA en el mes del pago, por eso pueden no ser iguales a este acreditable. Sigue siendo flujo de efectivo (cobrado/pagado), no facturado; el IVA se calcula por la tasa real de cada producto (16 %, 8 % o 0 %; exento y no objeto aparte). No lo uses como pago final sin tu contador.' +
          (r.rfcSpansMultipleOrgs
            ? ' Este RFC opera más de un negocio de Avoqado: el IVA que te retuvieron es sólo el capturado en éste.'
            : ''),
      })
    },
  )

  server.tool(
    'generate_journal_entries',
    'Posteo AUTOMÁTICO de pólizas (Capa B, PREMIUM, escritura): genera los asientos de doble partida del periodo desde los pagos COMPLETED del local (venta → banco/caja + ventas + IVA + propinas; devolución → contracuenta). Hace que el libro diario / balanza / reportes se llenen solos, sin captura manual. Es idempotente: re-correr no duplica. Responde "generá mis pólizas del mes". Pasa venueId y opcionalmente period (YYYY-MM; default mes actual). Requiere el catálogo + la configuración contable sembrados.',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
    },
    async ({ venueId, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El posteo automático de pólizas')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await generatePoliciesForVenue(venueId, { period: period || currentPeriod(), actorStaffId: scope.staffId })
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      if (r.missingMappings.length > 0)
        return text({
          ok: false,
          needsMapping: true,
          faltanMapeos: r.missingMappings,
          error: 'Faltan cuentas por asignar en Configuración contable antes de postear.',
        })
      return text({
        ok: true,
        periodo: r.period,
        pagosElegibles: r.candidates,
        polizasGeneradas: r.posted,
        yaEstaban: r.alreadyPosted,
        omitidos: r.skipped,
        // Tarjetas de regalo (spec §7, fase 1): venta de tarjetas y cobros con saldo, sin póliza; el contador los registra a mano.
        pendientesDeRevision: r.pendientesDeRevision,
        // D24: pagos con tarjeta cuya comisión todavía se calcula: no se postean hasta tenerla (la póliza quedaría sin comisión).
        esperanSuComision: r.pendientesDeCosto,
        comisionSinCalcular: r.costoSinCalcular,
        ...(r.pendientesDeCosto > 0
          ? {
              aviso:
                `${r.pendientesDeCosto} pago(s) con tarjeta todavía esperan que se calcule su comisión: no se postearon para no guardarlos sin ella. ` +
                'Vuelve a generar en unos minutos y saldrán con la comisión real; no cierres el mes hasta que salgan.' +
                (r.costoSinCalcular > 0
                  ? ` De esos, ${r.costoSinCalcular} tienen el cálculo de la comisión detenido: pide a soporte que lo revise.`
                  : ''),
            }
          : {}),
        // D16: pedidos cancelados cuya anulación espera que se reactive una cuenta de su póliza original (se anula con las mismas).
        ...(r.espejosPendientesPorCuentaInactiva
          ? {
              pedidosCanceladosSinAnular: r.espejosPendientesPorCuentaInactiva.pendientes,
              cuentasPorReactivar: r.espejosPendientesPorCuentaInactiva.cuentas,
              avisoCuentaInactiva:
                `${r.espejosPendientesPorCuentaInactiva.pendientes} pedido(s) cancelado(s) siguen sin anular en el libro: su póliza usa una cuenta ` +
                `que está inactiva (${r.espejosPendientesPorCuentaInactiva.cuentas.join(', ')}) y la anulación usa las mismas cuentas. ` +
                'Pide a soporte de Avoqado que la reactive y vuelve a generar: la anulación se escribe sola.',
            }
          : {}),
        // Costo de ventas del periodo (inventario consumido → cuenta de costo de ventas), si hubo consumo.
        costoDeVentas: r.cogsCents != null ? pesos(r.cogsCents) : 0,
        nota: 'Idempotente: re-correr no duplica. Devoluciones y voids se postean como contracuenta (402.01). El costo de ventas se agrega una vez por periodo (conviene generar al cierre del mes). Las tarjetas de regalo (su venta y lo pagado con saldo) no generan póliza por ahora: quedan en pendientesDeRevision para que tu contador las registre a mano.',
      })
    },
  )

  server.tool(
    'register_expense',
    'Registra un GASTO / CFDI recibido de un proveedor en el Buzón (Capa B fiscal, PREMIUM, escritura). Habilita tu IVA acreditable (cuando lo pagas), la DIOT y tus costos/gastos reales. En efectivo, si pasa de $2,000 o es combustible, no es deducible y su IVA no se acredita (LISR 27-III): díselo al usuario ANTES de registrarlo. Valida que el comprobante cuadre (subtotal − descuento + IVA + IEPS − retenciones = total) y deduplica por folio fiscal (UUID). Montos en CENTAVOS de PESOS mexicanos, enteros. Por defecto un PUE se marca pagado y entonces formaPago es obligatoria (con qué se pagó); pasa paid=false si aún no lo desembolsas, o metodoPago=PPD (se acredita al pagarlo). Si no todo se compró al 16 %, di cuánto a cada tasa (iva16BaseCents, iva8BaseCents, iva0BaseCents, exentoBaseCents, noObjetoBaseCents). Escritura: requiere accounting:manage + feature CFDI. Pasa venueId, proveedorRfc, proveedorNombre, fechaEmision (AAAA-MM-DD), subtotalCents, ivaCents y totalCents; opcional el resto.',
    {
      venueId: z.string().describe('Local que registra el gasto (debe estar en tu alcance)'),
      proveedorRfc: z.string().describe('RFC del proveedor (emisor del CFDI)'),
      proveedorNombre: z.string().describe('Razón social / nombre del proveedor'),
      fechaEmision: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha de emisión del CFDI AAAA-MM-DD'),
      subtotalCents: z.number().int().min(0).describe('Subtotal (base, sin IVA) en centavos enteros'),
      ivaCents: z.number().int().min(0).default(0).describe('IVA trasladado en centavos enteros'),
      totalCents: z.number().int().min(0).describe('Total del comprobante en centavos enteros'),
      descuentoCents: z.number().int().min(0).optional().describe('Descuento en centavos'),
      iepsCents: z.number().int().min(0).optional().describe('IEPS en centavos'),
      iva16BaseCents: compradoA('al 16 %'),
      iva8BaseCents: compradoA('al 8 % (frontera)'),
      iva0BaseCents: compradoA('a tasa 0 %'),
      exentoBaseCents: compradoA('exento'),
      noObjetoBaseCents: compradoA('que no causa IVA'),
      iva8Cents: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Sólo si la misma factura trae compras al 16 % y al 8 %: cuánto del IVA fue al 8 %, en centavos'),
      ivaComoEnLaFactura: z
        .boolean()
        .optional()
        .describe(
          'true sólo si el IVA no salió de lo comprado a cada tasa, o las compras no suman por centavos, y el usuario te confirmó que así viene en su factura; nunca lo supongas',
        ),
      ivaRetenidoCents: z.number().int().min(0).optional().describe('IVA retenido al proveedor en centavos'),
      isrRetenidoCents: z.number().int().min(0).optional().describe('ISR retenido al proveedor en centavos'),
      metodoPago: z.enum(['PUE', 'PPD']).optional().describe('PUE (pago en una exhibición) o PPD (parcialidades/diferido)'),
      formaPago: formaPagoSat
        .optional()
        .describe(`${FORMA_PAGO_SAT}. Obligatoria si ya se pagó; si el usuario no dijo con qué, pregúntaselo.`),
      categoria: z
        .enum(['COSTO_MERCANCIA', 'GASTO_GENERAL', 'ARRENDAMIENTO', 'COMBUSTIBLE', 'HONORARIOS', 'SERVICIOS', 'OTRO'])
        .optional()
        .describe('Categoría del gasto (rutea a su cuenta contable)'),
      fechaPago: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Fecha de pago AAAA-MM-DD (opcional; default = emisión para PUE)'),
      paid: z.boolean().optional().describe('¿Ya lo pagaste? default: PUE=sí, PPD=no'),
      deducible: z
        .boolean()
        .optional()
        .describe(
          '¿Es deducible? Omítelo salvo que el usuario lo pida expresamente: por default sí, menos en efectivo de más de $2,000 o combustible en efectivo (LISR 27-III)',
        ),
      ivaAcreditable: z.boolean().optional().describe('¿El IVA es acreditable? (default: igual que deducible; si no, va al costo)'),
      uuid: z.string().optional().describe('Folio fiscal (UUID) del CFDI, para deduplicar'),
      folio: z.string().optional().describe('Folio interno del comprobante'),
    },
    async args => {
      const { venueId } = args
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId) // write gate
      const gate = await planGateMessage(venueId, 'CFDI', 'El registro de gastos (Buzón de CFDIs)')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      if ((args.paid ?? args.metodoPago !== 'PPD') && !args.formaPago) return text(FALTA_FORMA_DE_PAGO)
      const dijoLaTasa = [args.iva16BaseCents, args.iva8BaseCents, args.iva0BaseCents, args.exentoBaseCents, args.noObjetoBaseCents].some(
        n => n !== undefined,
      )
      const comprado = compradoCents(args)
      if (!dijoLaTasa && Math.abs(args.ivaCents - Math.round(comprado * 0.16)) > 1) return text(FALTA_TASA_DE_IVA)
      const iva16BaseCents = dijoLaTasa ? (args.iva16BaseCents ?? 0) : comprado

      const e = await createExpense(venueId, { ...args, iva16BaseCents }, { staffId: scope.staffId })
      return text({
        ok: true,
        gasto: {
          id: e.id,
          proveedor: `${e.proveedorRfc} ${e.proveedorNombre}`,
          fechaEmision: e.fechaEmision,
          subtotal: pesos(e.subtotalCents),
          iva: pesos(e.ivaCents),
          compradoPorTasa: {
            '16%': pesos(e.iva16BaseCents ?? 0),
            '8%': pesos(e.iva8BaseCents ?? 0),
            '0%': pesos(e.iva0BaseCents),
            exento: pesos(e.exentoBaseCents),
          },
          total: pesos(e.totalCents),
          metodoPago: e.metodoPago,
          formaPago: e.formaPago,
          estatusPago: e.paymentStatus,
          periodoPago: e.paidPeriod,
          deducible: e.deducible,
          ivaAcreditable: e.ivaAcreditable,
        },
        ...(e.fixedAssetSuggestion
          ? {
              sugerenciaActivoFijo:
                'Por su importe, este gasto parece una INVERSIÓN (bien duradero). Si es equipo/mobiliario/vehículo, regístralo también con register_fixed_asset para depreciarlo "a plazos" (deducción de inversiones). Tú decides — nada se deprecia solo.',
            }
          : {}),
        nota: `${
          e.deducible && e.ivaAcreditable
            ? 'El IVA se vuelve acreditable cuando el gasto está PAGADO (cash-basis); lo que se le retuvo al proveedor, el mes siguiente al del pago.'
            : 'El IVA de este gasto no se acredita.'
        } Corre generate_expense_policies para postear su póliza.`,
      })
    },
  )

  server.tool(
    'import_expense_xml',
    'Importa un GASTO desde el XML de un CFDI 4.0 recibido de un proveedor (Buzón, Capa B fiscal, PREMIUM, escritura). Parsea el XML timbrado, valida que el RECEPTOR seas tú, y crea el gasto con su desglose de impuestos y folio fiscal — sin captura manual. Sólo acepta facturas en pesos: si está en otra moneda no la guarda y dice su total en pesos. Escritura: requiere accounting:manage + feature CFDI. Pasa venueId y el contenido del XML como texto.',
    {
      venueId: z.string().describe('Local que registra el gasto (debe estar en tu alcance)'),
      xml: z.string().describe('Contenido completo del XML del CFDI recibido'),
    },
    async ({ venueId, xml }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId) // write gate
      const gate = await planGateMessage(venueId, 'CFDI', 'La importación de gastos por XML')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const e = await importExpenseFromXml(venueId, xml, { staffId: scope.staffId })
      return text({
        ok: true,
        gasto: {
          id: e.id,
          proveedor: `${e.proveedorRfc} ${e.proveedorNombre}`,
          fechaEmision: e.fechaEmision,
          subtotal: pesos(e.subtotalCents),
          iva: pesos(e.ivaCents),
          impuestosLocales: pesos(e.impuestosLocalesCents), // hospedaje: va al costo, no es IVA
          retencionesLocales: pesos(e.retencionesLocalesCents),
          total: pesos(e.totalCents),
          metodoPago: e.metodoPago,
          formaPago: e.formaPago,
          estatusPago: e.paymentStatus,
          deducible: e.deducible,
          ivaAcreditable: e.ivaAcreditable,
          uuid: e.uuid,
        },
        nota: [
          'Importado del CFDI.',
          !e.deducible &&
            'Díselo al usuario: por pagarse en efectivo no es deducible (LISR 27-III), no baja el ISR y su IVA no se acredita.',
          e.metodoPago === 'PUE' &&
            e.paymentStatus !== 'PAID' &&
            'La factura no dice con qué se pagó, así que quedó pendiente: pregúntaselo al usuario y márcalo con mark_expense_paid.',
          e.comprobanteTipo === 'EGRESO'
            ? 'Es una nota de crédito: quedó registrada, pero Avoqado no le hace póliza ni la resta de tu IVA o tu ISR; díselo al usuario para que lo vea con su contador.'
            : 'Corre generate_expense_policies para postear su póliza.',
        ]
          .filter(Boolean)
          .join(' '),
      })
    },
  )

  server.tool(
    'expenses',
    'Lista los GASTOS / CFDIs recibidos del contribuyente (Buzón, Capa B fiscal, PREMIUM) de TODOS los locales del mismo RFC. Devuelve cada gasto (proveedor, fechas, montos, estatus de pago) y un resumen (conteo, total, IVA, base deducible) de TODOS los que cumplen el filtro. La lista va por páginas de 200: si viene nextCursor hay más; pásalo como cursor. Si al terminar juntaste menos que resumen.gastos, entró algo mientras leías: empieza otra vez. Responde "¿qué gastos registré este mes?". Pasa venueId y opcionalmente period (YYYY-MM, por fecha de emisión), paymentStatus o proveedorRfc.',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM por fecha de emisión (opcional)'),
      paymentStatus: z.enum(['UNPAID', 'PARTIALLY_PAID', 'PAID']).optional().describe('Filtra por estatus de pago'),
      proveedorRfc: z.string().optional().describe('Filtra por RFC de proveedor'),
      cursor: z.string().max(200).optional().describe('El nextCursor de la página anterior, con los mismos filtros'),
    },
    async ({ venueId, period, paymentStatus, proveedorRfc, cursor }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El Buzón de gastos')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await listExpenses(venueId, { period, paymentStatus, proveedorRfc, cursor })
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: r.rfc,
        resumen: {
          gastos: r.summary.count,
          total: pesos(r.summary.totalCents),
          iva: pesos(r.summary.ivaCents),
          baseDeducible: pesos(r.summary.deducibleCents),
        },
        gastos: r.expenses.map(e => ({
          id: e.id,
          proveedor: `${e.proveedorRfc} ${e.proveedorNombre}`,
          fechaEmision: e.fechaEmision,
          total: pesos(e.totalCents),
          iva: pesos(e.ivaCents),
          metodoPago: e.metodoPago,
          formaPago: e.formaPago,
          categoria: e.categoria,
          deducible: e.deducible,
          estatusPago: e.paymentStatus,
          posteado: e.posted,
        })),
        nextCursor: r.nextCursor,
        ...(r.nextCursor && {
          nota: 'El resumen ya incluye todos los gastos, pero esta lista no: faltan más. Pide la siguiente página con cursor = nextCursor.',
        }),
      })
    },
  )

  server.tool(
    'generate_expense_policies',
    'Posteo AUTOMÁTICO de las pólizas de GASTOS del periodo (Capa B, PREMIUM, escritura): genera el asiento de doble partida de cada CFDI recibido sin postear (gasto/costo + IVA acreditable o pendiente + retenciones + banco/caja o Proveedores). Si se pagó otro día que el de la factura son dos: la compra con la fecha de la factura y el pago con la suya. Idempotente: re-correr no duplica. Sólo procesa comprobantes tipo INGRESO. Responde "postea mis gastos del mes". Pasa venueId y opcionalmente period (YYYY-MM; default mes actual). Requiere catálogo + configuración contable sembrados.',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
    },
    async ({ venueId, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El posteo de pólizas de gastos')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await generateExpensePoliciesForVenue(venueId, { period: period || currentPeriod(), actorStaffId: scope.staffId })
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: r.missingMappings.length === 0,
        periodo: r.period,
        gastosCandidatos: r.candidates,
        polizasGeneradas: r.posted,
        yaEstaban: r.alreadyPosted,
        omitidos: r.skipped,
        faltanMapeos: r.missingMappings.length > 0 ? r.missingMappings : undefined,
        nota: 'Idempotente: re-correr no duplica. Sólo postea CFDIs INGRESO; notas de crédito y REP se omiten. Un gasto se omite si le falta una cuenta en Configuración contable.',
      })
    },
  )

  server.tool(
    'mark_expense_paid',
    'Marca un GASTO / CFDI recibido como PAGADO (Capa B fiscal, PREMIUM, escritura). El IVA se vuelve acreditable en el mes del pago (cash-basis; lo que se le retuvo al proveedor, en el mes siguiente) y entra a la DIOT; si el gasto ya estaba posteado en devengo (PPD), genera la póliza de pago (Proveedores→banco o caja, IVA pendiente→acreditable). En efectivo de más de $2,000, o combustible, deja de ser deducible y su IVA no se acredita (LISR 27-III). Escritura: requiere accounting:manage + feature CFDI. Pasa venueId, expenseId, fechaPago (AAAA-MM-DD) y formaPago; si el usuario no dijo con qué pagó, pregúntaselo, y si no será deducible avísale antes de guardarlo.',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      expenseId: z.string().describe('Id del gasto a marcar pagado'),
      fechaPago: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha de pago AAAA-MM-DD'),
      formaPago: formaPagoSat.optional().describe(`${FORMA_PAGO_SAT}. Efectivo sale de la caja; lo demás, del banco.`),
    },
    async ({ venueId, expenseId, fechaPago, formaPago }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId) // write gate
      const gate = await planGateMessage(venueId, 'CFDI', 'El registro de pago de gastos')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      if (!formaPago) return text(FALTA_FORMA_DE_PAGO)

      const r = await markExpensePaid(venueId, expenseId, { fechaPago, formaPago }, { staffId: scope.staffId })
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      if (r.notFound) return text({ ok: false, notFound: true, error: 'No se encontró el gasto (o ya está cancelado).' })
      if (r.alreadyPaid) return text({ ok: true, alreadyPaid: true, nota: 'El gasto ya estaba marcado como pagado.' })
      return text({
        ok: r.marked,
        marcadoPagado: r.marked,
        polizaDePagoGenerada: r.paymentPosted,
        deducible: r.deducible,
        ivaAcreditable: r.ivaAcreditable,
        faltanMapeos: r.missingMappings.length > 0 ? r.missingMappings : undefined,
        nota: !r.marked
          ? 'NO se marcó como pagado: le falta una cuenta en Configuración contable.'
          : r.ivaAcreditable
            ? 'El IVA de este gasto ya es acreditable en el mes del pago (lo que le hayas retenido al proveedor, en el siguiente) y entra a la DIOT.'
            : r.deducible
              ? 'Quedó pagado y es deducible, pero su IVA no se acredita.'
              : 'Quedó pagado, pero no es deducible: no baja el ISR y su IVA no se acredita.',
      })
    },
  )

  server.tool(
    'diot',
    'DIOT (Declaración Informativa de Operaciones con Terceros) de un contribuyente (Capa B, PREMIUM): lista, por proveedor, el IVA que PAGASTE en el mes (cash-basis), separado por tipo de tercero (04 nacional / 05 extranjero / 15 global) y por tasa, más las retenciones. Trae también los gastos cuyo IVA no se acredita (por ejemplo, efectivo de más de $2,000): el SAT pide informarlos. iva16, iva8 e ivaAcreditable son sólo lo que se acredita; iva16NoAcreditable, iva8NoAcreditable e ivaNoAcreditable, lo que se pagó y NO se resta; las bases, el IVA retenido y los comprobantes cuentan todo. ivaAcreditable va completo en el mes del pago, con ivaRetenido aparte; accounting_iva_cashflow acredita lo retenido un mes después, por eso pueden no ser iguales. La causa por la que no se acredita la elige su contador en el formato del SAT. base16, base8, base0 y exento son cuánto se compró a cada tasa, sin IVA; lo que no causa IVA no se suma en ninguna. comprobantesSinTasa cuenta los que no dicen cuánto se compró a cada tasa: su compra se calcula del IVA (al 16 % si tampoco dicen la tasa) y lo comprado sin IVA puede faltar. Si hay alguno, dilo. cuadraConIvaFlujo dice si el IVA por tasa suma todo el IVA de las facturas (no compara las bases ni el mes en que se acredita). Sale de los CFDIs recibidos pagados (Buzón). Responde "¿qué le declaro al SAT de mis proveedores este mes?". Pasa venueId y opcionalmente period (YYYY-MM; default mes actual).',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
    },
    async ({ venueId, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La DIOT')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await getDiot(venueId, period || currentPeriod())
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: r.rfc,
        periodo: r.period,
        totales: {
          proveedores: r.totals.proveedores,
          comprobantes: r.totals.comprobantes,
          ivaAcreditable: pesos(r.totals.ivaAcreditableCents),
          ivaNoAcreditable: pesos(r.totals.ivaNoAcreditableCents),
          ivaRetenido: pesos(r.totals.ivaRetenidoCents),
          comprobantesSinTasa: r.totals.comprobantesSinTasa,
        },
        cuadraConIvaFlujo: r.cuadraConIvaFlujo,
        proveedores: r.rows.map(row => ({
          proveedor: `${row.proveedorRfc} ${row.proveedorNombre}`,
          tipoTercero: `${row.tipoTerceroCodigo} ${row.tipoTercero}`,
          base16: pesos(row.base16Cents),
          iva16: pesos(row.iva16Cents),
          base8: pesos(row.base8Cents),
          iva8: pesos(row.iva8Cents),
          base0: pesos(row.base0Cents),
          exento: pesos(row.exentoCents),
          ivaRetenido: pesos(row.ivaRetenidoCents),
          ivaAcreditable: pesos(row.ivaAcreditableCents),
          iva16NoAcreditable: pesos(row.iva16NoAcreditableCents),
          iva8NoAcreditable: pesos(row.iva8NoAcreditableCents),
          ivaNoAcreditable: pesos(row.ivaNoAcreditableCents),
          comprobantes: row.comprobantes,
        })),
      })
    },
  )

  server.tool(
    'accounts_payable',
    'Cuentas por pagar (antigüedad de saldos a proveedores, Capa B fiscal, PREMIUM): "¿a quién le debo, cuánto y desde cuándo?". Agrupa por proveedor los CFDIs recibidos (Buzón) con saldo pendiente (total − pagado) y lo reparte en cubetas de antigüedad por días desde la emisión: corriente (0-30), 31-60, 61-90 y 90+. Por contribuyente (suma todos los locales del RFC). Responde "mis cuentas por pagar". Pasa venueId y opcionalmente asOf (AAAA-MM-DD; default hoy).',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      asOf: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Fecha de corte AAAA-MM-DD (opcional; default hoy)'),
    },
    async ({ venueId, asOf }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'Las cuentas por pagar')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await getAccountsPayableAging(venueId, asOf)
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: r.rfc,
        alCorte: r.asOf,
        totales: {
          proveedores: r.totals.proveedores,
          comprobantes: r.totals.comprobantes,
          pendiente: pesos(r.totals.pendienteCents),
          corriente0_30: pesos(r.totals.corrienteCents),
          d31_60: pesos(r.totals.d31_60Cents),
          d61_90: pesos(r.totals.d61_90Cents),
          mas90: pesos(r.totals.mas90Cents),
        },
        proveedores: r.suppliers.map(s => ({
          proveedor: `${s.proveedorRfc} ${s.proveedorNombre}`,
          comprobantes: s.comprobantes,
          pendiente: pesos(s.pendienteCents),
          corriente0_30: pesos(s.corrienteCents),
          d31_60: pesos(s.d31_60Cents),
          d61_90: pesos(s.d61_90Cents),
          mas90: pesos(s.mas90Cents),
          diasMasAntiguo: s.maxDiasVencido,
        })),
      })
    },
  )

  server.tool(
    'isr_provisional',
    'Estimación del PAGO PROVISIONAL de ISR del periodo (Capa B, PREMIUM). regime="RESICO" (default): ingresos cobrados del mes × tasa fija por tramo (1%–2.5%), sin deducciones. regime="GENERAL", persona física (RFC de 13): (ingresos − deducciones autorizadas) acumulado del ejercicio × tarifa art-96 acumulada − pagos provisionales previos; la mercancía e insumos se restan por la compra PAGADA del Buzón de CFDIs (LISR 103-II). regime="GENERAL", sociedad (RFC de 12): ingresos acumulados × el coeficiente de utilidad que capturó el contador (set_profit_coefficient) − PTU pagada (octavos de mayo a diciembre) − pérdidas, × 30 % (LISR 14 y 9), menos lo pagado y la retención de ISR acumulada del ejercicio; responde qué coeficiente usó y desde qué mes. Si a la sociedad le falta el coeficiente de enero, responde ok:false con code FALTA_COEFICIENTE_DE_UTILIDAD y el periodo a capturar (no hay número). Responde "¿cuánto ISR debo este mes?". ⚠️ Es ESTIMACIÓN: el ingreso es lo cobrado en Avoqado sin IVA (con la tasa real de cada venta, e incluye lo exento); los pagos previos se estiman (suponen que pagaste lo que este cálculo decía); resta las pérdidas de ejercicios anteriores topadas y la retención de ISR que capturó el contador; la persona física no resta PTU; tarifa art-96 del año del periodo (2026: Anexo 8 de la RMF 2026). Lo valida el contador. El aviso de tarjetas de regalo (tarjetasDeRegalo.aviso) también puede hablar del saldo a favor de devoluciones y, en GENERAL de persona física, del costo de lo vendido que no se resta, con los importes de tarjetas en 0. Pasa venueId, opcionalmente period (YYYY-MM) y regime.',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
      regime: z.enum(['RESICO', 'GENERAL']).optional().describe('RESICO (default) o GENERAL (actividad empresarial)'),
    },
    async ({ venueId, period, regime }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La estimación de ISR')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      let r: Awaited<ReturnType<typeof getIsrProvisional>>
      try {
        r = await getIsrProvisional(venueId, period || currentPeriod(), regime === 'GENERAL' ? 'GENERAL' : 'RESICO')
      } catch (e) {
        // D18b: la sociedad sin coeficiente de enero (o con el RFC en varias organizaciones) no tiene número: dato pendiente, con código.
        if (e instanceof AppError && (e.code === 'FALTA_COEFICIENTE_DE_UTILIDAD' || e.code === 'RFC_EN_VARIAS_ORGANIZACIONES'))
          return text({
            ok: false,
            code: e.code,
            error: e.message,
            ...(e.details ? { periodoSinCoeficiente: (e.details as { periodo?: string }).periodo } : {}),
          })
        throw e
      }
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: r.rfc,
        periodo: r.period,
        regimen: r.regime,
        ingresosDelMes: pesos(r.ingresosMesCents),
        ingresosAcumulados: pesos(r.ingresosAcumCents),
        ...(r.regime === 'RESICO'
          ? { tasaResico: r.tasaResico, excedeTopeResico: r.excedeTopeResico }
          : r.personaMoral
            ? {
                // D18b · sociedad: coeficiente de utilidad (LISR 14), no deducciones. Los tres campos de deducciones se quedan en 0
                // para quien ya los leía (Codex código r1 #10): la sociedad no resta deducciones en su pago provisional.
                deduccionesAcumuladas: 0,
                costoDeVentasAcumulado: 0,
                deduccionInversionesAcumulada: 0,
                coeficienteDeUtilidad: r.coeficienteDeUtilidad,
                coeficienteDesde: r.coeficienteDesde,
                ptuPagadaEnElEjercicio: pesos(r.ptuPagadaCents),
                ptuAplicada: pesos(r.ptuAplicadaCents),
                perdidasEjerciciosAnteriores: pesos(r.perdidasFiscalesAplicadaCents),
                utilidadFiscal: pesos(r.utilidadFiscalCents), // ingresos × coeficiente − PTU − pérdidas
                pagosProvisionalesPrevios: pesos(r.pagosProvisionalesPreviosCents), // estimados
              }
            : {
                deduccionesAcumuladas: pesos(r.deduccionesAcumCents),
                costoDeVentasAcumulado: pesos(r.costoVentasAcumCents), // siempre 0: la física deduce la compra pagada (D18)
                deduccionInversionesAcumulada: pesos(r.deduccionInversionesAcumCents), // depreciación de activos fijos
                perdidasEjerciciosAnteriores: pesos(r.perdidasFiscalesAplicadaCents), // pérdida fiscal aplicada (topada)
                utilidadFiscal: pesos(r.utilidadFiscalCents), // ingresos − deducciones − depreciación − pérdidas
                pagosProvisionalesPrevios: pesos(r.pagosProvisionalesPreviosCents),
              }),
        isrCausado: pesos(r.isrCausadoCents),
        retencionesIsrVentas: pesos(r.retencionesIsrCents), // la del mes, como siempre (Codex código r2 #8)
        // La sociedad acredita la acumulada del ejercicio: isrCausado − esto − previos = isrAPagarEstimado.
        ...(r.retencionesIsrAcumCents !== undefined ? { retencionesIsrAcumuladasDelEjercicio: pesos(r.retencionesIsrAcumCents) } : {}),
        isrAPagarEstimado: pesos(r.isrAPagarCents),
        sinVentas: r.zeroActivity,
        // Tarjetas de regalo (B4 r1): la base no se recalcula en la fase 1; la diferencia va aparte y sólo cuando la hay.
        ...(r.avisoTarjetasDeRegalo
          ? {
              tarjetasDeRegalo: {
                cobradasNoIncluidas: pesos(r.tarjetasCobradasNoIncluidasCents),
                pagadoConSaldoIncluido: pesos(r.pagadoConSaldoIncluidoCents),
                aviso: r.avisoTarjetasDeRegalo,
              },
            }
          : {}),
        nota:
          r.personaMoral && r.regime === 'GENERAL'
            ? 'ESTIMACIÓN de sociedad (LISR 14): ingresos cobrados en Avoqado × coeficiente de utilidad − PTU pagada − pérdidas, × 30 %; resta lo pagado en los meses anteriores (estimado: supone que pagaste lo que este cálculo decía) y la retención de ISR acumulada del ejercicio. Confírmalo con tu contador.'
            : 'ESTIMACIÓN — resta la retención de ISR que hayas capturado del periodo y, en régimen GENERAL, las pérdidas de ejercicios anteriores topadas a la utilidad; la persona física no resta PTU. La tarifa art-96 es la del año del periodo (2026: Anexo 8 de la RMF 2026). Confírmalo con tu contador.',
      })
    },
  )

  server.tool(
    'set_sales_retention',
    'Captura la RETENCIÓN EN VENTAS del periodo (Capa B, PREMIUM, escritura): cuánto ISR e IVA te retuvieron tus clientes personas MORALES en el mes (p.ej. RESICO: 1.25% de ISR). Una SOCIEDAD (RFC de 12) en régimen general captura aquí el ISR que le retuvieron en el mes (p. ej. el banco por intereses, LISR art. 54); su pago provisional lo acredita acumulado desde enero. Sin capturarlo, tu IVA en flujo y tu pago provisional de ISR quedan INFLADOS. Un solo renglón por (contribuyente, periodo); re-enviar lo actualiza. Manda SÓLO lo que el usuario dijo: si el mes ya estaba capturado, lo que omitas (el otro impuesto, la nota) se conserva y 0 lo borra; si es la primera vez del mes, pregunta los dos. Montos en PESOS. Responde "captura que me retuvieron $X de ISR este mes". Pasa venueId, period (YYYY-MM) y los montos.',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .describe('Periodo YYYY-MM'),
      isrRetenido: z
        .number()
        .min(0)
        .optional()
        .describe('ISR que te retuvieron en el periodo, en pesos (0 si dijo que ninguno; omítelo si no lo dijo)'),
      ivaRetenido: z
        .number()
        .min(0)
        .optional()
        .describe('IVA que te retuvieron en el periodo, en pesos (0 si dijo que ninguno; omítelo si no lo dijo)'),
      nota: z.string().optional().describe('Nota opcional (p.ej. de qué cliente)'),
    },
    async ({ venueId, period, isrRetenido, ivaRetenido, nota }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId) // write gate
      const gate = await planGateMessage(venueId, 'CFDI', 'La retención en ventas')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      // La primera vez del mes van los dos: el que falte quedaría en $0, como si no hubiera, y dejaría de salir «Sin capturar».
      const falta = [isrRetenido === undefined && 'el ISR', ivaRetenido === undefined && 'el IVA'].filter(Boolean)
      const antes = falta.length === 1 && (await getSalesRetention(venueId, period))
      // Se contesta aquí: si alguien lo configura en este instante, guardar crearía la captura con el otro en $0.
      if (antes && antes.needsFiscalSetup)
        return text({
          ok: false,
          error: 'No se guardó: esta sucursal aún no tiene un RFC/emisor fiscal configurado. Configura la facturación (CFDI) primero.',
        })
      if (falta.length === 2 || (antes && !antes.hasEntry))
        return text({
          ok: false,
          error: `No se guardó: falta cuánto le retuvieron en ese mes; pregunta ${falta.join(' y ')} (0 si ninguno).`,
        })
      const cents = (pesos?: number) => pesos && Math.round(pesos * 100) // lo que no dijo se queda sin mandar
      const r = await setSalesRetention(
        venueId,
        period,
        { isrRetenidoCents: cents(isrRetenido), ivaRetenidoCents: cents(ivaRetenido), note: nota },
        scope.staffId,
      )
      return text({
        ok: true,
        periodo: r.period,
        isrRetenido: pesos(r.isrRetenidoCents),
        ivaRetenido: pesos(r.ivaRetenidoCents),
        nota: 'Guardado. Se restará en tu ISR provisional y en tu IVA en flujo del periodo.',
      })
    },
  )

  server.tool(
    'set_fiscal_loss',
    'Captura el SALDO de PÉRDIDAS FISCALES de ejercicios anteriores pendiente de amortizar (Capa B, PREMIUM, escritura). Solo régimen GENERAL: el pago provisional de ISR resta esta pérdida a tu utilidad (topada, no la vuelve negativa). El detalle por ejercicio y la caducidad a 10 años los lleva tu contador; aquí solo el saldo disponible. Monto en PESOS. Responde "tengo $X de pérdidas de años anteriores por aplicar". Pasa venueId y el saldo.',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      saldo: z.number().min(0).describe('Saldo de pérdidas pendiente de amortizar, en pesos (0 si ninguno)'),
      nota: z.string().optional().describe('Nota opcional (p.ej. de qué ejercicios); si la omites se conserva la que había'),
    },
    async ({ venueId, saldo, nota }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'Las pérdidas fiscales')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const r = await setFiscalLoss(venueId, { pendingCents: Math.round(saldo * 100), note: nota }, scope.staffId)
      return text({
        ok: true,
        saldoPendiente: pesos(r.pendingCents),
        nota: 'Guardado. Se aplicará (topado a tu utilidad) en tu ISR provisional de régimen general.',
      })
    },
  )

  server.tool(
    'set_profit_coefficient',
    'Captura el COEFICIENTE DE UTILIDAD de una SOCIEDAD (RFC de 12) para su pago provisional de ISR en régimen GENERAL (LISR art. 14; Capa B, PREMIUM, escritura). Se captura «desde» un mes (AAAA-MM) del ejercicio y aplica a ese mes y a los siguientes hasta que se capture otro: el de enero siempre hace falta, y otra vez cuando cambie (p. ej. al presentar la anual). Es el que el SAT precarga de la última declaración anual; 0 si ese mes no hay pago provisional (primer año de operaciones, o enero y febrero del segundo). Hasta 4 decimales. ptuPagada (opcional, en PESOS): la PTU pagada en el ejercicio, que se resta en octavos de mayo a diciembre; sin ella se conserva la que ya aplicaba. Por DEFAULT sólo muestra la VISTA PREVIA (lo que aplica hoy → lo nuevo): enséñala al usuario y, tras su OK, vuelve a llamar con confirm:true y los argumentos de confirmación que devuelve. Una persona física no lo usa.',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      desde: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .describe('Mes AAAA-MM desde el que aplica'),
      coeficiente: z.number().min(0).lt(10_000).describe('Coeficiente de utilidad, hasta 4 decimales (p. ej. 0.1234)'),
      ptuPagada: z.number().min(0).optional().describe('PTU pagada en el ejercicio, en pesos (opcional)'),
      expectedSourceFingerprint: z.string().max(128).optional().describe('Huella exacta que devolvió la vista previa'),
      confirm: z.boolean().optional().describe('true para guardar; sin él sólo es la vista previa'),
    },
    async ({ venueId, desde, coeficiente, ptuPagada, expectedSourceFingerprint, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId) // escritura
      const gate = await planGateMessage(venueId, 'CFDI', 'El coeficiente de utilidad')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const actual = await getProfitCoefficient(venueId, desde)
      if (actual.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      if (!actual.personaMoral)
        return text({
          ok: false,
          code: 'NO_ES_SOCIEDAD',
          error: 'El coeficiente de utilidad es sólo para una sociedad (RFC de 12 caracteres).',
        })
      if (actual.rfcEnVariasOrganizaciones)
        return text({
          ok: false,
          code: 'RFC_EN_VARIAS_ORGANIZACIONES',
          error:
            'Este RFC está en más de una organización de Avoqado; escríbenos a soporte para dejarlo en una sola antes de capturar su coeficiente.',
        })
      // Pesos con hasta 2 decimales ANTES de pasarlos a centavos: 1.005 no se redondea en silencio a $1.00 (Codex código r2 #10).
      if (ptuPagada !== undefined && !/^\d+(\.\d{1,2})?$/.test(String(ptuPagada)))
        return text({ ok: false, code: 'CAPTURA_INVALIDA', error: 'La PTU pagada va en pesos, con hasta 2 decimales.' })
      const ptuPagadaCents = ptuPagada === undefined ? undefined : Math.round(ptuPagada * 100)
      // Se valida ANTES de la vista previa: nunca se ofrece confirmar algo que el guardado va a rechazar (Codex código r1 #6).
      try {
        validarCoeficiente(coeficiente, ptuPagadaCents)
      } catch (e) {
        if (e instanceof AppError) return text({ ok: false, code: 'CAPTURA_INVALIDA', error: e.message })
        throw e
      }
      if (!confirm)
        return text({
          ok: false,
          requiresConfirmation: true,
          expectedSourceFingerprint: huellaDelCoeficiente(actual),
          rfc: actual.rfc,
          desde,
          actual: { coeficiente: actual.coeficiente, desde: actual.desde, ptuPagadaEnElEjercicio: pesos(actual.ptuPagadaCents) },
          nuevo: { coeficiente, desde, ptuPagadaEnElEjercicio: pesos(ptuPagadaCents ?? actual.ptuPagadaCents) },
          message: `El ISR de la sociedad (RFC ${actual.rfc}) usará ${coeficiente} desde ${desde} (antes: ${actual.coeficiente ?? 'sin capturar'}). Confirma con el usuario; luego vuelve a llamar con confirm:true.`,
        })
      try {
        const r = await setProfitCoefficient(
          venueId,
          desde,
          { coeficiente, ptuPagadaCents },
          scope.staffId,
          'MCP',
          expectedSourceFingerprint ?? '',
        )
        return text({
          ok: true,
          coeficiente: r.coeficiente,
          desde: r.desde,
          ptuPagadaEnElEjercicio: pesos(r.ptuPagadaCents),
          nota: 'Guardado. Tu ISR provisional de régimen general lo usa desde ese mes.',
        })
      } catch (e) {
        if (e instanceof AppError && (e.code === 'EL_COEFICIENTE_CAMBIO' || e.code === 'RFC_EN_VARIAS_ORGANIZACIONES'))
          return text({ ok: false, code: e.code, error: e.message })
        throw e
      }
    },
  )

  server.tool(
    'list_asset_types',
    'Catálogo de TIPOS DE ACTIVO FIJO con su tasa anual de depreciación autorizada por la LISR (art. 34-35), para registrar inversiones (Capa B, PREMIUM). Devuelve cada tipo con su tasa default (editable) y el tope deducible si aplica (autos $175k). Responde "¿qué tipos de activo fijo hay y a qué % se deprecian?". Pasa venueId.',
    { venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'Los activos fijos')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      return text({
        ok: true,
        tipos: listAssetTypes().map(t => ({
          clave: t.key,
          nombre: t.label,
          tasaAnual: t.annualRate,
          referencia: t.satRef,
          topeDeducible: t.moiCapCents ? pesos(t.moiCapCents) : null,
        })),
        nota: 'La tasa es el máximo autorizado; es editable al registrar. Los autos topan su base deducible a $175,000.',
      })
    },
  )

  server.tool(
    'register_fixed_asset',
    'Registra (CONFIRMA) una compra como ACTIVO FIJO para depreciarla "a plazos" (deducción de inversiones, Capa B, PREMIUM, escritura). Opt-in: registrar el activo es la decisión tuya; luego la corrida mensual lo deprecia. La tasa cae al default del catálogo por tipo si no la envías (editable). Montos en PESOS (MOI sin IVA). Responde "registra la laptop de $30,000 como activo fijo de cómputo". Pasa venueId, descripción, tipo (usa list_asset_types), monto y fecha de adquisición.',
    {
      venueId: z.string().describe('Local del contribuyente'),
      descripcion: z.string().describe('Descripción del activo (p.ej. "Laptop Dell")'),
      tipo: z.string().describe('Clave del tipo (de list_asset_types, p.ej. EQUIPO_COMPUTO)'),
      monto: z.number().positive().describe('Monto original de la inversión (MOI), SIN IVA, en pesos'),
      fechaAdquisicion: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha de compra YYYY-MM-DD'),
      tasaAnual: z.number().min(0).max(1).optional().describe('Tasa anual (fracción, p.ej. 0.30). Omítela para usar la oficial del tipo'),
      fechaInicioUso: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Inicio de uso YYYY-MM-DD (default = adquisición)'),
      valorRescate: z.number().min(0).optional().describe('Valor de rescate en pesos (default 0)'),
      factorInpc: z
        .number()
        .positive()
        .max(10)
        .optional()
        .describe(
          'Factor de actualización INPC (art. 31 LISR) que te dé tu contador; multiplica la deducción fiscal. Omite = 1 (histórico)',
        ),
    },
    async ({ venueId, descripcion, tipo, monto, fechaAdquisicion, tasaAnual, fechaInicioUso, valorRescate, factorInpc }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'Los activos fijos')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const a = await registerFixedAsset(
        venueId,
        {
          description: descripcion,
          assetType: tipo,
          moiCents: Math.round(monto * 100),
          annualRate: tasaAnual,
          acquisitionDate: fechaAdquisicion,
          inServiceDate: fechaInicioUso,
          salvageValueCents: valorRescate != null ? Math.round(valorRescate * 100) : undefined,
          inpcFactor: factorInpc,
        },
        scope.staffId,
      )
      return text({
        ok: true,
        id: a.id,
        descripcion: a.description,
        tipo: a.assetTypeLabel,
        moi: pesos(a.moiCents),
        baseDepreciable: pesos(a.depreciableBaseCents),
        tasaAnual: a.annualRate,
        polizaAlta: a.ledgerPosted, // DEBE Activo fijo / HABER Bancos, ya en el libro diario
        nota: a.ledgerPosted
          ? 'Registrado y con póliza de alta en el libro. Corre la depreciación del periodo con generate_depreciation.'
          : a.ledgerReason === 'ivaMixto'
            ? `Registrado, sin póliza de alta: ${a.ledgerMessage}`
            : 'Registrado. Corre la depreciación del periodo con generate_depreciation. (La póliza de alta se saltó — re-siembra el catálogo de cuentas para habilitarla.)',
      })
    },
  )

  server.tool(
    'list_fixed_assets',
    'Lista los ACTIVOS FIJOS registrados del contribuyente (Capa B, PREMIUM): tipo, monto, tasa, base depreciable y estado. Responde "¿qué activos fijos tengo registrados?". Pasa venueId.',
    { venueId: z.string().describe('Local del contribuyente') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'Los activos fijos')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const r = await listFixedAssets(venueId)
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        activos: r.assets.map(a => ({
          id: a.id,
          descripcion: a.description,
          tipo: a.assetTypeLabel,
          moi: pesos(a.moiCents),
          baseDepreciable: pesos(a.depreciableBaseCents),
          tasaAnual: a.annualRate,
          adquisicion: a.acquisitionDate,
          estado: a.status,
        })),
      })
    },
  )

  server.tool(
    'generate_depreciation',
    'Corre la DEPRECIACIÓN del periodo de todos los activos fijos del contribuyente (deducción de inversiones, Capa B, PREMIUM, escritura). Calcula la mensualidad en línea recta y la registra; es idempotente (re-correr el mismo mes lo actualiza). La deducción acumulada del ejercicio se resta sola en tu ISR general. Responde "corre la depreciación de este mes". Pasa venueId y opcionalmente period (YYYY-MM; default mes actual).',
    {
      venueId: z.string().describe('Local del contribuyente'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (default mes actual)'),
    },
    async ({ venueId, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'Los activos fijos')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const r = await generateDepreciationForVenue(venueId, period || currentPeriod(), scope.staffId)
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        periodo: r.period,
        activosProcesados: r.assetsProcessed,
        activosDepreciados: r.assetsDepreciated,
        depreciacionDelPeriodo: pesos(r.totalPeriodCents),
        posteadoAlLibro: r.posted, // si el asiento contable ya se generó (requiere mapeo de cuentas configurado)
        nota: r.posted
          ? 'Registrado y contabilizado. Se deduce en tu ISR general y ya pegó en la balanza.'
          : 'Registrado. Se deduce en tu ISR general; para que también pegue en la balanza, configura el mapeo de cuentas de depreciación.',
      })
    },
  )

  server.tool(
    'update_fixed_asset',
    'Edita un ACTIVO FIJO que sigue en uso (descripción, tipo, monto, tasa, valor de rescate, fechas) — Capa B, PREMIUM, escritura. Solo los campos que envíes. No se puede editar un activo dado de baja. Montos en PESOS. Responde "corrige la tasa del activo X a 20%". Pasa venueId, assetId (de list_fixed_assets) y los campos a cambiar.',
    {
      venueId: z.string().describe('Local del contribuyente'),
      assetId: z.string().describe('ID del activo (de list_fixed_assets)'),
      descripcion: z.string().optional(),
      tipo: z.string().optional().describe('Clave del tipo (de list_asset_types)'),
      monto: z.number().positive().optional().describe('Nuevo MOI en pesos'),
      tasaAnual: z.number().min(0).max(1).optional().describe('Nueva tasa anual (fracción)'),
      valorRescate: z.number().min(0).optional().describe('Nuevo valor de rescate en pesos'),
      factorInpc: z
        .number()
        .positive()
        .max(10)
        .optional()
        .describe('Factor de actualización INPC (art. 31 LISR); multiplica la deducción fiscal'),
      fechaAdquisicion: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      fechaInicioUso: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
    },
    async ({ venueId, assetId, descripcion, tipo, monto, tasaAnual, valorRescate, factorInpc, fechaAdquisicion, fechaInicioUso }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'Los activos fijos')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const a = await updateFixedAsset(
        venueId,
        assetId,
        {
          description: descripcion,
          assetType: tipo,
          moiCents: monto != null ? Math.round(monto * 100) : undefined,
          annualRate: tasaAnual,
          salvageValueCents: valorRescate != null ? Math.round(valorRescate * 100) : undefined,
          inpcFactor: factorInpc,
          acquisitionDate: fechaAdquisicion,
          inServiceDate: fechaInicioUso,
        },
        scope.staffId,
      )
      return text({
        ok: true,
        id: a.id,
        descripcion: a.description,
        tipo: a.assetTypeLabel,
        moi: pesos(a.moiCents),
        tasaAnual: a.annualRate,
      })
    },
  )

  server.tool(
    'dispose_fixed_asset',
    'Da de BAJA un activo fijo (venta u obsolescencia) — Capa B, PREMIUM, escritura. Deja de depreciarse y calcula el VALOR EN LIBROS (base − depreciación acumulada) y la GANANCIA/PÉRDIDA contable (precio de venta − valor en libros). Omite el precio si es baja sin venta (obsolescencia). Responde "da de baja el activo X, lo vendí en $Y". Pasa venueId, assetId (de list_fixed_assets) y la fecha de baja.',
    {
      venueId: z.string().describe('Local del contribuyente'),
      assetId: z.string().describe('ID del activo (de list_fixed_assets)'),
      fechaBaja: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha de baja YYYY-MM-DD'),
      precioVenta: z.number().min(0).optional().describe('Precio de venta en pesos (omítelo si es baja sin venta / obsolescencia)'),
    },
    async ({ venueId, assetId, fechaBaja, precioVenta }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'Los activos fijos')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const r = await disposeFixedAsset(
        venueId,
        assetId,
        { disposalDate: fechaBaja, proceedsCents: precioVenta != null ? Math.round(precioVenta * 100) : null },
        scope.staffId,
      )
      return text({
        ok: true,
        activo: r.asset.description,
        valorEnLibros: pesos(r.bookValueCents),
        depreciacionAcumulada: pesos(r.accumulatedDepreciationCents),
        precioVenta: pesos(r.proceedsCents),
        gananciaOPerdida: pesos(r.gainLossCents),
        polizaBaja: r.ledgerPosted, // cancela activo + deprec. acumulada y registra el resultado en el libro
        nota: `${
          r.gainLossCents >= 0
            ? 'Baja registrada. Ganancia contable (precio de venta ≥ valor en libros).'
            : 'Baja registrada. Pérdida contable (valor en libros > precio de venta) — deducible; confírmalo con tu contador.'
        }${r.ledgerReason === 'ivaMixto' ? ` Sin póliza de baja: ${r.ledgerMessage}` : ''}`,
      })
    },
  )

  server.tool(
    'electronic_accounting_catalog',
    'Contabilidad electrónica del SAT (Anexo 24, Capa B, PREMIUM): genera el XML del CATÁLOGO DE CUENTAS (esquema CatalogoCuentas 1.3) de un contribuyente, listo para que su contador lo selle con la e.firma y lo suba al SAT. Devuelve el XML y el nombre de archivo oficial (RFC+Año+Mes+CT.xml). Responde "dame mi catálogo para contabilidad electrónica". Pasa venueId y opcionalmente period (YYYY-MM; default mes actual).',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
    },
    async ({ venueId, period }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La contabilidad electrónica')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await getCatalogoXml(venueId, period || currentPeriod())
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      if (r.empty) return text({ ok: true, vacio: true, nota: 'El catálogo de cuentas aún no está sembrado.' })
      return text({
        ok: true,
        rfc: r.rfc,
        periodo: r.period,
        archivo: r.filename,
        xml: r.xml,
        nota: 'XML sin sellar — tu contador lo sella con la e.firma y lo envía al SAT.',
      })
    },
  )

  server.tool(
    'electronic_accounting_balance',
    'Contabilidad electrónica del SAT (Anexo 24, Capa B, PREMIUM): genera el XML de la BALANZA DE COMPROBACIÓN (esquema BalanzaComprobacion 1.3) del periodo, listo para sellar y enviar al SAT. Sale de las pólizas (mismo cálculo que la balanza de pantalla). Devuelve el XML y el nombre de archivo oficial (RFC+Año+Mes+BN.xml). Responde "dame mi balanza para el SAT". Pasa venueId, opcionalmente period (YYYY-MM) y tipoEnvio (N=normal, C=complementaria).',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
      tipoEnvio: z.enum(['N', 'C']).optional().describe('N=normal (default), C=complementaria'),
    },
    async ({ venueId, period, tipoEnvio }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La contabilidad electrónica')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await getBalanzaXml(venueId, period || currentPeriod(), tipoEnvio === 'C' ? 'C' : 'N')
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      if (r.empty) return text({ ok: true, vacio: true, nota: 'No hay pólizas en el periodo; genera tus pólizas primero.' })
      return text({
        ok: true,
        rfc: r.rfc,
        periodo: r.period,
        archivo: r.filename,
        xml: r.xml,
        nota: 'XML sin sellar — tu contador lo sella con la e.firma y lo envía al SAT.',
      })
    },
  )

  server.tool(
    'electronic_accounting_polizas',
    'Contabilidad electrónica del SAT (Anexo 24, Capa B, PREMIUM): genera el XML de las PÓLIZAS del periodo (esquema PolizasPeriodo 1.3). El SAT lo pide bajo solicitud (devolución, compensación o auditoría), no de oficio. Una póliza por asiento posteado (mismo universo que la balanza) con sus transacciones (cuenta, concepto, debe, haber). Devuelve el XML y el nombre de archivo oficial (RFC+Año+Mes+PL.xml). Responde "dame mis pólizas en XML para el SAT". Pasa venueId, opcionalmente period (YYYY-MM), tipoSolicitud (AF/FC/DE/CO, default DE) y el folio (numOrden para AF/CO, numTramite para FC/DE).',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
      tipoSolicitud: z
        .enum(['AF', 'FC', 'DE', 'CO'])
        .optional()
        .describe('AF=acto fiscalización, FC=compulsa, DE=devolución (default), CO=compensación'),
      numOrden: z.string().optional().describe('Número de orden (requerido por el SAT para AF/CO)'),
      numTramite: z.string().optional().describe('Número de trámite (requerido por el SAT para FC/DE)'),
    },
    async ({ venueId, period, tipoSolicitud, numOrden, numTramite }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La contabilidad electrónica')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      const r = await getPolizasXml(venueId, period || currentPeriod(), {
        tipoSolicitud: tipoSolicitud ?? 'DE',
        numOrden: numOrden ?? null,
        numTramite: numTramite ?? null,
      })
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      if (r.empty) return text({ ok: true, vacio: true, nota: 'No hay pólizas posteadas en el periodo; genera tus pólizas primero.' })
      return text({
        ok: true,
        rfc: r.rfc,
        periodo: r.period,
        archivo: r.filename,
        xml: r.xml,
        nota: 'XML sin sellar — tu contador lo sella con la e.firma y lo envía al SAT. AF/CO requieren NumOrden; FC/DE requieren NumTramite.',
      })
    },
  )

  server.tool(
    'add_employee',
    'Da de alta un EMPLEADO para la nómina (Capa B fiscal, PREMIUM, escritura). Escritura: requiere accounting:manage + feature CFDI. Pasa venueId, nombre, rfcEmpleado y salarioMensualBrutoCents (centavos enteros); opcional curp, nss, puesto, sbcMensualCents (salario base de cotización IMSS), periodicidadPago.',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      nombre: z.string().describe('Nombre del empleado'),
      rfcEmpleado: z.string().describe('RFC del empleado'),
      salarioMensualBrutoCents: z.number().int().min(1).describe('Salario mensual bruto en centavos enteros'),
      curp: z.string().optional(),
      nss: z.string().optional().describe('Número de seguridad social'),
      puesto: z.string().optional(),
      sbcMensualCents: z.number().int().min(0).optional().describe('Salario base de cotización (IMSS) mensual en centavos'),
      periodicidadPago: z.enum(['SEMANAL', 'QUINCENAL', 'MENSUAL']).optional(),
    },
    async args => {
      const { venueId } = args
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La nómina')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const e = await createEmployee(venueId, args, { staffId: scope.staffId })
      return text({
        ok: true,
        empleado: { id: e.id, nombre: e.nombre, rfc: e.rfcEmpleado, salarioMensual: pesos(e.salarioMensualBrutoCents) },
      })
    },
  )

  server.tool(
    'employees',
    'Lista los EMPLEADOS del patrón (nómina, Capa B, PREMIUM). Devuelve nombre, RFC, puesto y salario. Responde "¿quiénes están en mi nómina?". Pasa venueId.',
    { venueId: z.string().describe('Local (debe estar en tu alcance)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La nómina')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const r = await listEmployees(venueId)
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: r.rfc,
        empleados: r.employees.map(e => ({
          id: e.id,
          nombre: e.nombre,
          rfc: e.rfcEmpleado,
          puesto: e.puesto,
          salarioMensual: pesos(e.salarioMensualBrutoCents),
          activo: e.activo,
        })),
      })
    },
  )

  server.tool(
    'payroll_run',
    'Corre la NÓMINA del periodo (Capa B fiscal, PREMIUM, escritura): por cada empleado activo calcula percepción → ISR a retener (tarifa art-96 − subsidio para el empleo) → cuota IMSS obrera → neto, persiste la corrida y postea su póliza (601.01 sueldos · 216.01 ISR · 216.07 IMSS · 205.06 sueldos por pagar). Idempotente por periodo+periodicidad. ⚠️ ESTIMACIÓN; el cálculo definitivo (prestaciones, IMSS exacto, timbrado del CFDI de nómina) lo hace el nominista. Escritura: requiere accounting:manage + feature CFDI. Pasa venueId, fechaPago (AAAA-MM-DD); opcional period (YYYY-MM) y periodicidad.',
    {
      venueId: z.string().describe('Local (debe estar en tu alcance)'),
      fechaPago: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .describe('Fecha de pago AAAA-MM-DD'),
      period: z
        .string()
        .regex(/^\d{4}-\d{2}$/)
        .optional()
        .describe('Periodo YYYY-MM (opcional; default mes actual)'),
      periodicidad: z.enum(['SEMANAL', 'QUINCENAL', 'MENSUAL']).optional().describe('Periodicidad (default MENSUAL)'),
      confirm: z.boolean().optional().describe('Requerido para correr la nómina; sin él obtienes un preview de lo que hará'),
    },
    async ({ venueId, fechaPago, period, periodicidad, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'La nómina')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const per = period || currentPeriod()
      const cada = periodicidad ?? 'MENSUAL'
      if (!esFecha(fechaPago)) return text({ ok: false, error: `La fecha de pago ${fechaPago} no existe.` })
      // Se compara el cálculo que se va a guardar, justo antes de guardarlo: con otro sueldo u otra persona se detiene (hz:39ee10e9:D9).
      let v: NominaPorGuardar | undefined
      let otro: ReturnType<typeof cayoEnOtro> = null
      let faltaLaPoliza: string | undefined
      let faltaMarcarla = false
      let r: RunPayrollResult
      try {
        r = await runPayroll(venueId, per, cada, fechaPago, { staffId: scope.staffId }, porGuardar => {
          v = porGuardar
          otro = cayoEnOtro([per, porGuardar])
          return !confirm || !!otro
        })
      } catch (err) {
        // La nómina y su póliza se guardan por separado: si sólo falló la póliza, la nómina ya quedó y se dice (Codex dinero r1 B11).
        const laQueSeIbaAGuardar = v as NominaPorGuardar | undefined
        if (!laQueSeIbaAGuardar) throw err
        const { soloPoliza, totals, isnCents } = laQueSeIbaAGuardar
        const quedo = await corridaConSuPoliza(laQueSeIbaAGuardar, per, cada).catch(() => null)
        if (!quedo || quedo.posted || (soloPoliza && !quedo.conPoliza)) throw err
        // Pudo registrarse y fallar sólo su marca: entonces no falta la póliza, falta terminarla, y se dice (Codex dinero r2 B11 y r3 #2).
        faltaMarcarla = quedo.conPoliza
        if (!quedo.conPoliza)
          faltaLaPoliza =
            (await porQueNoEntraLaPoliza(laQueSeIbaAGuardar).catch(() => null)) ??
            (isUserFacingError(err) ? (err as Error).message : 'No se pudo registrar en este momento.')
        logger.warn('[MCP] payroll_run: la nómina quedó guardada y no se terminó de marcar', {
          ...{ venueId, conPoliza: quedo.conPoliza, error: (err as Error).message },
        })
        r = {
          ...{ needsFiscalSetup: false, missingMappings: [], alreadyExists: soloPoliza, payrollRunId: quedo.id, posted: quedo.conPoliza },
          ...{ totals, isnCents },
        }
      }
      if (!v) otro = cayoEnOtro([per, r]) // el mes que se VIO, aunque se confirme pasada la medianoche
      if (otro) return otro
      if (v && !confirm) {
        const { soloPoliza, rfc, lines, totals: t, isnCents } = v
        const $ = (cents: number) => formatoPesos(cents / 100)
        const nomina = `nómina ${cada.toLowerCase()} de ${mesLargo(per)}`
        const faltan = lines.length - EN_EL_MENSAJE_DE_NOMINA
        // Con el mes cerrado o la contabilidad en pausa la nómina sí se guarda, pero su póliza no: se dice antes, no al fallar.
        const yaTienePoliza = soloPoliza && !!(await corridaConSuPoliza(v, per, cada))?.conPoliza
        const sinPoliza = yaTienePoliza ? null : await porQueNoEntraLaPoliza(v)
        if (soloPoliza && sinPoliza)
          return text({
            ok: false,
            error: `La ${nomina} ya está corrida, pero su póliza contable todavía no se puede registrar. ${sinPoliza}`,
          })
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            periodo: per,
            fechaPago: v.fechaPago,
            ...(v.fechaPago !== fechaPago ? { requestedFechaPago: fechaPago } : {}),
            periodicidad: cada,
            rfc,
            empleados: t.empleados,
            personas: lines.map(l => ({
              nombre: l.nombre,
              percepciones: pesos(l.totalPercepcionesCents),
              subsidio: pesos(l.subsidioCents),
              isrRetenido: pesos(l.isrRetenidoCents),
              imssObrero: pesos(l.imssObreroCents),
              neto: pesos(l.netoCents),
            })),
            percepciones: pesos(t.percepcionesCents),
            subsidio: pesos(t.subsidioCents),
            isrRetenido: pesos(t.isrCents),
            imssObrero: pesos(t.imssCents),
            neto: pesos(t.netoCents),
            isn: pesos(isnCents),
            ...(sinPoliza ? { polizaPendiente: sinPoliza } : {}),
          },
          message: soloPoliza
            ? `La ${nomina} ya se había corrido (${cuantas(t.empleados)}, ${$(t.netoCents)} a pagar)` +
              (yaTienePoliza
                ? ' y su póliza contable ya está registrada: sólo falta marcarla como terminada. No se calcula ni se registra otra vez.'
                : `, pero le faltó su póliza contable: se registra ahora con esos mismos importes y fecha del ${diaLargo(v.fechaPago)}. No se calcula otra vez.`)
            : `Se corre la ${nomina}, con fecha de pago ${diaLargo(fechaPago)}, para ${cuantas(t.empleados)} de tu RFC ${rfc}: ${enLista([...lines.slice(0, EN_EL_MENSAJE_DE_NOMINA).map(l => `${l.nombre} (${$(l.netoCents)})`), ...(faltan > 0 ? [`${cuantas(faltan)} más`] : [])])}. ` +
              (faltan > 0 ? 'Antes de confirmar te puedo decir cuánto le toca a cada una. ' : '') +
              `Son ${$(t.percepcionesCents)} de sueldos, menos ${$(t.isrCents)} de ISR${t.subsidioCents ? ` (ya con ${$(t.subsidioCents)} de subsidio para el empleo)` : ''} y ${$(t.imssCents)} del IMSS: quedan ${$(t.netoCents)} a pagar. ` +
              (sinPoliza
                ? `Se guarda la nómina, pero su póliza contable queda pendiente. ${sinPoliza} `
                : `Se registra su póliza contable. `) +
              `Aquí no se le paga a nadie ni se timbran recibos. ` +
              (isnCents ? `Aparte, al negocio le tocan ${$(isnCents)} de impuesto sobre nómina. ` : '') +
              `Es una estimación, el cálculo definitivo lo hace tu nominista, y ya corrida no se vuelve a calcular.`,
        })
      }
      if (r.needsFiscalSetup)
        return text({
          ok: false,
          needsFiscalSetup: true,
          error: 'No se corrió la nómina: este local aún no tiene RFC/emisor fiscal configurado.',
        })
      if (r.missingMappings.length > 0)
        return text({ ok: false, faltanMapeos: r.missingMappings, error: 'Faltan cuentas de nómina en Configuración contable.' })
      if (!r.payrollRunId)
        return text({
          ok: false,
          empleados: 0,
          polizaPosteada: false,
          error: `No se corrió la nómina: no hay empleados activos con pago ${periodicidad ?? 'MENSUAL'}.`,
        })
      return text({
        ok: true,
        yaExistia: r.alreadyExists,
        ...(v ? {} : { mensaje: 'Esta nómina ya estaba corrida y con su póliza: no se calculó ni se registró otra vez.' }),
        ...(faltaLaPoliza
          ? {
              mensaje: `La nómina quedó guardada, pero falta su póliza contable. ${faltaLaPoliza} Cuando se pueda, pide otra vez esta misma nómina: sólo se registra la póliza, no se calcula de nuevo.`,
            }
          : {}),
        ...(faltaMarcarla
          ? {
              mensaje:
                'La nómina está guardada y su póliza contable está registrada, pero no se pudo marcar como terminada. Pide otra vez esta misma nómina para terminarla: no se calcula ni se registra de nuevo.',
            }
          : {}),
        polizaPosteada: r.posted,
        empleados: r.totals.empleados,
        percepciones: pesos(r.totals.percepcionesCents),
        isrRetenido: pesos(r.totals.isrCents),
        imssObrero: pesos(r.totals.imssCents),
        neto: pesos(r.totals.netoCents),
        isn: pesos(r.isnCents), // Impuesto sobre nómina (patrón) = percepciones × tasa estatal del emisor
        nota: 'ESTIMACIÓN — el ISN usa la tasa estatal configurada en el emisor (0 si no la pusiste). Falta el cálculo fino del IMSS con el salario base de cotización y timbrar los recibos de nómina. Confírmalo con tu nominista.',
      })
    },
  )

  // Timbrar recibos de nómina no se ofrece hasta construirlo completo (founder, 26-dic): hz:9bf53679:D2.
  server.tool(
    'fiscal_readiness',
    'Diagnóstico de PREPARACIÓN FISCAL (onboarding) de un local (Capa B, PREMIUM): "¿qué le falta para empezar a operar la contabilidad fiscal?". Revisa RFC, emisor (régimen + lugar de expedición), CSD (sello digital) activo/por vencer, código postal, catálogo de cuentas sembrado, configuración contable (movimientos con cuenta asignada) y empleados activos. Devuelve un checklist con estatus (ok/warn/missing + qué hacer), las CAPACIDADES desbloqueadas (puede facturar / contabilidad electrónica) y si la contabilidad (pólizas y cierre de periodo) está PAUSADA porque la organización ya tuvo productos con IVA distinto de 16 %, con el motivo para el cliente. Incluye el estado del IVA por producto (encendido, bloqueos, avisos de aparatos) y cuántas ventas quedaron fuera de la factura global (con varios RFC emisores, usa global_invoice_excluded_sales). Sólo lectura. Pasa venueId.',
    {
      venueId: z.string().describe('Local a diagnosticar (debe estar en tu alcance)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El diagnóstico de preparación fiscal')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })

      // IVA por producto (plan 6b, D20): con Facturación, el estado se ve también sin emisor (Codex r1 P3-11). Diagnóstico bajo demanda
      // (T5-a): pide la revisión completa. Si truena, el resto del diagnóstico sale igual (Minor T9-3): `null` y queda en el log.
      const ivaPorProducto = await estadoIvaPorProducto(venueId, new Date(), { conRevision: true }).then(
        iva => ({ encendido: iva.encendido, bloqueos: iva.bloqueos, avisos: iva.avisos, facturasSinSello: iva.facturasSinSello }),
        (err: unknown) => {
          logger.warn('[MCP] fiscal_readiness: no se pudo leer el estado del IVA por producto', {
            venueId,
            error: err instanceof Error ? err.message : String(err),
          })
          return null
        },
      )

      const r = await getFiscalReadiness(venueId)
      if (r.needsFiscalSetup) {
        return text({ ok: true, needsFiscalSetup: true, mensaje: 'Este local aún no tiene RFC/emisor fiscal configurado.', ivaPorProducto })
      }
      const pausada = r.organizationId ? await contabilidadPausada(r.organizationId) : false
      return text({
        ok: true,
        rfc: r.rfc,
        razonSocial: r.legalName,
        regimenFiscal: r.regimenFiscal,
        resumen: r.resumen,
        capacidades: {
          puedeFacturar: r.capabilities.puedeFacturar,
          puedeTimbrarNomina: r.capabilities.puedeTimbrarNomina,
          contabilidadElectronicaLista: r.capabilities.contabilidadElectronicaLista,
        },
        contabilidad: { pausada, motivo: pausada ? MOTIVO_CONTABILIDAD_IVA_MIXTO : null },
        ivaPorProducto,
        ventasFueraDeLaGlobal: await ventasFueraDeLaGlobal(venueId),
        checklist: r.checks.map(c => ({ punto: c.label, estatus: c.status, detalle: c.detail })),
        nota: 'estatus: ok = listo · warn = revisa · missing = falta. Las capacidades resumen qué puedes hacer ya con la configuración actual.',
      })
    },
  )

  server.tool(
    'bank_reconciliation_summary',
    'Conciliación bancaria (PRO): lista los estados de cuenta subidos de un local y cuántos depósitos del banco ya cuadraron contra lo que Avoqado depositó (conciliados/movimientos). Responde "¿ya cuadró mi banco?". Pasa venueId.',
    {
      venueId: z.string().describe('Local a reportar (debe estar en tu alcance)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'BANK_RECONCILIATION', 'La conciliación bancaria')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const statements = await listStatements(venueId)
      return text({
        ok: true,
        estadosDeCuenta: statements.map(s => ({
          id: s.id,
          archivo: s.fileName,
          periodo: { desde: s.periodStart, hasta: s.periodEnd },
          movimientos: s.lineCount,
          conciliados: s.matchedCount,
          // D24: depósitos que esperan la comisión de su día para decidirse (se deciden solos al abrir el estado de cuenta en el panel).
          esperanComision: s._count?.lines ?? 0,
          estatus: s.status,
          subido: s.createdAt,
        })),
        ...(statements.some(s => (s._count?.lines ?? 0) > 0)
          ? {
              nota: 'Algunos depósitos esperan a que se calcule la comisión de un cobro de su día: todavía no se dicen «conciliados» ni «sin conciliar». Ábrelo en el panel: ahí se deciden solos los que ya tienen su comisión y te dice cuántos cobros los detienen y si alguno necesita que soporte revise el cálculo.',
            }
          : {}),
      })
    },
  )

  server.tool(
    'accounting_period_locks',
    'Lista los candados de periodo contables del contribuyente (Capa B, PREMIUM): qué meses están CERRADOS (no admiten pólizas nuevas) o reabiertos, con fecha y motivo. Lectura: accounting:read + CFDI. Pasa venueId.',
    { venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:read', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El candado de periodo')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      const r = await listPeriodLocks(venueId)
      if (r.needsFiscalSetup) return text({ ok: true, needsFiscalSetup: true })
      return text({
        ok: true,
        rfc: r.rfc,
        candados: r.locks.map(l => ({
          periodo: l.period,
          estado: l.status === 'CLOSED' ? 'CERRADO' : 'ABIERTO',
          cerradoEl: l.closedAt,
          reabiertoEl: l.reopenedAt,
          motivo: l.reason,
        })),
      })
    },
  )

  server.tool(
    'close_accounting_period',
    'CIERRA un periodo contable (Capa B, PREMIUM): tras cerrarlo NO se pueden postear ni corregir pólizas dentro de ese mes — protege lo ya declarado al SAT. Escritura de alto impacto: requiere accounting:manage + CFDI y va CONFIRM-GATED (primera llamada = preview; vuelve a llamar con confirm:true). Pasa venueId, period (AAAA-MM) y opcionalmente reason.',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .describe('Periodo a cerrar AAAA-MM (mes 01-12)'),
      reason: z.string().max(500).optional().describe('Motivo del cierre (bitácora)'),
      confirm: z.boolean().optional().describe('Debe ser true para cerrar; sin él recibes un preview'),
    },
    async ({ venueId, period, reason, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El candado de periodo')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      if (!confirm) {
        if (!(await resolveScopeOrNull(venueId))) return text({ ok: false, needsFiscalSetup: true })
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            periodo: period,
            accion: 'CERRAR',
            efecto: 'No se podrán postear ni corregir pólizas dentro de este mes',
            motivo: reason ?? null,
          },
          message: `Esto CERRARÁ el periodo ${period}: ninguna póliza nueva podrá postearse dentro. Vuelve a llamar con confirm:true para cerrar.`,
        })
      }
      const r = await closePeriod(venueId, period, { staffId: scope.staffId }, reason)
      if (r.needsFiscalSetup) return text({ ok: false, needsFiscalSetup: true })
      if (r.sinCambios)
        return text({
          ok: true,
          periodo: period,
          estado: 'CERRADO',
          sinCambios: true,
          message: `El periodo ${period} ya estaba cerrado: no se cambió nada, conserva su motivo y su fecha de cierre.`,
        })
      await auditMcpWrite(scope, {
        action: 'ACCOUNTING_PERIOD_CLOSED',
        entity: 'AccountingPeriodLock',
        entityId: period,
        venueId,
        data: { period, reason: reason ?? null },
      })
      return text({ ok: true, periodo: period, estado: 'CERRADO' })
    },
  )

  server.tool(
    'reopen_accounting_period',
    'REABRE un periodo contable cerrado (Capa B, PREMIUM): permite volver a postear/corregir pólizas en ese mes. Sensible (el mes pudo ya declararse al SAT). Escritura: accounting:manage + CFDI, CONFIRM-GATED. Pasa venueId, period (AAAA-MM) y opcionalmente reason.',
    {
      venueId: z.string().describe('Local del contribuyente (debe estar en tu alcance)'),
      period: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .describe('Periodo a reabrir AAAA-MM'),
      reason: z.string().max(500).optional().describe('Motivo de la reapertura (bitácora)'),
      confirm: z.boolean().optional().describe('Debe ser true para reabrir; sin él recibes un preview'),
    },
    async ({ venueId, period, reason, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('accounting:manage', venueId)
      const gate = await planGateMessage(venueId, 'CFDI', 'El candado de periodo')
      if (gate) return text({ ok: false, planRequired: true, feature: 'CFDI', error: gate })
      if (!confirm) {
        if (!(await resolveScopeOrNull(venueId))) return text({ ok: false, needsFiscalSetup: true })
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            periodo: period,
            accion: 'REABRIR',
            efecto: 'Se podrán volver a postear/corregir pólizas en este mes',
            motivo: reason ?? null,
          },
          message: `Esto REABRIRÁ el periodo ${period} (pudo ya estar declarado al SAT). Vuelve a llamar con confirm:true para reabrir.`,
        })
      }
      const r = await reopenPeriod(venueId, period, { staffId: scope.staffId }, reason)
      if (r.needsFiscalSetup) return text({ ok: false, needsFiscalSetup: true })
      await auditMcpWrite(scope, {
        action: 'ACCOUNTING_PERIOD_REOPENED',
        entity: 'AccountingPeriodLock',
        entityId: period,
        venueId,
        data: { period, reason: reason ?? null },
      })
      return text({ ok: true, periodo: period, estado: 'ABIERTO' })
    },
  )
}
