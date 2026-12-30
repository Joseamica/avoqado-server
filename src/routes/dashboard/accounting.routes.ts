/**
 * Dashboard Accounting Routes — Capa A (gerencial)
 *
 * Estado de resultados (ingresos) de un local. INCLUIDO para todos los venues:
 * gateado SOLO por permiso `accounting:read`, sin `checkFeatureAccess`. El paywall
 * (Feature ACCOUNTING → Pro) se reserva para la futura Capa B (contabilidad fiscal).
 *
 * Montado en dashboard.routes.ts bajo `/venues/:venueId/accounting`
 * (con authenticateTokenMiddleware). `mergeParams` expone :venueId al sub-router.
 */

import express from 'express'
import { z } from 'zod'

import * as accountingController from '@/controllers/dashboard/accounting.dashboard.controller'
import * as chartController from '@/controllers/dashboard/chartOfAccounts.controller'
import * as mappingController from '@/controllers/dashboard/accountMapping.controller'
import * as journalController from '@/controllers/dashboard/journalEntry.controller'
import * as periodLockController from '@/controllers/dashboard/periodLock.controller'
import { getTrialBalanceController } from '@/controllers/dashboard/trialBalance.controller'
import * as accountingExportController from '@/controllers/dashboard/accounting.export.controller'
import { getAccountingReportsController } from '@/controllers/dashboard/accountingReports.controller'
import { getIvaCashflowController } from '@/controllers/dashboard/ivaFlujo.controller'
import { generatePoliciesController } from '@/controllers/dashboard/autoPosting.controller'
import {
  createExpenseController,
  importExpenseXmlController,
  listExpensesController,
  generateExpensePoliciesController,
  markExpensePaidController,
  getDiotController,
} from '@/controllers/dashboard/expense.controller'
import {
  getCatalogoXmlController,
  getBalanzaXmlController,
  getPolizasXmlController,
} from '@/controllers/dashboard/contabilidadElectronica.controller'
import {
  getIsrProvisionalController,
  getProfitCoefficientController,
  setProfitCoefficientController,
} from '@/controllers/dashboard/isr.controller'
import { getSalesRetentionController, setSalesRetentionController } from '@/controllers/dashboard/salesRetention.controller'
import {
  disposeFixedAssetController,
  generateDepreciationController,
  listAssetTypesController,
  listFixedAssetsController,
  registerFixedAssetController,
  updateFixedAssetController,
} from '@/controllers/dashboard/fixedAsset.controller'
import { getFiscalLossController, setFiscalLossController } from '@/controllers/dashboard/fiscalLoss.controller'
import { getFiscalReadinessController } from '@/controllers/dashboard/fiscalReadiness.controller'
import { getAccountLedgerController } from '@/controllers/dashboard/accountLedger.controller'
import { getAccountsPayableController } from '@/controllers/dashboard/accountsPayable.controller'
import {
  createEmployeeController,
  listEmployeesController,
  payrollPreviewController,
  runPayrollController,
  stampPayrollController,
} from '@/controllers/dashboard/nomina.controller'
import { checkFeatureAccess } from '@/middlewares/checkFeatureAccess.middleware'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { validateRequest } from '@/middlewares/validation'
import { FORMAS_DE_PAGO_SAT } from '@/services/fiscal/satCatalog'

const router = express.Router({ mergeParams: true })

const venueParamSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
})

const LEDGER_TYPES = ['ACTIVO', 'PASIVO', 'CAPITAL', 'INGRESO', 'COSTO', 'GASTO', 'ORDEN'] as const
const LEDGER_NATURES = ['DEUDORA', 'ACREEDORA'] as const

const createAccountSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    code: z.string().min(1, { message: 'El código de la cuenta es requerido.' }).max(40),
    name: z.string().min(1, { message: 'El nombre de la cuenta es requerido.' }).max(200),
    satGroupingCode: z.string().min(1, { message: 'El código agrupador SAT es requerido.' }).max(40),
    type: z.enum(LEDGER_TYPES, { errorMap: () => ({ message: 'Tipo de cuenta no válido.' }) }),
    nature: z.enum(LEDGER_NATURES).optional(),
    parentCode: z.string().max(40).nullable().optional(),
  }),
})

