import { randomUUID } from 'crypto'
import type { IvaTratamiento } from '@prisma/client'
import { liberarSellosDe, sellarRenglones } from '@/services/fiscal/sellosIva'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { conEncargo } from '@/services/workOrders/candado'
import { abrirCuentaEnTx } from '@/services/workOrders/cuenta'
import prisma from '@/utils/prismaClient'
import { alta, borrador, escenarioDeEncargos } from '../../__helpers__/encargos'

/**
 * Cancelar o reintentar una factura suelta sus renglones. El que tiene producto vuelve a seguirlo; el que no, conserva su IVA: en nulo
 * se volvería a facturar al 16 %.
 */
describe('Encargos: el IVA de la cuenta al soltar su factura', () => {
  const { sucursal, persona, cliente, aprobar, limpiar } = escenarioDeEncargos()
  let venueId = ''
  let staffId = ''
  let fiscalEmisorId = ''
  let productId = ''

  beforeAll(async () => {
    staffId = await persona()
    venueId = await sucursal()
    fiscalEmisorId = (
      await prisma.fiscalEmisor.create({
        data: { venueId, rfc: 'AAA010101AAA', legalName: 'ITEST', regimenFiscal: '601', lugarExpedicion: '01000' },
      })
    ).id
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'ITEST', slug: 'itest' } })
    productId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'ITEST', sku: 'itest', price: 100 } })).id
  })
  afterAll(async () => {
    if (venueId) {
      await prisma.orderItemSelloIva.deleteMany({ where: { orderItem: { order: { venueId } } } })
      await prisma.cfdi.deleteMany({ where: { venueId } })
      await prisma.fiscalEmisor.deleteMany({ where: { venueId } })
    }
    await limpiar()
  })

  const renglon = (id: string) =>
    prisma.orderItem.findUniqueOrThrow({ where: { id }, select: { ivaTratamiento: true, sellosIva: { select: { cfdiId: true } } } })

  /** Factura el renglón con ese IVA. */
  const facturar = async (orderId: string, orderItemId: string, tratamiento: IvaTratamiento) => {
    const { id: cfdiId } = await prisma.cfdi.create({
      data: {
        venueId,
        fiscalEmisorId,
        orderId,
        flow: 'STAFF_B',
        protocoloIva: 1,
        receptorRfc: 'XAXX010101000',
        receptorNombre: 'PÚBLICO EN GENERAL',
        receptorRegimen: '616',
        receptorCp: '01000',
        usoCfdi: 'S01',
        formaPago: '01',
        metodoPago: 'PUE',
        subtotalCents: 10000,
        taxCents: 0,
        totalCents: 10000,
      },
    })
    await prisma.$transaction(tx => sellarRenglones(tx, { cfdiId, intento: 1, renglones: [{ orderItemId, tratamiento }] }))
    expect(await renglon(orderItemId)).toEqual({ ivaTratamiento: tratamiento, sellosIva: [{ cfdiId }] })
    return cfdiId
  }
  const soltar = (cfdiId: string) => prisma.$transaction(tx => liberarSellosDe(tx, cfdiId))

  /** Una venta normal con un renglón de ese producto. */
  const venta = async () => {
    const { id, items } = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `ITEST-${randomUUID()}`,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        items: { create: { productId, productName: 'ITEST', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 } },
      },
      include: { items: true },
    })
    return { orderId: id, itemId: items[0].id }
  }

  it('🔴 el de un encargo exento sigue exento, sin sellos, y se vuelve a facturar igual', async () => {
    const { id } = await crearEncargo(venueId, alta(await cliente(venueId), { draft: borrador({ ivaTratamiento: 'EXENTO' }) }), {
      staffId,
      verCostos: false,
      verLiga: false,
    })
    await aprobar(id)
    const { id: orderId } = await conEncargo(venueId, id, { conCuenta: true }, abrirCuentaEnTx)
    const { id: itemId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId } })

    expect(await soltar(await facturar(orderId, itemId, 'EXENTO'))).toEqual({ liberados: 1 })
    expect(await renglon(itemId)).toEqual({ ivaTratamiento: 'EXENTO', sellosIva: [] })
    await facturar(orderId, itemId, 'EXENTO')
  })

  it('con producto vuelve a nulo: manda otra vez su producto', async () => {
    const { orderId, itemId } = await venta()
    await soltar(await facturar(orderId, itemId, 'EXENTO'))
    expect(await renglon(itemId)).toEqual({ ivaTratamiento: null, sellosIva: [] })
  })

  it('🔴 si su producto se borró, conserva lo que se facturó', async () => {
    const { orderId, itemId } = await venta()
    const cfdiId = await facturar(orderId, itemId, 'EXENTO')
    // Como lo dejaba borrar el producto (`ON DELETE SET NULL`); desde el 29-sep la base no deja borrar uno con ventas.
    await prisma.orderItem.update({ where: { id: itemId }, data: { productId: null } })
    await soltar(cfdiId)
    expect(await renglon(itemId)).toEqual({ ivaTratamiento: 'EXENTO', sellosIva: [] })
  })
})
