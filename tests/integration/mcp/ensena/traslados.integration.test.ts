/** hz:39ee10e9:D9 · `dispatch_inter_venue_transfer` y `resolve_inter_venue_transfer_variance`: qué sale, de dónde a dónde, cuánto cuesta y cómo queda. */
import { randomUUID } from 'node:crypto'
import { registerInterVenueTransferTools } from '@/mcp/tools/interVenueTransfers'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  getInterVenueTransfer,
  receiveInterVenueTransfer,
} from '@/services/dashboard/interVenueTransfer.service'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import type { Fila } from '../../../__helpers__/loQueCambio'
import { confirmarMientras, mundoDelAsistente } from './_mundo'

const DIA = 86_400_000
let otra = ''
const limpiar = async () => {
  await prisma.interVenueTransfer.deleteMany({ where: { organizationId: mundo.m.orgId } })
  const where = { venueId: { in: [mundo.m.venueId, otra] } }
  await prisma.rawMaterialMovement.deleteMany({ where })
  await prisma.rawMaterial.deleteMany({ where })
}
afterAll(async () => {
  if (!otra) return
  await limpiar()
  await prisma.venue.delete({ where: { id: otra } })
})
const mundo = mundoDelAsistente('traslados', registerInterVenueTransferTools)
beforeAll(async () => {
  const slug = `ensena-traslados-otra-${Date.now()}`
  const { id } = await prisma.venue.create({
    data: { organizationId: mundo.m.orgId, name: 'Tienda Centro', slug, timezone: 'America/Mexico_City', seatCapExempt: true },
  })
  otra = id
})
beforeEach(limpiar)

let n = 0
/** Un insumo en kilos, con un lote por cada `[cuánto, costo]`. */
const insumo = async (venueId: string, name: string, lotes: Array<[number, number]>) => {
  const currentStock = lotes.reduce((t, [q]) => t + q, 0)
  const r = await prisma.rawMaterial.create({
    data: {
      ...{ venueId, name, sku: `T-${++n}`, category: 'OTHER', unit: 'KILOGRAM', unitType: 'WEIGHT' },
      ...{ currentStock, minimumStock: 0, reorderPoint: 0, costPerUnit: 30, avgCostPerUnit: 30 },
    },
  })
  const ids: string[] = []
  for (const [i, [remainingQuantity, costPerUnit]] of lotes.entries())
    ids.push(
      (
        await prisma.stockBatch.create({
          data: {
            ...{ venueId, rawMaterialId: r.id, batchNumber: `LOTE-${n}-${i + 1}`, unit: 'KILOGRAM', costPerUnit },
            ...{ initialQuantity: remainingQuantity, remainingQuantity, receivedDate: new Date(Date.now() - (9 - i) * DIA) },
          },
        })
      ).id,
    )
  return { ...r, lotes: ids }
}
const nombreDe = async (id: string) => (await prisma.venue.findUniqueOrThrow({ where: { id } })).name
type Renglon = { de: { id: string }; a: { id: string }; quantity?: number; cajas?: number; area?: string }
/** Un envío listo para salir, con los renglones en el orden en que se pidieron. */
const envio = async (sourceVenueId: string, destinationVenueId: string, renglones: Renglon[]) => {
  const t = await createInterVenueTransfer(
    sourceVenueId,
    {
      ...{ mode: 'PUSH', sourceVenueId, destinationVenueId },
      items: renglones.map(r => ({
        ...{ sourceRawMaterialId: r.de.id, destinationRawMaterialId: r.a.id, destinationArea: r.area },
        ...(r.cajas
          ? { presentationName: 'caja', presentationQuantity: r.cajas, presentationFactor: 20, presentationPrice: null }
          : { quantity: r.quantity }),
      })),
    },
    mundo.m.owner,
  )
  const items = renglones.map(r => t!.items.find(i => i.sourceRawMaterialId === r.de.id && i.destinationArea === (r.area ?? null))!.id)
  return { id: t!.id, number: t!.number, items }
}
/** El traslado como lo contesta la herramienta: es la ficha de siempre, sin cambios. */
const ficha = async (id: string) => JSON.parse(JSON.stringify(await getInterVenueTransfer(mundo.m.venueId, id)))

