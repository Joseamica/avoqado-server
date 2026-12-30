/**
 * «Ver costos y márgenes» en el MCP (hz:e255fb63:D1). Se tapa y se niega en un solo lugar, el registro de herramientas: se prueba por el
 * catálogo real.
 */
import fs from 'fs'
import path from 'path'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import { CON_SU_PROPIO_PERMISO, LO_DICEN_EN_UNA_FRASE, PIDEN_VER_COSTOS } from '@/mcp/costosOcultos'
import { LLAVES_DE_COSTO } from '@/lib/costosOcultos'
import { text } from '@/mcp/respond'
import type { McpScope } from '@/mcp/scope'

const VE = 'cvenue00000000000000000001'
const NO_VE = 'cvenue00000000000000000002'
const puesto = (...corePermissions: string[]) => ({ role: 'MANAGER', corePermissions, venueId: 'x' })
const scope = {
  staffId: 'staff-1',
  activeOrg: 'org-1',
  scopes: ['mcp:read', 'mcp:write'],
  allowedVenueIds: [VE, NO_VE],
  perVenueAccess: new Map([
    [VE, puesto('inventory:read', 'inventory:view-costs')],
    [NO_VE, puesto('inventory:read')],
  ]),
} as unknown as McpScope

const corrio = jest.fn()
async function contesta(tool: string, datos: unknown, args: Record<string, unknown>) {
  const c = await conectarPorElCatalogo((server: McpServer) => {
    ;(server as any).tool(tool, 'prueba', { venueId: z.string().optional(), costPerUnit: z.number().optional() }, async () => {
      corrio()
      return text(datos)
    })
  }, scope)
  try {
    return await c.call(tool, args)
  } finally {
    await c.close()
  }
}

beforeEach(() => {
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
  corrio.mockClear()
})
afterEach(() => {
  delete process.env.COSTOS_SE_PUEDEN_OCULTAR
})

const INSUMO = { ok: true, venueId: NO_VE, insumo: 'Leche', costoPorUnidad: 13.57, precio: 100 }

it('🔴 el costo sale vacío para quien no lo ve; el precio de venta se queda', async () => {
  expect(await contesta('low_stock', INSUMO, { venueId: NO_VE })).toMatchObject({ insumo: 'Leche', costoPorUnidad: null, precio: 100 })
  expect(await contesta('low_stock', INSUMO, { venueId: VE })).toMatchObject({ costoPorUnidad: 13.57 })
})

it('🔴 apagado, todos ven todo', async () => {
  delete process.env.COSTOS_SE_PUEDEN_OCULTAR
  expect(await contesta('low_stock', INSUMO, { venueId: NO_VE })).toMatchObject({ costoPorUnidad: 13.57 })
  await contesta('stock_value', INSUMO, { venueId: NO_VE })
  expect(corrio).toHaveBeenCalledTimes(2)
})

it('sin negocio en el pedido, cada renglón se decide por el suyo', async () => {
  const r = await contesta('low_stock', { insumos: [INSUMO, { ...INSUMO, venueId: VE }, { costoPorUnidad: 5 }] }, {})
  expect((r as any).insumos.map((i: any) => i.costoPorUnidad)).toEqual([null, 13.57, null])
})

it('🔴 el importe dentro de una frase también se quita', async () => {
  const frase = { ok: false, pasa: ['Salen 3 L de Leche.', 'Su costo es de $1,040.71.', 'Costo por porción $27.14. Vuelve a llamar.'] }
  expect(((await contesta('adjust_raw_material_stock', frase, { venueId: NO_VE })) as any).pasa).toEqual([
    'Salen 3 L de Leche.',
    'Su costo es de (oculto).',
    'Costo por porción (oculto). Vuelve a llamar.',
  ])
})

it('🔴 el nombre de un producto que trae un importe se queda: con él se distinguen (Codex r1 #2)', async () => {
  const dos = { ok: false, error: 'Coincide con varios', matches: ['Vale $100', 'Vale $200'], product: { name: 'Vale $100' } }
  expect(await contesta('adjust_stock', dos, { venueId: NO_VE })).toMatchObject(dos)
  // Y al confirmar, también dentro de la frase; el costo de al lado sí se quita (Codex r2 #2).
  const confirma = {
    change: { product: 'Vale $100', from: 4, to: 6 },
    message: 'Esto ajustará el stock de "Vale $100": 4 + 2 → 6. Cuesta $80.',
  }
  expect(await contesta('adjust_stock', confirma, { venueId: NO_VE })).toEqual({
    change: confirma.change,
    message: 'Esto ajustará el stock de "Vale $100": 4 + 2 → 6. Cuesta (oculto).',
  })
})