const updateAccountSchema = z.object({
  params: z.object({
    venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }),
    accountId: z.string().cuid({ message: 'El ID de la cuenta no es válido.' }),
  }),
  body: z.object({
    name: z.string().min(1).max(200).optional(),
    satGroupingCode: z.string().min(1).max(40).optional(),
    nature: z.enum(LEDGER_NATURES).optional(),
    isActive: z.boolean().optional(),
  }),
})

// Las tres rutas comparten el mismo contrato: :venueId cuid + rango from/to AAAA-MM-DD.
/**
 * True solo si `s` (AAAA-MM-DD, ya validado por el regex) es una fecha REAL del calendario.
 * Descarta mes 13, día 99, 30-feb, etc. — que sí pasan el regex pero reventarían en
 * `parseDbDateRange`. Si el formato no calza, devuelve true para dejar que el regex reporte.
 */
const isRealCalendarDate = (s: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return true
  const [y, m, d] = s.split('-').map(Number)
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

const periodSchema = z.object({
  params: z.object({
    venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }),
  }),
  query: z.object({
    from: z
      .string({ required_error: 'La fecha inicial (from) es requerida.' })
      .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha inicial (from) debe tener formato AAAA-MM-DD.' })
      .refine(isRealCalendarDate, { message: 'La fecha inicial (from) no es una fecha válida del calendario.' }),
    to: z
      .string({ required_error: 'La fecha final (to) es requerida.' })
      .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha final (to) debe tener formato AAAA-MM-DD.' })
      .refine(isRealCalendarDate, { message: 'La fecha final (to) no es una fecha válida del calendario.' }),
  }),
})

/**
 * GET /api/v1/dashboard/venues/:venueId/accounting/income-statement?from=&to=
 *
 * Estado de resultados de ingresos del periodo: ventas brutas, devoluciones, ingreso
 * neto, base e IVA trasladado (precios IVA-incluido), propinas (informativas) y métricas.
 *
 * @permission accounting:read
 */
router.get('/income-statement', checkPermission('accounting:read'), validateRequest(periodSchema), accountingController.getIncomeStatement)

/**
 * GET /api/v1/dashboard/venues/:venueId/accounting/business-summary?from=&to=
 *
 * Resumen del negocio (portada de Contabilidad): ingreso del periodo, facturación
 * (CFDIs timbrados), cobro efectivo vs banco, comisiones, propinas y estado de la
 * conciliación bancaria. Read-model, incluido. @permission accounting:read
 */
router.get('/business-summary', checkPermission('accounting:read'), validateRequest(periodSchema), accountingController.getBusinessSummary)

/**
 * GET /api/v1/dashboard/venues/:venueId/accounting/banks?from=&to=
 *
 * Bancos y cajas: entradas por método de cobro del periodo, separando caja
 * (efectivo) de banco (electrónico, neto de comisiones). @permission accounting:read
 */
router.get('/banks', checkPermission('accounting:read'), validateRequest(periodSchema), accountingController.getBankAndCashSummary)

// ───────────────────────────────────────────────────────────────────────────
// Preparación fiscal (onboarding) — diagnóstico read-only. Gated PREMIUM (CFDI).
// ───────────────────────────────────────────────────────────────────────────

/** GET /accounting/readiness — checklist de preparación fiscal + capacidades desbloqueadas. */
router.get(
  '/readiness',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(venueParamSchema),
  getFiscalReadinessController,
)

// ───────────────────────────────────────────────────────────────────────────
// Catálogo de cuentas (Capa B fiscal) — gated PREMIUM (bundle con CFDI).
// Ver = accounting:read; sembrar/editar = accounting:manage. checkFeatureAccess('CFDI')
// es el gate autoritativo (PREMIUM): mismo candado que las rutas de facturación.
// ───────────────────────────────────────────────────────────────────────────

