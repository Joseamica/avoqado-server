/**
 * hz:e255fb63:D1 · Lo que cuesta algo, dicho dentro de una frase del asistente. Las herramientas de verdad contra la base: a quien no ve costos le
 * contestan lo MISMO que a otro gerente que sí los ve, menos el costo. Nombres, pulgadas y notas con «$» se quedan completos (Codex código r5 #1 a #4).
 */
import { randomUUID } from 'node:crypto'
import { permisosConocidos } from '@/lib/permisosDelRol'
import { PERMISO_VER_COSTOS } from '@/lib/costosOcultos'
import { registerInterVenueTransferTools } from '@/mcp/tools/interVenueTransfers'
import { registerInventoryTools } from '@/mcp/tools/inventory'
import { registerProcurementTools } from '@/mcp/tools/procurement'
import { registerRecipeTools } from '@/mcp/tools/recipes'
import { type McpScope, resolveScope } from '@/mcp/scope'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
} from '@/services/dashboard/interVenueTransfer.service'
import prisma from '@/utils/prismaClient'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import { mundoDelAsistente } from './ensena/_mundo'

const registrar = (s: McpServer, scope: McpScope) => {
  registerInventoryTools(s, scope)
  registerInterVenueTransferTools(s, scope)
  registerProcurementTools(s, scope)
  registerRecipeTools(s, scope)
}
type Asistente = Awaited<ReturnType<typeof conectarPorElCatalogo>>
let conCostos: Asistente
let sinCostos: Asistente
let otra = ''
const antes = process.env.COSTOS_SE_PUEDEN_OCULTAR
// Antes que el mundo: lo borra él al final.
afterAll(async () => {
  if (antes === undefined) delete process.env.COSTOS_SE_PUEDEN_OCULTAR
  else process.env.COSTOS_SE_PUEDEN_OCULTAR = antes
  await conCostos?.close()
  await sinCostos?.close()
  if (!otra) return
  await prisma.interVenueTransfer.deleteMany({ where: { organizationId: mundo.m.orgId } })
  const where = { venueId: { in: [mundo.m.venueId, otra] } }
  await prisma.purchaseOrder.deleteMany({ where })
  await prisma.supplier.deleteMany({ where })
  await prisma.inventoryWasteReport.deleteMany({ where })
  await prisma.recipe.deleteMany({ where: { product: where } })
  await prisma.rawMaterialMovement.deleteMany({ where })
  await prisma.rawMaterial.deleteMany({ where })
  await prisma.venue.delete({ where: { id: otra } })
})
const mundo = mundoDelAsistente('costos-en-frases', registrar)

beforeAll(async () => {
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
  const { orgId, owner, venueId } = mundo.m
  const slug = `costos-otra-${Date.now()}`
  otra = (await prisma.venue.create({ data: { organizationId: orgId, name: 'Tienda Centro', slug, seatCapExempt: true } })).id
  const suyo = await resolveScope(owner, orgId)
  const corePermissions = ['mcp:write', ...permisosConocidos()].filter(p => p !== PERMISO_VER_COSTOS && !p.includes('*'))
  /** Dos gerentes iguales: sólo cambia la casilla. */
  const gerente = (...mas: string[]) => {
    const acceso = { ...suyo.perVenueAccess.get(venueId)!, role: 'MANAGER' as const, corePermissions: [...corePermissions, ...mas] }
    const scope = {
      ...{ ...suyo, allowedVenueIds: [venueId], scopes: ['mcp:read', 'mcp:write'] },
      perVenueAccess: new Map([[venueId, acceso]]),
    } as McpScope
    return conectarPorElCatalogo(s => registrar(s, scope), scope)
  }
  conCostos = await gerente(PERMISO_VER_COSTOS)
  sinCostos = await gerente()
})
const NOTA = 'Pidieron Vale $100 y mandaron Vale $200'
let n = 0
/** 10 kg a $30 cada uno. */
const insumo = (venueId: string, name: string, mas: object = {}) =>
  prisma.rawMaterial.create({
    data: {
      ...{ venueId, name, sku: `CF-${++n}`, category: 'OTHER', unit: 'KILOGRAM', unitType: 'WEIGHT', currentStock: 10 },
      ...{ minimumStock: 0, reorderPoint: 0, costPerUnit: 30, avgCostPerUnit: 30, ...mas },
      batches: {
        create: {
          ...{ venueId, batchNumber: `CF-${n}`, initialQuantity: 10, remainingQuantity: 10, unit: 'KILOGRAM', costPerUnit: 30 },
          receivedDate: new Date(Date.now() - 86_400_000),
        },
      },
    },
    include: { batches: true },
  })
