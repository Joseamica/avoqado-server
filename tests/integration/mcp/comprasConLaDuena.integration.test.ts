/**
 * hz:20bf198f:D13 · Seis acciones de compras del asistente le contestaban «Missing permission mcp:write» a la dueña. Con ella de verdad (su acceso leído
 * de la base) y contra el catálogo real: manda el correo y cierra lo que falta. El puesto sin inventario y la conexión de sólo lectura siguen sin poder.
 */
import { randomUUID } from 'node:crypto'
import type { StaffRole } from '@prisma/client'
import emailService from '@/services/email.service'
import { registerProcurementTools } from '@/mcp/tools/procurement'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { permisosDeFabrica } from '@/lib/permissions'
import prisma from '@/utils/prismaClient'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import { mundoDelAsistente } from './ensena/_mundo'

jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendEmailWithResult: jest.fn() } }))
const correo = emailService.sendEmailWithResult as jest.Mock

// Antes que el mundo: lo borra él al final.
afterAll(async () => {
  const where = { venueId: mundo.m.venueId }
  await prisma.purchaseOrder.deleteMany({ where })
  await prisma.supplier.deleteMany({ where })
  await prisma.rawMaterial.deleteMany({ where })
})
const mundo = mundoDelAsistente('compras-duena', registerProcurementTools)

let n = 0
const orden = async (status: 'SENT' | 'PARTIAL', quantityReceived: number) => {
  const { venueId, owner } = mundo.m
  const insumo = await prisma.rawMaterial.create({
    data: {
      ...{ venueId, name: `Harina ${++n}`, sku: `CD-${n}`, category: 'OTHER', unit: 'KILOGRAM', unitType: 'WEIGHT', currentStock: 0 },
      ...{ minimumStock: 0, reorderPoint: 0, costPerUnit: 30, avgCostPerUnit: 30 },
    },
  })
  const proveedor = await prisma.supplier.create({ data: { venueId, name: `Molino ${n}`, email: `molino${n}@ejemplo.test` } })
  return prisma.purchaseOrder.create({
    data: {
      ...{ venueId, supplierId: proveedor.id, orderNumber: `OC-${n}`, orderDate: new Date(), status, createdBy: owner },
      ...{ subtotal: 150, total: 150, taxAmount: 0, taxRate: 0 },
      items: {
        create: {
          ...{ rawMaterialId: insumo.id, quantityOrdered: 5, quantityReceived, receiveStatus: 'PENDING' },
          ...{ unit: 'KILOGRAM', unitPrice: 30, total: 150 },
        },
      },
    },
  })
}

it('🔴 la dueña manda la orden por correo: vista previa, «sí» y sale una vez', async () => {
  correo.mockResolvedValue({ ok: true, success: true, status: 'SENT', id: 'r1', messageId: 'r1' })
  const { id: purchaseOrderId } = await orden('SENT', 0)
  const { venueId } = mundo.m
  const vista = await mundo.c.call('send_purchase_order_email', { venueId, purchaseOrderId })
  expect(vista).toMatchObject({ requiresConfirmation: true, supplierEmail: `molino${n}@ejemplo.test` })
  expect(correo).not.toHaveBeenCalled()
  const { previewToken, orderVersion, supplierEmail, emailRevision } = vista
  await mundo.c.call('send_purchase_order_email', {
    ...{ venueId, purchaseOrderId, confirm: true, previewToken, orderVersion, supplierEmail, emailRevision },
  })
  expect(correo).toHaveBeenCalledTimes(1)
})

it('🔴 la dueña cierra lo que falta: 5 pedidos, 2 recibidos', async () => {
  const { id: purchaseOrderId } = await orden('PARTIAL', 2)
  const { venueId } = mundo.m
  const vista = await mundo.c.call('close_purchase_order_remaining', { venueId, purchaseOrderId })
  expect(vista.requiresConfirmation).toBe(true)
  const { itemIds, version, operationId, previewToken } = vista
  const hecho = await mundo.c.call('close_purchase_order_remaining', {
    ...{ venueId, purchaseOrderId, itemIds, version, operationId, previewToken, confirm: true },
  })
  expect(hecho).toMatchObject({ ok: true })
  const guardada = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: purchaseOrderId }, include: { items: true } })
  expect([guardada.status, Number(guardada.items[0].quantityOrdered)]).toEqual(['RECEIVED', 2])
})

const LAS_SEIS: Array<[string, () => Promise<Record<string, unknown>>]> = [
  ['import_supplier_invoice_xml', async () => ({ xml: '<no-es-un-cfdi/>' })],
  ['identify_supplier_invoice_line', async () => ({ invoiceId: randomUUID(), lineId: randomUUID(), rawMaterialId: randomUUID() })],
  ['supplier_invoice_inventory', async () => ({ invoiceId: randomUUID() })],
  ['resend_purchase_order_email', async () => ({ purchaseOrderId: (await orden('SENT', 0)).id })],
  ['send_purchase_order_email', async () => ({ purchaseOrderId: (await orden('SENT', 0)).id })],
  ['close_purchase_order_remaining', async () => ({ purchaseOrderId: (await orden('PARTIAL', 2)).id })],
]
describe.each(LAS_SEIS)('%s', (tool, args) => {
  const comoLeContesta = async (puesto: StaffRole, scopes: string[]) => {
    const { orgId, owner, venueId } = mundo.m
    const suyo = await resolveScope(owner, orgId)
    const acceso = { ...suyo.perVenueAccess.get(venueId)!, role: puesto, corePermissions: permisosDeFabrica(puesto) }
    const scope = { ...suyo, scopes, perVenueAccess: new Map([[venueId, acceso]]) } as McpScope
    const c = await conectarPorElCatalogo(s => registerProcurementTools(s, scope), scope)
    try {
      return await c.texto(tool, { venueId, ...(await args()) })
    } finally {
      await c.close()
    }
  }
  it('🔴 a la dueña ya no le dice que le falta permiso', async () => {
    expect(await mundo.c.texto(tool, { venueId: mundo.m.venueId, ...(await args()) })).not.toMatch(/permission|permiso|scope/i)
  })
  it('un mesero sigue sin poder', async () => {
    expect(await comoLeContesta('WAITER', ['mcp:read', 'mcp:write'])).toMatch(/Missing permission inventory:/)
  })
  it('una conexión de sólo lectura, tampoco la dueña', async () => {
    expect(await comoLeContesta('OWNER', ['mcp:read'])).toMatch(/solo lectura/)
  })
})
