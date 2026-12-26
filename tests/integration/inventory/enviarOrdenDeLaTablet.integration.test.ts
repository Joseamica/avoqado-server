/**
 * El correo de la orden de compra es un paso APARTE (hz:99a60f18:D1, founder 9-dic: «A», como Square).
 *
 * «Enviar orden» en la tablet sólo cambia el estado; después, quien la manda confirma «Mandar por correo» y el correo sale en el
 * momento, con la plantilla de siempre. Cada envío es UNA fila (`PurchaseOrderEmail`) que existe antes de llamar a Resend y cuya id es la
 * llave: repetirlo (respuesta perdida, doble toque, otra tablet) no le llega dos veces al proveedor. La pantalla regresa la `revision` que
 * vio, y con ella el SERVIDOR distingue «otra vez el mismo» de «mándalo otra vez». La base es la desechable de la nube.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { getPurchaseOrder, updateStatus } from '@/services/mobile/purchase-order.mobile.service'
import { createPurchaseOrder, sendPurchaseOrderEmailAsync, updatePurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { mandarCorreoDeLaOrden } from '@/services/dashboard/correoDeLaOrden.service'
import { envioDeEstaConfirmacion } from '@/services/dashboard/envioDelCorreoDeLaOrden'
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

  /** `revision`: la que enseñaba la pantalla de quien confirma (0 = no había ningún correo). */
  const mandar = (
    n: Negocio,
    po: { id: string; updatedAt: Date },
    { revision = 0, correo = PROVEEDOR, staffId = n.staffId }: { revision?: number; correo?: string; staffId?: string } = {},
  ) =>
    mandarCorreoDeLaOrden({
      venueId: n.venueId,
      purchaseOrderId: po.id,
      staffId,
      vista: po.updatedAt.toISOString(),
      correo,
      revision,
      provenance: { source: 'MOBILE' },
    })
  const ficha = async (n: Negocio, po: { id: string }) => (await getPurchaseOrder(po.id, n.venueId)).correoAlProveedor
  const envios = (po: { id: string }) =>
    prisma.purchaseOrderEmail.findMany({ where: { purchaseOrderId: po.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  const llaveDe = (fila: { id: string }) => `orden-de-compra:${fila.id}`
  const llaves = () => sellado.mock.calls.map(([o]) => o.idempotencyKey as string)
  async function persona() {
    const otra = await prisma.staff.create({
      data: { email: `d1e-otra-${randomUUID()}@example.invalid`, firstName: 'Otra', lastName: 'D1' },
    })
    staffIds.push(otra.id)
    return otra
  }
  /** «Crear Orden» del panel: nace Confirmada. */
  const dto = (n: Negocio) => ({ ...borrador(n), status: 'CONFIRMED' }) as CreatePurchaseOrderDto
  /** «Guardar como Borrador» del panel: sin estado. */
  const borrador = (n: Negocio) =>
    ({
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0.16,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items: [{ rawMaterialId: n.insumoId, quantityOrdered: 10, unit: 'KILOGRAM', unitPrice: 20 }],
    }) as CreatePurchaseOrderDto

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
      correoAlProveedor: {
        correo: PROVEEDOR,
        puedeMandar: true,
        motivo: null,
        revision: 0,
        ultimo: null,
        pudoLlegar: null,
        enCamino: false,
      },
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

  it('P1 «Mandar por correo»: UN correo al proveedor con copia a quien la manda; la llave es la de SU fila y la ficha dice «enviado»', async () => {
    const n = await negocio()
    const po = await enviada(n)

    const r = await mandar(n, po)

    const [fila, ...otras] = await envios(po)
    expect(otras).toEqual([])
    expect(fila).toMatchObject({ status: 'SENT', to: PROVEEDOR, staffId: n.staffId, attempts: 1, orderVersion: po.updatedAt })
    const alFinal = {
      puedeMandar: true,
      revision: fila.revision,
      ultimo: { estado: 'ENVIADO', correo: PROVEEDOR, fecha: fila.changedAt.toISOString() },
      pudoLlegar: { estado: 'ENVIADO', correo: PROVEEDOR, fecha: fila.changedAt.toISOString() },
    }
    // La respuesta ya trae lo que enseña la ficha: la tablet no deduce nada ni depende de otra lectura.
    expect(r).toMatchObject({ estado: 'ENVIADO', correo: PROVEEDOR, correoAlProveedor: alFinal })
    expect(await ficha(n, po)).toMatchObject(alFinal)

    expect(sellado).toHaveBeenCalledTimes(1)
    const [opciones] = sellado.mock.calls[0]
    expect(opciones).toMatchObject({
      idempotencyKey: llaveDe(fila),
      sealedRequest: { to: PROVEEDOR, cc: n.staffEmail, replyTo: n.staffEmail, subject: expect.stringContaining(po.orderNumber) },
    })
    expect(opciones.sealedRequest.tags ?? []).toEqual([]) // founder 10-dic: sin avisos de Resend después
    expect(opciones.sealedRequest.html).toContain('Harina')
    // La bitácora es sólo el rastro de quién hizo qué.
    expect((await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED')).map(f => f.data)).toEqual([
      { source: 'MOBILE', emailId: fila.id, to: PROVEEDOR },
    ])
    expect((await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_SENT')).map(f => f.data)).toEqual([
      { source: 'MOBILE', emailId: fila.id, to: PROVEEDOR },
    ])
    expect(correoDelPanel).not.toHaveBeenCalled()
  })

  it('P1 la misma confirmación otra vez (respuesta perdida, doble toque): el mismo envío; mandarlo otra vez a propósito es otro', async () => {
    const n = await negocio()
    const po = await enviada(n)

    const dobleToque = await Promise.all([mandar(n, po), mandar(n, po)])
    const reintento = await mandar(n, po)
    expect([...dobleToque, reintento].map(r => r.estado)).toEqual(['ENVIADO', 'ENVIADO', 'ENVIADO'])

    const [fila, ...otras] = await envios(po)
    expect(otras).toEqual([])
    const peticiones = sellado.mock.calls.map(([o]) => o)
    // Dos toques a la vez pueden llegar los dos a Resend (misma llave: manda uno); el que ya terminó no vuelve a llamarlo.
    expect(peticiones.length).toBeGreaterThanOrEqual(1)
    expect(peticiones.length).toBeLessThanOrEqual(2)
    for (const o of peticiones) {
      expect(o.idempotencyKey).toBe(llaveDe(fila))
      expect(o.sealedRequest).toEqual(peticiones[0].sealedRequest)
    }

    // Ya vio «enviado» (su pantalla trae esa revisión) y lo manda otra vez: otro correo (founder, 11-dic, como Square).
    expect(await mandar(n, po, { revision: reintento.correoAlProveedor.revision })).toMatchObject({ estado: 'ENVIADO' })
    const dos = await envios(po)
    expect(dos).toHaveLength(2)
    expect(llaves().at(-1)).toBe(llaveDe(dos[1]))
  })

  it('P1 el reintento de un correo que ya salió contesta «enviado» aunque la orden cambió después', async () => {
    const n = await negocio()
    const po = await enviada(n)
    await mandar(n, po)
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { notes: 'recibieron una parte' } })

    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO', correo: PROVEEDOR })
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
    expect(await envios(po)).toEqual([])
  })

  it('P1 el correo del proveedor cambió desde que se confirmó: 409 y no sale a la dirección nueva', async () => {
    const n = await negocio()
    const po = await enviada(n)
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: 'ventas@otro-proveedor.mx' } })

    await expect(mandar(n, po)).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_CHANGED' })
    expect(sellado).not.toHaveBeenCalled()
    expect(await envios(po)).toEqual([])
  })

  it('P1 se cayó el proceso a medio mandar: la fila ya existe y la ficha dice «no sabemos si salió»', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockRejectedValueOnce(new Error('se cayó el proceso'))

    await expect(mandar(n, po)).rejects.toThrow('se cayó el proceso')

    const f = await ficha(n, po)
    expect(f).toMatchObject({
      ultimo: { estado: 'EN_DUDA', correo: PROVEEDOR },
      pudoLlegar: { estado: 'EN_DUDA' },
      enCamino: true,
      porSaberse: true,
    })
    // hz:bac16d16:D1: recién empezado «va en camino»; pasado un rato sin respuesta, ya es una duda.
    await prisma.purchaseOrderEmail.updateMany({ where: { purchaseOrderId: po.id }, data: { changedAt: new Date(Date.now() - 31_000) } })
    expect(await ficha(n, po)).toMatchObject({ ultimo: { estado: 'EN_DUDA' }, enCamino: false, porSaberse: false })
    // Volver a mandarlo termina ESE envío.
    expect(await mandar(n, po, { revision: f.revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(new Set(llaves()).size).toBe(1)
    expect(await envios(po)).toHaveLength(1)
  })

  it('P1 el alta del panel guarda la misma fila ANTES de mandar, con su llave, y la tablet la ve', async () => {
    const n = await negocio()
    let antes: Awaited<ReturnType<typeof envios>> = []
    correoDelPanel.mockImplementationOnce(async (datos: { orderNumber: string }) => {
      antes = await envios(await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: n.venueId, orderNumber: datos.orderNumber } }))
      return true
    })
    const po = await createPurchaseOrder(n.venueId, dto(n), n.staffId)
    const [log] = await bitacoraTrasEsperar(n, po.id, 'PURCHASE_ORDER_EMAIL_SENT', 1)

    expect(antes).toMatchObject([{ status: 'SENDING', to: PROVEEDOR, staffId: n.staffId }])
    expect(correoDelPanel.mock.calls[0][1]).toBe(llaveDe(antes[0]))
    expect(log.data).toEqual({ source: 'DASHBOARD', emailId: antes[0].id, to: PROVEEDOR })
    expect(await ficha(n, po)).toMatchObject({ ultimo: { estado: 'ENVIADO', correo: PROVEEDOR } })
  })

  it('hz:bac16d16:D1 (Codex r2) recién guardada y sin ningún correo anotado: conviene volver a leer; pasado un rato, ya no', async () => {
    const n = await negocio()
    const po = await orden(n, { status: 'CONFIRMED' })
    expect(await ficha(n, po)).toMatchObject({ ultimo: null, enCamino: false, porSaberse: true })
    await prisma.$executeRaw`UPDATE "PurchaseOrder" SET "updatedAt" = now() - interval '31 seconds' WHERE id = ${po.id}`
    expect(await ficha(n, po)).toMatchObject({ ultimo: null, porSaberse: false })
  })

  it('hz:bac16d16:D1 (Codex r3 #2 y #3) el correo del alta cruzado con uno a mano o con la cancelación: nunca dos ni con datos viejos', async () => {
    const n = await negocio()
    const po = await orden(n, { status: 'CONFIRMED' })
    await mandar(n, po)
    expect(await sendPurchaseOrderEmailAsync(n.venueId, po.id, n.staffId)).toBe(false)
    expect(correoDelPanel).not.toHaveBeenCalled()
    expect(await envios(po)).toHaveLength(1)

    // La cancelan con la orden bloqueada: el del alta espera y ya la lee cancelada.
    const otra = await orden(n, { status: 'CONFIRMED' })
    let alta: Promise<boolean> | undefined
    await prisma.$transaction(async tx => {
      await tx.purchaseOrder.update({ where: { id: otra.id }, data: { status: 'CANCELLED' } })
      alta = sendPurchaseOrderEmailAsync(n.venueId, otra.id, n.staffId)
      await new Promise(res => setTimeout(res, 300))
    })
    expect(await alta).toBe(false)
    expect(correoDelPanel).not.toHaveBeenCalled()
    expect(await envios(otra)).toHaveLength(0)
  })

  it('hz:bac16d16:D1 (Codex r4 #1) repetir una confirmación de antes de un cambio: no manda, y dice si la de ahora no ha salido', async () => {
    const n = await negocio()
    const po = await enviada(n)
    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO', ordenCambio: false })
    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO', ordenCambio: false })
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { total: D(220) } })
    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO', ordenCambio: true })
    expect(sellado).toHaveBeenCalledTimes(1)

    // r5 #1: ya salió la corregida, aunque la mandara otra persona: repetir la vieja no pide mandarla otra vez.
    const corregida = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })
    await mandar(n, corregida, { revision: (await ficha(n, po))!.revision, staffId: (await persona()).id })
    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO', ordenCambio: false })
    expect(sellado).toHaveBeenCalledTimes(2)
  })

  it('hz:bac16d16:D1 (Codex r1 #5) el alta del panel con una dirección que no se puede entregar: la ficha dice «no salió», no se calla', async () => {
    const n = await negocio('compras@example.com')
    const po = await createPurchaseOrder(n.venueId, dto(n), n.staffId)
    await bitacoraTrasEsperar(n, po.id, 'PURCHASE_ORDER_EMAIL_NOT_SENT', 1)

    expect(correoDelPanel).not.toHaveBeenCalled()
    expect(await ficha(n, po)).toMatchObject({
      ultimo: { estado: 'NO_SALIO', correo: 'compras@example.com' },
      pudoLlegar: null,
      enCamino: false,
    })
  })

  it('P1 (Codex r18 #4) si el alta del panel no puede guardar su envío, no lo manda: la ficha nunca calla un correo que salió', async () => {
    const n = await negocio()
    const po = await enviada(n)

    // La bitácora rechaza a una persona que no existe y, con ella, toda la escritura del envío.
    expect(await sendPurchaseOrderEmailAsync(n.venueId, po.id, 'no-existe')).toBe(false)

    expect(correoDelPanel).not.toHaveBeenCalled()
    expect(await envios(po)).toHaveLength(0)
  })

  it('P1 el correo del alta del panel quedó en duda: la misma persona lo termina desde la tablet, sin otro correo', async () => {
    const n = await negocio()
    correoDelPanel.mockResolvedValueOnce(false) // pudo ser un error de red después de que Resend lo aceptó
    const po = await createPurchaseOrder(n.venueId, dto(n), n.staffId)
    for (let i = 0; i < 60 && correoDelPanel.mock.calls.length < 1; i++) await new Promise(r => setTimeout(r, 50))
    const f = await ficha(n, po)
    expect(f).toMatchObject({ ultimo: { estado: 'EN_DUDA' } })

    expect(await mandar(n, po, { revision: f.revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(llaves()).toEqual([correoDelPanel.mock.calls[0][1]])
    expect(await envios(po)).toHaveLength(1)
  })

  it('founder 10-dic «B» (como Square): dos PERSONAS que lo mandan a la vez mandan dos correos y la ficha lo dice', async () => {
    const n = await negocio()
    const otra = await persona()
    const po = await enviada(n)

    await mandar(n, po)
    expect(await mandar(n, po, { staffId: otra.id })).toMatchObject({ estado: 'ENVIADO' })

    expect(new Set(llaves()).size).toBe(2)
    expect(await envios(po)).toMatchObject([
      { staffId: n.staffId, status: 'SENT' },
      { staffId: otra.id, status: 'SENT' },
    ])
    expect((await ficha(n, po)).pudoLlegar).toMatchObject({ estado: 'ENVIADO' })
  })

  it('P1 Resend no contestó: «en duda»; «Reintentar» repite el MISMO envío y dice la verdad', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500, errorCode: 'internal_server_error' })

    expect(await mandar(n, po)).toMatchObject({
      estado: 'EN_DUDA',
      correo: PROVEEDOR,
      correoAlProveedor: { ultimo: { estado: 'EN_DUDA' } },
    })
    expect(await ficha(n, po)).toMatchObject({ ultimo: { estado: 'EN_DUDA' } })

    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO' })
    const [fila, ...otras] = await envios(po)
    expect(otras).toEqual([])
    expect(fila).toMatchObject({ status: 'SENT', attempts: 2 })
    expect(llaves()).toEqual([llaveDe(fila), llaveDe(fila)])
  })

  it('P1 un envío nuevo que no salió se ve en la ficha, sin esconder que el anterior sí salió', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const primero = await mandar(n, po)
    sellado.mockResolvedValueOnce({ ok: false, transient: false, statusCode: 422, errorCode: 'UNDELIVERABLE_RECIPIENT' })

    const segundo = await mandar(n, po, { revision: primero.correoAlProveedor.revision })
    expect(segundo).toMatchObject({ estado: 'NO_SALIO' })

    const f = await ficha(n, po)
    expect(f.ultimo).toMatchObject({ estado: 'NO_SALIO', correo: PROVEEDOR })
    expect(f.pudoLlegar).toEqual(primero.correoAlProveedor.ultimo)
  })

  it('P1 muchos envíos que no salieron no esconden el que sí salió', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const primero = await mandar(n, po)
    let { revision } = primero.correoAlProveedor
    for (let i = 0; i < 16; i++) {
      sellado.mockResolvedValueOnce({ ok: false, transient: false, statusCode: 422 })
      revision = (await mandar(n, po, { revision })).correoAlProveedor.revision
    }

    const f = await ficha(n, po)
    expect(f.ultimo).toMatchObject({ estado: 'NO_SALIO' })
    expect(f.pudoLlegar).toEqual(primero.correoAlProveedor.ultimo)
  })

  it('P1 «Reintentar» tras un cambio que no toca el correo se repite igual', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { updatedAt: new Date(Date.now() + 1000) } })

    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO' })
    expect(new Set(llaves()).size).toBe(1)
  })

  it('P1 «Reintentar» tras un cambio en lo que lleva el correo: «no se confirmó», nunca «no salió», y no manda otro', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { notes: 'el panel le cambió la nota' } })

    await expect(mandar(n, po)).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_EMAIL_UNCONFIRMED' })
    expect(sellado).toHaveBeenCalledTimes(1)
    expect(await ficha(n, po)).toMatchObject({ ultimo: { estado: 'EN_DUDA' } })
  })

  it('P1 el reintento rechazado (demasiadas peticiones, o frenado antes de salir) sigue «en duda»: el primero pudo salir', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 429, errorCode: 'rate_limit_exceeded' })
    sellado.mockResolvedValueOnce({ ok: false, transient: true, errorCode: 'PURCHASE_ORDER_EMAIL_CLAIM_CHANGED', notSent: true })

    for (let i = 0; i < 3; i++) expect(await mandar(n, po)).toMatchObject({ estado: 'EN_DUDA' })
    expect(await ficha(n, po)).toMatchObject({ ultimo: { estado: 'EN_DUDA' } })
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
    expect(await ficha(n, po)).toMatchObject({ puedeMandar: false, motivo: expect.any(String), revision: 0 })
    expect(sellado).not.toHaveBeenCalled()
  })

  it('P1 la cancelan justo antes de que salga: no sale y dice por qué', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockImplementationOnce(async o => {
      await prisma.purchaseOrder.update({ where: { id: po.id }, data: { status: 'CANCELLED' } })
      return { ok: false, transient: true, errorCode: await o.validarPeticionVigente(), notSent: true }
    })

    expect(await mandar(n, po)).toMatchObject({ estado: 'NO_SALIO', correo: PROVEEDOR, mensaje: expect.stringContaining('cambiaron') })
    const [fila] = await envios(po)
    expect(fila).toMatchObject({ status: 'FAILED', failureReason: 'PURCHASE_ORDER_EMAIL_CLAIM_CHANGED' })
    const [log] = await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_NOT_SENT')
    expect(log.data).toEqual({ source: 'MOBILE', emailId: fila.id, to: PROVEEDOR, motivo: 'PURCHASE_ORDER_EMAIL_CLAIM_CHANGED' })
  })

  it('P1 un envío que terminó en «no salió» queda cerrado: su copia tardía contesta lo mismo y no manda nada', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 429, errorCode: 'rate_limit_exceeded', notSent: true })

    const primero = await mandar(n, po)
    expect(primero).toMatchObject({ estado: 'NO_SALIO', mensaje: expect.stringContaining('Vuelve a intentarlo') })
    expect(await mandar(n, po)).toEqual(primero)
    expect(sellado).toHaveBeenCalledTimes(1)

    // Ya lo vio y lo manda otra vez: es otro envío y sí sale. La copia tardía del primero contesta por el primero y no manda un tercero.
    expect(await mandar(n, po, { revision: primero.correoAlProveedor.revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(await mandar(n, po)).toMatchObject({ estado: 'NO_SALIO' })
    expect(sellado).toHaveBeenCalledTimes(2)
  })

  it('P1 (Codex r18 #1) salió y se perdió la respuesta; otro a propósito falló: «Reintentar» del primero contesta por el primero', async () => {
    const n = await negocio()
    const po = await enviada(n)
    await mandar(n, po) // su respuesta no llegó a la tablet
    const { revision } = await ficha(n, po) // en otra tablet ya se ve «Correo enviado»
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 429, errorCode: 'rate_limit_exceeded', notSent: true })
    expect(await mandar(n, po, { revision })).toMatchObject({ estado: 'NO_SALIO' })

    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO' })
    expect(sellado).toHaveBeenCalledTimes(2)
  })

  it('P1 (Codex r18 #3) confirmar tarde un envío viejo no esconde que el más reciente no salió', async () => {
    const n = await negocio()
    const po = await enviada(n)
    let contestar!: (r: unknown) => void
    sellado.mockImplementationOnce(() => new Promise(r => (contestar = r)))
    const viejo = mandar(n, po)
    while (sellado.mock.calls.length < 1) await new Promise(r => setTimeout(r, 10))
    const nuevo = 'pedidos@proveedor-d1.mx'
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: nuevo } })
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 429, errorCode: 'rate_limit_exceeded', notSent: true })
    const { revision } = await ficha(n, po)
    const reciente = await mandar(n, po, { revision, correo: nuevo })
    contestar({ ok: true, transient: false })
    await viejo

    const info = await ficha(n, po)
    expect(info).toMatchObject({
      ultimo: { estado: 'NO_SALIO', correo: nuevo },
      pudoLlegar: { estado: 'ENVIADO', correo: PROVEEDOR },
    })
    expect(info.revision).toBeGreaterThan(reciente.correoAlProveedor.revision)
  })

  it('P1 (Codex r19 #1) el envío de antes se confirma tarde y el nuevo falla sin respuesta: «Reintentar» contesta por el NUEVO', async () => {
    const n = await negocio()
    const po = await enviada(n)
    let contestar!: (r: unknown) => void
    sellado.mockImplementationOnce(() => new Promise(r => (contestar = r)))
    const viejo = mandar(n, po)
    while (sellado.mock.calls.length < 1) await new Promise(r => setTimeout(r, 10))
    // El mismo correo, otro contacto: la versión de la orden no cambia y el pedido sí es otro.
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { contactName: 'Otra persona' } })
    const { revision } = await ficha(n, po)
    sellado.mockImplementationOnce(async () => {
      contestar({ ok: true, transient: false })
      await viejo
      return { ok: false, transient: true, statusCode: 429, errorCode: 'rate_limit_exceeded', notSent: true }
    })
    expect(await mandar(n, po, { revision })).toMatchObject({ estado: 'NO_SALIO' }) // su respuesta no llegó a la tablet

    expect(await mandar(n, po, { revision })).toMatchObject({ estado: 'NO_SALIO' })
    expect(sellado).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['el mismo pedido: es ése, no sale otro', null, 1],
    ['con otro contacto: es otro pedido y sí sale', 'Otra persona', 2],
  ])('P1 (Codex r19 #1) se veía en duda y termina en «enviado» antes de tocar «Mandar»; %s', async (_caso, contactName, correos) => {
    const n = await negocio()
    const po = await enviada(n)
    let contestar!: (r: unknown) => void
    sellado.mockImplementationOnce(() => new Promise(r => (contestar = r)))
    const viejo = mandar(n, po)
    while (sellado.mock.calls.length < 1) await new Promise(r => setTimeout(r, 10))
    const { revision } = await ficha(n, po)
    if (contactName) await prisma.supplier.update({ where: { id: n.supplierId }, data: { contactName } })
    contestar({ ok: true, transient: false })
    await viejo

    expect(await mandar(n, po, { revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(new Set(llaves()).size).toBe(correos)
    expect(await envios(po)).toHaveLength(correos)
    // Queda anotado a qué envío le contestó: si se pierde la respuesta, el reintento (también el del MCP) lo reconoce (Codex r20 #1).
    const confirmacion = { purchaseOrderId: po.id, staffId: n.staffId, vista: po.updatedAt.toISOString(), correo: PROVEEDOR, revision }
    expect(await envioDeEstaConfirmacion(prisma, confirmacion)).toMatchObject({ status: 'SENT' })
  })

  it('P1 (Codex r19 #1) se retoma el que estaba en duda y se pierde la respuesta: «Reintentar» lo reconoce aunque el contacto cambie', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, errorCode: 'TIMEOUT' })
    expect(await mandar(n, po)).toMatchObject({ estado: 'EN_DUDA' })
    const { revision } = await ficha(n, po)
    expect(await mandar(n, po, { revision })).toMatchObject({ estado: 'ENVIADO' }) // su respuesta no llegó a la tablet
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { contactName: 'Otra persona' } })

    expect(await mandar(n, po, { revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(await envios(po)).toHaveLength(1)
    expect(new Set(llaves()).size).toBe(1)
  })

  it('(Codex r21, aceptado) dos aparatos, una recepción en medio y dos respuestas perdidas: dice que la orden cambió, sin otro correo, y la ficha dice «enviado»', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, errorCode: 'TIMEOUT' })
    expect(await mandar(n, po)).toMatchObject({ estado: 'EN_DUDA' })
    // Se recibe una parte: cambia la versión de la orden, no lo que dice el correo.
    const recibida = await prisma.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PARTIAL' } })
    const { revision } = await ficha(n, po) // el otro aparato la abre y la ve en duda
    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO' }) // se pierde la respuesta
    expect(await mandar(n, recibida, { revision })).toMatchObject({ estado: 'ENVIADO' })

    await expect(mandar(n, po)).rejects.toMatchObject({ code: 'PURCHASE_ORDER_CHANGED' })
    expect(new Set(llaves()).size).toBe(1)
    expect(await ficha(n, po)).toMatchObject({ ultimo: { estado: 'ENVIADO' } })
  })

  it('P1 el motivo guardado se repite igual: correo no válido sigue diciendo que se corrija', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: false, invalidRecipient: true, notSent: true })

    const primero = await mandar(n, po)
    expect(primero).toMatchObject({ estado: 'NO_SALIO', mensaje: expect.stringContaining('no es válido') })
    expect(await mandar(n, po)).toEqual(primero)
  })

  it('P1 (mercado, 15-dic) volver a mandar con uno en duda (cerró la app, es su otra tablet) TERMINA ése; confirmado, otro sí es otro', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)

    // Abre la ficha otra vez: ya VE la duda y toca «Mandar».
    const { revision } = await ficha(n, po)
    expect(await mandar(n, po, { revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(await envios(po)).toHaveLength(1)
    // Se perdió también ESTA respuesta: repetirla sabe que ya salió.
    const repetida = await mandar(n, po, { revision })
    expect(repetida).toMatchObject({ estado: 'ENVIADO' })
    expect(sellado).toHaveBeenCalledTimes(2)
    expect(new Set(llaves()).size).toBe(1)

    expect(await mandar(n, po, { revision: repetida.correoAlProveedor.revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(new Set(llaves()).size).toBe(2)
  })

  it('P1 (Codex r17 #1) recibir una parte no vuelve distinto el pedido: el envío en duda se termina, no sale otro', async () => {
    const n = await negocio()
    const po = await orden(n, {
      status: 'SENT',
      items: {
        create: [1, 2, 3].map(i => ({
          rawMaterialId: n.insumoId,
          quantityOrdered: D(i),
          unit: 'KILOGRAM' as const,
          unitPrice: D(20),
          total: D(20 * i),
        })),
      },
    })
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)
    // Al guardar lo recibido, Postgres mueve ese renglón al final de la tabla.
    const [primero] = await prisma.purchaseOrderItem.findMany({ where: { purchaseOrderId: po.id }, orderBy: { id: 'asc' } })
    await prisma.purchaseOrderItem.update({ where: { id: primero.id }, data: { quantityReceived: D(1) } })
    const parcial = await prisma.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PARTIAL' } })

    const { revision } = await ficha(n, po)
    expect(await mandar(n, parcial, { revision })).toMatchObject({ estado: 'ENVIADO' })
    // Se perdió esa respuesta: su reintento, con la versión nueva de la orden, reconoce el mismo envío.
    expect(await mandar(n, parcial, { revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(sellado).toHaveBeenCalledTimes(2)
    expect(new Set(llaves()).size).toBe(1)
    expect(sellado.mock.calls[1][0].sealedRequest).toEqual(sellado.mock.calls[0][0].sealedRequest)
  })

  it('P1 (Codex r17 #2) tras muchos intentos en duda, uno confirma y el siguiente, a propósito, SÍ manda otro correo', async () => {
    const n = await negocio()
    const po = await enviada(n)
    let revision = 0
    sellado.mockResolvedValue({ ok: false, transient: true, statusCode: 500 })
    for (let i = 0; i < 32; i++) revision = (await mandar(n, po, { revision })).correoAlProveedor.revision
    sellado.mockResolvedValue({ ok: true, transient: false })

    const confirmado = await mandar(n, po, { revision })
    expect(confirmado).toMatchObject({ estado: 'ENVIADO' })
    expect(new Set(llaves()).size).toBe(1)
    expect(await mandar(n, po, { revision: confirmado.correoAlProveedor.revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(new Set(llaves()).size).toBe(2)
    expect(await bitacora(n, po.id, 'PURCHASE_ORDER_EMAIL_REQUESTED')).toHaveLength(2) // los reintentos no llenan la bitácora
  })

  it('P1 un envío en duda cuya dirección resulta no válida termina en «no salió»: dice qué corregir, no «no sabemos» para siempre', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)
    // Misma petición y misma llave: si el primero hubiera salido, Resend contestaría «enviado», no «dirección no válida».
    sellado.mockResolvedValueOnce({ ok: false, transient: false, statusCode: 422, invalidRecipient: true })

    expect(await mandar(n, po)).toMatchObject({ estado: 'NO_SALIO', mensaje: expect.stringContaining('no es válido') })
    expect(await ficha(n, po)).toMatchObject({ ultimo: { estado: 'NO_SALIO' }, pudoLlegar: null })
  })

  it('P1 dos intentos del mismo envío a la vez: manda lo que quedó en la fila, no lo que vio cada uno', async () => {
    const n = await negocio()
    const po = await enviada(n)
    let contestar!: (r: unknown) => void
    sellado.mockImplementationOnce(() => new Promise(r => (contestar = r)))
    const primero = mandar(n, po)
    while (sellado.mock.calls.length < 1) await new Promise(r => setTimeout(r, 10))

    // El segundo queda en duda; el «no» tardío del primero no borra esa duda.
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    expect(await mandar(n, po)).toMatchObject({ estado: 'EN_DUDA' })
    contestar({ ok: false, transient: false, statusCode: 429 })
    expect(await primero).toMatchObject({ estado: 'EN_DUDA' })

    // Y si uno confirma mientras el otro va en camino, el rechazo tardío del otro contesta «enviado».
    sellado.mockImplementationOnce(() => new Promise(r => (contestar = r)))
    const tardio = mandar(n, po)
    while (sellado.mock.calls.length < 3) await new Promise(r => setTimeout(r, 10))
    expect(await mandar(n, po)).toMatchObject({ estado: 'ENVIADO' })
    contestar({ ok: false, transient: true, statusCode: 429 })
    expect(await tardio).toMatchObject({ estado: 'ENVIADO' })
    expect(new Set(llaves()).size).toBe(1)
  })

  it('P1 con un envío en duda, un pedido que cambió o de otra persona es un envío distinto', async () => {
    const n = await negocio()
    const otra = await persona()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)

    expect(await mandar(n, po, { staffId: otra.id, revision: (await ficha(n, po)).revision })).toMatchObject({ estado: 'ENVIADO' })
    await prisma.purchaseOrderItem.updateMany({ where: { purchaseOrderId: po.id }, data: { quantityOrdered: D(12) } })
    const cambiada = await prisma.purchaseOrder.update({ where: { id: po.id }, data: { total: D(240), subtotal: D(240) } })
    expect(await mandar(n, cambiada, { revision: (await ficha(n, po)).revision })).toMatchObject({ estado: 'ENVIADO' })

    expect(llaves()).toEqual((await envios(po)).map(llaveDe))
    expect(llaves()).toHaveLength(3)
  })

  it('P1 la respuesta tardía de un envío VIEJO no hace que el reintento del nuevo mande otro', async () => {
    const n = await negocio()
    const po = await enviada(n)
    let contestar!: (r: unknown) => void
    sellado.mockImplementationOnce(() => new Promise(r => (contestar = r)))
    const viejo = mandar(n, po)
    while (sellado.mock.calls.length < 1) await new Promise(r => setTimeout(r, 10))
    // La orden cambia, la misma persona manda la nueva y su respuesta se pierde; después contesta Resend por la vieja.
    const cambiada = await prisma.purchaseOrder.update({
      where: { id: po.id },
      data: { notes: 'otra nota', updatedAt: new Date(Date.now() + 1000) },
    })
    const { revision } = await ficha(n, po)
    expect(await mandar(n, cambiada, { revision })).toMatchObject({ estado: 'ENVIADO' })
    contestar({ ok: true, transient: false })
    await viejo

    expect(await mandar(n, cambiada, { revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(sellado).toHaveBeenCalledTimes(2)
    expect(await envios(po)).toHaveLength(2)
  })

  it('P1 si Resend confirma tarde la versión VIEJA, mandar la nueva no contesta «enviado» por la vieja: sale la nueva', async () => {
    const n = await negocio()
    const po = await enviada(n)
    let contestar!: (r: unknown) => void
    sellado.mockImplementationOnce(() => new Promise(r => (contestar = r)))
    const viejo = mandar(n, po)
    while (sellado.mock.calls.length < 1) await new Promise(r => setTimeout(r, 10))
    const cambiada = await prisma.purchaseOrder.update({
      where: { id: po.id },
      data: { notes: 'doce cajas, no diez', updatedAt: new Date(Date.now() + 1000) },
    })
    const { revision } = await ficha(n, po)
    contestar({ ok: true, transient: false })
    await viejo

    expect(await mandar(n, cambiada, { revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(sellado.mock.calls[1]?.[0].sealedRequest.html).toContain('doce cajas')
  })

  it('P1 un envío en duda de hace más de 23 h ya no se puede repetir: «Reintentar» lo dice y mandarlo otra vez es otro envío', async () => {
    const n = await negocio()
    const po = await enviada(n)
    sellado.mockResolvedValueOnce({ ok: false, transient: true, statusCode: 500 })
    await mandar(n, po)
    await prisma.purchaseOrderEmail.updateMany({
      where: { purchaseOrderId: po.id },
      data: { createdAt: new Date(Date.now() - 24 * 60 * 60_000) },
    })

    await expect(mandar(n, po)).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_EMAIL_UNCONFIRMED' })
    expect(await mandar(n, po, { revision: (await ficha(n, po)).revision })).toMatchObject({ estado: 'ENVIADO' })
    expect(new Set(llaves()).size).toBe(2)
  })

  it('P1 el MCP puede terminar con su vista previa vencida SÓLO una confirmación que ya empezó', async () => {
    const n = await negocio()
    const po = await enviada(n)
    const confirmacion = { purchaseOrderId: po.id, staffId: n.staffId, vista: po.updatedAt.toISOString(), correo: PROVEEDOR, revision: 0 }
    expect(await envioDeEstaConfirmacion(prisma, confirmacion)).toBeNull()

    const r = await mandar(n, po)

    expect(await envioDeEstaConfirmacion(prisma, confirmacion)).toMatchObject({ status: 'SENT' })
    expect(await envioDeEstaConfirmacion(prisma, { ...confirmacion, revision: r.correoAlProveedor.revision })).toBeNull()
  })

  it('P2 una confirmación de otra sucursal no encuentra la orden', async () => {
    const n = await negocio()
    const otro = await negocio()
    const po = await enviada(n)

    await expect(mandar(otro, po)).rejects.toMatchObject({ statusCode: 404 })
    expect(sellado).not.toHaveBeenCalled()
  })

  // hz:77bc0e80:D45 — en el panel, el correo sale cuando la orden se ENVÍA, no cuando se guarda un borrador.
  describe('panel: el correo sale al enviar la orden (hz:77bc0e80:D45)', () => {
    /** El correo sale después del commit y sin esperarlo: se da un rato por si saliera de más. */
    const correos = async (esperados: number) => {
      for (let i = 0; i < 60 && correoDelPanel.mock.calls.length < esperados; i++) await new Promise(r => setTimeout(r, 50))
      await new Promise(r => setTimeout(r, 400))
      return correoDelPanel.mock.calls.length
    }
    const cambiar = (n: Negocio, po: { id: string }, data: Record<string, unknown>) =>
      updatePurchaseOrder(n.venueId, po.id, data as never, n.staffId)

    it('«Crear Orden» directo manda el correo, como siempre', async () => {
      const n = await negocio()
      await createPurchaseOrder(n.venueId, dto(n), n.staffId, 'dashboard')
      expect(await correos(1)).toBe(1)
    })

    it('🔴 un borrador no manda nada, ni al editarlo; al volverse orden sale UN correo con lo que lleva en ese momento', async () => {
      const n = await negocio()
      const po = await createPurchaseOrder(n.venueId, borrador(n), n.staffId, 'dashboard')
      await cambiar(n, po, { items: [{ rawMaterialId: n.insumoId, quantityOrdered: 30, unit: 'KILOGRAM', unitPrice: 20 }] })
      expect(await correos(0)).toBe(0)
      expect(await envios(po)).toEqual([])

      const { updatedAt } = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })
      const creada = await cambiar(n, po, { status: 'CONFIRMED', version: updatedAt.toISOString() })

      expect(creada.status).toBe('CONFIRMED')
      expect(await correos(1)).toBe(1)
      expect(correoDelPanel.mock.calls[0][0]).toMatchObject({ supplierEmail: PROVEEDOR, items: [{ quantity: 30 }] })
      expect(await envios(po)).toMatchObject([{ status: 'SENT', staffId: n.staffId }])
    })

    it('dos toques a la vez, o repetir tras perder la respuesta: sigue siendo un correo', async () => {
      const n = await negocio()
      const po = await createPurchaseOrder(n.venueId, borrador(n), n.staffId, 'dashboard')
      await Promise.all([cambiar(n, po, { status: 'CONFIRMED' }), cambiar(n, po, { status: 'CONFIRMED' })])
      await cambiar(n, po, { status: 'CONFIRMED' })
      expect(await correos(1)).toBe(1)
    })

    it('si alguien cambió el borrador mientras lo veías, no se vuelve orden ni sale el correo', async () => {
      const n = await negocio()
      const po = await createPurchaseOrder(n.venueId, borrador(n), n.staffId, 'dashboard')
      await cambiar(n, po, { notes: 'Entregar temprano' })
      await expect(cambiar(n, po, { status: 'CONFIRMED', version: po.updatedAt.toISOString() })).rejects.toMatchObject({
        statusCode: 409,
        code: 'PURCHASE_ORDER_CHANGED',
      })
      expect(await correos(0)).toBe(0)
    })

    it('«Crear Orden» desde un borrador respeta lo mismo que al crearla: proveedor activo y su Orden Mínima', async () => {
      const n = await negocio()
      const po = await createPurchaseOrder(n.venueId, borrador(n), n.staffId, 'dashboard')

      await prisma.supplier.update({ where: { id: n.supplierId }, data: { active: false } })
      await expect(cambiar(n, po, { status: 'CONFIRMED' })).rejects.toThrow('está dado de baja')
      await prisma.supplier.update({ where: { id: n.supplierId }, data: { active: true, minimumOrder: D(5000) } })
      await expect(cambiar(n, po, { status: 'CONFIRMED' })).rejects.toThrow('Orden Mínima')

      expect(await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).toMatchObject({ status: 'DRAFT' })
      // Cancelarlo no pide nada de eso, ni le avisa al proveedor.
      await cambiar(n, po, { status: 'CANCELLED' })
      expect(await correos(0)).toBe(0)
    })

    it('🔴 «Enviar a Proveedor» (Aprobada → Enviada) manda el correo; «Marcar como Confirmada» no manda otro', async () => {
      const n = await negocio()
      const po = await orden(n, { status: 'APPROVED' })
      await cambiar(n, po, { status: 'SENT' })
      expect(await correos(1)).toBe(1)
      await cambiar(n, po, { status: 'CONFIRMED' })
      expect(await correos(1)).toBe(1)
    })

    it('la tablet ya la había enviado: confirmarla en el panel no le manda nada al proveedor', async () => {
      const n = await negocio()
      const po = await createPurchaseOrder(n.venueId, borrador(n), n.staffId, 'internal', { fuente: 'MOBILE' })
      await updateStatus(po.id, n.venueId, 'SENT', n.staffId)
      await cambiar(n, po, { status: 'CONFIRMED' })
      expect(await correos(0)).toBe(0)
      expect(sellado).not.toHaveBeenCalled()
    })
  })
})
