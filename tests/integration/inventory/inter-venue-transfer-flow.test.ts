import {
  BatchStatus,
  FeatureCategory,
  InterVenueTransferMode,
  InterVenueTransferVarianceReason,
  Prisma,
  RawMaterialMovementType,
  Unit,
  UnitType,
} from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  approveInterVenueTransfer,
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
  resolveInterVenueTransferVariance,
} from '@/services/dashboard/interVenueTransfer.service'
import { quarantineBatch } from '@/services/dashboard/fifoBatch.service'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'
import { enEspera } from '../../__helpers__/candadosDePostgres'

describe('inter-venue raw-material transfer flow', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  // Siempre vigentes: lo que ya caducó se da de baja al recibirse (hz:nube0000:na8087e3).
  const caducidades = [30, 60].map(dias => new Date(Date.now() + dias * 86_400_000))
  let organizationId: string
  let sourceVenueId: string
  let destinationVenueId: string
  let sourceRawMaterialId: string
  let destinationRawMaterialId: string
  let featureId: string

  beforeAll(async () => {
    const organization = await prisma.organization.create({
      data: { name: `Transfer Org ${suffix}`, email: `transfer-${suffix}@example.test`, phone: '+525500000000' },
    })
    organizationId = organization.id

    const [source, destination] = await Promise.all([
      prisma.venue.create({
        data: { organizationId, name: `Source ${suffix}`, slug: `transfer-source-${suffix}`, status: 'ACTIVE' },
      }),
      prisma.venue.create({
        data: { organizationId, name: `Destination ${suffix}`, slug: `transfer-destination-${suffix}`, status: 'ACTIVE' },
      }),
    ])
    sourceVenueId = source.id
    destinationVenueId = destination.id

    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: `Inventory ${suffix}`, category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    featureId = feature.id
    await prisma.venueFeature.createMany({
      data: [
        { venueId: sourceVenueId, featureId, monthlyPrice: 0 },
        { venueId: destinationVenueId, featureId, monthlyPrice: 0 },
      ],
    })

    const [sourceMaterial, destinationMaterial] = await Promise.all([
      prisma.rawMaterial.create({
        data: {
          venueId: sourceVenueId,
          name: 'Harina origen',
          sku: `HARINA-ORIGEN-${suffix}`,
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          currentStock: 10,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 4,
          avgCostPerUnit: 4,
        },
      }),
      prisma.rawMaterial.create({
        data: {
          venueId: destinationVenueId,
          name: 'Harina destino',
          sku: `HARINA-DESTINO-${suffix}`,
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          currentStock: 0,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 0,
          avgCostPerUnit: 0,
        },
      }),
    ])
    sourceRawMaterialId = sourceMaterial.id
    destinationRawMaterialId = destinationMaterial.id

    await prisma.stockBatch.createMany({
      data: [
        {
          rawMaterialId: sourceRawMaterialId,
          venueId: sourceVenueId,
          batchNumber: `OLD-${suffix}`,
          initialQuantity: 3,
          remainingQuantity: 3,
          unit: Unit.KILOGRAM,
          costPerUnit: 2,
          receivedDate: new Date('2026-01-01T00:00:00Z'),
          expirationDate: caducidades[0],
        },
        {
          rawMaterialId: sourceRawMaterialId,
          venueId: sourceVenueId,
          batchNumber: `NEW-${suffix}`,
          initialQuantity: 7,
          remainingQuantity: 7,
          unit: Unit.KILOGRAM,
          costPerUnit: 5,
          receivedDate: new Date('2026-02-01T00:00:00Z'),
          expirationDate: caducidades[1],
        },
      ],
    })
  })

  afterAll(async () => {
    await prisma.interVenueTransfer.deleteMany({ where: { organizationId } })
    await prisma.venue.deleteMany({ where: { organizationId } })
    await prisma.organization.delete({ where: { id: organizationId } })
    // NO borrar el Feature: el beforeAll hace upsert por `code`, así que en cualquier
    // base con datos reales `featureId` es la fila COMPARTIDA de INVENTORY_TRACKING del
    // catálogo, no una creada por este test. Borrarla se llevaría el feature de la
    // plataforma (aquí sólo lo impidió la FK de VenueFeature). Los VenueFeature propios
    // ya se fueron en cascada al borrar los venues de la línea anterior.
    await prisma.$disconnect()
  })

  it('keeps concurrent retries idempotent and reconciles FIFO cost, expiry, stock, and ledger', async () => {
    const created = await createInterVenueTransfer(
      destinationVenueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId,
        destinationVenueId,
        items: [{ sourceRawMaterialId, destinationRawMaterialId, quantity: 5 }],
      },
      'staff-requester',
    )
    await approveInterVenueTransfer(sourceVenueId, created.id, 'staff-approver')
    const itemId = created.items[0].id

    const dispatchInput = { idempotencyKey: 'c1dd8201-7379-410d-bcca-d1984db33e90', items: [{ itemId, quantity: 5 }] }
    const dispatches = await Promise.allSettled([
      dispatchInterVenueTransfer(sourceVenueId, created.id, dispatchInput, 'staff-dispatcher'),
      dispatchInterVenueTransfer(sourceVenueId, created.id, dispatchInput, 'staff-dispatcher'),
    ])
    expect(dispatches.every(result => result.status === 'fulfilled')).toBe(true)

    const sourceAfterDispatch = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: sourceRawMaterialId } })
    expect(sourceAfterDispatch.currentStock.toString()).toBe('5')
    expect(await prisma.rawMaterialMovement.count({ where: { reference: created.id, type: RawMaterialMovementType.TRANSFER_OUT } })).toBe(2)

    const firstReceipt = {
      idempotencyKey: '3acd84bd-5a99-49b9-9592-6835810cb07b',
      items: [{ itemId, quantity: 3 }],
    }
    const receipts = await Promise.allSettled([
      receiveInterVenueTransfer(destinationVenueId, created.id, firstReceipt, 'staff-receiver'),
      receiveInterVenueTransfer(destinationVenueId, created.id, firstReceipt, 'staff-receiver'),
    ])
    expect(receipts.every(result => result.status === 'fulfilled')).toBe(true)
    expect(await prisma.interVenueTransferReceipt.count({ where: { transferId: created.id } })).toBe(1)

    const completed = await receiveInterVenueTransfer(
      destinationVenueId,
      created.id,
      { idempotencyKey: '2170ccf2-55a7-4c6d-9605-08461705b2be', items: [{ itemId, quantity: 2 }] },
      'staff-receiver',
    )
    expect(completed?.status).toBe('COMPLETED')

    const destinationAfterReceipt = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destinationRawMaterialId } })
    expect(destinationAfterReceipt.currentStock.toString()).toBe('5')
    // El costo del insumo es el promedio de lo que hay, en los dos campos (hz:a66e7173:D10).
    expect(destinationAfterReceipt.costPerUnit.toString()).toBe('3.2')
    expect(destinationAfterReceipt.avgCostPerUnit.toString()).toBe('3.2')
    expect(await prisma.rawMaterialMovement.count({ where: { reference: created.id, type: RawMaterialMovementType.TRANSFER_IN } })).toBe(2)

    const allocations = await prisma.interVenueTransferAllocation.findMany({
      where: { itemId },
      include: { destinationBatch: true },
      orderBy: { allocationOrder: 'asc' },
    })
    expect(allocations.map(allocation => [allocation.quantityDispatched.toString(), allocation.costPerUnit.toString()])).toEqual([
      ['3', '2'],
      ['2', '5'],
    ])
    expect(allocations.map(allocation => allocation.destinationBatch?.expirationDate)).toEqual(caducidades)
    const dispatchedValue = allocations.reduce(
      (sum, allocation) => sum.add(allocation.quantityDispatched.mul(allocation.costPerUnit)),
      new Prisma.Decimal(0),
    )
    expect(dispatchedValue.toString()).toBe('16')
  })

  it('does not let batch stock bypass a lower scalar stock balance', async () => {
    await prisma.rawMaterial.update({ where: { id: sourceRawMaterialId }, data: { currentStock: 0 } })
    const transfer = await createInterVenueTransfer(
      destinationVenueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId,
        destinationVenueId,
        items: [{ sourceRawMaterialId, destinationRawMaterialId, quantity: 1 }],
      },
      'staff-requester',
    )
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')

    await expect(
      dispatchInterVenueTransfer(
        sourceVenueId,
        transfer.id,
        { idempotencyKey: '9bdc2086-48d0-405f-bdbf-4aa22ceff03d', items: [{ itemId: transfer.items[0].id, quantity: 1 }] },
        'staff-dispatcher',
      ),
    ).rejects.toMatchObject({ statusCode: 409 })

    await prisma.rawMaterial.update({ where: { id: sourceRawMaterialId }, data: { currentStock: 5 } })
  })

  it('does not receive stock already resolved as an in-transit variance', async () => {
    const transfer = await createInterVenueTransfer(
      destinationVenueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId,
        destinationVenueId,
        items: [{ sourceRawMaterialId, destinationRawMaterialId, quantity: 3 }],
      },
      'staff-requester',
    )
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const itemId = transfer.items[0].id
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: '933b0942-920a-4109-8aca-ab736aa99e12', items: [{ itemId, quantity: 3 }] },
      'staff-dispatcher',
    )
    await resolveInterVenueTransferVariance(
      destinationVenueId,
      transfer.id,
      {
        idempotencyKey: '7dbc982e-bc53-4a60-80b0-dcab91168918',
        items: [{ itemId, quantity: 1, reason: InterVenueTransferVarianceReason.DAMAGED }],
      },
      'staff-receiver',
    )

    await expect(
      receiveInterVenueTransfer(
        destinationVenueId,
        transfer.id,
        { idempotencyKey: '3ab52269-4782-4057-a442-4325e84a94dc', items: [{ itemId, quantity: 3 }] },
        'staff-receiver',
      ),
    ).rejects.toMatchObject({ statusCode: 400 })

    const completed = await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: 'e4eb8ee7-a219-493c-b9fc-6f880a9455a3', items: [{ itemId, quantity: 2 }] },
      'staff-receiver',
    )
    expect(completed?.status).toBe('COMPLETED_WITH_VARIANCE')
  })

  // hz:35560d5d:D1 — el panel y el POS repiten la MISMA llave mientras un envío siga en duda. Con la misma captura, el servicio
  // devuelve lo ya registrado; con otras cantidades, 409 en llano con el código que los dos reconocen, y no se mueve nada.
  // Insumos y traslado propios (hz:35560d5d:D1): no gastan la existencia que comparten las demás pruebas.
  // Con `otro`, el traslado lleva un segundo insumo de la misma cantidad (Codex r4 #1 y #2).
  async function trasladoNuevo(nombre: string, cantidad: number, otro?: string) {
    const par = async (nombre: string) => {
      const insumo = (venueId: string, cual: string, existencia: number) =>
        prisma.rawMaterial.create({
          data: {
            venueId,
            name: `${nombre} ${cual}`,
            sku: `${nombre.toUpperCase()}-${cual.toUpperCase()}-${suffix}`,
            unit: Unit.KILOGRAM,
            unitType: UnitType.WEIGHT,
            currentStock: existencia,
            minimumStock: 0,
            reorderPoint: 0,
            costPerUnit: 10,
            avgCostPerUnit: 10,
          },
        })
      const [origen, destino] = await Promise.all([insumo(sourceVenueId, 'origen', cantidad), insumo(destinationVenueId, 'destino', 0)])
      await prisma.stockBatch.create({
        data: {
          rawMaterialId: origen.id,
          venueId: sourceVenueId,
          batchNumber: `${nombre.toUpperCase()}-${suffix}`,
          initialQuantity: cantidad,
          remainingQuantity: cantidad,
          unit: Unit.KILOGRAM,
          costPerUnit: 10,
          receivedDate: new Date('2026-04-01T00:00:00Z'),
        },
      })
      return { origen, destino }
    }
    const pares = [await par(nombre), ...(otro ? [await par(otro)] : [])]
    const transfer = await createInterVenueTransfer(
      destinationVenueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId,
        destinationVenueId,
        items: pares.map(({ origen, destino }) => ({
          sourceRawMaterialId: origen.id,
          destinationRawMaterialId: destino.id,
          quantity: cantidad,
        })),
      },
      'staff-requester',
    )
    const itemDe = (destinoId: string) => transfer.items.find(i => i.destinationRawMaterialId === destinoId)!.id
    return { transfer, itemId: itemDe(pares[0].destino.id), destino: pares[0].destino, otroItemId: pares[1] && itemDe(pares[1].destino.id) }
  }

  it('la misma llave con otras cantidades contesta 409 IDEMPOTENCY_KEY_REUSED en llano y no mueve nada', async () => {
    const { transfer, itemId } = await trasladoNuevo('Comino', 1)
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const repetida = { statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED', message: expect.not.stringContaining('Idempotency') }

    const salida = { idempotencyKey: 'a1d1c0de-0d15-4a7c-9b1e-000000000001', items: [{ itemId, quantity: 1 }] }
    await dispatchInterVenueTransfer(sourceVenueId, transfer.id, salida, 'staff-dispatcher')
    await expect(
      dispatchInterVenueTransfer(
        sourceVenueId,
        transfer.id,
        { ...salida, items: [{ itemId, quantity: 0.5, shortfallReason: 'faltó' }] },
        'staff-dispatcher',
      ),
    ).rejects.toMatchObject(repetida)
    expect(await prisma.rawMaterialMovement.count({ where: { reference: transfer.id, type: RawMaterialMovementType.TRANSFER_OUT } })).toBe(
      1,
    )

    const recepcion = { idempotencyKey: 'a1d1c0de-0d15-4a7c-9b1e-000000000002', items: [{ itemId, quantity: 0.5 }] }
    await receiveInterVenueTransfer(destinationVenueId, transfer.id, recepcion, 'staff-receiver')
    await expect(
      receiveInterVenueTransfer(destinationVenueId, transfer.id, { ...recepcion, items: [{ itemId, quantity: 0.25 }] }, 'staff-receiver'),
    ).rejects.toMatchObject(repetida)
    // La misma captura otra vez: devuelve lo registrado, sin otra recepción ni otra entrada al inventario.
    await receiveInterVenueTransfer(destinationVenueId, transfer.id, recepcion, 'staff-receiver')
    expect(await prisma.interVenueTransferReceipt.count({ where: { transferId: transfer.id } })).toBe(1)
    expect(await prisma.rawMaterialMovement.count({ where: { reference: transfer.id, type: RawMaterialMovementType.TRANSFER_IN } })).toBe(1)

    const diferencia = {
      idempotencyKey: 'a1d1c0de-0d15-4a7c-9b1e-000000000003',
      items: [{ itemId, quantity: 0.25, reason: InterVenueTransferVarianceReason.DAMAGED }],
    }
    await resolveInterVenueTransferVariance(destinationVenueId, transfer.id, diferencia, 'staff-receiver')
    await expect(
      resolveInterVenueTransferVariance(
        destinationVenueId,
        transfer.id,
        { ...diferencia, items: [{ itemId, quantity: 0.1, reason: InterVenueTransferVarianceReason.DAMAGED }] },
        'staff-receiver',
      ),
    ).rejects.toMatchObject(repetida)
    expect(await prisma.interVenueTransferVarianceResolution.count({ where: { transferId: transfer.id } })).toBe(1)
  })

  // hz:35560d5d:D1 — la versión del traslado que vio la persona. Una captura armada con una vista vieja (la respuesta se perdió y
  // la pantalla olvidó su llave: otra pestaña, otra sucursal, la app reiniciada) no registra nada; la misma llave sí devuelve lo
  // ya registrado aunque la versión haya cambiado después.
  it('una captura con la versión vieja no registra nada (409 TRANSFER_CHANGED); la misma llave devuelve lo registrado', async () => {
    const { transfer, itemId, destino } = await trasladoNuevo('Clavo', 10)
    const version = async () => (await prisma.interVenueTransfer.findUniqueOrThrow({ where: { id: transfer.id } })).version
    const llave = (n: number) => `b2d1c0de-0d15-4a7c-9b1e-0000000000${String(n).padStart(2, '0')}`
    const cambio = { statusCode: 409, code: 'TRANSFER_CHANGED', message: expect.stringContaining('cambió mientras') }
    const entradas = () =>
      prisma.rawMaterialMovement.count({ where: { reference: transfer.id, type: RawMaterialMovementType.TRANSFER_IN } })
    const recepciones = () => prisma.interVenueTransferReceipt.count({ where: { transferId: transfer.id } })
    const existenciaDestino = async () =>
      (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })).currentStock.toString()

    const vistaAlCrear = transfer.version
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    // Despachar con la vista de antes de aprobar: el traslado ya cambió.
    await expect(
      dispatchInterVenueTransfer(
        sourceVenueId,
        transfer.id,
        { idempotencyKey: llave(1), expectedVersion: vistaAlCrear, items: [{ itemId, quantity: 10 }] },
        'staff-dispatcher',
      ),
    ).rejects.toMatchObject(cambio)
    expect(await prisma.rawMaterialMovement.count({ where: { reference: transfer.id, type: RawMaterialMovementType.TRANSFER_OUT } })).toBe(
      0,
    )
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: llave(2), expectedVersion: await version(), items: [{ itemId, quantity: 10 }] },
      'staff-dispatcher',
    )

    // ENCARGADO recibe 4 de 10 y se pierde la respuesta.
    const vistaAlRecibir = await version()
    const recepcion = { idempotencyKey: llave(3), expectedVersion: vistaAlRecibir, items: [{ itemId, quantity: 4 }] }
    await receiveInterVenueTransfer(destinationVenueId, transfer.id, recepcion, 'staff-receiver')
    // La pantalla olvidó la llave y vuelve a capturar las mismas 4 con la vista vieja: no entra nada.
    await expect(
      receiveInterVenueTransfer(destinationVenueId, transfer.id, { ...recepcion, idempotencyKey: llave(4) }, 'staff-receiver'),
    ).rejects.toMatchObject(cambio)
    // Confirmar otra vez con la misma llave devuelve lo ya registrado, aunque la versión ya cambió.
    await receiveInterVenueTransfer(destinationVenueId, transfer.id, recepcion, 'staff-receiver')
    expect([await recepciones(), await entradas(), await existenciaDestino()]).toEqual([1, 1, '4'])

    // Con la vista nueva, una segunda entrega real sí entra (la misma cantidad pregunta «¿Son otras?» y la persona confirma).
    const vistaNueva = await version()
    await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: llave(5), expectedVersion: vistaNueva, items: [{ itemId, quantity: 4 }], confirmarRepetida: true },
      'staff-receiver',
    )
    expect([await recepciones(), await entradas(), await existenciaDestino()]).toEqual([2, 2, '8'])

    // Cerrar la diferencia con una vista vieja tampoco registra nada.
    const diferencia = { items: [{ itemId, quantity: 2, reason: InterVenueTransferVarianceReason.DAMAGED }] }
    await expect(
      resolveInterVenueTransferVariance(
        destinationVenueId,
        transfer.id,
        { ...diferencia, idempotencyKey: llave(6), expectedVersion: vistaNueva },
        'staff-receiver',
      ),
    ).rejects.toMatchObject(cambio)
    expect(await prisma.interVenueTransferVarianceResolution.count({ where: { transferId: transfer.id } })).toBe(0)

    // Sin versión (app vieja, MCP): como hoy.
    await resolveInterVenueTransferVariance(destinationVenueId, transfer.id, { ...diferencia, idempotencyKey: llave(7) }, 'staff-receiver')
    expect(await prisma.interVenueTransferVarianceResolution.count({ where: { transferId: transfer.id } })).toBe(1)
  })

  // hz:35560d5d:D1 — «¿Son otras?» como en compras (founder 8-dic, «A»): quien no vio que su entrega entró la vuelve a capturar
  // sobre «Recibido» ya al día y su versión pasa. La misma cantidad del mismo insumo en menos de 10 min se pregunta sin escribir nada.
  it('«¿Son otras?»: la misma cantidad del mismo insumo en menos de 10 min pregunta sin escribir; «Sí, llegaron otras» la registra', async () => {
    const { transfer, itemId, destino } = await trasladoNuevo('Anis', 10)
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const version = async () => (await prisma.interVenueTransfer.findUniqueOrThrow({ where: { id: transfer.id } })).version
    const llave = (n: number) => `c3d1c0de-0d15-4a7c-9b1e-0000000000${String(n).padStart(2, '0')}`
    const recepciones = () => prisma.interVenueTransferReceipt.count({ where: { transferId: transfer.id } })
    const existenciaDestino = async () =>
      (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })).currentStock.toString()
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: llave(1), expectedVersion: await version(), items: [{ itemId, quantity: 10 }] },
      'staff-dispatcher',
    )
    const recibir = async (n: number, cantidad: number, extra: { confirmarRepetida?: boolean } = {}) =>
      receiveInterVenueTransfer(
        destinationVenueId,
        transfer.id,
        { idempotencyKey: llave(n), expectedVersion: await version(), items: [{ itemId, quantity: cantidad }], ...extra },
        'staff-receiver',
      )

    await recibir(2, 4)
    // La pantalla ya al día y otra llave: las mismas 4 del mismo insumo hace segundos ⇒ pregunta, sin escribir nada.
    await expect(recibir(3, 4)).rejects.toMatchObject({
      statusCode: 409,
      code: 'RECEIVE_LOOKS_REPEATED',
      message: expect.stringContaining('¿Son otras?'),
      details: { repetidos: [expect.objectContaining({ itemId, nombre: 'Anis destino', cantidad: 4, unidad: 'KILOGRAM' })] },
    })
    expect([await recepciones(), await existenciaDestino()]).toEqual([1, '4'])
    // «Sí, llegaron otras»: la misma captura con la confirmación.
    await recibir(3, 4, { confirmarRepetida: true })
    expect([await recepciones(), await existenciaDestino()]).toEqual([2, '8'])
    // Otra cantidad no pregunta.
    await recibir(4, 1)
    expect([await recepciones(), await existenciaDestino()]).toEqual([3, '9'])
    // Pasados 10 min tampoco.
    await prisma.interVenueTransferReceipt.updateMany({
      where: { transferId: transfer.id },
      data: { receivedAt: new Date(Date.now() - 11 * 60 * 1000) },
    })
    await recibir(5, 1)
    expect([await recepciones(), await existenciaDestino()]).toEqual([4, '10'])
  })

  // hz:35560d5d:D1, Codex r3 #1: otra recepción del mismo insumo en medio no esconde la repetida. Antes sólo se comparaba con la
  // ÚLTIMA recepción del renglón: A recibe 4 (se pierde la respuesta), B recibe 1, A vuelve a capturar 4 ⇒ entraban 9 de 5.
  it('«¿Son otras?» compara con TODAS las recepciones de los últimos 10 min, no sólo con la última', async () => {
    const { transfer, itemId, destino } = await trasladoNuevo('Cardamomo', 12)
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const version = async () => (await prisma.interVenueTransfer.findUniqueOrThrow({ where: { id: transfer.id } })).version
    const llave = (n: number) => `d4d1c0de-0d15-4a7c-9b1e-0000000000${String(n).padStart(2, '0')}`
    const existenciaDestino = async () =>
      (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })).currentStock.toString()
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: llave(1), expectedVersion: await version(), items: [{ itemId, quantity: 12 }] },
      'staff-dispatcher',
    )
    const recibir = async (n: number, cantidad: number) =>
      receiveInterVenueTransfer(
        destinationVenueId,
        transfer.id,
        { idempotencyKey: llave(n), expectedVersion: await version(), items: [{ itemId, quantity: cantidad }] },
        'staff-receiver',
      )
    await recibir(2, 4) // ENCARGADA A: se pierde la respuesta
    await recibir(3, 1) // ENCARGADO B
    await expect(recibir(4, 4)).rejects.toMatchObject({ statusCode: 409, code: 'RECEIVE_LOOKS_REPEATED' })
    expect(await existenciaDestino()).toBe('5')
  })

  // hz:35560d5d:D1, Codex r4 #1: las recepciones de OTRO insumo no le gastan el tope de 50 a la búsqueda. Antes se buscaba una sola
  // vez para todos los insumos: tras 50 recepciones de azúcar, las 4 de harina repetidas entraban sin preguntar.
  it('«¿Son otras?» busca insumo por insumo: 50 recepciones de otro insumo no esconden la repetida', async () => {
    const { transfer, itemId, otroItemId, destino } = await trasladoNuevo('Sal', 10, 'Azucar')
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const version = async () => (await prisma.interVenueTransfer.findUniqueOrThrow({ where: { id: transfer.id } })).version
    const llave = (n: number) => `f6d1c0de-0d15-4a7c-9b1e-0000000000${String(n).padStart(2, '0')}`
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      {
        idempotencyKey: llave(1),
        expectedVersion: await version(),
        items: [
          { itemId, quantity: 10 },
          { itemId: otroItemId, quantity: 10 },
        ],
      },
      'staff-dispatcher',
    )
    const recibir = async (n: number, items: Array<{ itemId: string; quantity: number }>) =>
      receiveInterVenueTransfer(
        destinationVenueId,
        transfer.id,
        { idempotencyKey: llave(n), expectedVersion: await version(), items },
        'staff-receiver',
      )
    await recibir(2, [{ itemId, quantity: 4 }]) // se pierde la respuesta
    for (let k = 1; k <= 50; k++) await recibir(2 + k, [{ itemId: otroItemId, quantity: k / 1000 }])
    await expect(
      recibir(60, [
        { itemId, quantity: 4 },
        { itemId: otroItemId, quantity: 1 },
      ]),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'RECEIVE_LOOKS_REPEATED',
      details: { repetidos: [expect.objectContaining({ itemId })] },
    })
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })).currentStock.toString()).toBe('4')
  }, 120_000)

  // hz:35560d5d:D1, Codex r4 #2: una cantidad que se redondea a 0 (0.0004 con lotes con importe apagado) no «ya se recibió» por un
  // insumo que nunca entró; antes su ausencia sumaba 0 y coincidía. Sale la regla de la cantidad mínima, no «¿Son otras?».
  it('«¿Son otras?» no pregunta por un insumo que no estaba en la recepción anterior', async () => {
    const { transfer, itemId, otroItemId } = await trasladoNuevo('Trigo', 10, 'Avena')
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const version = async () => (await prisma.interVenueTransfer.findUniqueOrThrow({ where: { id: transfer.id } })).version
    const llave = (n: number) => `a7d1c0de-0d15-4a7c-9b1e-0000000000${String(n).padStart(2, '0')}`
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      {
        idempotencyKey: llave(1),
        expectedVersion: await version(),
        items: [
          { itemId, quantity: 10 },
          { itemId: otroItemId, quantity: 10 },
        ],
      },
      'staff-dispatcher',
    )
    await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: llave(2), expectedVersion: await version(), items: [{ itemId, quantity: 4 }] },
      'staff-receiver',
    )
    const intento = enEspera(
      receiveInterVenueTransfer(
        destinationVenueId,
        transfer.id,
        {
          idempotencyKey: llave(3),
          expectedVersion: await version(),
          items: [
            { itemId, quantity: 3 },
            { itemId: otroItemId, quantity: 0.0004 },
          ],
        },
        'staff-receiver',
      ),
    )
    await expect(intento).rejects.toMatchObject({ statusCode: 400, message: 'La cantidad recibida debe ser de al menos 0.001' })
  })

  // hz:35560d5d:D1, Codex r3 #5: con la versión vieja manda «cambió mientras capturabas», aunque la cantidad traiga más decimales de
  // los que guarda el inventario (lotes con importe prendido): primero se ve si el traslado cambió, luego las reglas de la captura.
  it('con la versión vieja contesta TRANSFER_CHANGED antes que la precisión, al recibir y al cerrar la diferencia', async () => {
    const { transfer, itemId } = await trasladoNuevo('Laurel', 10)
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const version = async () => (await prisma.interVenueTransfer.findUniqueOrThrow({ where: { id: transfer.id } })).version
    const llave = (n: number) => `e5d1c0de-0d15-4a7c-9b1e-0000000000${String(n).padStart(2, '0')}`
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: llave(1), expectedVersion: await version(), items: [{ itemId, quantity: 10 }] },
      'staff-dispatcher',
    )
    const vieja = (await version()) - 1
    await ponerModoDeLotes(new Date())
    try {
      await expect(
        receiveInterVenueTransfer(
          destinationVenueId,
          transfer.id,
          { idempotencyKey: llave(2), expectedVersion: vieja, items: [{ itemId, quantity: 1.2345 }] },
          'staff-receiver',
        ),
      ).rejects.toMatchObject({ statusCode: 409, code: 'TRANSFER_CHANGED' })
      await expect(
        resolveInterVenueTransferVariance(
          destinationVenueId,
          transfer.id,
          {
            idempotencyKey: llave(3),
            expectedVersion: vieja,
            items: [{ itemId, quantity: 1.2345, reason: InterVenueTransferVarianceReason.DAMAGED }],
          },
          'staff-receiver',
        ),
      ).rejects.toMatchObject({ statusCode: 409, code: 'TRANSFER_CHANGED' })
    } finally {
      await ponerModoDeLotes(null)
    }
  })

  // hz:a66e7173:D2 — el lote de destino que se RETUVO entre la 1.ª y la 2.ª recepción no revive.
  it('🔴 a 2nd receipt into a QUARANTINED destination lot keeps it held and out of available stock', async () => {
    const transfer = await createInterVenueTransfer(
      destinationVenueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId,
        destinationVenueId,
        items: [{ sourceRawMaterialId, destinationRawMaterialId, quantity: 2 }],
      },
      'staff-requester',
    )
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const itemId = transfer.items[0].id
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: '5d0a3c55-4b7e-4f43-9e1a-0d2f8f0b6a11', items: [{ itemId, quantity: 2 }] },
      'staff-dispatcher',
    )
    await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: '8f3b2a61-1c4d-4e2b-a7f9-3b6c5d4e2f12', items: [{ itemId, quantity: 1 }] },
      'staff-receiver',
    )
    const allocation = await prisma.interVenueTransferAllocation.findFirstOrThrow({ where: { itemId } })
    const loteId = allocation.destinationBatchId!
    await quarantineBatch(destinationVenueId, loteId, 'empaque roto')
    const antes = (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destinationRawMaterialId } })).currentStock

    const completed = await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: 'c2e4f6a8-0b1d-4f3e-8a5c-7e9f1b3d5c13', items: [{ itemId, quantity: 1 }] },
      'staff-receiver',
    )
    expect(completed?.status).toBe('COMPLETED')

    const lote = await prisma.stockBatch.findUniqueOrThrow({ where: { id: loteId } })
    expect(lote.status).toBe(BatchStatus.QUARANTINED) // antes: ACTIVE con 2
    expect(lote.remainingQuantity.toString()).toBe('2')
    expect(lote.initialQuantity.toString()).toBe('2')
    const despues = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destinationRawMaterialId } })
    expect(despues.currentStock.toString()).toBe(antes.toString()) // lo retenido no se suma al disponible
    const activos = await prisma.stockBatch.findMany({
      where: { rawMaterialId: destinationRawMaterialId, status: BatchStatus.ACTIVE },
      take: 50,
    })
    expect(activos.reduce((sum, b) => sum.add(b.remainingQuantity), new Prisma.Decimal(0)).toString()).toBe(despues.currentStock.toString())

    // La 2.ª entrada va al kardex con cantidad 0 (el disponible no se movió) y dice a qué lote retenido entró.
    const entradas = await prisma.rawMaterialMovement.findMany({
      where: { reference: transfer.id, batchId: loteId, type: RawMaterialMovementType.TRANSFER_IN },
      orderBy: { createdAt: 'asc' },
      take: 5,
    })
    expect(entradas.map(m => m.quantity.toString())).toEqual(['1', '0'])
    expect(entradas[1].reason).toContain('retenido')
    // El kardex del lote suma lo mismo que se movió su parte del disponible: +1 (1.ª) −1 (retener) +0 (2.ª) = 0.
    const delLote = await prisma.rawMaterialMovement.findMany({ where: { batchId: loteId }, take: 20 })
    expect(delLote.reduce((sum, m) => sum.add(m.quantity), new Prisma.Decimal(0)).toString()).toBe('0')
  })

  it('🔴 receiving only into a held lot with nothing available keeps a real average cost (not $0)', async () => {
    // Insumo de destino nuevo, en 0: recibe 1 kg a $6, se retiene su único lote y recibe el otro kilo.
    await prisma.stockBatch.create({
      data: {
        rawMaterialId: sourceRawMaterialId,
        venueId: sourceVenueId,
        batchNumber: `AVG-${suffix}`,
        initialQuantity: 2,
        remainingQuantity: 2,
        unit: Unit.KILOGRAM,
        costPerUnit: 6,
        receivedDate: new Date('2026-03-01T00:00:00Z'),
      },
    })
    await prisma.rawMaterial.update({ where: { id: sourceRawMaterialId }, data: { currentStock: { increment: 2 } } })
    const destino = await prisma.rawMaterial.create({
      data: {
        venueId: destinationVenueId,
        name: 'Harina destino 2',
        sku: `HARINA-DESTINO-2-${suffix}`,
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        currentStock: 0,
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 0,
        avgCostPerUnit: 0,
      },
    })
    const transfer = await createInterVenueTransfer(
      destinationVenueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId,
        destinationVenueId,
        items: [{ sourceRawMaterialId, destinationRawMaterialId: destino.id, quantity: 2 }],
      },
      'staff-requester',
    )
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const itemId = transfer.items[0].id
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: '0a7e5c3b-9d14-4c2a-8e6f-1b3d5f7a9c21', items: [{ itemId, quantity: 2 }] },
      'staff-dispatcher',
    )
    await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: '6e4c2a08-7b9d-4f1e-a3c5-9d7b5f3e1a22', items: [{ itemId, quantity: 1 }] },
      'staff-receiver',
    )
    const loteId = (await prisma.interVenueTransferAllocation.findFirstOrThrow({ where: { itemId } })).destinationBatchId!
    await quarantineBatch(destinationVenueId, loteId, 'olor raro')
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })).currentStock.toString()).toBe('0')

    await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: '3c1e9a7b-5d2f-4b8c-9e0a-7f5d3b1c9e23', items: [{ itemId, quantity: 1 }] },
      'staff-receiver',
    )

    const tras = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })
    expect(tras.currentStock.toString()).toBe('0')
    expect(tras.avgCostPerUnit.toString()).toBe('6') // antes del arreglo: 0
    const { releaseBatchFromQuarantine } = await import('@/services/dashboard/fifoBatch.service')
    await releaseBatchFromQuarantine(destinationVenueId, loteId, 'revisado')
    const liberado = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })
    expect(liberado.currentStock.toString()).toBe('2')
    expect(liberado.avgCostPerUnit.toString()).toBe('6')
  })

  // hz:a66e7173:D10, Codex r3 #2 y #6: un lote a $0 (regalo del proveedor) no baja el costo del destino, como la compra a $0; y una
  // cantidad que en 3 decimales es 0 se rechaza en vez de mover el costo sin mover la existencia.
  it('💰 a $0 lot adds stock without lowering the average; a quantity that rounds to 0 is rejected', async () => {
    const [origen, destino] = await Promise.all([
      prisma.rawMaterial.create({
        data: {
          venueId: sourceVenueId,
          name: 'Regalo origen',
          sku: `REGALO-ORIGEN-${suffix}`,
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          currentStock: 10,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 20,
          avgCostPerUnit: 20,
        },
      }),
      prisma.rawMaterial.create({
        data: {
          venueId: destinationVenueId,
          name: 'Regalo destino',
          sku: `REGALO-DESTINO-${suffix}`,
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          currentStock: 10,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 20,
          avgCostPerUnit: 20,
        },
      }),
    ])
    await prisma.stockBatch.createMany({
      data: [
        {
          rawMaterialId: origen.id,
          venueId: sourceVenueId,
          batchNumber: `REGALO-${suffix}`,
          initialQuantity: 10,
          remainingQuantity: 10,
          unit: Unit.KILOGRAM,
          costPerUnit: 0,
          receivedDate: new Date('2026-04-01T00:00:00Z'),
        },
        {
          rawMaterialId: destino.id,
          venueId: destinationVenueId,
          batchNumber: `PREVIO-${suffix}`,
          initialQuantity: 10,
          remainingQuantity: 10,
          unit: Unit.KILOGRAM,
          costPerUnit: 20,
          receivedDate: new Date('2026-04-01T00:00:00Z'),
        },
      ],
    })
    const transfer = await createInterVenueTransfer(
      destinationVenueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId,
        destinationVenueId,
        items: [{ sourceRawMaterialId: origen.id, destinationRawMaterialId: destino.id, quantity: 10 }],
      },
      'staff-requester',
    )
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const itemId = transfer.items[0].id
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: '5b8d2f4a-1c3e-4a6b-9d7f-2e4c6a8b0d31', items: [{ itemId, quantity: 10 }] },
      'staff-dispatcher',
    )

    await expect(
      receiveInterVenueTransfer(
        destinationVenueId,
        transfer.id,
        { idempotencyKey: '7d9f1b3c-5e2a-4c8d-a6b0-4f2e8c6a1d32', items: [{ itemId, quantity: 0.0004 }] },
        'staff-receiver',
      ),
    ).rejects.toMatchObject({ statusCode: 400 })
    const sinCambio = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })
    expect([sinCambio.currentStock.toString(), sinCambio.costPerUnit.toString()]).toEqual(['10', '20'])

    await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: '9f1b3d5e-7a4c-4e0f-b8d2-6a4e0c8f3b33', items: [{ itemId, quantity: 10 }] },
      'staff-receiver',
    )
    const tras = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })
    expect(tras.currentStock.toString()).toBe('20')
    expect([tras.costPerUnit.toString(), tras.avgCostPerUnit.toString()]).toEqual(['20', '20']) // antes: $10
  })

  it('💰 the dispatch rounds the quantity to 3 decimals like the receipt: what leaves equals what arrives (D41 r3 #6)', async () => {
    const [origen, destino] = await Promise.all([
      prisma.rawMaterial.create({
        data: {
          venueId: sourceVenueId,
          name: 'Azafrán origen',
          sku: `AZAFRAN-ORIGEN-${suffix}`,
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          currentStock: 1,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 60000,
          avgCostPerUnit: 60000,
        },
      }),
      prisma.rawMaterial.create({
        data: {
          venueId: destinationVenueId,
          name: 'Azafrán destino',
          sku: `AZAFRAN-DESTINO-${suffix}`,
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          currentStock: 0,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 0,
          avgCostPerUnit: 0,
        },
      }),
    ])
    await prisma.stockBatch.create({
      data: {
        rawMaterialId: origen.id,
        venueId: sourceVenueId,
        batchNumber: `AZAFRAN-${suffix}`,
        initialQuantity: 1,
        remainingQuantity: 1,
        unit: Unit.KILOGRAM,
        costPerUnit: 60000,
        receivedDate: new Date('2026-04-01T00:00:00Z'),
      },
    })
    const transfer = await createInterVenueTransfer(
      destinationVenueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId,
        destinationVenueId,
        items: [{ sourceRawMaterialId: origen.id, destinationRawMaterialId: destino.id, quantity: 0.003 }],
      },
      'staff-requester',
    )
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const itemId = transfer.items[0].id

    // 0.0004 kg es 0 en 3 decimales: se rechaza sin tocar nada, igual que en la recepción.
    await expect(
      dispatchInterVenueTransfer(
        sourceVenueId,
        transfer.id,
        { idempotencyKey: '2c4e6a8b-0d1f-4b3d-8e5a-7c9e1b3d5f40', items: [{ itemId, quantity: 0.0004, shortfallReason: 'faltante' }] },
        'staff-dispatcher',
      ),
    ).rejects.toMatchObject({ statusCode: 400 })

    // 0.0015 kg se guarda como 0.002 en las columnas de 3 decimales: el kardex de la salida debe usar ese mismo 0.002.
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: '4e6a8c0d-2f1b-4d5f-a0c7-9e1b3d5f7a41', items: [{ itemId, quantity: 0.0015, shortfallReason: 'faltante' }] },
      'staff-dispatcher',
    )
    const salida = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: origen.id, type: RawMaterialMovementType.TRANSFER_OUT },
      select: { quantity: true, costImpact: true },
      take: 5,
    })
    expect(salida.map(m => [m.quantity.toString(), m.costImpact?.toString()])).toEqual([['-0.002', '-120']]) // antes: −$90

    await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: '6a8c0e1f-4b3d-4f7a-b2e9-1b3d5f7a9c42', items: [{ itemId, quantity: 0.002 }] },
      'staff-receiver',
    )
    const entrada = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: destino.id, type: RawMaterialMovementType.TRANSFER_IN },
      select: { costImpact: true },
      take: 5,
    })
    expect(entrada.map(m => m.costImpact?.toString())).toEqual(['120'])
    const lote = await prisma.stockBatch.findFirstOrThrow({ where: { rawMaterialId: origen.id }, select: { remainingQuantity: true } })
    expect(lote.remainingQuantity.toString()).toBe('0.998')
  })

  // hz:ca369b5a:D1 (Codex D10 r4 #1): un insumo en MILIGRAMOS a $40 el kilo cuesta $0.00004/mg. Con 4 decimales el lote y el
  // costo se guardaban en $0.0000 y el traslado llegaba «como regalo»; con 8 viaja a su costo y la valuación da $240.
  it('💰 un insumo en mg a $40/kg viaja a $0.00004 por mg (no a $0): 6,000,000 mg valen $240', async () => {
    const insumo = (venueId: string, nombre: string, existencia: number, costo: string) =>
      prisma.rawMaterial.create({
        data: {
          venueId,
          name: nombre,
          sku: `${nombre.toUpperCase().replace(/ /g, '-')}-${suffix}`,
          unit: Unit.MILLIGRAM,
          unitType: UnitType.WEIGHT,
          currentStock: existencia,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: new Prisma.Decimal(costo),
          avgCostPerUnit: new Prisma.Decimal(costo),
        },
      })
    const [origen, destino] = await Promise.all([
      insumo(sourceVenueId, 'Azafran mg origen', 6000000, '0.00004'),
      insumo(destinationVenueId, 'Azafran mg destino', 0, '0'),
    ])
    const lote = await prisma.stockBatch.create({
      data: {
        rawMaterialId: origen.id,
        venueId: sourceVenueId,
        batchNumber: `MG-${suffix}`,
        initialQuantity: 6000000,
        remainingQuantity: 6000000,
        unit: Unit.MILLIGRAM,
        costPerUnit: new Prisma.Decimal('0.00004'),
        receivedDate: new Date('2026-04-01T00:00:00Z'),
      },
    })
    expect(lote.costPerUnit.toString()).toBe('0.00004') // con 4 decimales la base lo guardaba en 0
    const transfer = await createInterVenueTransfer(
      destinationVenueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId,
        destinationVenueId,
        items: [{ sourceRawMaterialId: origen.id, destinationRawMaterialId: destino.id, quantity: 6000000 }],
      },
      'staff-requester',
    )
    await approveInterVenueTransfer(sourceVenueId, transfer.id, 'staff-approver')
    const itemId = transfer.items[0].id
    await dispatchInterVenueTransfer(
      sourceVenueId,
      transfer.id,
      { idempotencyKey: '3c5e7a9b-1d2f-4b6c-8e0a-2c4e6a8b0d41', items: [{ itemId, quantity: 6000000 }] },
      'staff-dispatcher',
    )
    await receiveInterVenueTransfer(
      destinationVenueId,
      transfer.id,
      { idempotencyKey: '5e7a9c1d-3f4b-4d8e-a0c2-4e6a8c0d2f42', items: [{ itemId, quantity: 6000000 }] },
      'staff-receiver',
    )

    const tras = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino.id } })
    expect([tras.currentStock.toString(), tras.costPerUnit.toString(), tras.avgCostPerUnit.toString()]).toEqual([
      '6000000',
      '0.00004',
      '0.00004',
    ])
    const lotes = await prisma.stockBatch.findMany({
      where: { venueId: destinationVenueId, rawMaterialId: destino.id },
      select: { remainingQuantity: true, costPerUnit: true },
      take: 10,
    })
    const valuacion = lotes.reduce((suma, l) => suma.add(l.remainingQuantity.mul(l.costPerUnit)), new Prisma.Decimal(0))
    expect(valuacion.toString()).toBe('240')
  })

  it('rejects the operation when either venue loses entitlement', async () => {
    await prisma.venueFeature.update({
      where: { venueId_featureId: { venueId: destinationVenueId, featureId } },
      data: { active: false },
    })
    await expect(
      createInterVenueTransfer(
        destinationVenueId,
        {
          mode: InterVenueTransferMode.PULL,
          sourceVenueId,
          destinationVenueId,
          items: [{ sourceRawMaterialId, destinationRawMaterialId, quantity: 1 }],
        },
        'staff-requester',
      ),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})