const sale = (r: { id: string }, loteId: string, de: number, q: number, quedaba: number, costo: number): Efecto[] => [
  {
    tabla: 'StockBatch',
    es: { id: loteId },
    de: { remainingQuantity: quedaba },
    a: { remainingQuantity: quedaba - q, ...(quedaba === q && { status: 'DEPLETED' }) },
  },
  {
    tabla: 'RawMaterialMovement',
    es: { rawMaterialId: r.id, batchId: loteId, venueId: mundo.m.venueId, type: 'TRANSFER_OUT', unit: 'KILOGRAM' },
    a: { quantity: -q, previousStock: de, newStock: de - q, costImpact: -costo },
  },
]
const internoDeSalida: Caso['interno'] = {
  'InterVenueTransferAllocation.sourceReceivedDate': 'cuándo había entrado ese lote',
  'InterVenueTransferAllocation.allocationOrder': 'en qué orden se recibe',
  'InterVenueTransfer.dispatchedAt': 'cuándo salió',
  'InterVenueTransfer.dispatchIdempotencyKey': 'la clave de esta petición',
  'InterVenueTransfer.dispatchRequestHash': 'la clave de esta petición',
  'InterVenueTransferItem.rawMaterialName': 'el nombre que ya se dijo, para reimprimir la remisión',
  'RawMaterialMovement.reason': 'de qué traslado es',
  'RawMaterialMovement.reference': 'de qué traslado es',
  'RawMaterialMovement.createdBy': 'quien lo pide',
  'StockBatch.depletedAt': 'cuándo se acabó',
}

ensena(
  'dispatch_inter_venue_transfer',
  'dos renglones del mismo insumo: una caja completa para un área y kilos que no alcanzan',
  [
    'venueId',
    'transferId',
    'idempotencyKey',
    'items[].itemId',
    'items[].presentationQuantity',
    'items[].quantity',
    'items[].shortfallReason',
  ],
  async () => {
    const { venueId, owner } = mundo.m
    const de = await insumo(venueId, 'Huevo', [
      [10, 25],
      [30, 30],
    ])
    await prisma.rawMaterialPresentation.create({ data: { rawMaterialId: de.id, venueId, name: 'caja', factorToBase: 20 } })
    const a = await insumo(otra, 'Huevo', [])
    const t = await envio(venueId, otra, [
      { de, a, cajas: 1, area: 'Cafetería' },
      { de, a, quantity: 15 },
    ])
    const pedir = {
      ...{ venueId, transferId: t.id, idempotencyKey: randomUUID() },
      items: [
        { itemId: t.items[0], presentationQuantity: 1 },
        { itemId: t.items[1], quantity: 12, shortfallReason: 'Se rompieron' },
      ],
    }
    // De qué lote salió cada parte: con ese costo la recibe la otra sucursal.
    const parte = (i: number, l: number, quantityDispatched: number, costPerUnit: number): Efecto => ({
      ...{ tabla: 'InterVenueTransferAllocation', es: { itemId: t.items[i], sourceBatchId: de.lotes[l] } },
      a: { quantityDispatched, costPerUnit },
    })
    const renglon = (i: number, a: Fila): Efecto => ({
      ...{ tabla: 'InterVenueTransferItem', es: { id: t.items[i] }, de: { quantityDispatched: 0 }, a },
    })
    return {
      ...{ c: mundo.c, pedir, interno: internoDeSalida, conocidos: [venueId, owner, otra, '$910.00'] },
      mensaje: [
        {
          dice: `Se despacha el traslado ${t.number} de «${await nombreDe(venueId)}» a «Tienda Centro».`,
          guarda: {
            tabla: 'InterVenueTransfer',
            es: { id: t.id, sourceVenueId: venueId, destinationVenueId: otra },
            ...{ de: { dispatchedByStaffId: null }, a: { dispatchedByStaffId: owner } },
          },
        },
        {
          dice: 'Salen 20 kg de «Huevo» (1 de «caja») para «Cafetería».',
          guarda: [
            renglon(0, { quantityDispatched: 20, presentationQuantityDispatched: 1 }),
            ...sale(de, de.lotes[0], 40, 10, 10, 250),
            parte(0, 0, 10, 25),
            parte(0, 1, 10, 30),
          ],
        },
        {
          dice: 'Salen 12 kg de «Huevo»: hoy hay 40 y quedarían 8. Pidieron 15 kg; sale menos por: «Se rompieron».',
          guarda: [
            renglon(1, { quantityDispatched: 12, dispatchShortfallReason: 'Se rompieron' }),
            { tabla: 'RawMaterial', es: { id: de.id }, de: { currentStock: 40 }, a: { currentStock: 8 } },
            parte(1, 1, 12, 30),
            // 10 del segundo lote para la caja y 12 para los kilos.
            { tabla: 'StockBatch', es: { id: de.lotes[1] }, de: { remainingQuantity: 30 }, a: { remainingQuantity: 8 } },
            ...[
              { quantity: -10, previousStock: 30, newStock: 20, costImpact: -300 },
              { quantity: -12, previousStock: 20, newStock: 8, costImpact: -360 },
            ].map(m => ({
              ...{ tabla: 'RawMaterialMovement', es: { batchId: de.lotes[1], venueId, type: 'TRANSFER_OUT', unit: 'KILOGRAM', ...m } },
              a: {},
            })),
          ],
        },
        // 10 × $25 + 22 × $30
        { dice: 'Lo que sale cuesta $910.00.', regla: 'es la suma de lo que cuesta cada salida, que ya se comprobó arriba' },
        {
          dice: 'Queda en camino hasta que lo reciban, y ya no se puede cancelar.',
          guarda: { tabla: 'InterVenueTransfer', es: { id: t.id }, de: { status: 'APPROVED' }, a: { status: 'IN_TRANSIT' } },
        },
      ],
      datos: { change: { transferId: t.id, action: 'DISPATCH', items: pedir.items } },
      contesta: async () => ({
        ok: true,
        transfer: await ficha(t.id),
        message: `Listo: salió el traslado ${t.number} a «Tienda Centro». Salieron 20 kg de «Huevo» (1 de «caja») para «Cafetería». Salieron 12 kg de «Huevo»: quedan 8. Pidieron 15 kg; salió menos por: «Se rompieron».`,
      }),
      alRepetir: { message: `El traslado ${t.number} ya se había despachado; no salió nada otra vez.` },
    }
  },
)