/** GET /accounting/chart-of-accounts — catálogo del local (o needsFiscalSetup). */
router.get(
  '/chart-of-accounts',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(venueParamSchema),
  chartController.getChartOfAccounts,
)

/** POST /accounting/chart-of-accounts/seed — siembra el catálogo base por giro (idempotente). */
router.post(
  '/chart-of-accounts/seed',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(venueParamSchema),
  chartController.seedChartOfAccounts,
)

/** POST /accounting/chart-of-accounts — crea una cuenta nueva. */
router.post(
  '/chart-of-accounts',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(createAccountSchema),
  chartController.createLedgerAccount,
)

/** PATCH /accounting/chart-of-accounts/:accountId — edita una cuenta. */
router.patch(
  '/chart-of-accounts/:accountId',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(updateAccountSchema),
  chartController.updateLedgerAccount,
)

// ───────────────────────────────────────────────────────────────────────────
// Configuración contable (AccountMapping) — gated PREMIUM (bundle con CFDI).
// ───────────────────────────────────────────────────────────────────────────

const setMappingSchema = z.object({
  params: z.object({
    venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }),
    movementType: z.string().min(1, { message: 'El tipo de movimiento es requerido.' }),
  }),
  body: z.object({
    ledgerAccountId: z.string().cuid({ message: 'El ID de la cuenta no es válido.' }).nullable(),
  }),
})

/** GET /accounting/account-mapping — los 16 movimientos con su cuenta. */
router.get(
  '/account-mapping',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(venueParamSchema),
  mappingController.getAccountMapping,
)

/** POST /accounting/account-mapping/seed — siembra los defaults (idempotente). */
router.post(
  '/account-mapping/seed',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(venueParamSchema),
  mappingController.seedAccountMapping,
)

/** PATCH /accounting/account-mapping/:movementType — reasigna un movimiento a una cuenta. */
router.patch(
  '/account-mapping/:movementType',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(setMappingSchema),
  mappingController.setAccountMapping,
)

// ───────────────────────────────────────────────────────────────────────────
// Libro diario · Pólizas (JournalEntry) — gated PREMIUM (bundle con CFDI).
// ───────────────────────────────────────────────────────────────────────────

const createEntrySchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha debe tener formato AAAA-MM-DD.' }),
    concept: z.string().min(1, { message: 'El concepto de la póliza es requerido.' }).max(300),
    lines: z
      .array(
        z.object({
          ledgerAccountId: z.string().cuid({ message: 'El ID de la cuenta no es válido.' }),
          debitCents: z.number().int().min(0),
          creditCents: z.number().int().min(0),
          description: z.string().max(300).nullable().optional(),
        }),
      )
      .min(2, { message: 'Una póliza necesita al menos dos líneas.' }),
  }),
})

/** GET /accounting/journal?period=YYYY-MM — libro diario. */
router.get(
  '/journal',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(venueParamSchema),
  journalController.getJournal,
)

/** POST /accounting/journal — crea una póliza manual (balanceada). */
router.post(
  '/journal',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(createEntrySchema),
  journalController.createJournalEntry,
)

// ───────────────────────────────────────────────────────────────────────────
// Candado de periodo — cerrar/reabrir meses contables. Gated PREMIUM (CFDI).
// Ver = accounting:read; cerrar/reabrir = accounting:manage.
// ───────────────────────────────────────────────────────────────────────────

const periodLockSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'El periodo debe tener formato AAAA-MM (mes 01-12).' }),
    reason: z.string().max(500, { message: 'El motivo es demasiado largo (máx. 500).' }).optional(),
  }),
})

/** GET /accounting/period-locks — candados de periodo del contribuyente. */
router.get(
  '/period-locks',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(venueParamSchema),
  periodLockController.getPeriodLocks,
)

/** POST /accounting/period-locks/close — cierra un periodo (bloquea pólizas nuevas dentro). */
router.post(
  '/period-locks/close',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(periodLockSchema),
  periodLockController.closePeriodController,
)

