/**
 * «Ver costos y márgenes» en el MCP (hz:e255fb63:D1). Se tapa y se niega en un solo lugar, el registro de herramientas: se prueba por el
 * catálogo real.
 */
import fs from 'fs'
import path from 'path'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import { CON_SU_PROPIO_PERMISO, costoVisible, DICEN_UN_COSTO } from '@/mcp/costosOcultos'
import { createGuard } from '@/mcp/guard'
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

it('🔴 un texto sale como lo escribió la herramienta: nombres, pulgadas y notas con «$» se quedan (Codex r1 a r5)', async () => {
  const cuerpo = {
    matches: ['Vale $100', 'Vale $200'],
    change: { description: { from: 'Etiqueta de venta $280', to: 'Etiqueta de venta $350' }, storageLocation: 'Repisa $5' },
    message: 'Pizza 12" $100: 2 Paquete $100. Motivo: «Pidieron Vale $100 y mandaron Vale $200». El máximo es $999,999.99.',
    rejectionReason: 'Venía a $90',
  }
  for (const tool of ['adjust_stock', 'get_recipe', 'update_raw_material', 'purchase_order_detail'])
    expect(await contesta(tool, cuerpo, { venueId: NO_VE })).toEqual(cuerpo)
})

it('🔴 el costo de una frase lo decide quien la escribe', () => {
  const guard = createGuard(scope)
  expect(costoVisible(guard, NO_VE)('$60.00')).toBe('(oculto)')
  expect(costoVisible(guard, VE)('$60.00')).toBe('$60.00')
  delete process.env.COSTOS_SE_PUEDEN_OCULTAR
  expect(costoVisible(guard, NO_VE)('$60.00')).toBe('$60.00')
})

/**
 * Un importe nuevo en una frase de inventario o compras: si es un costo pasa por `costoVisible` (la función se llama `costo`, `dice` o `pesos`);
 * si es de venta, o su herramienta ya pide la casilla, se apunta aquí. `tests/integration/mcp/costosEnFrases` las prueba de verdad.
 */
it('🔴 todo importe en una frase de inventario o compras pasa por `costoVisible`', () => {
  const carpeta = path.join(process.cwd(), 'src/mcp/tools')
  const NO_SON = [
    'inventory: $${n}', // tope de gasto: `configure_auto_reorder` pide la casilla
    'inventory: $${Number(p.transferPrice).toFixed(2)}', // precio de surtido a otra sucursal
    ...['$${precioEnTexto(pedido)}', '$${precioEnTexto(new Decimal(t.precio))}'].map(x => `procurement: ${x}`), // `set_supplier_price` la pide
    'procurement: $${precioEnTexto(new Decimal(precioPorEstaCantidad(queda, q.minimo)))}',
    ...['$${i.unitPrice}', '$${i.total}', '$${pedido.total}', '$${pedido.taxAmount}'].map(x => `procurement: ${x}`), // el correo la pide
  ]
  const archivos = ['inventory', 'recipes', 'procurement', 'produccion', 'inventoryWaste', 'interVenueTransfers', 'existencias']
  const sueltos = archivos.flatMap(f => {
    const codigo = fs.readFileSync(path.join(carpeta, `${f}.ts`), 'utf8')
    return [...codigo.matchAll(/(.{0,40})(\$\$\{(?:[^{}]|\{[^}]*\})*\}|formatoPesos\()/g)]
      .filter(([, antes]) => !/(costo|dice|costoVisible\(guard, venueId\))\(`?$/.test(antes))
      .map(([, , importe]) => `${f}: ${importe}`)
  })
  expect(sueltos.filter(x => !NO_SON.includes(x))).toEqual([])
  expect(NO_SON.filter(x => !sueltos.includes(x))).toEqual([]) // la lista sólo dice lo que sigue ahí
})

it('🔴 toda herramienta que dice un costo en una frase está en la lista de las que no repiten lo guardado (Codex r6 #1)', () => {
  const carpeta = path.join(process.cwd(), 'src/mcp/tools')
  const dicen = fs.readdirSync(carpeta).flatMap(f => {
    const codigo = fs.readFileSync(path.join(carpeta, f), 'utf8')
    return codigo
      .split(/server\.(?:tool|registerTool)\(\s*'/)
      .slice(1)
      .filter(x => x.includes('costoVisible('))
      .map(x => x.slice(0, x.indexOf("'")))
  })
  expect(dicen.sort()).toEqual([...DICEN_UN_COSTO].sort())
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

it('🔴 las de contabilidad y catálogo de la organización están clasificadas', () => {
  const de = (archivo: string) =>
    [...fs.readFileSync(path.join(__dirname, `../../../src/mcp/tools/${archivo}.ts`), 'utf8').matchAll(/server\.tool\(\s*'(\w+)'/g)].map(
      m => m[1],
    )
  expect(['accounting', 'masterCatalog'].flatMap(de).filter(t => !CON_SU_PROPIO_PERMISO.has(t))).toEqual([])
})
