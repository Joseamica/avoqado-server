import { createHash, randomUUID } from 'node:crypto'
import prisma from '@/utils/prismaClient'
import { createPurchaseOrder, updatePurchaseOrder, updatePurchaseOrderFees } from '@/services/dashboard/purchaseOrder.service'
import { ivaDeCompraDelProducto } from '@/services/shared/ivaDeCompra'
import type { CreatePurchaseOrderDto } from '@/schemas/dashboard/inventory.schema'
import { Decimal } from '@prisma/client/runtime/library'
import type { Server } from 'http'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'

// La bitácora real (el arnés la apaga) y sin correos de verdad.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/services/resend.service', () => ({ sendPurchaseOrderEmail: jest.fn(async () => true) }))

// D8 (hz:b269897f:D8, spec §5.4): el alta guarda POR RENGLÓN cuando todos los renglones traen `ivaCompra`, y como D51 cuando ninguno.
// La base de la prueba es la desechable de la nube; nunca av-db-25.
describe('D8 · alta de una orden de compra por renglón', () => {
  const venueIds: string[] = []
  const orgIds: string[] = []
  const staffIds: string[] = []

  // Setup reutilizable (la Tarea 6, la edición, lo usa también): un negocio con proveedor, una tortilla (IVA 0), un queso (IVA 16) y
  // una mercancía de reventa con IVA_8 en ventas.
  async function negocio() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D8 ${sufijo}`, email: `d8-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `D8 ${sufijo}`, slug: `d8-${sufijo}`, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
    venueIds.push(venue.id)
    const staff = await prisma.staff.create({ data: { email: `d8-${sufijo}@example.invalid`, firstName: 'Dueño', lastName: 'D8' } })
    staffIds.push(staff.id)
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${sufijo}` } })
    const insumo = (nombre: string, ivaCompra: 'IVA_16' | 'IVA_0') =>
      prisma.rawMaterial.create({
        data: {
          venueId: venue.id,
          name: `${nombre} ${sufijo}`,
          sku: `D8-${nombre}-${sufijo}`.slice(0, 60),
          category: 'OTHER',
          currentStock: new Decimal(0),
          unit: 'KILOGRAM',
          unitType: 'WEIGHT',
          minimumStock: new Decimal(0),
          reorderPoint: new Decimal(10),
          costPerUnit: new Decimal(10),
          avgCostPerUnit: new Decimal(10),
          ivaCompra,
        },
      })
    const tortilla = await insumo('Tortilla', 'IVA_0')
    const queso = await insumo('Queso', 'IVA_16')
    await encenderIvaPorProducto(venue.id) // sin la bandera, la base rechaza todo producto con tasa distinta de 16 %
    const categoria = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Reventa', slug: `d8-cat-${sufijo}` } })
    const refresco = await prisma.product.create({
      data: {
        venueId: venue.id,
        categoryId: categoria.id,
        name: `Refresco ${sufijo}`,
        sku: `D8-REF-${sufijo}`.slice(0, 60),
        price: '30.00',
        trackInventory: true,
        unit: 'PIECE',
        ivaTratamiento: 'IVA_8',
      },
    })
    return {
      organizationId: org.id,
      venueId: venue.id,
      supplierId: supplier.id,
      tortillaId: tortilla.id,
      quesoId: queso.id,
      refrescoId: refresco.id,
      staffId: staff.id,
    }
  }
  type Negocio = Awaited<ReturnType<typeof negocio>>

  // 10 kg × $10 de cada uno: subtotal $200; con la tortilla en 0 % y el queso al 16 %, IVA $16 y total $216.
  const renglonesMixtos = (n: Negocio, tortilla: 'IVA_0' | 'IVA_16' = 'IVA_0') => [
    { rawMaterialId: n.tortillaId, quantityOrdered: 10, unit: 'KILOGRAM' as const, unitPrice: 10, ivaCompra: tortilla },
    { rawMaterialId: n.quesoId, quantityOrdered: 10, unit: 'KILOGRAM' as const, unitPrice: 10, ivaCompra: 'IVA_16' as const },
  ]

  const peticion = (n: Negocio, items: unknown[], extra: Record<string, unknown> = {}) =>
    ({
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0.16,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items,
      ...extra,
    }) as CreatePurchaseOrderDto

  const leer = (id: string) => prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { id: 'asc' } } } })
  const importes = (o: { subtotal: unknown; taxAmount: unknown; total: unknown }) =>
    [o.subtotal, o.taxAmount, o.total].map(v => new Decimal(v as Decimal.Value).toFixed(2))

  afterEach(async () => {
    if (staffIds.length > 0) {
      await prisma.staffVenue.deleteMany({ where: { staffId: { in: staffIds } } })
      await prisma.staffOrganization.deleteMany({ where: { staffId: { in: staffIds } } })
    }
    if (venueIds.length > 0) {
      await prisma.purchaseOrderOperation.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.inventory.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.product.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.menuCategory.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    if (orgIds.length > 0) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    venueIds.length = 0
    orgIds.length = 0
    staffIds.length = 0
  })

  afterAll(async () => {
    await prisma.$disconnect()
  })

  it('mixta guardada y releída: $200 + $16 = $216, tasa 0.0800 aunque la petición diga 16 %, y cada renglón con su IVA', async () => {
    const n = await negocio()
    const creada = await createPurchaseOrder(n.venueId, peticion(n, renglonesMixtos(n)), n.staffId)

    const orden = await leer(creada.id)
    expect(importes(orden)).toEqual(['200.00', '16.00', '216.00'])
    expect(orden.taxRate.toFixed(4)).toBe('0.0800')
    expect(orden.items.map(i => [i.rawMaterialId, i.ivaCompra]).sort()).toEqual(
      [
        [n.tortillaId, 'IVA_0'],
        [n.quesoId, 'IVA_16'],
      ].sort(),
    )
  })

  it('sin ivaCompra queda como D51: 16 % a todo y los renglones con NULL', async () => {
    const n = await negocio()
    const items = renglonesMixtos(n).map(({ ivaCompra: _iva, ...resto }) => resto)
    const orden = await leer((await createPurchaseOrder(n.venueId, peticion(n, items), n.staffId)).id)

    expect(importes(orden)).toEqual(['200.00', '32.00', '232.00'])
    expect(orden.taxRate.toFixed(4)).toBe('0.1600')
    expect(orden.items.map(i => i.ivaCompra)).toEqual([null, null])
  })

  it('una mezcla (un renglón con IVA y otro sin) se rechaza con 400 y no escribe nada', async () => {
    const n = await negocio()
    const [con, sin] = renglonesMixtos(n)
    delete (sin as { ivaCompra?: string }).ivaCompra

    await expect(createPurchaseOrder(n.venueId, peticion(n, [con, sin]), n.staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Todos los renglones deben traer su IVA de compra, o ninguno.',
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
  })

  it('el mínimo del proveedor se compara contra el total por renglón ($216, no los $232 de D51)', async () => {
    const n = await negocio()
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { minimumOrder: new Decimal('220.00') } })
    await expect(createPurchaseOrder(n.venueId, peticion(n, renglonesMixtos(n)), n.staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('($216.00)'),
    })

    await prisma.supplier.update({ where: { id: n.supplierId }, data: { minimumOrder: new Decimal('216.00') } })
    const creada = await createPurchaseOrder(n.venueId, peticion(n, renglonesMixtos(n)), n.staffId)
    expect(new Decimal((await leer(creada.id)).total).toFixed(2)).toBe('216.00')
  })

  it('mercancía de reventa con IVA_8 en ventas: el panel la manda ya traducida como IVA_16 y así se guarda', async () => {
    const n = await negocio()
    const iva = ivaDeCompraDelProducto('IVA_8')
    expect(iva).toBe('IVA_16')
    const items = [{ productId: n.refrescoId, quantityOrdered: 10, unit: 'PIECE' as const, unitPrice: 10, ivaCompra: iva }]
    const orden = await leer((await createPurchaseOrder(n.venueId, peticion(n, items), n.staffId)).id)

    expect(importes(orden)).toEqual(['100.00', '16.00', '116.00'])
    expect(orden.items[0].ivaCompra).toBe('IVA_16')
  })

  it('🔴 el DUEÑO cambia el insumo a IVA_16 entre el aviso de «orden igual» y «continuar»: se guarda lo que la pantalla enseñó (IVA_0, total $216)', async () => {
    const n = await negocio()
    const items = renglonesMixtos(n) // la pantalla enseñó la tortilla en IVA_0
    const primera = await createPurchaseOrder(
      n.venueId,
      peticion(n, items, { status: 'CONFIRMED', operationId: randomUUID() }),
      n.staffId,
      'dashboard',
    )

    const operationId = randomUUID()
    await expect(
      createPurchaseOrder(n.venueId, peticion(n, items, { status: 'CONFIRMED', operationId }), n.staffId, 'dashboard'),
    ).rejects.toMatchObject({ code: 'PURCHASE_ORDER_DUPLICATE' })

    // El DUEÑO cambia el IVA del insumo en su ficha mientras el comprador decide.
    await prisma.rawMaterial.update({ where: { id: n.tortillaId }, data: { ivaCompra: 'IVA_16' } })

    const continuada = await createPurchaseOrder(
      n.venueId,
      peticion(n, items, { status: 'CONFIRMED', operationId, allowDuplicateOf: [primera.id] }),
      n.staffId,
      'dashboard',
    )
    const orden = await leer(continuada.id)
    expect(importes(orden)).toEqual(['200.00', '16.00', '216.00'])
    expect(orden.items.find(i => i.rawMaterialId === n.tortillaId)?.ivaCompra).toBe('IVA_0')
  })

  it('el aviso de «orden igual» es el mismo con o sin ivaCompra en los renglones', async () => {
    const n = await negocio()
    await createPurchaseOrder(
      n.venueId,
      peticion(n, renglonesMixtos(n), { status: 'CONFIRMED', operationId: randomUUID() }),
      n.staffId,
      'dashboard',
    )
    const sinIva = renglonesMixtos(n).map(({ ivaCompra: _iva, ...resto }) => resto)
    await expect(
      createPurchaseOrder(n.venueId, peticion(n, sinIva, { status: 'CONFIRMED', operationId: randomUUID() }), n.staffId, 'dashboard'),
    ).rejects.toMatchObject({ code: 'PURCHASE_ORDER_DUPLICATE' })
  })

  it('reintento con la misma operationId y el mismo JSON devuelve la misma orden (una sola en la base)', async () => {
    const n = await negocio()
    const operationId = randomUUID()
    const datos = peticion(n, renglonesMixtos(n), { operationId })
    const a = await createPurchaseOrder(n.venueId, datos, n.staffId)
    const b = await createPurchaseOrder(n.venueId, datos, n.staffId)

    expect(b.id).toBe(a.id)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  // ---------------------------------------------------------------------------------------------------------------------
  // Tarea 6 · edición de renglones (spec §5.1 y §5.4)
  // ---------------------------------------------------------------------------------------------------------------------
  describe('edición de renglones', () => {
    // Orden por renglón de $216 (tortilla IVA_0 + queso IVA_16), borrador.
    const ordenPorRenglon = async (n: Negocio) => (await createPurchaseOrder(n.venueId, peticion(n, renglonesMixtos(n)), n.staffId)).id
    // Orden vieja (D51, en cabecera): los dos renglones sin ivaCompra, 16 % a todo = $232.
    const ordenEnCabecera = async (n: Negocio) =>
      (
        await createPurchaseOrder(
          n.venueId,
          peticion(
            n,
            renglonesMixtos(n).map(({ ivaCompra: _iva, ...r }) => r),
          ),
          n.staffId,
        )
      ).id

    // Lo que manda el panel nuevo: cada renglón guardado con su id y su IVA.
    const comoLoMandaElPanel = (orden: Awaited<ReturnType<typeof leer>>) =>
      orden.items.map(i => ({
        id: i.id,
        rawMaterialId: i.rawMaterialId!,
        quantityOrdered: Number(i.quantityOrdered),
        unit: i.unit,
        unitPrice: Number(i.unitPrice),
        ...(i.ivaCompra ? { ivaCompra: i.ivaCompra } : {}),
      }))
    // Lo que manda una pestaña anterior: sin id y sin ivaCompra.
    const comoLoMandaLaPestanaVieja = (orden: Awaited<ReturnType<typeof leer>>) =>
      comoLoMandaElPanel(orden).map(({ id: _id, ivaCompra: _iva, ...r }) => r)

    const servilletas = async (n: Negocio, ivaCompra?: 'IVA_16') => {
      const insumo = await prisma.rawMaterial.create({
        data: {
          venueId: n.venueId,
          name: `Servilletas ${randomUUID()}`,
          sku: `D8-SERV-${randomUUID()}`.slice(0, 60),
          category: 'OTHER',
          currentStock: new Decimal(0),
          unit: 'KILOGRAM',
          unitType: 'WEIGHT',
          minimumStock: new Decimal(0),
          reorderPoint: new Decimal(10),
          costPerUnit: new Decimal(10),
          avgCostPerUnit: new Decimal(10),
        },
      })
      return {
        rawMaterialId: insumo.id,
        quantityOrdered: 10,
        unit: 'KILOGRAM' as const,
        unitPrice: 10,
        ...(ivaCompra ? { ivaCompra } : {}),
      }
    }

    it('pestaña vieja que sólo cambia la nota: renglones, importes y ivaCompra intactos', async () => {
      const n = await negocio()
      const id = await ordenPorRenglon(n)
      const antes = await leer(id)

      await updatePurchaseOrder(n.venueId, id, { notes: 'sólo la nota', items: comoLoMandaLaPestanaVieja(antes) } as never, n.staffId)

      const despues = await leer(id)
      expect(despues.notes).toBe('sólo la nota')
      expect(importes(despues)).toEqual(['200.00', '16.00', '216.00'])
      expect(despues.taxRate.toFixed(4)).toBe('0.0800')
      expect(despues.items.map(i => [i.id, i.ivaCompra])).toEqual(antes.items.map(i => [i.id, i.ivaCompra]))
    })

    it('pestaña vieja que agrega un tercer artículo sin ivaCompra: cabecera al 8 % (D51) y todos los renglones en NULL', async () => {
      const n = await negocio()
      const id = await ordenPorRenglon(n)
      const antes = await leer(id)
      const items = [...comoLoMandaLaPestanaVieja(antes), await servilletas(n)]

      await updatePurchaseOrder(n.venueId, id, { items } as never, n.staffId)

      const despues = await leer(id)
      expect(despues.taxRate.toFixed(4)).toBe('0.0800')
      expect(importes(despues)).toEqual(['300.00', '24.00', '324.00'])
      expect(despues.items).toHaveLength(3)
      expect(despues.items.map(i => i.ivaCompra)).toEqual([null, null, null])
    })

    it('panel nuevo que agrega un tercer artículo con ivaCompra: sigue por renglón ($300 + $32 = $332)', async () => {
      const n = await negocio()
      const id = await ordenPorRenglon(n)
      const antes = await leer(id)
      const items = [...comoLoMandaElPanel(antes), await servilletas(n, 'IVA_16')]

      await updatePurchaseOrder(n.venueId, id, { items } as never, n.staffId)

      const despues = await leer(id)
      expect(importes(despues)).toEqual(['300.00', '32.00', '332.00'])
      expect(despues.items.map(i => i.ivaCompra).sort()).toEqual(['IVA_0', 'IVA_16', 'IVA_16'])
      // 32 / 300 = 0.10666… → la tasa de cabecera, a 4 decimales
      expect(despues.taxRate.toFixed(4)).toBe('0.1067')
    })

    it('🔴 con un renglón «Dañado» (0 recibido, orden PARTIAL): cambiar el IVA de un renglón se rechaza con 400 y no escribe; sólo la nota sí se guarda', async () => {
      const n = await negocio()
      const id = await ordenPorRenglon(n)
      const antes = await leer(id)
      await prisma.purchaseOrderItem.update({ where: { id: antes.items[1].id }, data: { receiveStatus: 'DAMAGED' } })
      await prisma.purchaseOrder.update({ where: { id }, data: { status: 'PARTIAL' } })
      const conDano = await leer(id)

      const cambiaElIva = comoLoMandaElPanel(conDano).map(i => (i.rawMaterialId === n.tortillaId ? { ...i, ivaCompra: 'IVA_16' } : i))
      await expect(updatePurchaseOrder(n.venueId, id, { items: cambiaElIva } as never, n.staffId)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('con recepción registrada'),
      })
      const intacta = await leer(id)
      expect(importes(intacta)).toEqual(['200.00', '16.00', '216.00'])
      expect(intacta.items.map(i => [i.id, i.ivaCompra, i.receiveStatus])).toEqual(
        conDano.items.map(i => [i.id, i.ivaCompra, i.receiveStatus]),
      )

      // Los mismos renglones sin ivaCompra (una pestaña anterior que sólo cambia la nota): no se reemplaza nada.
      await updatePurchaseOrder(n.venueId, id, { notes: 'la nota sí', items: comoLoMandaLaPestanaVieja(conDano) } as never, n.staffId)
      const conNota = await leer(id)
      expect(conNota.notes).toBe('la nota sí')
      expect(conNota.items.map(i => [i.id, i.ivaCompra, i.receiveStatus])).toEqual(
        conDano.items.map(i => [i.id, i.ivaCompra, i.receiveStatus]),
      )
    })

    it('🔴 con un renglón «Dañado»: el panel nuevo que sólo cambia la nota (mismos renglones, cada uno con su ivaCompra) guarda la nota y no recrea nada', async () => {
      const n = await negocio()
      const id = await ordenPorRenglon(n)
      const antes = await leer(id)
      await prisma.purchaseOrderItem.update({ where: { id: antes.items[1].id }, data: { receiveStatus: 'DAMAGED' } })
      await prisma.purchaseOrder.update({ where: { id }, data: { status: 'PARTIAL' } })
      const conDano = await leer(id)

      await updatePurchaseOrder(n.venueId, id, { notes: 'sólo la nota', items: comoLoMandaElPanel(conDano) } as never, n.staffId)

      const despues = await leer(id)
      expect(despues.notes).toBe('sólo la nota')
      expect(importes(despues)).toEqual(['200.00', '16.00', '216.00'])
      expect(despues.items.map(i => [i.id, i.ivaCompra, i.receiveStatus])).toEqual(
        conDano.items.map(i => [i.id, i.ivaCompra, i.receiveStatus]),
      )
    })

    it('orden vieja en cabecera + panel nuevo sin ivaCompra: como D51 (16 % de la orden, renglones en NULL)', async () => {
      const n = await negocio()
      const id = await ordenEnCabecera(n)
      const antes = await leer(id)
      const items = [...comoLoMandaElPanel(antes), await servilletas(n)] // el panel nuevo, sin ivaCompra en ninguno

      await updatePurchaseOrder(n.venueId, id, { items } as never, n.staffId)

      const despues = await leer(id)
      expect(despues.taxRate.toFixed(4)).toBe('0.1600')
      expect(importes(despues)).toEqual(['300.00', '48.00', '348.00'])
      expect(despues.items.map(i => i.ivaCompra)).toEqual([null, null, null])
    })

    it('orden vieja en cabecera + panel nuevo con ivaCompra en todos: pasa a por renglón', async () => {
      const n = await negocio()
      const id = await ordenEnCabecera(n)
      const antes = await leer(id)
      const items = comoLoMandaElPanel(antes).map(i => ({ ...i, ivaCompra: i.rawMaterialId === n.tortillaId ? 'IVA_0' : 'IVA_16' }))

      await updatePurchaseOrder(n.venueId, id, { items } as never, n.staffId)

      const despues = await leer(id)
      expect(importes(despues)).toEqual(['200.00', '16.00', '216.00'])
      expect(despues.taxRate.toFixed(4)).toBe('0.0800')
      // cada renglón recreado lleva el ivaCompra que se mandó
      expect(despues.items.map(i => [i.rawMaterialId, i.ivaCompra]).sort()).toEqual(
        [
          [n.tortillaId, 'IVA_0'],
          [n.quesoId, 'IVA_16'],
        ].sort(),
      )
    })

    it('el mismo JSON viejo de edición da la misma huella de reintento que antes de D8 y el reintento devuelve la misma respuesta', async () => {
      const n = await negocio()
      const id = await ordenEnCabecera(n)
      const antes = await leer(id)
      const operationId = randomUUID()
      const viejo = { operationId, notes: 'reintento', items: comoLoMandaLaPestanaVieja(antes) }

      const a = await updatePurchaseOrder(n.venueId, id, viejo as never, n.staffId)
      const b = await updatePurchaseOrder(n.venueId, id, viejo as never, n.staffId)
      expect(b).toEqual(JSON.parse(JSON.stringify(a))) // la respuesta guardada, tal como se serializó

      // La huella de antes de D8: sha256 del JSON canónico (llaves ordenadas) de {kind, orderId, venueId, payload} sin `ivaCompra`.
      const ordenar = (_k: string, v: unknown) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map(k => [k, (v as Record<string, unknown>)[k]]),
            )
          : v
      const { operationId: _op, ...payload } = viejo
      const huellaDeAntes = createHash('sha256')
        .update(JSON.stringify({ venueId: n.venueId, kind: 'edit', orderId: id, payload }, ordenar))
        .digest('hex')
      const guardada = await prisma.purchaseOrderOperation.findFirstOrThrow({ where: { venueId: n.venueId, operationId } })
      expect(guardada.requestHash).toBe(huellaDeAntes)
    })

    it('renglones mezclados (unos con IVA y otros sin): 400 y no escribe', async () => {
      const n = await negocio()
      const id = await ordenPorRenglon(n)
      const antes = await leer(id)
      const items = comoLoMandaElPanel(antes)
      delete (items[1] as { ivaCompra?: string }).ivaCompra

      await expect(updatePurchaseOrder(n.venueId, id, { notes: 'no debe guardarse', items } as never, n.staffId)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Todos los renglones deben traer su IVA de compra, o ninguno.',
      })
      const despues = await leer(id)
      expect(despues.notes).toBeNull()
      expect(importes(despues)).toEqual(['200.00', '16.00', '216.00'])
    })
  })
  // ---------------------------------------------------------------------------------------------------------------------
  // Tarea 7 · «Editar tarifas» (spec §5.1)
  // ---------------------------------------------------------------------------------------------------------------------
  describe('editar tarifas', () => {
    const porRenglon = async (n: Negocio) => (await createPurchaseOrder(n.venueId, peticion(n, renglonesMixtos(n)), n.staffId)).id

    it('sólo la comisión (5 %): comisión $10, total $226, IVA $16 y el ivaCompra de cada renglón intactos', async () => {
      const n = await negocio()
      const id = await porRenglon(n)
      const antes = await leer(id)

      await updatePurchaseOrderFees(n.venueId, id, { commissionRate: 0.05 } as never, n.staffId)

      const despues = await leer(id)
      expect(new Decimal(despues.commission).toFixed(2)).toBe('10.00')
      expect(importes(despues)).toEqual(['200.00', '16.00', '226.00'])
      expect(despues.taxRate.toFixed(4)).toBe('0.0800')
      expect(despues.items.map(i => [i.id, i.ivaCompra])).toEqual(antes.items.map(i => [i.id, i.ivaCompra]))
    })

    it('la misma tasa derivada (0.08): no escribe nada, ni la versión', async () => {
      const n = await negocio()
      const id = await porRenglon(n)
      const antes = await leer(id)

      await updatePurchaseOrderFees(n.venueId, id, { taxRate: 0.08 } as never, n.staffId)

      const despues = await leer(id)
      expect(despues.updatedAt.getTime()).toBe(antes.updatedAt.getTime())
      expect(despues.items.map(i => i.ivaCompra)).toEqual(antes.items.map(i => i.ivaCompra))
    })

    it('otra tasa (16 %): la orden pasa a cabecera ($200 + $32 = $232), renglones en NULL y la bitácora con el formato de D51', async () => {
      const n = await negocio()
      const id = await porRenglon(n)

      await updatePurchaseOrderFees(n.venueId, id, { taxRate: 0.16 } as never, n.staffId)

      const despues = await leer(id)
      expect(despues.taxRate.toFixed(4)).toBe('0.1600')
      expect(importes(despues)).toEqual(['200.00', '32.00', '232.00'])
      expect(despues.items.map(i => i.ivaCompra)).toEqual([null, null])
      // Sin operationId la bitácora se escribe después de confirmar, sin esperarla: se espera a que aparezca.
      let bitacora = null
      for (let intento = 0; intento < 40 && !bitacora; intento++) {
        bitacora = await prisma.activityLog.findFirst({ where: { venueId: n.venueId, action: 'PURCHASE_ORDER_FEES_UPDATED' } })
        if (!bitacora) await new Promise(r => setTimeout(r, 100))
      }
      expect(bitacora).not.toBeNull()
      expect(bitacora!.data).toMatchObject({ taxRateAnterior: '0.08', taxRateNuevo: '0.16' })
    })
  })

  // ---------------------------------------------------------------------------------------------------------------------
  // Tarea 9 · la tablet (spec §5.1 y §5.2): el POST móvil real; la tablet no manda IVA, lo pone el insumo de cada renglón
  // ---------------------------------------------------------------------------------------------------------------------
  describe('la tablet (POST móvil)', () => {
    let server: Server
    beforeAll(async () => {
      server = app.listen(0, '127.0.0.1')
      await new Promise<void>(listo => server.once('listening', () => listo()))
    })
    afterAll(async () => {
      await new Promise<void>(listo => server.close(() => listo()))
    })

    // Un encargado con sesión de ESTE negocio (la ruta pide el permiso `inventory:create`) y su plan con inventario (hz:76b83345:D2).
    async function conSesion(n: Negocio) {
      const { id: featureId } = await prisma.feature.upsert({
        where: { code: 'INVENTORY_TRACKING' },
        update: {},
        create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: 'OPERATIONS', monthlyPrice: 0 },
      })
      await prisma.venueFeature.create({ data: { venueId: n.venueId, featureId, monthlyPrice: 0 } })
      await prisma.staffOrganization.create({
        data: { staffId: n.staffId, organizationId: n.organizationId, role: 'OWNER', isPrimary: true, isActive: true },
      })
      await prisma.staffVenue.create({ data: { staffId: n.staffId, venueId: n.venueId, role: 'OWNER', active: true } })
      return jwt.sign(
        { sub: n.staffId, orgId: n.organizationId, venueId: n.venueId, role: 'OWNER' },
        process.env.ACCESS_TOKEN_SECRET as string,
        {
          expiresIn: '15m',
        },
      )
    }
    const crearPorLaTablet = (n: Negocio, token: string, items: unknown[]) =>
      request(server)
        .post(`/api/v1/mobile/venues/${n.venueId}/purchase-orders`)
        .set('Authorization', `Bearer ${token}`)
        .send({ supplierName: 'Proveedor de la tablet', items })

    it('mixta (tortilla IVA_0 y queso IVA_16, 10 kg a $10 cada uno): $200 + $16 = $216, tasa 0.0800 y cada renglón con su ivaCompra', async () => {
      const n = await negocio()
      const res = await crearPorLaTablet(n, await conSesion(n), [
        { rawMaterialId: n.tortillaId, quantity: 10, unitPrice: 1000, unit: 'KILOGRAM' }, // centavos
        { rawMaterialId: n.quesoId, quantity: 10, unitPrice: 1000, unit: 'KILOGRAM' },
      ])
      expect([res.status, res.body?.message]).toEqual([201, undefined])

      const orden = await leer(res.body.data.id as string)
      expect(importes(orden)).toEqual(['200.00', '16.00', '216.00'])
      expect(orden.taxRate.toFixed(4)).toBe('0.0800')
      expect(orden.items.map(i => [i.rawMaterialId, i.ivaCompra, new Decimal(i.total).toFixed(2)]).sort()).toEqual(
        [
          [n.tortillaId, 'IVA_0', '100.00'],
          [n.quesoId, 'IVA_16', '100.00'],
        ].sort(),
      )
      // La respuesta a la tablet conserva su forma (centavos).
      expect([res.body.data.subtotal, res.body.data.taxAmount, res.body.data.total]).toEqual([20000, 1600, 21600])
    })

    // D1 (hz:99a60f18:D1): la tablet ya no crea insumos «sombra»: el producto de reventa es su propio renglón y toma el IVA de compra
    // que le corresponde por su tratamiento de venta (`ivaDeCompraDelProducto`), igual que en el panel.
    it('un producto IVA_0 de reventa: renglón del producto (sin sombra) y la orden no cobra IVA; si cambia su IVA, la siguiente sí', async () => {
      const n = await negocio()
      const categoria = await prisma.menuCategory.findFirstOrThrow({ where: { venueId: n.venueId } })
      const sufijo = randomUUID()
      const agua = await prisma.product.create({
        data: {
          venueId: n.venueId,
          categoryId: categoria.id,
          name: `Agua ${sufijo}`,
          sku: `D8-AGUA-${sufijo}`.slice(0, 60),
          price: '20.00',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          unit: 'PIECE',
          ivaTratamiento: 'IVA_0',
        },
      })
      await prisma.inventory.create({ data: { productId: agua.id, venueId: n.venueId, currentStock: new Decimal(0) } })
      const token = await conSesion(n)
      const res = await crearPorLaTablet(n, token, [{ productId: agua.id, quantity: 4, unitPrice: 2500 }])
      expect([res.status, res.body?.message]).toEqual([201, undefined])

      expect(await prisma.rawMaterial.count({ where: { venueId: n.venueId, sku: agua.sku! } })).toBe(0)
      const orden = await leer(res.body.data.id as string)
      expect(importes(orden)).toEqual(['100.00', '0.00', '100.00'])
      expect(orden.items.map(i => [i.productId, i.rawMaterialId, i.ivaCompra])).toEqual([[agua.id, null, 'IVA_0']])

      // Si el dueño cambia el IVA del producto a 16 %, la siguiente orden de la tablet cobra su IVA.
      await prisma.product.update({ where: { id: agua.id }, data: { ivaTratamiento: 'IVA_16' } })
      const otra = await leer(
        (await crearPorLaTablet(n, token, [{ productId: agua.id, quantity: 4, unitPrice: 2500 }])).body.data.id as string,
      )
      expect(importes(otra)).toEqual(['100.00', '16.00', '116.00'])
      expect(otra.items.map(i => i.ivaCompra)).toEqual(['IVA_16'])
    })
  })
})