const producto = async (name: string) => {
  const { venueId } = mundo.m
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: `C${++n}`, slug: `c-${n}-${Date.now()}` } })
  return prisma.product.create({ data: { venueId, categoryId: categoria.id, name, sku: `CP-${n}`, price: 100 } })
}
const pasar = (de: string, a: string, sourceRawMaterialId: string, destinationRawMaterialId: string, renglon: object) =>
  createInterVenueTransfer(
    de,
    {
      ...{ mode: 'PUSH', sourceVenueId: de, destinationVenueId: a },
      items: [{ sourceRawMaterialId, destinationRawMaterialId, ...renglon }],
    } as never,
    mundo.m.owner,
  )

type Pedido = { args: Record<string, unknown>; cambia: Array<[con: string, sin: string]>; quedan: string[] }
const CASOS: Array<[string, string, () => Promise<Pedido>]> = [
  [
    'adjust_raw_material_stock',
    'message',
    async () => {
      const r = await insumo(mundo.m.venueId, 'Vale $100')
      return {
        args: { rawMaterialId: r.id, delta: 2, unit: 'KILOGRAM', type: 'PURCHASE', reason: NOTA },
        cambia: [['Su costo es de $60.00', 'Su costo es de (oculto)']],
        quedan: ['«Vale $100»', `«${NOTA}»`],
      }
    },
  ],
  [
    'register_production',
    'message',
    async () => {
      const r = await insumo(mundo.m.venueId, 'Concha 12" $100', { producedInHouse: true })
      return {
        args: { items: [{ rawMaterialId: r.id, quantity: 2 }] },
        cambia: [['Su costo es de $60.00', 'Su costo es de (oculto)']],
        quedan: ['Concha 12" $100'],
      }
    },
  ],
  [
    'quarantine_batch',
    'message',
    async () => {
      const r = await insumo(mundo.m.venueId, 'Vale $300')
      await prisma.stockBatch.update({ where: { id: r.batches[0].id }, data: { status: 'QUARANTINED' } })
      return {
        args: { batchId: r.batches[0].id, accion: 'liberar', motivo: NOTA },
        cambia: [['Su costo es de $300.00', 'Su costo es de (oculto)']],
        quedan: [`«${NOTA}»`],
      }
    },
  ],
  [
    'log_waste',
    'message',
    async () => {
      const r = await insumo(mundo.m.venueId, 'Vale $400')
      return {
        args: { itemType: 'RAW_MATERIAL', itemId: r.id, quantity: '2', unit: 'KILOGRAM', reasonCode: 'DROPPED', note: '$60.00' },
        cambia: [['suma $60.00', 'suma (oculto)']], // la nota dice justo ese importe y se queda (Codex r5 #1)
        quedan: ['«Vale $400»', 'Nota: «$60.00»'],
      }
    },
  ],
  [
    'create_recipe',
    'mensaje',
    async () => {
      const [r, p] = [await insumo(mundo.m.venueId, 'Harina $50'), await producto('Pizza 12" $100')]
      return {
        args: { product: p.id, portionYield: 1, lines: [{ ingredient: r.id, quantity: 2, unit: 'KILOGRAM' }] },
        cambia: [['Costo por porción $60', 'Costo por porción (oculto)']],
        quedan: ['"Pizza 12" $100"', 'KILOGRAM de Harina $50'],
      }
    },
  ],
  [
    'dispatch_inter_venue_transfer',
    'message',
    async () => {
      const presentations = { create: { venueId: mundo.m.venueId, name: 'Paquete $100', factorToBase: 2 } }
      const [de, a] = [await insumo(mundo.m.venueId, 'Queso $70', { presentations }), await insumo(otra, 'Queso $70')]
      const caja = { presentationName: 'Paquete $100', presentationQuantity: 1, presentationFactor: 2, presentationPrice: null }
      const t = (await pasar(mundo.m.venueId, otra, de.id, a.id, caja))!
      return {
        args: { transferId: t.id, idempotencyKey: randomUUID(), items: [{ itemId: t.items[0].id, quantity: 2 }] },
        cambia: [['Lo que sale cuesta $60.00', 'Lo que sale cuesta (oculto)']],
        quedan: ['«Queso $70»', 'Paquete $100'],
      }
    },
  ],
  [
    'resolve_inter_venue_transfer_variance',
    'message',
    async () => {
      const [de, a] = [await insumo(otra, 'Jamón $80'), await insumo(mundo.m.venueId, 'Jamón $80')]
      const t = (await pasar(otra, mundo.m.venueId, de.id, a.id, { quantity: 3 }))!
      const itemId = t.items[0].id
      await dispatchInterVenueTransfer(otra, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity: 3 }] }, mundo.m.owner)
      const llego = { idempotencyKey: randomUUID(), items: [{ itemId, quantity: 1 }] }
      await receiveInterVenueTransfer(mundo.m.venueId, t.id, llego as never, mundo.m.owner)
      return {
        args: { transferId: t.id, idempotencyKey: randomUUID(), items: [{ itemId, quantity: 2, reason: 'DAMAGED', notes: NOTA }] },
        cambia: [['y cuesta $60.00', 'y cuesta (oculto)']],
        quedan: ['«Jamón $80»', `«${NOTA}»`],
      }
    },
  ],
  [
    'close_purchase_order_remaining',
    'preview',
    async () => {
      const { venueId, owner } = mundo.m
      const r = await insumo(venueId, 'Vale $500')
      const proveedor = await prisma.supplier.create({ data: { venueId, name: `Proveedor $${++n}` } })
      const orden = await prisma.purchaseOrder.create({
        data: {
          ...{ venueId, supplierId: proveedor.id, orderNumber: `OC-${n}`, orderDate: new Date(), status: 'PARTIAL', createdBy: owner },
          ...{ subtotal: 150, total: 150, taxAmount: 0, taxRate: 0 },
          items: {
            create: {
              ...{ rawMaterialId: r.id, quantityOrdered: 5, quantityReceived: 2, receiveStatus: 'PENDING' },
              ...{ unit: 'KILOGRAM', unitPrice: 30, total: 150 },
            },
          },
        },
      })
      return {
        args: { purchaseOrderId: orden.id },
        cambia: [['Total: $150.00 → $60.00', 'Total: (oculto) → (oculto)']],
        quedan: ['Vale $500: 5 → 2'],
      }
    },
  ],
]

