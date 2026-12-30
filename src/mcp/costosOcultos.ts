import { costosSePuedenOcultar, PERMISO_VER_COSTOS, taparCostos } from '@/lib/costosOcultos'
import { Visible } from './contactoOculto'
import { createGuard } from './guard'
import type { McpScope } from './scope'

/**
 * «Ver costos y márgenes» en el MCP (hz:e255fb63:D1), en los dos perfiles y en UN lugar (`configureToolCatalog`). Las mismas reglas del panel:
 * poner o mandar un precio de compra pide la casilla; mover cantidades no, y contesta sin los importes.
 */

/** Sin los importes no queda nada que contestar, o ponen un precio de compra o se lo mandan al proveedor. */
export const PIDEN_VER_COSTOS: ReadonlySet<string> = new Set([
  ...['stock_value', 'reorder_suggestions', 'pending_auto_reorder_orders', 'configure_auto_reorder', 'costo_sugerido_de_compra'],
  ...['supplier_invoices', 'import_supplier_invoice_xml', 'identify_supplier_invoice_line', 'supplier_invoice_inventory'],
  ...['create_raw_material', 'set_supplier_price', 'send_purchase_order_email', 'resend_purchase_order_email'],
])
/** Aquí un `total` o `unitPrice` a secas es de compra. */
export const SON_DE_COMPRA: ReadonlySet<string> = new Set([
  'list_purchase_orders',
  'purchase_order_detail',
  'close_purchase_order_remaining',
])
/** Contabilidad y catálogo de la organización: ya tienen su propio permiso, como en el panel. */
export const CON_SU_PROPIO_PERMISO: ReadonlySet<string> = new Set([
  ...[
    'accounting_income_statement',
    'accounting_business_summary',
    'accounting_banks_summary',
    'chart_of_accounts',
    'seed_chart_of_accounts',
  ],
  ...['add_ledger_account', 'account_mapping', 'set_account_mapping', 'journal_entries', 'add_journal_entry', 'trial_balance'],
  ...[
    'account_ledger',
    'accounting_reports',
    'accounting_iva_cashflow',
    'generate_journal_entries',
    'register_expense',
    'import_expense_xml',
  ],
  ...['expenses', 'generate_expense_policies', 'mark_expense_paid', 'diot', 'accounts_payable', 'isr_provisional', 'set_sales_retention'],
  ...[
    'set_fiscal_loss',
    'set_profit_coefficient',
    'list_asset_types',
    'register_fixed_asset',
    'list_fixed_assets',
    'generate_depreciation',
  ],
  ...['update_fixed_asset', 'dispose_fixed_asset', 'electronic_accounting_catalog', 'electronic_accounting_balance'],
  ...['electronic_accounting_polizas', 'add_employee', 'employees', 'payroll_run', 'fiscal_readiness', 'bank_reconciliation_summary'],
  ...['accounting_period_locks', 'close_accounting_period', 'reopen_accounting_period'],
  ...['list_catalog_items', 'get_catalog_item', 'preview_catalog_import', 'get_catalog_import_changes', 'confirm_catalog_import'],
  ...['preview_catalog_publication', 'confirm_catalog_publication', 'request_catalog_override'],
])

const lugares = (scope: McpScope, args: unknown): string[] => {
  const venueId = (args as { venueId?: unknown } | undefined)?.venueId
  return typeof venueId === 'string' && venueId ? [venueId] : scope.allowedVenueIds
}
const losVe = (scope: McpScope) => {
  const guard = createGuard(scope)
  return (venueId: string) => guard.tienePermiso(PERMISO_VER_COSTOS, venueId)
}

/** Lo que contesta, sin empezar nada, una herramienta que pide la casilla; `null` si puede seguir. */
export function costoNegado(scope: McpScope, tool: string, args: unknown): string | null {
  if (!costosSePuedenOcultar()) return null
  const poneUnCosto = tool === 'update_raw_material' && (args as { costPerUnit?: unknown } | undefined)?.costPerUnit !== undefined
  if (!PIDEN_VER_COSTOS.has(tool) && !poneUnCosto) return null
  return lugares(scope, args).every(losVe(scope)) ? null : 'Tu puesto no puede ver costos. Pídele a un gerente que lo haga.'
}