/** 20 kg que pidió esta sucursal: salieron `salen` y llegaron `llegan`. */
const conDiferencia = async (salen: number, llegan: number) => {
  const { venueId, owner } = mundo.m
  const de = await insumo(otra, 'Queso', [[30, 100]])
  const a = await insumo(venueId, 'Queso', [])
  const t = await envio(otra, venueId, [{ de, a, quantity: 20 }])
  const [itemId] = t.items
  const falta = salen < 20 ? { shortfallReason: 'No había más' } : {}
  await dispatchInterVenueTransfer(otra, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity: salen, ...falta }] }, owner)
  await receiveInterVenueTransfer(venueId, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity: llegan }] }, owner)
  return { ...t, itemId, a }
}
const internoDelCierre: Caso['interno'] = {
  'InterVenueTransferVarianceResolution.idempotencyKey': 'la clave de esta petición',
  'InterVenueTransferVarianceResolution.requestHash': 'la clave de esta petición',
  'InterVenueTransferVarianceResolution.resolvedAt': 'cuándo se cerró',
  'InterVenueTransfer.completedAt': 'cuándo terminó',
}

ensena(
  'resolve_inter_venue_transfer_variance',
  'lo que llegó con daños termina el traslado',
  ['venueId', 'transferId', 'idempotencyKey', 'items[].itemId', 'items[].quantity', 'items[].notes', 'notes', 'items[].reason=DAMAGED'],
  async () => {
    const { venueId, owner } = mundo.m
    const t = await conDiferencia(20, 17)
    const pedir = {
      ...{ venueId, transferId: t.id, idempotencyKey: randomUUID(), notes: 'Lo vio el chofer' },
      items: [{ itemId: t.itemId, quantity: 3, reason: 'DAMAGED', notes: 'Venía abierto' }],
    }
    const linea = { tabla: 'InterVenueTransferVarianceLine', es: { itemId: t.itemId } }
    return {
      ...{ c: mundo.c, pedir, interno: internoDelCierre, conocidos: [venueId, owner, otra] },
      mensaje: [
        {
          dice: `Traslado ${t.number} de «Tienda Centro» a «${await nombreDe(venueId)}».`,
          guarda: {
            ...{ tabla: 'InterVenueTransferVarianceResolution', es: { transferId: t.id, resolvedByStaffId: owner } },
            a: {},
          },
        },
        {
          dice: 'Se cierra la diferencia de 3 kg de «Queso» porque llegó con daños y cuesta $300.00.',
          guarda: [
            { ...linea, a: { quantity: 3, reason: 'DAMAGED', costImpact: 300 } },
            {
              ...{ tabla: 'InterVenueTransferItem', es: { id: t.itemId } },
              ...{ de: { quantityVarianceResolved: 0 }, a: { quantityVarianceResolved: 3 } },
            },
          ],
        },
        {
          dice: 'No cambian las existencias de ninguna sucursal.',
          sigueIgual: { tabla: 'RawMaterial', es: { id: t.a.id, currentStock: 17 } },
        },
        {
          dice: 'Con eso el traslado queda terminado, con diferencias.',
          guarda: {
            ...{ tabla: 'InterVenueTransfer', es: { id: t.id } },
            ...{ de: { status: 'PARTIALLY_RECEIVED' }, a: { status: 'COMPLETED_WITH_VARIANCE' } },
          },
        },
        { dice: 'Nota de «Queso»: «Venía abierto».', guarda: { ...linea, a: { notes: 'Venía abierto' } } },
        {
          dice: 'Nota: «Lo vio el chofer».',
          guarda: { tabla: 'InterVenueTransferVarianceResolution', es: { transferId: t.id }, a: { notes: 'Lo vio el chofer' } },
        },
      ],
      datos: { change: { transferId: t.id, action: 'RESOLVE_VARIANCE', items: pedir.items } },
      contesta: async () => ({
        ok: true,
        transfer: await ficha(t.id),
        message:
          'Listo. Se cerró la diferencia de 3 kg de «Queso» porque llegó con daños y cuesta $300.00. No cambiaron las existencias de ninguna sucursal. Con eso el traslado quedó terminado, con diferencias.',
      }),
      alRepetir: { message: 'Esa diferencia ya se había cerrado; no se cerró otra vez.' },
    }
  },
)