it.each(CASOS)('🔴 %s: sin la casilla dice lo mismo, menos lo que cuesta', async (tool, donde, preparar) => {
  const { args, cambia, quedan } = await preparar()
  const pedido = { venueId: mundo.m.venueId, ...args }
  const con = (await conCostos.call(tool, pedido))[donde]
  const contesta = await sinCostos.call(tool, pedido)
  const sin = contesta[donde]
  // Tampoco en los datos que van junto a la frase.
  const sueltos: unknown[] = []
  JSON.stringify(contesta, (_, v) => (typeof v !== 'object' && [30, 60, 150, 300].includes(Number(v)) ? sueltos.push(v) : 0, v))
  expect(sueltos).toEqual([])
  for (const [importe] of cambia) expect(con).toContain(importe)
  for (const texto of quedan) expect(sin).toContain(texto)
  expect(sin).toBe(cambia.reduce((t: string, [a, b]) => t.replace(a, b), con))
  // Apagado, quien no tiene la casilla lee lo mismo.
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '0'
  const apagado = (await sinCostos.call(tool, pedido))[donde]
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
  expect(apagado).toBe(con)
})

it('🔴 lo que escribió una persona se queda entero: descripción, producto sin receta y rechazo de una compra (Codex r5 #2 y #4)', async () => {
  const { venueId, owner } = mundo.m
  const r = await insumo(venueId, 'Etiqueta', { description: 'Etiqueta de venta $280' })
  const cambia = await sinCostos.call('update_raw_material', { venueId, rawMaterialId: r.id, description: 'Etiqueta de venta $350' })
  expect(JSON.stringify(cambia)).toContain('Etiqueta de venta $280')
  expect(JSON.stringify(cambia)).toContain('Etiqueta de venta $350')

  const p = await producto('Pizza 16" $100')
  expect((await sinCostos.call('get_recipe', { venueId, product: p.id })).mensaje).toContain('"Pizza 16" $100" no tiene receta todavía')

  const proveedor = await prisma.supplier.create({ data: { venueId, name: 'Abarrotes' } })
  const orden = await prisma.purchaseOrder.create({
    data: {
      ...{ venueId, supplierId: proveedor.id, orderNumber: `OC-R${++n}`, orderDate: new Date(), status: 'REJECTED', createdBy: owner },
      ...{ subtotal: 150, total: 150, taxAmount: 0, rejectionReason: NOTA },
    },
  })
  const detalle = JSON.stringify(await sinCostos.call('purchase_order_detail', { venueId, purchaseOrderId: orden.id }))
  expect(detalle).toContain(NOTA)
  expect(detalle).not.toMatch(/\b150\b/)
})