/** POST /accounting/period-locks/reopen — reabre un periodo cerrado (permite correcciones). */
router.post(
  '/period-locks/reopen',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(periodLockSchema),
  periodLockController.reopenPeriodController,
)

// ───────────────────────────────────────────────────────────────────────────
// Balanza de comprobación — read-model sobre pólizas. Gated PREMIUM (CFDI).
// ───────────────────────────────────────────────────────────────────────────

const trialBalanceSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
  }),
})

/** GET /accounting/trial-balance?period=YYYY-MM — balanza de comprobación (default: mes actual). */
router.get(
  '/trial-balance',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(trialBalanceSchema),
  getTrialBalanceController,
)

/**
 * GET /accounting/trial-balance/export?period=&format=&columns= — the trial balance as a file.
 *
 * No `validateRequest`: that middleware REPLACES `req.query` with whatever Zod parsed, so a
 * schema that does not list `format` and `columns` strips them silently and every export comes
 * out as a full CSV. The controller parses them and the service validates the period. Same
 * pattern as the exports already in production (payments, orders, sales summary).
 */
router.get(
  '/trial-balance/export',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  accountingExportController.exportTrialBalance,
)

const accountLedgerSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({
    accountCode: z.string().min(1, { message: 'El código de la cuenta es requerido.' }).max(40),
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
  }),
})

/** GET /accounting/account-ledger?accountCode=&period=YYYY-MM — auxiliar de cuenta (movimientos + saldo corrido). */
router.get(
  '/account-ledger',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(accountLedgerSchema),
  getAccountLedgerController,
)

/** GET /accounting/reports?period=YYYY-MM — estado de resultados + balance general. */
router.get(
  '/reports',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(trialBalanceSchema),
  getAccountingReportsController,
)

/** GET /accounting/vat-flow?period=YYYY-MM — IVA en flujo de efectivo (trasladado cobrado del contribuyente). */
router.get(
  '/vat-flow',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(trialBalanceSchema),
  getIvaCashflowController,
)

/** POST /accounting/generate-policies?period=YYYY-MM — posteo automático de pólizas desde los pagos. */
router.post(
  '/generate-policies',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(trialBalanceSchema),
  generatePoliciesController,
)

// ───────────────────────────────────────────────────────────────────────────
// Buzón de CFDIs / Gastos (Capa B, Pilar #2) — gated PREMIUM (bundle con CFDI).
// Captura de CFDIs recibidos → IVA acreditable + DIOT + costos/gastos reales.
// ───────────────────────────────────────────────────────────────────────────

const cents = (label: string) =>
  z
    .number({ invalid_type_error: `El monto '${label}' debe ser un número en centavos.` })
    .int({ message: `El monto '${label}' debe ser un entero en centavos.` })
    .min(0, { message: `El monto '${label}' no puede ser negativo.` })
const dateStr = (label: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: `La ${label} debe tener formato AAAA-MM-DD.` })

/** Clave de c_FormaPago ('01' = efectivo). Un texto suelto («efectivo») o '99' (por definir) no dicen con qué: contarían como del banco. */
const formaPagoSat = z
  .string()
  .refine(f => FORMAS_DE_PAGO_SAT.has(f), { message: 'Di con qué se pagó, con su clave de 2 dígitos del SAT (01 es efectivo).' })
  .nullable()
  .optional()

const createExpenseSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    proveedorRfc: z.string().min(1, { message: 'El RFC del proveedor es requerido.' }).max(20),
    proveedorNombre: z.string().min(1, { message: 'El nombre del proveedor es requerido.' }).max(300),
    proveedorRegimen: z.string().max(10).nullable().optional(),
    tipoTercero: z.enum(['NACIONAL', 'EXTRANJERO', 'GLOBAL']).optional(),
    comprobanteTipo: z.enum(['INGRESO', 'EGRESO', 'NOMINA', 'PAGO', 'TRASLADO']).optional(),
    usoCfdi: z.string().max(10).nullable().optional(),
    metodoPago: z.enum(['PUE', 'PPD']).optional(),
    formaPago: formaPagoSat,
    categoria: z.enum(['COSTO_MERCANCIA', 'GASTO_GENERAL', 'ARRENDAMIENTO', 'COMBUSTIBLE', 'HONORARIOS', 'SERVICIOS', 'OTRO']).optional(),
    fechaEmision: dateStr('fecha de emisión'),
    fechaPago: dateStr('fecha de pago').nullable().optional(),
    subtotalCents: cents('subtotal'),
    descuentoCents: cents('descuento').optional(),
    ivaCents: cents('IVA').optional(),
    iva16Cents: cents('IVA 16%').optional(),
    iva16BaseCents: cents('base 16%').optional(),
    iva8Cents: cents('IVA 8%').optional(),
    iva8BaseCents: cents('base 8%').optional(),
    iva0BaseCents: cents('base 0%').optional(),
    noObjetoBaseCents: cents('importe que no causa IVA').optional(),
    ivaComoEnLaFactura: z.boolean().optional(),
    exentoBaseCents: cents('base exenta').optional(),
    iepsCents: cents('IEPS').optional(),
    isrRetenidoCents: cents('ISR retenido').optional(),
    ivaRetenidoCents: cents('IVA retenido').optional(),
    totalCents: cents('total'),
    deducible: z.boolean().optional(),
    ivaAcreditable: z.boolean().optional(),
    paid: z.boolean().optional(),
    uuid: z.string().max(60).nullable().optional(),
    serie: z.string().max(40).nullable().optional(),
    folio: z.string().max(40).nullable().optional(),
    source: z.enum(['MANUAL', 'XML_UPLOAD', 'SAT_DESCARGA']).optional(),
    supplierId: z.string().cuid({ message: 'El ID del proveedor no es válido.' }).nullable().optional(),
  }),
})

const listExpensesSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
    paymentStatus: z.enum(['UNPAID', 'PARTIALLY_PAID', 'PAID']).optional(),
    proveedorRfc: z.string().max(20).optional(),
    includeCancelled: z.enum(['true', 'false']).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    cursor: z.string().max(200).optional(),
  }),
})

/** POST /accounting/expenses — registra un gasto / CFDI recibido. */
router.post(
  '/expenses',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(createExpenseSchema),
  createExpenseController,
)

/** GET /accounting/expenses?period=&paymentStatus=&proveedorRfc=&limit=&cursor= — lista los gastos del contribuyente. */
router.get(
  '/expenses',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(listExpensesSchema),
  listExpensesController,
)

/**
 * GET /accounting/expenses/export?period=&paymentStatus=&proveedorRfc=&format=&columns=
 *
 * Declared BEFORE `/expenses/:expenseId/pay` so Express never reads "export" as `:expenseId`.
 * No `validateRequest`, for the same reason as the trial balance above: it would strip `format`
 * and `columns`.
 */
router.get('/expenses/export', checkFeatureAccess('CFDI'), checkPermission('accounting:read'), accountingExportController.exportExpenses)

/** POST /accounting/expenses/generate-policies?period=YYYY-MM — postea las pólizas de gasto del periodo. */
router.post(
  '/expenses/generate-policies',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(trialBalanceSchema),
  generateExpensePoliciesController,
)

const importXmlSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({ xml: z.string().min(1, { message: 'El XML del CFDI es requerido.' }).max(2_000_000) }),
})

/** POST /accounting/expenses/import-xml — importa un gasto desde el XML de un CFDI recibido. */
router.post(
  '/expenses/import-xml',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(importXmlSchema),
  importExpenseXmlController,
)

const markPaidSchema = z.object({
  params: z.object({
    venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }),
    expenseId: z.string().cuid({ message: 'El ID del gasto no es válido.' }),
  }),
  body: z.object({
    fechaPago: dateStr('fecha de pago'),
    formaPago: formaPagoSat,
  }),
})

