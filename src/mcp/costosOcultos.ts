import { costosSePuedenOcultar, MOTIVO_DEL_SISTEMA, PERMISO_VER_COSTOS, taparCostos } from '@/lib/costosOcultos'
import { conTextos, Visible } from './contactoOculto'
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
/** Dicen lo que cuesta algo dentro de una frase («Su costo es de $40.71»). En ellas ningún otro importe es de venta. */
export const LO_DICEN_EN_UNA_FRASE: ReadonlySet<string> = new Set([
  ...SON_DE_COMPRA,
  ...['adjust_stock', 'adjust_raw_material_stock', 'update_raw_material', 'quarantine_batch', 'stock_batches', 'get_inventory_movements'],
  ...['register_production', 'undo_production', 'log_waste', 'list_waste_reports'],
  ...['create_recipe', 'get_recipe', 'list_product_recipes', 'list_raw_materials', 'enable_recipe_inventory'],
  ...['dispatch_inter_venue_transfer', 'receive_inter_venue_transfer', 'resolve_inter_venue_transfer_variance'],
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
/** Un importe; «el máximo es $999,999.99» es un tope fijo, no lo que cuesta algo. */
const PESOS = /(?<!el máximo es )-?\$\s?-?\d[\d,]*(\.\d+)?/g
/**
 * «Vale $100» es como se llama el producto, no lo que cuesta, y «Promoción de $350 a $280» es el motivo que escribió una persona: se quedan en
 * su campo y dentro de una frase, donde toda herramienta los escribe entre comillas (Codex r2 #2, r3 #3, r4 #2). Un importe nunca va entre ellas.
 */
const SE_QUEDAN =
  /name$|^(nombre|matches|product|producto|item|ingredient|insumo|rawMaterial|material|articulo|supplier|proveedor|reason|motivo|notes?|notas?)$/i
/** Con las comillas rectas, sólo las que abren después de un espacio y cierran antes de otro: «Tubo 2"» no abre ninguna. */
const ENTRE_COMILLAS = /(«[^«»]*»|(?<=^|[\s(])"[^\s"](?:[^"]*[^\s"])?"(?=[\s.,;:)?!]|$))/
const sinImportes = (texto: string, [nombre, ...otros]: string[]): string =>
  nombre !== undefined
    ? texto
        .split(nombre)
        .map(t => sinImportes(t, otros))
        .join(nombre)
    : texto
        .replace(MOTIVO_DEL_SISTEMA, 'Corrección de costo')
        .split(ENTRE_COMILLAS)
        .map((t, i) => (i % 2 ? t : t.replace(PESOS, '(oculto)')))
        .join('')

/** La respuesta de una herramienta sin costos ni márgenes, para quien no los ve en ese negocio. Sin nada que tapar, la misma. */
export function sinCostos<T extends Resultado>(scope: McpScope, tool: string, args: unknown, r: T): T {
  if (!costosSePuedenOcultar() || CON_SU_PROPIO_PERMISO.has(tool) || !r?.content) return r
  const ve = losVe(scope)
  const donde = lugares(scope, args)
  if (donde.length > 0 && donde.every(ve)) return r

  // Sin negocio en el pedido, cada renglón que dice el suyo se decide por ése; lo que no lo dice se tapa.
  const porRenglon = (_: string, v: any) => (typeof v?.venueId === 'string' && ve(v.venueId) ? new Visible(v) : v)
  const enFrases = (texto: string, llave = '', nombres: string[] = []) =>
    LO_DICEN_EN_UNA_FRASE.has(tool) && !SE_QUEDAN.test(llave) ? sinImportes(texto, nombres) : texto
  const content = r.content.map(item => {
    if (item.type !== 'text' || typeof item.text !== 'string') return item
    let datos: unknown
    try {
      datos = JSON.parse(item.text, donde.length === 1 ? undefined : porRenglon)
    } catch {
      return { ...item, text: enFrases(item.text) } // prosa
    }
    const tapado = taparCostos(datos, SON_DE_COMPRA.has(tool) ? '/purchase-orders/' : '')
    const nombres = new Set<string>()
    conTextos(tapado, (texto, llave) => {
      if (SE_QUEDAN.test(llave) && texto.includes('$')) nombres.add(texto)
      return texto
    })
    const frase = (texto: string, llave: string) => enFrases(texto, llave, [...nombres])
    const nuevo = JSON.stringify(conTextos(tapado, frase), null, 2)
    return nuevo === item.text ? item : { ...item, text: nuevo }
  })
  return { ...r, content }
}