it('🔴 si le quitan la casilla, repetir la confirmación no le enseña la frase de cuando la tenía (Codex r6 #1)', async () => {
  const { venueId } = mundo.m
  const r = await insumo(venueId, 'Limón')
  const p = await producto('Limonada')
  const pedido = { venueId, product: p.id, portionYield: 1, lines: [{ ingredient: r.id, quantity: 0.5, unit: 'KILOGRAM' }] }
  const vista = await conCostos.call('create_recipe', pedido)
  const confirma = { ...pedido, ...vista.confirmationArgs, confirm: true, confirmationToken: vista.confirmationToken }
  expect(JSON.stringify(await conCostos.call('create_recipe', confirma))).toContain('$15')
  expect(JSON.stringify(await conCostos.call('create_recipe', confirma))).toContain('$15') // quien los ve la recupera entera
  const recupera = await sinCostos.call('create_recipe', confirma)
  expect(recupera).toMatchObject({ ok: true, alreadyConfirmed: true })
  expect(recupera.avisoDeRepeticion).toContain('ya no se puede enseñar')
  expect(JSON.stringify(recupera)).not.toMatch(/\$15|\b15\b/)
})

it('🔴 si la confirmación se rechazó, al repetirla se recupera por qué: esa respuesta no dice ningún costo (Codex r7 #2)', async () => {
  const { venueId } = mundo.m
  const r = await insumo(venueId, 'Naranja')
  const pedido = { venueId, rawMaterialId: r.id, delta: -2, unit: 'KILOGRAM', type: 'ADJUSTMENT', reason: 'Conteo' }
  const vista = await sinCostos.call('adjust_raw_material_stock', pedido)
  expect(vista.requiresConfirmation).toBe(true)
  await prisma.rawMaterial.update({ where: { id: r.id }, data: { currentStock: 1 } }) // se vendió en otra caja
  const confirma = { ...pedido, ...vista.confirmationArgs, confirm: true, confirmationToken: vista.confirmationToken }
  const primera = await sinCostos.call('adjust_raw_material_stock', confirma)
  expect(primera.ok).toBe(false)
  const otra = await sinCostos.call('adjust_raw_material_stock', confirma)
  expect(otra).toMatchObject({ ok: false, alreadyConfirmed: true, primeraRespuesta: { error: primera.error } })
})

it('🔴 aunque el producto se llame «Combo $99», se recupera por qué no se hizo (Codex r8 #1)', async () => {
  const { venueId } = mundo.m
  const r = await insumo(venueId, 'Toronja')
  const p = await producto('Combo $99')
  const pedido = { venueId, product: 'Combo $99', portionYield: 1, lines: [{ ingredient: r.id, quantity: 0.5, unit: 'KILOGRAM' }] }
  const vista = await sinCostos.call('create_recipe', pedido)
  await prisma.product.update({ where: { id: p.id }, data: { name: 'Combo de la semana' } })
  const confirma = { ...pedido, ...vista.confirmationArgs, confirm: true, confirmationToken: vista.confirmationToken }
  const primera = await sinCostos.call('create_recipe', confirma)
  expect(primera).toMatchObject({ ok: false, error: expect.stringContaining('Combo $99') })
  expect((await sinCostos.call('create_recipe', confirma)).primeraRespuesta).toMatchObject({ error: primera.error })
})