/** POST /accounting/expenses/:expenseId/pay — marca un gasto como pagado (cash-basis) + póliza de pago. */
router.post(
  '/expenses/:expenseId/pay',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(markPaidSchema),
  markExpensePaidController,
)

/** GET /accounting/diot?period=YYYY-MM — DIOT (IVA pagado a proveedores por tercero y tasa). */
router.get('/diot', checkFeatureAccess('CFDI'), checkPermission('accounting:read'), validateRequest(trialBalanceSchema), getDiotController)

const accountsPayableSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({
    asOf: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha (asOf) debe tener formato AAAA-MM-DD.' })
      .optional(),
  }),
})

/** GET /accounting/accounts-payable?asOf=YYYY-MM-DD — antigüedad de saldos de proveedores (CxP). */
router.get(
  '/accounts-payable',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(accountsPayableSchema),
  getAccountsPayableController,
)

// ───────────────────────────────────────────────────────────────────────────
// Contabilidad electrónica (SAT, Anexo 24) — XML del catálogo + balanza. Gated PREMIUM (CFDI).
// ───────────────────────────────────────────────────────────────────────────

const balanzaXmlSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
    tipoEnvio: z.enum(['N', 'C']).optional(),
  }),
})

/** GET /accounting/electronic/catalogo?period=YYYY-MM — XML del catálogo de cuentas (Anexo 24, 1.3). */
router.get(
  '/electronic/catalogo',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(trialBalanceSchema),
  getCatalogoXmlController,
)

/** GET /accounting/electronic/balanza?period=YYYY-MM&tipoEnvio=N|C — XML de la balanza de comprobación (Anexo 24, 1.3). */
router.get(
  '/electronic/balanza',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(balanzaXmlSchema),
  getBalanzaXmlController,
)

const polizasXmlSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
    tipoSolicitud: z.enum(['AF', 'FC', 'DE', 'CO']).optional(),
    numOrden: z.string().max(40).optional(),
    numTramite: z.string().max(40).optional(),
  }),
})

/** GET /accounting/electronic/polizas?period=YYYY-MM&tipoSolicitud=&numOrden=&numTramite= — XML de pólizas (Anexo 24, 1.3). */
router.get(
  '/electronic/polizas',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(polizasXmlSchema),
  getPolizasXmlController,
)

// ───────────────────────────────────────────────────────────────────────────
// ISR — pago provisional (estimación). Gated PREMIUM (CFDI).
// ───────────────────────────────────────────────────────────────────────────

const isrSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
    regime: z.enum(['RESICO', 'GENERAL']).optional(),
  }),
})

/** GET /accounting/isr?period=YYYY-MM&regime=RESICO|GENERAL — estimación del pago provisional de ISR. */
router.get('/isr', checkFeatureAccess('CFDI'), checkPermission('accounting:read'), validateRequest(isrSchema), getIsrProvisionalController)

// Coeficiente de utilidad de una sociedad (D18b) — el contador lo captura «desde» un mes; el ISR general de la sociedad lo usa.
const periodo = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'El periodo debe tener formato AAAA-MM.' })
const profitCoefficientGetSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({ period: periodo.optional() }),
})
const profitCoefficientSetSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    period: periodo,
    coeficiente: z.number().min(0).lt(10_000).optional(), // sin él se conserva el vigente
    ptuPagadaCents: cents('PTU pagada').optional(),
  }),
})
/** GET/PUT /accounting/isr-coefficient — coeficiente de utilidad y PTU pagada de la sociedad, «desde» un mes. */
router.get(
  '/isr-coefficient',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(profitCoefficientGetSchema),
  getProfitCoefficientController,
)
router.put(
  '/isr-coefficient',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(profitCoefficientSetSchema),
  setProfitCoefficientController,
)

