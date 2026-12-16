/**
 * CEDIS fase 2 (hz:5e629f81:D4): el almacén surte el MISMO insumo en caja, cono y kilo, a varias áreas de la tienda, y el inventario se
 * sigue moviendo en la unidad base. El caso: huevo en kilos; 50.5 kilo, 2 conos y 3 cajas en el mismo traslado.
 */
import {
  FeatureCategory,
  InterVenueTransferMode,
  InterVenueTransferVarianceReason,
  RawMaterialMovementType,
  Unit,
  UnitType,
} from '@prisma/client'
import { randomUUID } from 'node:crypto'
import PDFDocument from 'pdfkit'
import prisma from '@/utils/prismaClient'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'
import { setPresentations } from '@/services/dashboard/rawMaterialPresentation.service'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  getInterVenueTransfer,
  getSuppliedByArea,
  getTransferRemission,
  listTransferDestinationAreas,
  receiveInterVenueTransfer,
  resolveInterVenueTransferVariance,
} from '@/services/dashboard/interVenueTransfer.service'

// Con los lotes con importe apagados (hoy) y prendidos (hz:77bc0e80:D41): surtir en cajas no cambia lo que se cobra ni lo que se mueve.
describe.each([false, true])('surtir en presentación (CEDIS fase 2) · lotes con importe: %s', lotesPrendidos => {
  const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  let organizationId: string
  let almacen: string
  let tienda: string

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Surtir ${sufijo}`, email: `surtir-${sufijo}@example.test`, phone: '+525500000000' },
    })
    organizationId = org.id
    const [a, t] = await Promise.all([
      prisma.venue.create({ data: { organizationId, name: `Almacén ${sufijo}`, slug: `almacen-${sufijo}`, status: 'ACTIVE' } }),
      prisma.venue.create({ data: { organizationId, name: `Tienda ${sufijo}`, slug: `tienda-${sufijo}`, status: 'ACTIVE' } }),
    ])
    almacen = a.id
    tienda = t.id
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: `Inventario ${sufijo}`, category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    await prisma.venueFeature.createMany({
      data: [almacen, tienda].map(venueId => ({ venueId, featureId: feature.id, monthlyPrice: 0 })),
    })
  })

  beforeEach(() => ponerModoDeLotes(lotesPrendidos ? new Date() : null))
  afterEach(() => ponerModoDeLotes(null))

  afterAll(async () => {
    if (!organizationId) return
    await prisma.interVenueTransfer.deleteMany({ where: { organizationId } })
    await prisma.venue.deleteMany({ where: { organizationId } })
    await prisma.organization.delete({ where: { id: organizationId } })
    await prisma.$disconnect()
  })

  /** Un insumo en kilos en las dos sucursales, con sus presentaciones en el almacén y un lote con toda la existencia. */
  async function insumo(
    nombre: string,
    existencia: number,
    presentaciones: Array<{ name: string; factorToBase: number; transferPrice?: number }>,
  ) {
    const crear = (venueId: string, currentStock: number) =>
      prisma.rawMaterial.create({
        data: {
          venueId,
          name: nombre,
          sku: `${nombre.toUpperCase()}-${randomUUID().slice(0, 8)}`,
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          currentStock,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 30,
          avgCostPerUnit: 30,
        },
      })
    const [origen, destino] = await Promise.all([crear(almacen, existencia), crear(tienda, 0)])
    await prisma.stockBatch.create({
      data: {
        rawMaterialId: origen.id,
        venueId: almacen,
        batchNumber: `LOTE-${randomUUID().slice(0, 8)}`,
        initialQuantity: existencia,
        remainingQuantity: existencia,
        unit: Unit.KILOGRAM,
        costPerUnit: 30,
        ...(lotesPrendidos && { remainingValue: existencia * 30 }),
        receivedDate: new Date('2026-12-01T00:00:00Z'),
      },
    })
    await prisma.rawMaterialPresentation.createMany({
      data: presentaciones.map(p => ({ ...p, rawMaterialId: origen.id, venueId: almacen })),
    })
    return { sourceRawMaterialId: origen.id, destinationRawMaterialId: destino.id }
  }

  const HUEVO = [
    { name: 'kilo', factorToBase: 1, transferPrice: 35 },
    { name: 'cono', factorToBase: 1.83, transferPrice: 60 },
    { name: 'caja', factorToBase: 21.96, transferPrice: 600 },
  ]

  type Renglon = Parameters<typeof createInterVenueTransfer>[1]['items'][number]
  /** Como el panel: cada renglón en presentación lleva la equivalencia y el precio que la persona está viendo. */
  const surtir = async (items: Renglon[]) => {
    const vistas = await prisma.rawMaterialPresentation.findMany({
      where: { rawMaterialId: { in: items.map(i => i.sourceRawMaterialId) } },
    })
    const conLoQueVio = items.map(item => {
      if (item.presentationName === undefined) return item
      const vista = vistas.find(v => v.rawMaterialId === item.sourceRawMaterialId && v.name === item.presentationName)
      return { presentationFactor: vista?.factorToBase ?? 1, presentationPrice: vista?.transferPrice ?? null, ...item }
    })
    return createInterVenueTransfer(
      almacen,
      { mode: InterVenueTransferMode.PUSH, sourceVenueId: almacen, destinationVenueId: tienda, items: conLoQueVio },
      'staff-almacen',
    )
  }
  const despachar = (id: string, items: Parameters<typeof dispatchInterVenueTransfer>[2]['items'], idempotencyKey: string = randomUUID()) =>
    dispatchInterVenueTransfer(almacen, id, { idempotencyKey, items }, 'staff-almacen')
  const recibir = (id: string, items: Parameters<typeof receiveInterVenueTransfer>[2]['items']) =>
    receiveInterVenueTransfer(tienda, id, { idempotencyKey: randomUUID(), items }, 'staff-tienda')
  const existencia = async (id: string) => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).currentStock.toString()

  async function huevoEnTresPresentaciones(existenciaInicial = 200) {
    const par = await insumo('Huevo', existenciaInicial, HUEVO)
    const traslado = await surtir([
      { ...par, presentationName: 'kilo', presentationQuantity: 50.5, destinationArea: 'Cafetería' },
      { ...par, presentationName: 'cono', presentationQuantity: 2, destinationArea: 'Cocina' },
      { ...par, presentationName: 'caja', presentationQuantity: 3, destinationArea: 'Pastelería' },
    ])
    const de = (nombre: string) => traslado.items.find(i => i.presentationName === nombre)!
    return { par, traslado, kilo: de('kilo'), cono: de('cono'), caja: de('caja') }
  }

  it('el caso real: tres presentaciones del mismo insumo, con su área, su precio congelado y el total de la remisión', async () => {
    const { par, traslado, kilo, cono, caja } = await huevoEnTresPresentaciones()

    expect(traslado.items.map(i => [i.presentationName, i.quantityRequested.toString(), i.destinationArea, i.amount])).toEqual([
      ['kilo', '50.5', 'Cafetería', '1767.50'],
      ['cono', '3.66', 'Cocina', '120.00'],
      ['caja', '65.88', 'Pastelería', '1800.00'],
    ])
    expect(traslado.totalAmount).toBe('3687.50')

    const enCamino = await despachar(traslado.id, [
      { itemId: kilo.id, presentationQuantity: 50.5 },
      { itemId: cono.id, presentationQuantity: 2 },
      { itemId: caja.id, presentationQuantity: 3 },
    ])
    expect(enCamino!.totalAmount).toBe('3687.50')
    // 50.5 + 3.66 + 65.88 = 120.04 kg salen del almacén, en la unidad base.
    expect(await existencia(par.sourceRawMaterialId)).toBe('79.96')

    const recibido = await recibir(traslado.id, [
      { itemId: kilo.id, presentationQuantity: 50.5 },
      { itemId: cono.id, presentationQuantity: 2 },
      { itemId: caja.id, presentationQuantity: 3 },
    ])
    expect(recibido!.status).toBe('COMPLETED')
    expect(await existencia(par.destinationRawMaterialId)).toBe('120.04')
    // El precio de surtido no toca el costo: el insumo llega con el costo que traía en su lote.
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: par.destinationRawMaterialId } })).costPerUnit.toString()).toBe('30')
    const salio = await prisma.rawMaterialMovement.aggregate({
      where: { reference: traslado.id, type: RawMaterialMovementType.TRANSFER_OUT },
      _sum: { quantity: true },
    })
    expect(salio._sum.quantity!.toString()).toBe('-120.04')
  })

  it('lo congelado no se mueve: cambiar la presentación después de crear no cambia ni los kilos ni el precio', async () => {
    const { par, traslado, kilo, cono, caja } = await huevoEnTresPresentaciones()
    await prisma.rawMaterialPresentation.deleteMany({ where: { rawMaterialId: par.sourceRawMaterialId, name: 'cono' } })
    await prisma.rawMaterialPresentation.updateMany({
      where: { rawMaterialId: par.sourceRawMaterialId, name: 'caja' },
      data: { factorToBase: 10, transferPrice: 1 },
    })
    const enCamino = await despachar(traslado.id, [
      { itemId: kilo.id, presentationQuantity: 50.5 },
      { itemId: cono.id, presentationQuantity: 2 },
      { itemId: caja.id, presentationQuantity: 3 },
    ])
    expect(enCamino!.items.find(i => i.id === caja.id)!.quantityDispatched.toString()).toBe('65.88')
    expect(enCamino!.totalAmount).toBe('3687.50')
  })

  it('salen 2 de 3 cajas: pide el motivo, y la remisión cobra lo que salió', async () => {
    const par = await insumo('Harina', 100, [{ name: 'caja', factorToBase: 21.96, transferPrice: 600 }])
    const traslado = await surtir([{ ...par, presentationName: 'caja', presentationQuantity: 3 }])
    const itemId = traslado.items[0].id
    await expect(despachar(traslado.id, [{ itemId, presentationQuantity: 2 }])).rejects.toMatchObject({
      statusCode: 400,
      message: 'Indica el motivo de la cantidad no despachada',
    })
    const enCamino = await despachar(traslado.id, [{ itemId, presentationQuantity: 2, shortfallReason: 'No alcanzó' }])
    expect(enCamino!.items[0].presentationQuantityDispatched!.toString()).toBe('2')
    expect(enCamino!.items[0].quantityDispatched.toString()).toBe('43.92')
    expect(enCamino!.totalAmount).toBe('1200.00')
  })

  it('la tablet o el MCP despachan y reciben en la unidad base: el renglón sabe cuántas cajas fueron', async () => {
    const par = await insumo('Azúcar', 100, [{ name: 'caja', factorToBase: 21.96, transferPrice: 600 }])
    const traslado = await surtir([{ ...par, presentationName: 'caja', presentationQuantity: 3 }])
    const itemId = traslado.items[0].id
    const enCamino = await despachar(traslado.id, [{ itemId, quantity: 43.92, shortfallReason: 'No alcanzó' }])
    expect(enCamino!.items[0].presentationQuantityDispatched!.toString()).toBe('2')
    expect(enCamino!.totalAmount).toBe('1200.00')
    await recibir(traslado.id, [{ itemId, quantity: 43.92 }])
    expect(await existencia(par.destinationRawMaterialId)).toBe('43.92')
  })

  it('recibir caja por caja cierra el renglón completo, sin un gramo colgado por el redondeo', async () => {
    // 0.333333 kg por cono: 3 conos se piden como 1 kg; recibidos de uno en uno serían 0.333 + 0.333 + 0.333 = 0.999.
    const par = await insumo('Nuez', 10, [{ name: 'cono', factorToBase: 0.333333 }])
    const traslado = await surtir([{ ...par, presentationName: 'cono', presentationQuantity: 3 }])
    const itemId = traslado.items[0].id
    expect(traslado.items[0].quantityRequested.toString()).toBe('1')
    expect(traslado.totalAmount).toBeNull()
    await despachar(traslado.id, [{ itemId, presentationQuantity: 3 }])
    await recibir(traslado.id, [{ itemId, presentationQuantity: 1 }])
    await recibir(traslado.id, [{ itemId, presentationQuantity: 1 }])
    const final = await recibir(traslado.id, [{ itemId, presentationQuantity: 1 }])
    expect(final!.status).toBe('COMPLETED')
    expect(await existencia(par.destinationRawMaterialId)).toBe('1')
  })

  it('con una diferencia ya cerrada, «lo que falta» no la cuenta', async () => {
    const par = await insumo('Café', 10, [{ name: 'bolsa', factorToBase: 0.333333 }])
    const traslado = await surtir([{ ...par, presentationName: 'bolsa', presentationQuantity: 3 }])
    const itemId = traslado.items[0].id
    await despachar(traslado.id, [{ itemId, presentationQuantity: 3 }])
    await resolveInterVenueTransferVariance(
      tienda,
      traslado.id,
      { idempotencyKey: randomUUID(), items: [{ itemId, quantity: 0.333, reason: InterVenueTransferVarianceReason.DAMAGED }] },
      'staff-tienda',
    )
    // 0.667 kg por recibir son 2 bolsas, y así lo dice el servidor.
    const [renglon] = (await getInterVenueTransfer(tienda, traslado.id)).items
    expect([renglon.quantityPending.toString(), renglon.presentationQuantityPending!.toString()]).toEqual(['0.667', '2'])
    const final = await recibir(traslado.id, [{ itemId, presentationQuantity: 2 }])
    expect(final!.status).toBe('COMPLETED_WITH_VARIANCE')
    expect(await existencia(par.destinationRawMaterialId)).toBe('0.667')
  })

  it('si no alcanza para el último renglón del mismo insumo, no sale nada', async () => {
    const { par, traslado, kilo, cono, caja } = await huevoEnTresPresentaciones(100)
    await expect(
      despachar(traslado.id, [
        { itemId: kilo.id, presentationQuantity: 50.5 },
        { itemId: cono.id, presentationQuantity: 2 },
        { itemId: caja.id, presentationQuantity: 3 },
      ]),
    ).rejects.toMatchObject({ statusCode: 409 })
    expect(await existencia(par.sourceRawMaterialId)).toBe('100')
    expect(await prisma.rawMaterialMovement.count({ where: { reference: traslado.id } })).toBe(0)
  })

  it('el mismo despacho repetido con la misma llave no vuelve a sacar nada', async () => {
    const par = await insumo('Sal', 50, [{ name: 'bulto', factorToBase: 10 }])
    const traslado = await surtir([{ ...par, presentationName: 'bulto', presentationQuantity: 2 }])
    const items = [{ itemId: traslado.items[0].id, presentationQuantity: 2 }]
    const llave = randomUUID()
    await Promise.all([despachar(traslado.id, items, llave), despachar(traslado.id, items, llave)])
    expect(await existencia(par.sourceRawMaterialId)).toBe('30')
  })

  it('rechaza el renglón idéntico, aunque el área venga escrita distinto, y deja repetir el insumo a otra área', async () => {
    const par = await insumo('Leche', 50, [{ name: 'caja', factorToBase: 10 }])
    const caja = { ...par, presentationName: 'caja', presentationQuantity: 1 }
    await expect(
      surtir([
        { ...caja, destinationArea: 'Cafetería' },
        { ...caja, destinationArea: ' cafetería ' },
      ]),
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      surtir([
        { ...par, quantity: 1 },
        { ...par, quantity: 2 },
      ]),
    ).rejects.toMatchObject({ statusCode: 400 })
    const traslado = await surtir([
      { ...caja, destinationArea: 'Cafetería' },
      { ...caja, destinationArea: 'Barra' },
      { ...par, quantity: 1, destinationArea: 'Barra' },
    ])
    expect(traslado.items).toHaveLength(3)
  })

  it('una presentación que ya no existe en el almacén se dice en llano, con el nombre del insumo', async () => {
    const par = await insumo('Queso', 50, [{ name: 'pieza', factorToBase: 2 }])
    await expect(surtir([{ ...par, presentationName: 'caja', presentationQuantity: 1 }])).rejects.toMatchObject({
      statusCode: 409,
      code: 'PRESENTATION_CHANGED',
      message: '«Queso» ya no tiene la presentación «caja». Elige otra vez en qué se surte.',
    })
  })

  it('un renglón en la unidad base se porta igual que siempre y no acepta cantidades en presentación', async () => {
    const par = await insumo('Aceite', 50, [])
    const traslado = await surtir([{ ...par, quantity: 5 }])
    const renglon = traslado.items[0]
    expect([renglon.presentationName, renglon.unitPrice, renglon.destinationArea, renglon.amount, traslado.totalAmount]).toEqual([
      null,
      null,
      null,
      null,
      null,
    ])
    await expect(despachar(traslado.id, [{ itemId: renglon.id, presentationQuantity: 5 }])).rejects.toMatchObject({ statusCode: 400 })
    await despachar(traslado.id, [{ itemId: renglon.id, quantity: 5 }])
    const visto = await getInterVenueTransfer(tienda, traslado.id)
    expect(visto.items[0].presentationQuantityDispatched).toBeNull()
  })

  it('una caja vale una caja: los gramos que faltaban de otra entrega siguen pendientes y se ven (Codex r1 #1)', async () => {
    const par = await insumo('Manteca', 100, [{ name: 'caja', factorToBase: 21.96 }])
    const traslado = await surtir([{ ...par, presentationName: 'caja', presentationQuantity: 2 }])
    const itemId = traslado.items[0].id
    await despachar(traslado.id, [{ itemId, presentationQuantity: 2 }])
    const primera = await recibir(traslado.id, [{ itemId, quantity: 21.95 }])
    // Faltan 21.970 kg, que no son cajas exactas: se enseñan los kilos.
    expect(primera!.items[0].presentationQuantityPending).toBeNull()
    const segunda = await recibir(traslado.id, [{ itemId, presentationQuantity: 1 }])
    expect(segunda!.status).toBe('PARTIALLY_RECEIVED')
    expect(segunda!.items[0].quantityReceived.toString()).toBe('43.91')
  })

  it('la tablet despacha en kilos un empaque que no cabe en 3 decimales: sigue siendo 1 empaque y su precio (Codex r1 #2)', async () => {
    const par = await insumo('Azafrán', 1, [{ name: 'sobre', factorToBase: 0.0625, transferPrice: 70 }])
    const traslado = await surtir([{ ...par, presentationName: 'sobre', presentationQuantity: 1 }])
    const enCamino = await despachar(traslado.id, [{ itemId: traslado.items[0].id, quantity: 0.063 }])
    expect([enCamino!.items[0].presentationQuantityDispatched!.toString(), enCamino!.totalAmount]).toEqual(['1', '70.00'])
  })

  it('si la tablet manda kilos que no son cajas enteras, la remisión dice los kilos y cobra esos kilos (Codex r1 #2)', async () => {
    const par = await insumo('Crema', 100, [{ name: 'caja', factorToBase: 21.96, transferPrice: 600 }])
    const traslado = await surtir([{ ...par, presentationName: 'caja', presentationQuantity: 1 }])
    const enCamino = await despachar(traslado.id, [{ itemId: traslado.items[0].id, quantity: 20, shortfallReason: 'Caja abierta' }])
    expect([enCamino!.items[0].presentationQuantityDispatched, enCamino!.totalAmount]).toEqual([null, '546.45'])
  })

  it('«¿Son otras?» también reconoce la misma caja cuando el acumulado la redondea distinto (Codex r1 #3)', async () => {
    const par = await insumo('Jamón', 100, [{ name: 'pieza', factorToBase: 21.9605 }])
    const traslado = await surtir([{ ...par, presentationName: 'pieza', presentationQuantity: 2 }])
    const itemId = traslado.items[0].id
    await despachar(traslado.id, [{ itemId, presentationQuantity: 2 }])
    const primera = await recibir(traslado.id, [{ itemId, presentationQuantity: 1 }])
    await expect(
      receiveInterVenueTransfer(
        tienda,
        traslado.id,
        { idempotencyKey: randomUUID(), expectedVersion: primera!.version, items: [{ itemId, presentationQuantity: 1 }] },
        'staff-tienda',
      ),
    ).rejects.toMatchObject({ code: 'RECEIVE_LOOKS_REPEATED' })
    const segunda = await recibir(traslado.id, [{ itemId, presentationQuantity: 1 }])
    expect(segunda!.status).toBe('COMPLETED')
  })

  it('la misma caja cuenta igual recibida en kilos o en cajas: no queda un gramo que nadie puede recibir (Codex r2 #1)', async () => {
    const par = await insumo('Queso', 100, [{ name: 'pieza', factorToBase: 1.0004 }])
    const traslado = await surtir([{ ...par, presentationName: 'pieza', presentationQuantity: 2 }])
    const itemId = traslado.items[0].id
    await despachar(traslado.id, [{ itemId, presentationQuantity: 2 }])
    const primera = await recibir(traslado.id, [{ itemId, quantity: 1 }])
    expect(primera!.items[0].presentationQuantityPending!.toString()).toBe('1')
    expect((await recibir(traslado.id, [{ itemId, presentationQuantity: 1 }]))!.status).toBe('COMPLETED')
    expect(await existencia(par.destinationRawMaterialId)).toBe('2.001')
  })

  it('«¿Son otras?» también pregunta si la misma pieza se vuelve a capturar en kilos (Codex r2 #2)', async () => {
    const par = await insumo('Jamón', 100, [{ name: 'pieza', factorToBase: 21.9605 }])
    const traslado = await surtir([{ ...par, presentationName: 'pieza', presentationQuantity: 2 }])
    const itemId = traslado.items[0].id
    await despachar(traslado.id, [{ itemId, presentationQuantity: 2 }])
    const primera = await recibir(traslado.id, [{ itemId, presentationQuantity: 1 }])
    await expect(
      receiveInterVenueTransfer(
        tienda,
        traslado.id,
        { idempotencyKey: randomUUID(), expectedVersion: primera!.version, items: [{ itemId, quantity: 21.96 }] },
        'staff-tienda',
      ),
    ).rejects.toMatchObject({ code: 'RECEIVE_LOOKS_REPEATED' })
  })

  it.each([
    ['en orden', false],
    ['al revés', true],
  ] as const)('lo vendido sin existencia se cubre con el lote más viejo, aunque se capture %s (Codex r2 #3)', async (_caso, alReves) => {
    const par = await insumo('Nata', 10, [{ name: 'bote', factorToBase: 5 }])
    await prisma.stockBatch.deleteMany({ where: { rawMaterialId: par.sourceRawMaterialId } })
    await prisma.stockBatch.createMany({
      data: [10, 30].map((costPerUnit, i) => ({
        rawMaterialId: par.sourceRawMaterialId,
        venueId: almacen,
        batchNumber: `DEUDA-${costPerUnit}-${randomUUID().slice(0, 8)}`,
        initialQuantity: 5,
        remainingQuantity: 5,
        unit: Unit.KILOGRAM,
        costPerUnit,
        ...(lotesPrendidos && { remainingValue: costPerUnit * 5 }),
        receivedDate: new Date(`2026-12-0${i + 1}T00:00:00Z`),
      })),
    })
    await prisma.rawMaterial.update({ where: { id: par.destinationRawMaterialId }, data: { currentStock: -5 } })
    const traslado = await surtir([
      { ...par, presentationName: 'bote', presentationQuantity: 1, destinationArea: 'Cafetería' },
      { ...par, presentationName: 'bote', presentationQuantity: 1, destinationArea: 'Barra' },
    ])
    const items = traslado.items.map(i => ({ itemId: i.id, presentationQuantity: 1 }))
    await despachar(traslado.id, items)
    await recibir(traslado.id, alReves ? [...items].reverse() : items)
    const quedan = await prisma.stockBatch.findMany({
      where: { rawMaterialId: par.destinationRawMaterialId, remainingQuantity: { gt: 0 } },
    })
    expect(quedan.map(l => [l.remainingQuantity.toString(), l.costPerUnit.toString()])).toEqual([['5', '30']])
  })

  it('no salen más presentaciones de las pedidas aunque en kilos redondeen igual (Codex r2)', async () => {
    const par = await insumo('Vainilla', 1, [{ name: 'sobre', factorToBase: 0.0625, transferPrice: 70 }])
    const traslado = await surtir([{ ...par, presentationName: 'sobre', presentationQuantity: 1 }])
    await expect(despachar(traslado.id, [{ itemId: traslado.items[0].id, presentationQuantity: 1.01 }])).rejects.toMatchObject({
      statusCode: 400,
      message: 'La cantidad enviada no puede superar la cantidad solicitada',
    })
  })

  it.each([
    ['el regalo primero', [0, 40]],
    ['el pagado primero', [40, 0]],
  ] as const)('el costo del insumo no depende del orden de los renglones: %s (Codex r1 #4)', async (_caso, costos) => {
    const par = await insumo('Mantequilla', 20, [{ name: 'caja', factorToBase: 10 }])
    await prisma.stockBatch.deleteMany({ where: { rawMaterialId: par.sourceRawMaterialId } })
    await prisma.stockBatch.createMany({
      data: costos.map((costPerUnit, i) => ({
        rawMaterialId: par.sourceRawMaterialId,
        venueId: almacen,
        batchNumber: `COSTO-${costPerUnit}-${randomUUID().slice(0, 8)}`,
        initialQuantity: 10,
        remainingQuantity: 10,
        unit: Unit.KILOGRAM,
        costPerUnit,
        ...(lotesPrendidos && { remainingValue: costPerUnit * 10 }),
        receivedDate: new Date(`2026-12-0${i + 1}T00:00:00Z`),
      })),
    })
    await prisma.rawMaterial.update({
      where: { id: par.destinationRawMaterialId },
      data: { currentStock: 10, costPerUnit: 20, avgCostPerUnit: 20 },
    })
    const traslado = await surtir([
      { ...par, presentationName: 'caja', presentationQuantity: 1, destinationArea: 'Cafetería' },
      { ...par, presentationName: 'caja', presentationQuantity: 1, destinationArea: 'Barra' },
    ])
    const items = traslado.items.map(i => ({ itemId: i.id, presentationQuantity: 1 }))
    await despachar(traslado.id, items)
    await recibir(traslado.id, items)
    const destino = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: par.destinationRawMaterialId } })
    // 10 kg que había a $20 y 10 kg a $40; los 10 de regalo no entran al promedio.
    expect([destino.currentStock.toString(), destino.costPerUnit.toString()]).toEqual(['30', '30'])
  })

  it('las tablets ven qué renglón es cuál: el nombre lleva la presentación y el área (Codex r1 #5)', async () => {
    const { traslado } = await huevoEnTresPresentaciones()
    expect(traslado.items.map(i => i.destinationRawMaterial.name)).toEqual([
      'Huevo · kilo · Cafetería',
      'Huevo · cono · Cocina',
      'Huevo · caja · Pastelería',
    ])
  })

  it('si la caja cambió de kilos mientras se capturaba, no se crea con otra cuenta (Codex r1 #6)', async () => {
    const par = await insumo('Yogur', 100, [{ name: 'caja', factorToBase: 24 }])
    const renglon = { ...par, presentationName: 'caja', presentationQuantity: 3 }
    await expect(surtir([{ ...renglon, presentationFactor: '21.96' }])).rejects.toMatchObject({
      statusCode: 409,
      code: 'PRESENTATION_CHANGED',
    })
    expect((await surtir([{ ...renglon, presentationFactor: '24.000000' }])).items[0].quantityRequested.toString()).toBe('72')
  })

  it('si cambió el precio mientras se capturaba, tampoco se crea; y sin decir lo que se vio, se pide (Codex r2 #4)', async () => {
    const par = await insumo('Leche', 100, [{ name: 'caja', factorToBase: 12, transferPrice: 300 }])
    const renglon = { ...par, presentationName: 'caja', presentationQuantity: 3 }
    for (const presentationPrice of [280, null])
      await expect(surtir([{ ...renglon, presentationPrice }])).rejects.toMatchObject({ statusCode: 409, code: 'PRESENTATION_CHANGED' })
    for (const falta of [{ presentationPrice: undefined }, { presentationFactor: undefined }])
      await expect(surtir([{ ...renglon, ...falta }])).rejects.toMatchObject({ statusCode: 400 })
    expect((await surtir([{ ...renglon, presentationPrice: '300.00' }])).totalAmount).toBe('900.00')
  })

  it('la ubicación queda como estaba al salir (Codex r1 #9)', async () => {
    const par = await insumo('Mermelada', 100, [{ name: 'caja', factorToBase: 10 }])
    const ubicar = (storageLocation: string) =>
      prisma.rawMaterial.update({ where: { id: par.sourceRawMaterialId }, data: { storageLocation } })
    await ubicar('A1-P2')
    const traslado = await surtir([{ ...par, presentationName: 'caja', presentationQuantity: 1 }])
    await despachar(traslado.id, [{ itemId: traslado.items[0].id, presentationQuantity: 1 }])
    await ubicar('A1-P3')
    const visto = await getInterVenueTransfer(tienda, traslado.id)
    expect([visto.items[0].storageLocation, visto.items[0].sourceRawMaterial.storageLocation]).toEqual(['A1-P2', 'A1-P3'])
  })

  /** Lo que dice la remisión: pdfkit comprime el contenido, así que se lee lo que se le pasa a cada `text()`. */
  async function textosDeLaRemision(sucursal: string, id: string) {
    const text = jest.spyOn(PDFDocument.prototype, 'text')
    try {
      const { number, pdf } = await getTransferRemission(sucursal, id)
      expect(pdf.subarray(0, 4).toString()).toBe('%PDF')
      return { number, textos: text.mock.calls.map(c => String(c[0])) }
    } finally {
      text.mockRestore()
    }
  }

  it('la remisión: no existe antes de salir, cobra lo que salió y después de recibir o cambiar el catálogo dice lo mismo', async () => {
    const { par, traslado, kilo, cono, caja } = await huevoEnTresPresentaciones()
    await prisma.rawMaterial.update({ where: { id: par.sourceRawMaterialId }, data: { storageLocation: 'A1-P2' } })
    await expect(getTransferRemission(almacen, traslado.id)).rejects.toMatchObject({ statusCode: 409 })
    await despachar(traslado.id, [
      { itemId: kilo.id, presentationQuantity: 50.5 },
      { itemId: cono.id, presentationQuantity: 2 },
      { itemId: caja.id, presentationQuantity: 2, shortfallReason: 'No alcanzó' },
    ])
    const alSalir = await textosDeLaRemision(almacen, traslado.id)
    expect(alSalir.number).toBe(traslado.number)
    // El nombre va limpio: la presentación y el área ya tienen su lugar en la hoja.
    expect(alSalir.textos).toEqual(expect.arrayContaining(['Huevo', 'A1-P2', '2 caja\n43.92 kg', 'Pastelería', '$1,200.00', '$3,087.50']))

    await recibir(traslado.id, [{ itemId: caja.id, presentationQuantity: 1 }])
    await prisma.rawMaterial.update({ where: { id: par.sourceRawMaterialId }, data: { storageLocation: 'OTRO', name: 'Huevo líquido' } })
    await prisma.rawMaterialPresentation.updateMany({ where: { rawMaterialId: par.sourceRawMaterialId }, data: { transferPrice: 1 } })
    const despues = await textosDeLaRemision(tienda, traslado.id)
    expect(despues.textos).toEqual(alSalir.textos)
  })

  it('la remisión es de las dos sucursales del traslado y de nadie más', async () => {
    const { traslado, kilo, cono, caja } = await huevoEnTresPresentaciones()
    await despachar(traslado.id, [
      { itemId: kilo.id, presentationQuantity: 50.5 },
      { itemId: cono.id, presentationQuantity: 2 },
      { itemId: caja.id, presentationQuantity: 3 },
    ])
    const ajena = await prisma.venue.create({
      data: { organizationId, name: `Otra ${sufijo}`, slug: `otra-${randomUUID().slice(0, 8)}`, status: 'ACTIVE' },
    })
    await expect(getTransferRemission(ajena.id, traslado.id)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('sugiere las áreas ya usadas en esa tienda y las suyas, una vez cada una, y sólo dentro de la organización', async () => {
    await huevoEnTresPresentaciones()
    await prisma.fulfillmentArea.createMany({
      data: [
        { venueId: tienda, name: 'cafetería' },
        { venueId: tienda, name: 'Panadería' },
        { venueId: tienda, name: 'Apagada', active: false },
      ],
    })
    const areas = await listTransferDestinationAreas(almacen, tienda, true)
    expect(areas).toEqual(expect.arrayContaining(['Cocina', 'Pastelería', 'Panadería']))
    expect(areas.filter(a => a.toLowerCase() === 'cafetería')).toHaveLength(1)
    expect(areas).not.toContain('Apagada')
    // La tienda que pide pregunta por ella misma.
    expect(await listTransferDestinationAreas(tienda, tienda, true)).toEqual(areas)
    // Quien no puede ver esa tienda sólo ve las áreas de lo que su sucursal le ha mandado (Codex r2 #9).
    const otroAlmacen = await prisma.venue.create({
      data: { organizationId, name: `Almacén 2 ${sufijo}`, slug: `almacen2-${randomUUID().slice(0, 8)}`, status: 'ACTIVE' },
    })
    expect(await listTransferDestinationAreas(otroAlmacen.id, tienda, false)).toEqual([])
    const deLoMio = await listTransferDestinationAreas(almacen, tienda, false)
    expect(deLoMio).toContain('Pastelería')
    expect(deLoMio).not.toContain('Panadería')

    const otraOrg = await prisma.organization.create({
      data: { name: `Ajena ${sufijo}`, email: `ajena-${randomUUID().slice(0, 8)}@example.test`, phone: '+525500000000' },
    })
    const deOtraOrg = await prisma.venue.create({
      data: { organizationId: otraOrg.id, name: 'Ajena', slug: `ajena-${randomUUID().slice(0, 8)}`, status: 'ACTIVE' },
    })
    await expect(listTransferDestinationAreas(deOtraOrg.id, tienda, true)).rejects.toMatchObject({ statusCode: 404 })
    await prisma.venue.delete({ where: { id: deOtraOrg.id } })
    await prisma.organization.delete({ where: { id: otraOrg.id } })
  })

  // Codex r5 #1: quien redondea es Postgres; repetir el mismo guardado tras perder la respuesta no es el cambio de otra persona.
  it.each([21.9605004, 21.9605005, 0.0000015])('repetir las presentaciones con más de 6 decimales (%s) se acepta', async factorToBase => {
    const par = await insumo('Huevo', 10, HUEVO)
    const rawMaterialId = par.sourceRawMaterialId
    const vio = (await prisma.rawMaterialPresentation.findMany({ where: { rawMaterialId } })).map(p => ({
      name: p.name,
      factorToBase: Number(p.factorToBase),
      tareWeight: p.tareWeight && Number(p.tareWeight),
      transferPrice: p.transferPrice && Number(p.transferPrice),
      isPurchase: p.isPurchase,
      isDefaultOut: p.isDefaultOut,
    }))
    const quiere = [{ name: 'caja', factorToBase, tareWeight: 0.5000005, transferPrice: 840, isPurchase: false, isDefaultOut: false }]
    const primera = await setPresentations(almacen, rawMaterialId, quiere, undefined, vio)
    const segunda = await setPresentations(almacen, rawMaterialId, quiere, undefined, vio)
    expect(segunda.map(p => p.factorToBase.toString())).toEqual(primera.map(p => p.factorToBase.toString()))
    await expect(setPresentations(almacen, rawMaterialId, [{ ...quiere[0], factorToBase: 22 }], undefined, vio)).rejects.toMatchObject({
      code: 'PRESENTATIONS_CHANGED',
    })
  })

  describe('lo surtido por área', () => {
    const DIA = { from: '2026-12-10', to: '2026-12-10' }
    /** Mueve la salida del traslado a ese instante. */
    const salioEl = (id: string, instante: string) =>
      prisma.interVenueTransfer.update({ where: { id }, data: { dispatchedAt: new Date(instante) } })

    it('suma lo que salió por tienda, área e insumo, y el total es el de las remisiones', async () => {
      const uno = await huevoEnTresPresentaciones(400)
      await despachar(uno.traslado.id, [
        { itemId: uno.kilo.id, presentationQuantity: 50.5 },
        { itemId: uno.cono.id, presentationQuantity: 2 },
        // Salieron 2 de 3: cuenta lo que salió, no lo pedido.
        { itemId: uno.caja.id, presentationQuantity: 2, shortfallReason: 'Sólo había dos' },
      ])
      // Otra entrega del mismo huevo: la misma área escrita distinto, 20 kg de «caja» en kilos, y un renglón sin precio ni área.
      const sal = await insumo('Sal', 10, [])
      const dos = await surtir([
        { ...uno.par, presentationName: 'caja', presentationQuantity: 1, destinationArea: ' pastelería ' },
        { ...sal, quantity: 4 },
      ])
      const [caja, deSal] = dos.items
      const despachado = await despachar(dos.id, [
        { itemId: caja.id, quantity: 20, shortfallReason: 'Caja abierta' },
        { itemId: deSal.id, quantity: 4 },
      ])
      expect(despachado!.totalAmount).toBe('546.45')
      await salioEl(uno.traslado.id, '2026-12-10T18:00:00Z')
      await salioEl(dos.id, '2026-12-10T19:00:00Z')

      const reporte = await getSuppliedByArea(almacen, DIA)
      const visto = reporte.areas.map(a => [a.area, a.amount, a.missingPrice, a.items.map(i => [i.name, i.quantity, i.unit, i.amount])])
      expect(visto).toEqual([
        ['Cafetería', '1767.50', false, [['Huevo', '50.5', 'KILOGRAM', '1767.50']]],
        ['Cocina', '120.00', false, [['Huevo', '3.66', 'KILOGRAM', '120.00']]],
        // 43.92 + 20 kg; $1,200.00 + $546.45.
        ['Pastelería', '1746.45', false, [['Huevo', '63.92', 'KILOGRAM', '1746.45']]],
        [null, null, true, [['Sal', '4', 'KILOGRAM', null]]],
      ])
      expect(reporte.areas.every(a => a.destinationVenueId === tienda)).toBe(true)
      // 3,087.50 de la primera remisión + 546.45 de la segunda.
      expect([reporte.totalAmount, reporte.missingPrice]).toEqual(['3633.95', true])
    })

    it('el día es el de la sucursal que surte; lo que no ha salido y lo de otras sucursales no cuenta', async () => {
      const { traslado, kilo, cono, caja } = await huevoEnTresPresentaciones()
      expect((await getSuppliedByArea(almacen, { from: '2026-12-05', to: '2026-12-05' })).areas).toEqual([])
      await despachar(traslado.id, [
        { itemId: kilo.id, presentationQuantity: 50.5 },
        { itemId: cono.id, presentationQuantity: 2 },
        { itemId: caja.id, presentationQuantity: 3 },
      ])
      // Las 11:30 p.m. del 5 en México ya son el 6 en UTC.
      await salioEl(traslado.id, '2026-12-06T05:30:00Z')
      expect((await getSuppliedByArea(almacen, { from: '2026-12-05', to: '2026-12-05' })).totalAmount).toBe('3687.50')
      expect((await getSuppliedByArea(almacen, { from: '2026-12-06', to: '2026-12-06' })).areas).toEqual([])
      // La tienda recibió, no surtió.
      expect(await getSuppliedByArea(tienda, { from: '2026-12-05', to: '2026-12-05' })).toMatchObject({
        areas: [],
        totalAmount: null,
        missingPrice: false,
      })
    })
  })
})
