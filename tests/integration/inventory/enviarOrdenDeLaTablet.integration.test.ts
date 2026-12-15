/**
 * El correo de la orden de compra es un paso APARTE (hz:99a60f18:D1, founder 9-dic: «A», como Square).
 *
 * «Enviar orden» en la tablet sólo cambia el estado; después, quien la manda confirma «Mandar por correo» y el correo sale en el
 * momento, con la plantilla de siempre. Cada confirmación trae su llave: repetirla (respuesta perdida, doble toque) manda la misma
 * petición con la misma llave de Resend, así que al proveedor no le llega dos veces. Una orden que cambió desde que se abrió, o que ya
 * no se le puede mandar, no sale. El panel no cambia: su alta manda el correo como siempre. La base es la desechable de la nube.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { getPurchaseOrder, updateStatus } from '@/services/mobile/purchase-order.mobile.service'
import { createPurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { correoYaEmpezo, mandarCorreoDeLaOrden } from '@/services/dashboard/correoDeLaOrden.service'
import { sendPurchaseOrderEmail } from '@/services/resend.service'
import emailService from '@/services/email.service'
import type { CreatePurchaseOrderDto } from '@/schemas/dashboard/inventory.schema'

jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/services/resend.service', () => ({
  ...jest.requireActual('@/services/resend.service'),
  sendPurchaseOrderEmail: jest.fn(async () => true),
}))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendEmailWithResult: jest.fn() },
}))

const correoDelPanel = sendPurchaseOrderEmail as jest.Mock
const sellado = emailService.sendEmailWithResult as jest.Mock
const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const PROVEEDOR = 'compras@proveedor-d1.mx'

describe('«Mandar por correo» la orden de compra (hz:99a60f18:D1, founder «A»)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []
  const staffIds: string[] = []

  async function negocio(email: string | null = PROVEEDOR) {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D1E ${sufijo}`, email: `d1e-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `D1E ${sufijo}`, slug: `d1e-${sufijo}`, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
    venueIds.push(venue.id)
    const staff = await prisma.staff.create({ data: { email: `d1e-${sufijo}@example.invalid`, firstName: 'Comprador', lastName: 'D1' } })
    staffIds.push(staff.id)
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${sufijo}`, email } })
    const insumo = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Harina ${sufijo}`,
        sku: `HAR-${sufijo}`,
        category: 'OTHER',
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        currentStock: D(0),
        minimumStock: D(0),
        reorderPoint: D(0),
        costPerUnit: D(20),
        avgCostPerUnit: D(20),
      },
    })
    return { venueId: venue.id, staffId: staff.id, staffEmail: staff.email, supplierId: supplier.id, insumoId: insumo.id }
  }
  type Negocio = Awaited<ReturnType<typeof negocio>>

  async function orden(n: Negocio, extra: Partial<Prisma.PurchaseOrderUncheckedCreateInput> = {}) {
    return prisma.purchaseOrder.create({
      data: {
        venueId: n.venueId,
        supplierId: n.supplierId,
        orderNumber: `PO-D1E-${Math.random().toString(36).slice(2, 10)}`,
        status: 'DRAFT',
        orderDate: new Date(),
        subtotal: D(200),
        total: D(200),
        createdBy: n.staffId,
        items: { create: { rawMaterialId: n.insumoId, quantityOrdered: D(10), unit: 'KILOGRAM', unitPrice: D(20), total: D(200) } },
        ...extra,
      },
    })
  }
  const enviada = (n: Negocio) => orden(n, { status: 'SENT' })

  const mandar = (n: Negocio, po: { id: string; updatedAt: Date }, confirmationKey = randomUUID(), correo = PROVEEDOR) =>
    mandarCorreoDeLaOrden({
      venueId: n.venueId,
      purchaseOrderId: po.id,
      staffId: n.staffId,
      confirmationKey,
      vista: po.updatedAt.toISOString(),
      correo,
      provenance: { source: 'MOBILE' },
    })

  const registro = (n: Negocio, poId: string, action: string, data: Prisma.InputJsonObject, createdAt?: Date) =>
    prisma.activityLog.create({ data: { venueId: n.venueId, entity: 'PurchaseOrder', entityId: poId, action, data, createdAt } })

  const bitacora = (n: Negocio, poId: string, action: string) =>
    prisma.activityLog.findMany({ where: { venueId: n.venueId, entityId: poId, action }, orderBy: { createdAt: 'asc' } })
  // `logAction` va sin esperarse: se espera a que aparezca la fila.
  async function bitacoraTrasEsperar(n: Negocio, poId: string, action: string, esperadas: number) {
    for (let i = 0; i < 60; i++) {
      const filas = await bitacora(n, poId, action)
      if (filas.length >= esperadas) return filas
      await new Promise(r => setTimeout(r, 50))
    }
    return bitacora(n, poId, action)
  }

  beforeEach(() => {
    correoDelPanel.mockClear()
    sellado.mockReset()
    sellado.mockResolvedValue({ ok: true, transient: false, resendId: 'email-1' })
  })
  afterAll(async () => {
    await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.purchaseOrderOperation.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
    await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    await prisma.$disconnect()
  })

  it('P1 «Enviar orden» en la tablet sólo cambia el estado: ningún correo, y la respuesta ofrece mandarlo', async () => {
    const n = await negocio()
    const po = await orden(n)

    const r = await updateStatus(po.id, n.venueId, 'SENT', n.staffId)

    expect(r).toMatchObject({
      status: 'SENT',
      correoAlProveedor: { correo: PROVEEDOR, puedeMandar: true, motivo: null, ultimo: null, pudoLlegar: null },
    })
    await new Promise(res => setTimeout(res, 300))
    expect(sellado).not.toHaveBeenCalled()
    expect(correoDelPanel).not.toHaveBeenCalled()
    const [log] = await bitacoraTrasEsperar(n, po.id, 'PURCHASE_ORDER_STATUS_UPDATED', 1)
    expect(log?.data).toEqual({ from: 'DRAFT', to: 'SENT', source: 'MOBILE' })
  })

  it('P1 (Codex r9 #2) «Enviar orden» con la versión que vio la tablet: si el panel la cambió, 409 y sigue en borrador', async () => {
    const n = await negocio()
    const po = await orden(n)
    const vista = po.updatedAt.toISOString()
    await new Promise(res => setTimeout(res, 5)) // que la versión nueva no caiga en el mismo milisegundo
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { notes: 'cambió en el panel' } })

    await expect(updateStatus(po.id, n.venueId, 'SENT', n.staffId, vista)).rejects.toMatchObject({
      statusCode: 409,
      message: 'La orden cambió desde que la abriste. Revísala y vuelve a tocar «Enviar orden».',
    })
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status).toBe('DRAFT')

    // Con la versión nueva sí se envía.
    const nueva = (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).updatedAt.toISOString()
    await expect(updateStatus(po.id, n.venueId, 'SENT', n.staffId, nueva)).resolves.toMatchObject({ status: 'SENT' })
  })

  it('P1 (Codex r10 #1) otra tablet ya la envió: «Enviar orden» con la versión vieja contesta 409, no «Enviada»', async () => {
    const n = await negocio()
    const po = await orden(n)
    const vista = po.updatedAt.toISOString()
    await new Promise(res => setTimeout(res, 5))
    await updateStatus(po.id, n.venueId, 'SENT', n.staffId) // la otra tablet (o una app vieja, sin versión)

    await expect(updateStatus(po.id, n.venueId, 'SENT', n.staffId, vista)).rejects.toMatchObject({
      statusCode: 409,
      message: 'Esta orden ya se envió. Revisa lo que lleva antes de mandarla por correo.',
    })
    // Sin versión (app vieja) el repetido sigue contestando como siempre.
    await expect(updateStatus(po.id, n.venueId, 'SENT', n.staffId)).resolves.toMatchObject({ status: 'SENT' })
  })

  it('P1 «Mandar por correo»: UN correo al proveedor con copia a quien la manda, con su llave; la ficha dice «enviado»', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()

    expect(await mandar(n, po, llave)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })

    expect(sellado).toHaveBeenCalledTimes(1)
    const [opciones] = sellado.mock.calls[0]
    expect(opciones).toMatchObject({
      idempotencyKey: `orden-de-compra:${llave}`,
      sealedRequest: { to: PROVEEDOR, cc: n.staffEmail, replyTo: n.staffEmail, subject: expect.stringContaining(po.orderNumber) },
    })
    // Founder 10-dic («A», como Square): sin avisos de Resend después, el correo ya no lleva etiquetas.
    expect(opciones.sealedRequest.tags ?? []).toEqual([])
    expect(opciones.sealedRequest.html).toContain('Harina')
    const [pedido] = await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED')
    expect(pedido?.data).toMatchObject({ confirmationKey: llave, to: PROVEEDOR, source: 'MOBILE', requestHash: expect.any(String) })
    // Codex r8 #4: el desenlace ya está guardado cuando sale la respuesta (una relectura inmediata ya lo ve).
    const [enviado] = await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_SENT')
    expect(enviado?.data).toMatchObject({ confirmationKey: llave, to: PROVEEDOR })

    const ficha = await getPurchaseOrder(po.id, n.venueId)
    expect(ficha.correoAlProveedor).toMatchObject({
      puedeMandar: true,
      ultimo: { estado: 'ENVIADO', correo: PROVEEDOR },
      pudoLlegar: { estado: 'ENVIADO', correo: PROVEEDOR },
    })
    expect(correoDelPanel).not.toHaveBeenCalled()
  })

  it('P1 la misma confirmación otra vez (respuesta perdida, doble toque): misma petición y misma llave, un solo registro', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()

    const respuestas = await Promise.all([mandar(n, po, llave), mandar(n, po, llave)])
    respuestas.push(await mandar(n, po, llave))
    expect(respuestas).toEqual(Array(3).fill({ estado: 'ENVIADO', correo: PROVEEDOR }))

    // Codex r8 #4: la llave que ya terminó no vuelve a Resend; dos toques simultáneos pueden llegar los dos (Resend deduplica).
    const vecesConLaLlave = sellado.mock.calls.length
    expect(vecesConLaLlave).toBeGreaterThanOrEqual(1)
    expect(vecesConLaLlave).toBeLessThanOrEqual(2)
    const peticiones = sellado.mock.calls.map(([o]) => o)
    for (const o of peticiones) {
      expect(o.idempotencyKey).toBe(`orden-de-compra:${llave}`)
      expect(o.sealedRequest).toEqual(peticiones[0].sealedRequest)
    }
    expect(await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED')).toHaveLength(1)

    // Tocar otra vez «Mandar por correo» es otra confirmación: otra llave, a propósito.
    await mandar(n, po, randomUUID())
    expect(sellado).toHaveBeenCalledTimes(vecesConLaLlave + 1)
    expect(sellado.mock.calls[vecesConLaLlave][0].idempotencyKey).not.toBe(`orden-de-compra:${llave}`)
    expect(await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED')).toHaveLength(2)
  })

  it('P1 (Codex r10 #7) el reintento de un correo que ya salió contesta «enviado» aunque la orden cambió después', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    expect(await mandar(n, po, llave)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })
    // La respuesta se perdió y, mientras, alguien la cambió en el panel (otra versión).
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { notes: 'recibieron una parte' } })

    expect(await mandar(n, po, llave)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })
    expect(sellado).toHaveBeenCalledTimes(1)
  })

  it('P1 la orden cambió desde que se abrió: 409 y no sale nada', async () => {
    const n = await negocio()
    const po = await enviada(n)
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { notes: 'el comprador la editó en el panel' } })

    await expect(mandar(n, po)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PURCHASE_ORDER_CHANGED',
      message: 'La orden cambió desde que la abriste. Ábrela de nuevo antes de mandarla.',
    })
    expect(sellado).not.toHaveBeenCalled()
    expect(await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED')).toHaveLength(0)
  })

  it('P1 (Codex r8 #1) el correo del proveedor cambió desde que se confirmó: 409 y no sale a la dirección nueva', async () => {
    const n = await negocio()
    const po = await enviada(n)
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: 'ventas@otro-proveedor.mx' } })

    await expect(mandar(n, po)).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_CHANGED' })
    expect(sellado).not.toHaveBeenCalled()
    expect(await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED')).toHaveLength(0)
  })

  it('P1 (Codex r8 #4) la llave que ya salió no vuelve a llamar a Resend: contesta «enviado» con la hora del primero', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    await mandar(n, po, llave)
    const [primero] = await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_SENT')
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })

    expect(await mandar(n, po, llave)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })

    expect(sellado).toHaveBeenCalledTimes(1)
    expect(await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_NOT_SENT')).toHaveLength(0)
    const ficha = await getPurchaseOrder(po.id, n.venueId)
    expect(ficha.correoAlProveedor.ultimo).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR, fecha: primero.createdAt.toISOString() })
  })

  it('P1 (Codex r8 #2) un pedido sin desenlace guardado (se cayó el proceso) se ve «no sabemos si salió»', async () => {
    const n = await negocio()
    const po = await enviada(n)
    await prisma.activityLog.create({
      data: {
        venueId: n.venueId,
        entity: 'PurchaseOrder',
        entityId: po.id,
        action: 'PURCHASE_ORDER_EMAIL_REQUESTED',
        data: { confirmationKey: randomUUID(), requestHash: 'x', to: PROVEEDOR },
      },
    })

    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor.ultimo).toMatchObject({ estado: 'EN_DUDA', correo: PROVEEDOR })
  })

  it('P1 (Codex r8 #3) el correo que mandó el alta del panel se ve en la ficha de la tablet', async () => {
    const n = await negocio()
    const dto = {
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0.16,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items: [{ rawMaterialId: n.insumoId, quantityOrdered: 10, unit: 'KILOGRAM', unitPrice: 20 }],
    } as CreatePurchaseOrderDto
    // Codex r11 #1: el alta del panel deja «empezó» ANTES de mandar, para que una tablet que lo abre mientras lo vea en duda.
    let empezado: unknown[] = []
    correoDelPanel.mockImplementationOnce(async (datos: { orderNumber: string }) => {
      const orden = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: n.venueId, orderNumber: datos.orderNumber } })
      empezado = await bitacora(n, orden.id, 'PURCHASE_ORDER_EMAIL_REQUESTED')
      return true
    })
    const po = await createPurchaseOrder(n.venueId, dto, n.staffId)
    const [log] = await bitacoraTrasEsperar(n, po.id, 'PURCHASE_ORDER_EMAIL_SENT', 1)
    expect(log?.data).toMatchObject({ to: PROVEEDOR, origen: 'PANEL', confirmationKey: expect.any(String) })
    expect(empezado).toHaveLength(1)
    expect((empezado[0] as { data: unknown }).data).toMatchObject({
      to: PROVEEDOR,
      origen: 'PANEL',
      confirmationKey: (log.data as { confirmationKey: string }).confirmationKey,
    })

    await updateStatus(po.id, n.venueId, 'SENT', n.staffId)
    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor.ultimo).toMatchObject({ estado: 'ENVIADO', correo: PROVEEDOR })
  })

  it('founder 10-dic «B» (como Square): si otra persona lo mandó mientras la ventana estaba abierta, sale otro y la ficha lo dice', async () => {
    const n = await negocio()
    const po = await enviada(n)
    // ENCARGADO A abre «¿Mandar el pedido…?» sin ningún correo; ENCARGADO B lo manda desde otra tablet; A toca «Mandar».
    await mandar(n, po)
    expect(await mandar(n, po)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })

    expect(sellado).toHaveBeenCalledTimes(2)
    expect(await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_SENT')).toHaveLength(2)
    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor.pudoLlegar).toMatchObject({ estado: 'ENVIADO' })
  })

  it('regresión (Codex r10 #3): el reintento de la MISMA confirmación no choca con su propio intento', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })

    expect(await mandar(n, po, llave)).toMatchObject({ estado: 'EN_DUDA' })
    expect(await mandar(n, po, llave)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })
  })

  it('P1 (Codex r10 #4) un segundo intento que no salió se ve en la ficha, sin esconder que el primero sí salió', async () => {
    const n = await negocio()
    const po = await enviada(n)
    await mandar(n, po)
    const [salio] = await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_SENT')
    sellado.mockResolvedValueOnce({ ok: false, transient: false, statusCode: 422, errorCode: 'UNDELIVERABLE_RECIPIENT' })

    expect(await mandar(n, po, randomUUID())).toMatchObject({ estado: 'NO_SALIO' })

    const { ultimo, pudoLlegar } = (await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor
    expect(ultimo).toMatchObject({ estado: 'NO_SALIO', correo: PROVEEDOR })
    expect(pudoLlegar).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR, fecha: salio.createdAt.toISOString() })
  })

  it('P1 (Codex r11 #3) el desenlace de OTRO intento que llega después no frena el «Reintentar» de esta confirmación', async () => {
    const n = await negocio()
    const po = await enviada(n)
    // ENCARGADO A dejó un intento sin desenlace; ENCARGADO B lo ve en duda y confirma el suyo, y su respuesta se pierde.
    const llaveA = randomUUID()
    await registro(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED', { confirmationKey: llaveA, requestHash: 'x', to: PROVEEDOR })
    const llaveB = randomUUID()
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    expect(await mandar(n, po, llaveB)).toMatchObject({ estado: 'EN_DUDA' })
    // Mientras, se guarda cómo terminó el de A; B sólo repite SU confirmación.
    await registro(n, po.id, 'PURCHASE_ORDER_EMAIL_NOT_SENT', { confirmationKey: llaveA, to: PROVEEDOR, enDuda: true })

    expect(await mandar(n, po, llaveB)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })
    expect(sellado.mock.calls.map(([o]) => o.idempotencyKey)).toEqual([`orden-de-compra:${llaveB}`, `orden-de-compra:${llaveB}`])
  })

  it('P1 (Codex r11 #5) un envío de antes sigue diciendo «ya se le mandó» aunque después haya muchos intentos que no salieron', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const inicio = Date.now() - 60 * 60_000
    const salio = await registro(n, po.id, 'PURCHASE_ORDER_EMAIL_SENT', { to: PROVEEDOR, origen: 'PANEL' }, new Date(inicio))
    for (let i = 1; i <= 16; i++) {
      const confirmationKey = randomUUID()
      await registro(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED', { confirmationKey, to: PROVEEDOR }, new Date(inicio + i * 60_000))
      await registro(
        n,
        po.id,
        'PURCHASE_ORDER_EMAIL_NOT_SENT',
        { confirmationKey, to: PROVEEDOR, enDuda: false },
        new Date(inicio + i * 60_000 + 1),
      )
    }

    const { ultimo, pudoLlegar } = (await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor
    expect(ultimo).toMatchObject({ estado: 'NO_SALIO' })
    expect(pudoLlegar).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR, fecha: salio.createdAt.toISOString() })
  })

  it('P1 (Codex r11 #6) «Reintentar» tras un cambio que no toca el correo se repite y dice la verdad', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    expect(await mandar(n, po, llave)).toMatchObject({ estado: 'EN_DUDA' })
    // Otra versión de la orden, con el mismo correo (no cambió nada de lo que lleva).
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { updatedAt: new Date(Date.now() + 1000) } })

    expect(await mandar(n, po, llave)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })
    expect(sellado.mock.calls.map(([o]) => o.idempotencyKey)).toEqual([`orden-de-compra:${llave}`, `orden-de-compra:${llave}`])
  })

  it('P1 (Codex r11 #6) «Reintentar» tras un cambio en lo que lleva el correo: «no se confirmó», nunca «no salió», y no manda otro', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    expect(await mandar(n, po, llave)).toMatchObject({ estado: 'EN_DUDA' })
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { notes: 'el panel le cambió la nota' } })

    await expect(mandar(n, po, llave)).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_EMAIL_UNCONFIRMED' })
    expect(sellado).toHaveBeenCalledTimes(1)
    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor.ultimo).toMatchObject({ estado: 'EN_DUDA' })
  })

  it('P1 (Codex r9 #4) el reintento rechazado por Resend (demasiadas peticiones) sigue «en duda»: el primero pudo salir', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 429, errorCode: 'rate_limit_exceeded' })

    expect(await mandar(n, po, llave)).toMatchObject({ estado: 'EN_DUDA' })
    expect(await mandar(n, po, llave)).toMatchObject({ estado: 'EN_DUDA' })
    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor.ultimo).toMatchObject({ estado: 'EN_DUDA' })
  })

  it.each([
    ['borrador', { status: 'DRAFT' as const }, null, 'SIN_ENVIAR'],
    ['cancelada', { status: 'CANCELLED' as const }, null, 'CANCELADA'],
    ['rechazada', { status: 'REJECTED' as const }, null, 'CANCELADA'],
    ['recibida', { status: 'RECEIVED' as const }, null, 'RECIBIDA'],
    ['del reorden', { status: 'SENT' as const, autoGenerated: true }, null, 'DEL_REORDEN'],
    ['proveedor sin correo', { status: 'SENT' as const }, { email: null }, 'SIN_CORREO'],
    ['proveedor dado de baja', { status: 'SENT' as const }, { active: false }, 'PROVEEDOR_INACTIVO'],
  ])('P1 %s: 409 con su motivo, la ficha lo explica y no sale nada', async (_caso, datos, proveedor, motivo) => {
    const n = await negocio()
    if (proveedor) await prisma.supplier.update({ where: { id: n.supplierId }, data: proveedor })
    const po = await orden(n, datos)

    await expect(mandar(n, po)).rejects.toMatchObject({ statusCode: 409, code: `PURCHASE_ORDER_EMAIL_${motivo}` })
    const ficha = await getPurchaseOrder(po.id, n.venueId)
    expect(ficha.correoAlProveedor).toMatchObject({ puedeMandar: false, motivo: expect.any(String) })
    expect(sellado).not.toHaveBeenCalled()
  })

  it('P1 la cancelan justo antes de que salga: no sale y dice por qué', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockImplementationOnce(async o => {
      await prisma.purchaseOrder.update({ where: { id: po.id }, data: { status: 'CANCELLED' } })
      const frenado = await o.validarPeticionVigente()
      return { ok: false, transient: true, errorCode: frenado, notSent: true }
    })

    const r = await mandar(n, po)

    expect(r).toEqual({ estado: 'NO_SALIO', correo: PROVEEDOR, mensaje: expect.stringContaining('cambiaron') })
    const [log] = await bitacoraTrasEsperar(n, po.id, 'PURCHASE_ORDER_EMAIL_NOT_SENT', 1)
    expect(log?.data).toMatchObject({ enDuda: false, motivo: 'PURCHASE_ORDER_EMAIL_CLAIM_CHANGED' })
  })

  it('P1 Resend no contestó: «en duda»; reintentar con la misma llave sale con la misma llave', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500, errorCode: 'internal_server_error' })

    expect(await mandar(n, po, llave)).toMatchObject({ estado: 'EN_DUDA', correo: PROVEEDOR })
    await bitacoraTrasEsperar(n, po.id, 'PURCHASE_ORDER_EMAIL_NOT_SENT', 1)
    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor.ultimo).toMatchObject({ estado: 'EN_DUDA' })

    expect(await mandar(n, po, llave)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })
    expect(sellado.mock.calls.map(([o]) => o.idempotencyKey)).toEqual([`orden-de-compra:${llave}`, `orden-de-compra:${llave}`])
  })

  it('P1 (Codex r15 #2) una llave que terminó en «no salió» queda cerrada: su copia tardía no manda el correo', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 429, errorCode: 'rate_limit_exceeded', notSent: true })

    const primero = await mandar(n, po, llave)
    expect(primero).toMatchObject({ estado: 'NO_SALIO', mensaje: expect.stringContaining('Vuelve a intentarlo') })
    // La primera petición, que se había atorado en la red, llega después: contesta lo mismo y no sale nada.
    expect(await mandar(n, po, llave)).toEqual(primero)
    expect(sellado).toHaveBeenCalledTimes(1)
    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor.ultimo).toMatchObject({ estado: 'NO_SALIO' })

    // Mandarlo otra vez es otra confirmación, con otra llave, y sí sale.
    expect(await mandar(n, po)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })
  })

  it('P1 (Codex r15 #2) el motivo guardado se repite igual: correo no válido sigue diciendo que se corrija', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    sellado.mockResolvedValueOnce({ ok: false, transient: false, invalidRecipient: true, notSent: true })

    const primero = await mandar(n, po, llave)
    expect(primero).toMatchObject({ estado: 'NO_SALIO', mensaje: expect.stringContaining('no es válido') })
    expect(await mandar(n, po, llave)).toEqual(primero)
  })

  it('P1 (mercado, 15-dic) volver a mandar el mismo pedido con uno en duda TERMINA ése: misma llave de Resend, un solo intento', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const [primera, segunda] = [randomUUID(), randomUUID()]
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    expect(await mandar(n, po, primera)).toMatchObject({ estado: 'EN_DUDA' })

    // Cerró la ventana (o la app, o es su otra tablet) y vuelve a tocar «Mandar»: otra confirmación, mismo pedido, mismo correo.
    expect(await mandar(n, po, segunda)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })
    expect(sellado.mock.calls.map(([o]) => o.idempotencyKey)).toEqual([`orden-de-compra:${primera}`, `orden-de-compra:${primera}`])
    // Dos toques de una persona, un solo envío.
    const pedidos = await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED')
    expect(new Set(pedidos.map(f => (f.data as { confirmationKey: string }).confirmationKey))).toEqual(new Set([primera]))
    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor).toMatchObject({
      ultimo: { estado: 'ENVIADO' },
      pudoLlegar: { estado: 'ENVIADO' },
    })

    // Se perdió también ESTA respuesta: repetir la segunda llave sabe que ya salió.
    expect(await mandar(n, po, segunda)).toEqual({ estado: 'ENVIADO', correo: PROVEEDOR })
    expect(sellado).toHaveBeenCalledTimes(2)
    expect(await correoYaEmpezo(n.venueId, po.id, segunda)).toBe(true)
    expect(await correoYaEmpezo(n.venueId, po.id, randomUUID())).toBe(false)

    // Y ya confirmado, mandarlo otra vez a propósito es otro correo (founder, 11-dic, como Square).
    const tercera = randomUUID()
    expect(await mandar(n, po, tercera)).toMatchObject({ estado: 'ENVIADO' })
    expect(sellado.mock.calls[2][0].idempotencyKey).toBe(`orden-de-compra:${tercera}`)
  })

  it('P1 un envío en duda cuya dirección resulta no válida termina en «no salió»: dice qué corregir, no «no sabemos» para siempre', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)
    // Misma petición y misma llave: si el primero hubiera salido, Resend contestaría «enviado», no «dirección no válida».
    sellado.mockResolvedValueOnce({ ok: false, transient: false, statusCode: 422, invalidRecipient: true })

    expect(await mandar(n, po)).toMatchObject({ estado: 'NO_SALIO', mensaje: expect.stringContaining('no es válido') })
    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor).toMatchObject({
      ultimo: { estado: 'NO_SALIO' },
      pudoLlegar: null,
    })
  })

  it('P1 (Codex r16 #2) la confirmación que termina un envío en duda queda ligada desde que EMPIEZA: su copia no manda otro', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const [primera, segunda] = [randomUUID(), randomUUID()]
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po, primera)

    // La segunda sigue en camino (Resend no contesta) cuando una copia de la primera confirma que sí salió.
    let contestar!: (r: unknown) => void
    sellado.mockImplementationOnce(() => new Promise(r => (contestar = r)))
    const enCamino = mandar(n, po, segunda)
    while (sellado.mock.calls.length < 2) await new Promise(r => setTimeout(r, 10))
    expect(await correoYaEmpezo(n.venueId, po.id, segunda)).toBe(true) // el MCP puede repetirla aunque venza su vista previa
    expect(await mandar(n, po, primera)).toMatchObject({ estado: 'ENVIADO' })

    expect(await mandar(n, po, segunda)).toMatchObject({ estado: 'ENVIADO' })
    contestar({ ok: true })
    await enCamino
    expect(new Set(sellado.mock.calls.map(([o]) => o.idempotencyKey))).toEqual(new Set([`orden-de-compra:${primera}`]))
  })

  it('P1 (Codex r16 #4) muchos reintentos en duda no esconden el envío: volver a mandar el mismo pedido lo termina', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const primera = randomUUID()
    sellado.mockResolvedValue({ ok: false, transient: true, statusCode: 500 })
    for (let i = 0; i < 32; i++) await mandar(n, po, primera)
    sellado.mockReset()
    sellado.mockResolvedValue({ ok: true })

    expect(await mandar(n, po, randomUUID())).toMatchObject({ estado: 'ENVIADO' })
    expect(sellado.mock.calls[0][0].idempotencyKey).toBe(`orden-de-compra:${primera}`)
  })

  it('P1 el primer intento termina en «no salió» después de que el segundo quedó en duda: la ficha sigue en duda', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    let contestar!: (r: unknown) => void
    sellado.mockImplementationOnce(() => new Promise(r => (contestar = r)))
    const primero = mandar(n, po, llave)
    while (sellado.mock.calls.length < 1) await new Promise(r => setTimeout(r, 10))
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 }) // el segundo pudo salir
    expect(await mandar(n, po, llave)).toMatchObject({ estado: 'EN_DUDA' })

    contestar({ ok: false, transient: false, statusCode: 429 })
    await primero

    expect((await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor).toMatchObject({ ultimo: { estado: 'EN_DUDA' } })
  })

  it('P1 (mercado, 15-dic) con un envío en duda, un pedido que cambió o de otra persona es un envío distinto', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)

    const otra = await prisma.staff.create({
      data: { email: `d1e-otra-${randomUUID()}@example.invalid`, firstName: 'Otra', lastName: 'D1' },
    })
    staffIds.push(otra.id)
    const deOtra = randomUUID()
    expect(await mandar({ ...n, staffId: otra.id }, po, deOtra)).toMatchObject({ estado: 'ENVIADO' })

    await prisma.purchaseOrderItem.updateMany({ where: { purchaseOrderId: po.id }, data: { quantityOrdered: D(12) } })
    const cambiada = await prisma.purchaseOrder.update({ where: { id: po.id }, data: { total: D(240), subtotal: D(240) } })
    const deLaNueva = randomUUID()
    expect(await mandar(n, cambiada, deLaNueva)).toMatchObject({ estado: 'ENVIADO' })

    const llaves = sellado.mock.calls.map(([o]) => o.idempotencyKey)
    expect(llaves.slice(1)).toEqual([`orden-de-compra:${deOtra}`, `orden-de-compra:${deLaNueva}`])
  })

  it('P1 (mercado, 15-dic) un envío en duda de hace más de 23 h ya no se puede terminar: el nuevo va con su propia llave', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)
    await prisma.activityLog.updateMany({
      where: { venueId: n.venueId, entityId: po.id },
      data: { createdAt: new Date(Date.now() - 24 * 60 * 60_000) },
    })

    const nueva = randomUUID()
    expect(await mandar(n, po, nueva)).toMatchObject({ estado: 'ENVIADO' })
    expect(sellado.mock.calls[1][0].idempotencyKey).toBe(`orden-de-compra:${nueva}`)
  })

  it('P2 un reintento cuya petición ya no sale queda «en duda»: el primer intento pudo haber salido', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const llave = randomUUID()
    sellado.mockResolvedValueOnce({ ok: false, transient: true })
    await mandar(n, po, llave)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, errorCode: 'PURCHASE_ORDER_EMAIL_CLAIM_CHANGED', notSent: true })

    expect(await mandar(n, po, llave)).toMatchObject({ estado: 'EN_DUDA' })
  })

  it('P2 una confirmación de otra sucursal no encuentra la orden', async () => {
    const n = await negocio()
    const otro = await negocio()
    const po = await enviada(n)

    await expect(mandar(otro, po)).rejects.toMatchObject({ statusCode: 404 })
    expect(sellado).not.toHaveBeenCalled()
  })

  it('regresión: el alta del panel manda su correo como siempre; la de la tablet (correoAlProveedor:false), ninguno', async () => {
    const n = await negocio()
    const dto = {
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0.16,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items: [{ rawMaterialId: n.insumoId, quantityOrdered: 10, unit: 'KILOGRAM', unitPrice: 20 }],
    } as CreatePurchaseOrderDto

    await createPurchaseOrder(n.venueId, dto, n.staffId)
    for (let i = 0; i < 60 && correoDelPanel.mock.calls.length < 1; i++) await new Promise(r => setTimeout(r, 50))
    expect(correoDelPanel).toHaveBeenCalledTimes(1)
    correoDelPanel.mockClear()

    await createPurchaseOrder(n.venueId, dto, n.staffId, 'internal', { correoAlProveedor: false })
    await new Promise(r => setTimeout(r, 500))
    expect(correoDelPanel).not.toHaveBeenCalled()
    expect(sellado).not.toHaveBeenCalled()
  })
})