ensena(
  'resolve_inter_venue_transfer_variance',
  'lo que no se despachó no cuesta, y todavía falta recibir',
  ['venueId', 'transferId', 'idempotencyKey', 'items[].itemId', 'items[].quantity', 'items[].reason=NOT_DISPATCHED'],
  async () => {
    const { venueId, owner } = mundo.m
    const t = await conDiferencia(18, 15)
    const pedir = {
      ...{ venueId, transferId: t.id, idempotencyKey: randomUUID() },
      items: [{ itemId: t.itemId, quantity: 2, reason: 'NOT_DISPATCHED' }],
    }
    return {
      ...{ c: mundo.c, pedir, interno: internoDelCierre, conocidos: [venueId, owner, otra] },
      mensaje: [
        {
          dice: `Traslado ${t.number} de «Tienda Centro» a «${await nombreDe(venueId)}».`,
          guarda: {
            ...{ tabla: 'InterVenueTransferVarianceResolution', es: { transferId: t.id, resolvedByStaffId: owner } },
            a: {},
          },
        },
        {
          dice: 'Se cierra la diferencia de 2 kg de «Queso» porque no se despachó; quedarían 3 kg por recibir o cerrar.',
          guarda: [
            {
              ...{ tabla: 'InterVenueTransferVarianceLine', es: { itemId: t.itemId } },
              a: { quantity: 2, reason: 'NOT_DISPATCHED', costImpact: 0 },
            },
            {
              ...{ tabla: 'InterVenueTransferItem', es: { id: t.itemId, quantityRequested: 20, quantityReceived: 15 } },
              ...{ de: { quantityVarianceResolved: 0 }, a: { quantityVarianceResolved: 2 } },
            },
          ],
        },
        {
          dice: 'No cambian las existencias de ninguna sucursal.',
          sigueIgual: { tabla: 'RawMaterial', es: { id: t.a.id, currentStock: 15 } },
        },
        {
          dice: 'El traslado sigue abierto.',
          sigueIgual: { tabla: 'InterVenueTransfer', es: { id: t.id, status: 'PARTIALLY_RECEIVED' } },
        },
      ],
      datos: { change: { transferId: t.id, action: 'RESOLVE_VARIANCE', items: pedir.items } },
      contesta: async () => ({
        ok: true,
        transfer: await ficha(t.id),
        message:
          'Listo. Se cerró la diferencia de 2 kg de «Queso» porque no se despachó; quedan 3 kg por recibir o cerrar. No cambiaron las existencias de ninguna sucursal. El traslado sigue abierto.',
      }),
      alRepetir: { message: 'Esa diferencia ya se había cerrado; no se cerró otra vez.' },
    }
  },
)