// Retención en ventas (Capa B) — captura manual por periodo de lo que los clientes morales retuvieron.
const salesRetentionGetSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
  }),
})
const salesRetentionSetSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    period: z.string().regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' }),
    isrRetenidoCents: cents('ISR retenido').optional(),
    ivaRetenidoCents: cents('IVA retenido').optional(),
    note: z.string().max(300).nullable().optional(),
  }),
})
/** GET/PUT /accounting/sales-retention — retención en ventas del periodo (reduce IVA a pagar e ISR). */
router.get(
  '/sales-retention',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(salesRetentionGetSchema),
  getSalesRetentionController,
)
router.put(
  '/sales-retention',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(salesRetentionSetSchema),
  setSalesRetentionController,
)

// Activos fijos (Capa B) — registro opt-in de inversiones + corrida de depreciación (deducción de inversiones).
const fixedAssetListSchema = z.object({ params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }) })
const fixedAssetRegisterSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    description: z.string().min(1, { message: 'La descripción es requerida.' }).max(200),
    assetType: z.string().min(1, { message: 'El tipo de activo es requerido.' }),
    moiCents: z.number({ message: 'El monto es requerido.' }).int().positive({ message: 'El monto debe ser mayor a cero.' }),
    annualRate: z.number().min(0).max(1).optional(),
    acquisitionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha de adquisición debe ser AAAA-MM-DD.' }),
    inServiceDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha de inicio de uso debe ser AAAA-MM-DD.' })
      .optional(),
    salvageValueCents: z.number().int().min(0).optional(),
    inpcFactor: z.number().positive({ message: 'El factor INPC debe ser mayor a 0.' }).max(10).nullable().optional(),
    sourceExpenseId: z.string().cuid().nullable().optional(),
  }),
})
const fixedAssetDepreciateSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
  }),
})
/** Catálogo de tipos de activo fijo con su tasa oficial default. */
router.get('/asset-types', checkFeatureAccess('CFDI'), checkPermission('accounting:read'), listAssetTypesController)
/** GET/POST /accounting/fixed-assets — lista / registra activos fijos. */
router.get(
  '/fixed-assets',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(fixedAssetListSchema),
  listFixedAssetsController,
)
router.post(
  '/fixed-assets',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(fixedAssetRegisterSchema),
  registerFixedAssetController,
)
/** POST /accounting/fixed-assets/depreciate — corre la depreciación del periodo (idempotente). */
router.post(
  '/fixed-assets/depreciate',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(fixedAssetDepreciateSchema),
  generateDepreciationController,
)
const fixedAssetUpdateSchema = z.object({
  params: z.object({
    venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }),
    assetId: z.string().cuid({ message: 'El ID del activo no es válido.' }),
  }),
  body: z.object({
    description: z.string().min(1).max(200).optional(),
    assetType: z.string().min(1).optional(),
    moiCents: cents('monto de la inversión').optional(),
    annualRate: z.number().min(0).max(1).optional(),
    salvageValueCents: cents('valor de rescate').optional(),
    inpcFactor: z.number().positive({ message: 'El factor INPC debe ser mayor a 0.' }).max(10).nullable().optional(),
    acquisitionDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha debe ser AAAA-MM-DD.' })
      .optional(),
    inServiceDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha debe ser AAAA-MM-DD.' })
      .optional(),
  }),
})
const fixedAssetDisposeSchema = z.object({
  params: z.object({
    venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }),
    assetId: z.string().cuid({ message: 'El ID del activo no es válido.' }),
  }),
  body: z.object({
    disposalDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha de baja debe ser AAAA-MM-DD.' }),
    proceedsCents: cents('precio de venta').nullable().optional(),
  }),
})
/** PATCH /accounting/fixed-assets/:assetId — editar · POST .../dispose — dar de baja. */
router.patch(
  '/fixed-assets/:assetId',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(fixedAssetUpdateSchema),
  updateFixedAssetController,
)
router.post(
  '/fixed-assets/:assetId/dispose',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(fixedAssetDisposeSchema),
  disposeFixedAssetController,
)

