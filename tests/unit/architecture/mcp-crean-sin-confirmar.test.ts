import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { CREAN_SIN_CONFIRMAR, TOOL_EFFECTS } from '../../../src/mcp/catalog'
import type { McpScope } from '../../../src/mcp/scope'
import { registerAllTools } from '../../../src/mcp/server'
import { registerReservationDepositTools } from '../../../src/mcp/tools/reservationDeposits'

/**
 * hz:39ee10e9:D5. La herramienta que escribe SIN pedir confirmación no tiene firma de dónde agarrarse: si se pierde la respuesta, el
 * asistente la vuelve a llamar igual. Si eso crea otra vez, va en `CREAN_SIN_CONFIRMAR` (catalog.ts) y se hace una sola; si no, va aquí
 * abajo con su grupo. ¿Agregas una? Llámala dos veces con los mismos datos y mira cuántas quedan en la base.
 */
const NO_DUPLICAN = {
  'la base rechaza la segunda, o la herramienta busca la anterior': [
    'add_employee',
    'add_ledger_account',
    'create_category',
    'create_customer',
    'create_raw_material',
    'crm_add_activity',
    'crm_add_note',
    'crm_set_contact',
    'crm_upsert_whatsapp_prospect',
    'dispose_fixed_asset',
    'generate_depreciation',
    'generate_expense_policies',
    'generate_journal_entries',
    'import_expense_xml',
    'import_supplier_invoice_xml',
    'mark_expense_paid',
    'register_expense',
    'seed_chart_of_accounts',
    'split_table_check',
    'split_table_check_by_seat',
  ],
  'fija un valor o un estado: repetirla deja lo mismo, o ya no aplica': [
    'approve_inter_venue_transfer',
    'assign_table_check',
    'cancel_inter_venue_transfer',
    'comp_table_check',
    'crm_advance_stage',
    'crm_update_account',
    'merge_table_check',
    'move_table_check',
    'reject_inter_venue_transfer',
    'reschedule_reservation',
    'resume_hybrid_purchase',
    'set_account_mapping',
    'set_customer_tags',
    'set_fiscal_loss',
    'set_reservation_status',
    'set_sales_retention',
    'set_table_check_details',
    'set_table_status',
    'set_table_time_colors',
    'undo_table_check_split',
    'update_fixed_asset',
    'update_reservation',
  ],
  'sólo prepara; otra igual no cambia nada del negocio': [
    'identify_supplier_invoice_line',
    'preview_catalog_import',
    'preview_catalog_publication',
    'quote_hybrid_purchase',
    'rappi_connect_link',
  ],
  // Sólo Avoqado. Su respuesta trae una liga secreta de la que la base guarda nada más la huella: guardarla para repetirla la expondría.
  'crea otra, a propósito': ['create_document_request'],
}

const esquemas = new Map<string, Record<string, unknown>>()
const server = {
  tool: (nombre: string, ...a: unknown[]) => esquemas.set(nombre, (a.slice(0, -1).find(x => x && typeof x === 'object') ?? {}) as never),
  registerTool: (nombre: string, config: { inputSchema?: Record<string, unknown> }) => esquemas.set(nombre, config.inputSchema ?? {}),
} as never
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map(),
  isSuperAdmin: true,
} as unknown as McpScope
registerAllTools(server, scope, { serializedEnabled: true, whiteLabelEnabled: true, catalogEnabled: true })
registerReservationDepositTools(server, scope)

const PIDEN_CONFIRMAR = ['confirm', 'previewToken', 'previewDigest', 'confirmationToken']
const directas = [...esquemas].filter(([n, e]) => TOOL_EFFECTS[n] === 'write' && !PIDEN_CONFIRMAR.some(c => c in e)).map(([n]) => n)

it('toda herramienta que escribe sin confirmar dice qué pasa si se repite', () => {
  // `create_discount` sólo pide confirmar el automático: el manual escribe directo.
  const clasificadas = [...CREAN_SIN_CONFIRMAR, ...Object.values(NO_DUPLICAN).flat()].filter(n => n !== 'create_discount')
  expect(directas.sort()).toEqual(clasificadas.sort())
})

/** El `catch` vuelve texto el error y afuera ya no se sabe cuál fue: ahí mismo se dice si pudo quedar (hz:39ee10e9:D5, Codex r4 #1). */
it('la que atrapa sus errores dice si no se sabe si quedó', () => {
  const dir = join(__dirname, '../../../src/mcp/tools')
  const fuente = readdirSync(dir)
    .filter(f => f.endsWith('.ts'))
    .map(f => readFileSync(join(dir, f), 'utf8'))
    .join('\n')
  const deCada = [...CREAN_SIN_CONFIRMAR].map(nombre => {
    const cuerpo = fuente.split(new RegExp(`\\n    '${nombre}',\\n|registerTool\\(\\n    '${nombre}',\\n`))[1]?.split('\n  )\n')[0]
    expect(cuerpo).toBeTruthy()
    return { nombre, atrapa: cuerpo!.split('catch (err)').length - 1, loDice: cuerpo!.split('siPudoQuedar(err)').length - 1 }
  })
  expect(deCada.filter(t => t.atrapa !== t.loDice)).toEqual([])
  expect(deCada.filter(t => t.atrapa > 0)).toHaveLength(6)
})