describe('entre la vista previa y el «sí»', () => {
  const listoParaSalir = async () => {
    const de = await insumo(mundo.m.venueId, 'Harina', [
      [10, 20],
      [10, 30],
    ])
    const a = await insumo(otra, 'Harina', [])
    const t = await envio(mundo.m.venueId, otra, [{ de, a, quantity: 10 }])
    const items = [{ itemId: t.items[0], quantity: 10 }]
    return { de, t, pedir: { venueId: mundo.m.venueId, transferId: t.id, idempotencyKey: randomUUID(), items } }
  }
  const salidas = () => prisma.rawMaterialMovement.count({ where: { venueId: mundo.m.venueId, type: 'TRANSFER_OUT' } })
  const otroLote = (tx: Pick<typeof prisma, 'stockBatch'>, id: string) =>
    tx.stockBatch.update({ where: { id }, data: { status: 'QUARANTINED' } })

  it('en el catálogo certificado, un despacho por kilos dice lo mismo y sale una sola vez', async () => {
    const { pedir } = await listoParaSalir()
    const [alla, aqui] = [
      await mundo.c.certificado!.call('dispatch_inter_venue_transfer', pedir),
      await mundo.c.call('dispatch_inter_venue_transfer', pedir),
    ]
    expect(alla.message).toBe(aqui.message)
    expect(alla.message).toContain('Salen 10 kg de «Harina»')
    const si = { ...alla.confirmationArguments, confirm: true, confirmationToken: alla.confirmationToken }
    expect(await mundo.c.certificado!.call('dispatch_inter_venue_transfer', si)).toMatchObject({ ok: true })
    const salieron = await salidas()
    expect(salieron).toBeGreaterThan(0)
    expect(await mundo.c.certificado!.call('dispatch_inter_venue_transfer', si)).toMatchObject({ ok: true })
    expect(await salidas()).toBe(salieron)
  })

  it('🔴 salida: retuvieron el lote más viejo, saldría a otro costo y se detiene', async () => {
    const { de, pedir } = await listoParaSalir()
    await comprobarQueSeDetiene(mundo.c, 'dispatch_inter_venue_transfer', { pedir, entretanto: () => otroLote(prisma, de.lotes[0]) })
    expect(await salidas()).toBe(0)
  })

  it('🔴 salida: lo retienen justo mientras se guarda y no sale nada', async () => {
    const { de, pedir } = await listoParaSalir()
    const vista = await mundo.c.call('dispatch_inter_venue_transfer', pedir)
    const contesto = await confirmarMientras(mundo.c, 'dispatch_inter_venue_transfer', vista, tx => otroLote(tx as never, de.lotes[0]))
    expect(contesto).toMatchObject({ ok: false, stale: true })
    expect(await salidas()).toBe(0)
  })

  it('🔴 diferencia: llegó una parte y ya no quedaría como se dijo', async () => {
    const t = await conDiferencia(20, 10)
    const items = [{ itemId: t.itemId, quantity: 4, reason: 'LOST_IN_TRANSIT' }]
    await comprobarQueSeDetiene(mundo.c, 'resolve_inter_venue_transfer_variance', {
      pedir: { venueId: mundo.m.venueId, transferId: t.id, idempotencyKey: randomUUID(), items },
      entretanto: () =>
        receiveInterVenueTransfer(
          mundo.m.venueId,
          t.id,
          { idempotencyKey: randomUUID(), items: [{ itemId: t.itemId, quantity: 6 }] },
          mundo.m.owner,
        ),
    })
    expect(await prisma.interVenueTransferVarianceLine.count({ where: { itemId: t.itemId } })).toBe(0)
  })

  it('sin existencia suficiente, la vista previa ya dice que no se puede', async () => {
    const { de, pedir } = await listoParaSalir()
    await prisma.stockBatch.updateMany({ where: { rawMaterialId: de.id }, data: { status: 'QUARANTINED' } })
    expect(await mundo.c.call('dispatch_inter_venue_transfer', pedir)).toMatchObject({
      ok: false,
      error: expect.stringContaining('Harina'),
    })
  })
})