it.each([
  [
    'close_purchase_order_remaining',
    'OC-1 · Cerrar lo que falta:\n«Vale $100»: 5 → 3 PIEZA (se cierra 2)\n«Vale $200»: ya marcado, no se paga ($40.00 → $0.00)\nTotal: $90.00 → $50.00',
    'OC-1 · Cerrar lo que falta:\n«Vale $100»: 5 → 3 PIEZA (se cierra 2)\n«Vale $200»: ya marcado, no se paga ((oculto) → (oculto))\nTotal: (oculto) → (oculto)',
  ],
  [
    'dispatch_inter_venue_transfer',
    'Salen 2 pzas de «Vale $100» para «Barra». Pidieron 3 pzas; sale menos por: «ya se vendió a $90». Lo que sale cuesta $1,050.00.',
    'Salen 2 pzas de «Vale $100» para «Barra». Pidieron 3 pzas; sale menos por: «ya se vendió a $90». Lo que sale cuesta (oculto).',
  ],
  [
    'create_recipe',
    'El costo de "Vale $100" en la receta no cabe: el máximo es $999,999.99 por porción.',
    'El costo de "Vale $100" en la receta no cabe: el máximo es $999,999.99 por porción.',
  ],
  // Las pulgadas de una ferretería no abren comillas, y el motivo del sistema se limpia aunque alguien lo cite.
  ['adjust_stock', 'Tubo 2" pvc cuesta $45.00, de "Tubo 3"" a $50.00.', 'Tubo 2" pvc cuesta (oculto), de "Tubo 3"" a (oculto).'],
  ['log_waste', 'Motivo: «Corrección de costo: lo que había valía $16.00 y ahora vale $10.00».', 'Motivo: «Corrección de costo».'],
])('🔴 %s: el nombre entre comillas se queda y el costo se quita (Codex r4 #2)', async (tool, message, sin) => {
  expect(await contesta(tool, { message }, { venueId: NO_VE })).toEqual({ message: sin })
  expect(await contesta(tool, { message }, { venueId: VE })).toEqual({ message })
})