type Resultado = { content?: Array<{ type?: string; text?: string }>; [k: string]: unknown }

/**
 * Un costo DENTRO de una frase: `Lo que sale cuesta ${costo(formatoPesos(total))}`, con `const costo = costoVisible(guard, venueId)`. Se decide al
 * escribirla, porque sólo quien la escribe sabe qué importe es un costo: buscarlo después en el texto ya armado confundía «Vale $100» (un nombre)
 * y las notas de una persona con lo que cuesta algo (Codex r2 a r5). `tests/unit/mcp-customer/costos-ocultos.test.ts` truena si una frase de
 * inventario o compras no pasa por aquí.
 */
export type DiceCosto = (importe: string) => string
export const costoVisible = (guard: Pick<ReturnType<typeof createGuard>, 'tienePermiso'>, venueId: string): DiceCosto => {
  const loVe = !costosSePuedenOcultar() || guard.tienePermiso(PERMISO_VER_COSTOS, venueId)
  return importe => (loVe ? importe : '(oculto)')
}

/** Las que dicen un costo en una frase (`costoVisible`). `costos-ocultos.test.ts` truena si falta una. */
export const DICEN_UN_COSTO: ReadonlySet<string> = new Set([
  ...['adjust_raw_material_stock', 'quarantine_batch', 'log_waste', 'register_production', 'create_recipe'],
  ...['dispatch_inter_venue_transfer', 'resolve_inter_venue_transfer_variance', 'close_purchase_order_remaining'],
])
/**
 * Lo que contestó una vez y se guardó (`confirmationReceipt.ts`): si entonces sí veía costos y hoy no, su frase ya trae el importe escrito y no se
 * repite; el recibo sigue diciendo que ya se hizo y que consulte cómo está (Codex código r6 #1). Un rechazo sí se repite: por qué no se hizo hace
 * falta para saber qué sigue, y las de `DICEN_UN_COSTO` sólo lo dicen al hacerlo o en la vista previa, que no se guarda (r7 #2, r8 #1).
 */
export function loGuardadoDiceCostos(scope: McpScope, tool: string, args: unknown, guardada: Resultado): boolean {
  if (!costosSePuedenOcultar()) return false
  const dijo = guardada.content?.[0]?.text ?? ''
  const seNego = /^\s*\{\s*"ok":\s*false/.test(dijo)
  const conImporte = /\$\s?\d/.test(dijo)
  if (costoNegado(scope, tool, args) !== null) return !seNego || conImporte
  return DICEN_UN_COSTO.has(tool) && !seNego && conImporte && !lugares(scope, args).every(losVe(scope))
}

/** La respuesta de una herramienta sin costos ni márgenes, para quien no los ve en ese negocio. Sin nada que tapar, la misma. */
export function sinCostos<T extends Resultado>(scope: McpScope, tool: string, args: unknown, r: T): T {
  if (!costosSePuedenOcultar() || CON_SU_PROPIO_PERMISO.has(tool) || !r?.content) return r
  const ve = losVe(scope)
  const donde = lugares(scope, args)
  if (donde.length > 0 && donde.every(ve)) return r

  // Sin negocio en el pedido, cada renglón que dice el suyo se decide por ése; lo que no lo dice se tapa.
  const porRenglon = (_: string, v: any) => (typeof v?.venueId === 'string' && ve(v.venueId) ? new Visible(v) : v)
  const content = r.content.map(item => {
    if (item.type !== 'text' || typeof item.text !== 'string') return item
    let datos: unknown
    try {
      datos = JSON.parse(item.text, donde.length === 1 ? undefined : porRenglon)
    } catch {
      return item // prosa: sus costos ya pasaron por `costoVisible`
    }
    const nuevo = JSON.stringify(taparCostos(datos, SON_DE_COMPRA.has(tool) ? '/purchase-orders/' : ''), null, 2)
    return nuevo === item.text ? item : { ...item, text: nuevo }
  })
  return { ...r, content }
}