// Pérdidas fiscales de ejercicios anteriores (Capa B) — saldo pendiente de amortizar; el ISR general lo resta.
const fiscalLossGetSchema = z.object({ params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }) })
const fiscalLossSetSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    pendingCents: cents('saldo de pérdidas').optional(),
    note: z.string().max(300).nullable().optional(),
  }),
})
/** GET/PUT /accounting/fiscal-loss — saldo de pérdidas de ejercicios anteriores del contribuyente. */
router.get(
  '/fiscal-loss',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(fiscalLossGetSchema),
  getFiscalLossController,
)
router.put(
  '/fiscal-loss',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(fiscalLossSetSchema),
  setFiscalLossController,
)

// ───────────────────────────────────────────────────────────────────────────
// Nómina (Capa B) — empleados + corrida de nómina. Gated PREMIUM (CFDI).
// ───────────────────────────────────────────────────────────────────────────

const PERIODICIDAD = ['SEMANAL', 'QUINCENAL', 'MENSUAL'] as const

const createEmployeeSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    nombre: z.string().min(1, { message: 'El nombre del empleado es requerido.' }).max(200),
    rfcEmpleado: z.string().min(1, { message: 'El RFC del empleado es requerido.' }).max(20),
    curp: z.string().max(20).nullable().optional(),
    nss: z.string().max(20).nullable().optional(),
    puesto: z.string().max(120).nullable().optional(),
    salarioMensualBrutoCents: cents('salario mensual'),
    sbcMensualCents: cents('SBC').nullable().optional(),
    salarioDiarioIntegradoCents: cents('SDI').nullable().optional(),
    periodicidadPago: z.enum(PERIODICIDAD).optional(),
    tipoContrato: z.string().max(2).optional(),
    tipoRegimen: z.string().max(2).optional(),
    claveEntFed: z.string().max(3).nullable().optional(),
    numEmpleado: z.string().max(15).nullable().optional(),
    registroPatronal: z.string().max(20).nullable().optional(),
    fechaIngreso: dateStr('fecha de ingreso').nullable().optional(),
    activo: z.boolean().optional(),
  }),
})

const stampPayrollSchema = z.object({
  params: z.object({
    venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }),
    payrollRunId: z.string().cuid({ message: 'El ID de la corrida no es válido.' }),
  }),
})

const payrollPreviewSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  query: z.object({
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
    periodicidad: z.enum(PERIODICIDAD).optional(),
    fechaPago: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha de pago debe tener formato AAAA-MM-DD.' })
      .optional(),
  }),
})

const runPayrollSchema = z.object({
  params: z.object({ venueId: z.string().cuid({ message: 'El ID de la sucursal no es válido.' }) }),
  body: z.object({
    period: z
      .string()
      .regex(/^\d{4}-\d{2}$/, { message: 'El periodo debe tener formato AAAA-MM.' })
      .optional(),
    periodicidad: z.enum(PERIODICIDAD).optional(),
    fechaPago: dateStr('fecha de pago'),
  }),
})

/** POST /accounting/payroll/employees — alta de empleado. */
router.post(
  '/payroll/employees',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(createEmployeeSchema),
  createEmployeeController,
)

/** GET /accounting/payroll/employees — empleados del patrón. */
router.get(
  '/payroll/employees',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(venueParamSchema),
  listEmployeesController,
)

/** GET /accounting/payroll/preview?period=&periodicidad= — preview del cálculo de nómina. */
router.get(
  '/payroll/preview',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:read'),
  validateRequest(payrollPreviewSchema),
  payrollPreviewController,
)

/** POST /accounting/payroll/run — corre la nómina del periodo (postea la póliza). */
router.post(
  '/payroll/run',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(runPayrollSchema),
  runPayrollController,
)

/**
 * POST /accounting/payroll/:payrollRunId/stamp — timbra los recibos de nómina (CFDI) de la corrida.
 * Hoy contesta que no se ofrece: timbrar nómina espera a construirse completo (founder, 26-dic; hz:9bf53679:D2).
 */
router.post(
  '/payroll/:payrollRunId/stamp',
  checkFeatureAccess('CFDI'),
  checkPermission('accounting:manage'),
  validateRequest(stampPayrollSchema),
  stampPayrollController,
)

export default router