/** La regla de arriba supone que ninguna herramienta escribe un costo entre comillas. */
it('🔴 ninguna herramienta escribe un importe entre comillas', () => {
  const carpeta = path.join(process.cwd(), 'src/mcp/tools')
  const malas = fs
    .readdirSync(carpeta)
    .flatMap(
      f => fs.readFileSync(path.join(carpeta, f), 'utf8').match(/(«|")(\$\$\{|\$\{(pesos|enPesos|formatoPesos|cuesta|mxn)\()[^\n]*/g) ?? [],
    )
  expect(malas).toEqual([])
})

it('🔴 el valor de lo que queda de un lote también es costo (Codex r3 #1)', async () => {
  const lotes = { ok: true, lotes: [{ lote: 'B1', remanente: 3, costoUnitario: 12.5, valeHoy: 37.5 }] }
  expect(await contesta('stock_batches', lotes, { venueId: NO_VE })).toEqual({
    ok: true,
    lotes: [{ lote: 'B1', remanente: 3, costoUnitario: null, valeHoy: null }],
  })
})

it('🔴 el motivo que escribió una persona se queda; el que anota solo el sistema al corregir un costo, no (Codex r3 #3)', async () => {
  const movimientos = [
    { reason: 'Promoción de venta de $350 a $280' },
    { reason: 'Corrección de costo: conservar la etiqueta de $280 hasta el viernes' }, // Codex r4 #1
    { reason: 'Corrección de costo: lo que había valía $1,016.00 y ahora vale $10.00' },
  ]
  expect(await contesta('get_inventory_movements', { movimientos }, { venueId: NO_VE })).toEqual({
    movimientos: [movimientos[0], movimientos[1], { reason: 'Corrección de costo' }],
  })
  expect(await contesta('get_inventory_movements', { movimientos }, { venueId: VE })).toEqual({ movimientos })
})

/** Una llave nueva que lee un costo con otro nombre (`valeHoy: b.remainingValue`) no suena a costo: aquí truena. */
it('🔴 ninguna herramienta entrega un costo con una llave que no se tapa', () => {
  const lee = new RegExp(`\\.(${[...LLAVES_DE_COSTO].join('|')})\\b`)
  // Traen el costo adentro, con su nombre o en una frase que ya se limpia.
  const DENTRO = ['procurement:from', 'recipes:rawMaterial', 'recipes:mensaje', 'recipes:receta']
  const dir = path.join(__dirname, '../../../src/mcp/tools')
  const sueltas = fs
    .readdirSync(dir)
    .filter(f => !/accounting|masterCatalog|merchant|fiscal|crm/.test(f))
    .flatMap(f =>
      fs
        .readFileSync(path.join(dir, f), 'utf8')
        .split('\n')
        .map(linea => /^\s*([A-Za-z_]\w*): (.+)/.exec(linea))
        .filter(m => m && lee.test(m[2]) && !LLAVES_DE_COSTO.has(m[1]))
        .map(m => `${f.replace('.ts', '')}:${m![1]}`),
    )
  expect(sueltas.filter(x => !DENTRO.includes(x))).toEqual([])
})

it('🔴 en una orden de compra el total es costo; en una venta, no', async () => {
  const cuerpo = { count: 1, total: 193.7, items: [{ unitPrice: 19.37, quantityOrdered: 10 }] }
  const de = (tool: string) => contesta(tool, cuerpo, { venueId: NO_VE })
  expect(await de('purchase_order_detail')).toMatchObject({ count: 1, total: null, items: [{ unitPrice: null, quantityOrdered: 10 }] })
  expect(await de('find_order')).toMatchObject({ total: 193.7 })
})

it('🔴 lo que es sólo dinero, o pone un costo, se niega sin empezar', async () => {
  for (const [tool, args] of [
    ['stock_value', {}],
    ['update_raw_material', { costPerUnit: 5 }],
  ] as const) {
    const r = await contesta(tool, INSUMO, { venueId: NO_VE, ...args })
    expect(r).toMatchObject({ ok: false, error: 'Tu puesto no puede ver costos. Pídele a un gerente que lo haga.' })
  }
  expect(corrio).not.toHaveBeenCalled()
  await contesta('update_raw_material', INSUMO, { venueId: NO_VE })
  expect(corrio).toHaveBeenCalledTimes(1)
})

/** Una herramienta nueva de estos archivos se clasifica: ¿pide la casilla?, ¿dice un costo en una frase?, ¿ninguna de las dos? */
it('🔴 las de inventario, compras y contabilidad están clasificadas', () => {
  const de = (archivo: string) =>
    [...fs.readFileSync(path.join(__dirname, `../../../src/mcp/tools/${archivo}.ts`), 'utf8').matchAll(/server\.tool\(\s*'(\w+)'/g)].map(
      m => m[1],
    )
  const NINGUNA = [
    ...['low_stock', 'stock_counts', 'cancel_stock_count', 'inventory_postings', 'items_on_order'],
    ...['raw_material_presentations', 'set_raw_material_presentations'], // el precio de surtido es de venta a otra sucursal
    ...['list_suppliers', 'create_supplier', 'update_supplier', 'deactivate_supplier'],
    ...['list_inter_venue_transfers', 'inter_venue_transfer_detail', 'supplied_by_area', 'create_inter_venue_transfer'],
    ...['approve_inter_venue_transfer', 'reject_inter_venue_transfer', 'cancel_inter_venue_transfer'],
  ]
  const archivos = ['inventory', 'recipes', 'procurement', 'produccion', 'inventoryWaste', 'interVenueTransfers']
  const sinClasificar = archivos.flatMap(de).filter(t => !PIDEN_VER_COSTOS.has(t) && !LO_DICEN_EN_UNA_FRASE.has(t) && !NINGUNA.includes(t))
  expect(sinClasificar).toEqual([])
  expect(['accounting', 'masterCatalog'].flatMap(de).filter(t => !CON_SU_PROPIO_PERMISO.has(t))).toEqual([])
})
