/**
 * 🔴 DINERO, contra PostgreSQL real — hz:bbceb700:D9: el cobro por servicio que se pone solo «desde N personas», ahora que el DUEÑO ya
 * puede darlo de alta.
 *
 * - Lo que una persona quitó de una cuenta no vuelve solo (tampoco si lo había puesto a mano), ni en las cuentas que salen de ella.
 * - Crear, cambiar o reactivar la regla sólo cuenta para las cuentas que se abren después: a una mesa que ya está comiendo ni le pone el
 *   cargo ni se lo quita.
 *
 * La mesa es la Mesa 4 de `mesaSeparada` sin cupón: $250 + 10 % = $275, con 6 personas y la regla «desde 6».
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import {
  getOrder as cuentaDelPos,
  mergeOrders,
  splitOrderBySeat,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import {
  applyServiceCharge,
  listOrderServiceCharges,
  removeServiceCharge,
  syncAutomaticServiceCharges,
} from '@/services/mobile/service-charge.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { cobrosQueNoVuelvenEnTx } from '@/services/shared/cargoPorRenglones'
import { addItemsToOrder, getOrder as cuentaDeLaTerminal } from '@/services/tpv/order.tpv.service'
import { cuentaAparteParaRondaTardia } from '@/services/tpv/table.tpv.service'
import { updateServiceCharge } from '@/services/dashboard/serviceCharge.dashboard.service'
import { borrarLasMesas, dinero, mesa4, recalcular, renglon } from '@tests/__helpers__/mesaSeparada'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

jest.setTimeout(180_000)
afterAll(borrarLasMesas)

type Mesa = Awaited<ReturnType<typeof mesa4>>
const total = async (orderId: string) => Number((await dinero(orderId)).total)
const cargos = (orderId: string) => prisma.orderServiceCharge.findMany({ where: { orderId } })
const reglaDe = (m: Mesa) => prisma.serviceCharge.findFirstOrThrow({ where: { venueId: m.venueId } })
const quitar = async (m: Mesa, orderId = m.orderId) => removeServiceCharge(m.venueId, orderId, (await cargos(orderId))[0].id, m.staffId)
/** La siguiente ronda con red del POS: revisa el cargo por personas. */
const revisar = (m: Mesa, orderId = m.orderId) => syncAutomaticServiceCharges(m.venueId, orderId)
const cambiarRegla = async (m: Mesa, cambios: Parameters<typeof updateServiceCharge>[3]) => {
  const r = await reglaDe(m)
  await updateServiceCharge(m.venueId, r.id, r.updatedAt, cambios, m.staffId)
}
const mesa = () => mesa4({ conCupon: false })

describe('«Quitar» se respeta', () => {
  it('las dos apps ven un cargo que se puede quitar, aunque se haya puesto solo', async () => {
    const m = await mesa()
    expect((await cargos(m.orderId))[0].isAutomatic).toBe(true)
    expect((await cuentaDelPos(m.venueId, m.orderId)).serviceCharges).toMatchObject([{ isAutomatic: false }])
    expect(await cuentaDeLaTerminal(m.venueId, m.orderId)).toMatchObject({ serviceCharges: [{ isAutomatic: false }] })
    expect(await listOrderServiceCharges(m.venueId, m.orderId)).toMatchObject([{ isAutomatic: false }])
  })

  it('una mesa abierta sin red antes de crear la regla no la recibe, ni la cuenta que sale de ella', async () => {
    const m = await mesa()
    const r = await reglaDe(m)
    await prisma.orderServiceCharge.deleteMany({ where: { orderId: m.orderId } })
    // La cuenta llegó al SERVIDOR después de la regla, pero en el aparato se abrió antes.
    await prisma.order.update({
      where: { id: m.orderId },
      data: { createdAt: new Date(r.updatedAt.getTime() + 60_000), clientCreatedAt: new Date(r.updatedAt.getTime() - 60_000) },
    })
    await revisar(m)
    expect(await cargos(m.orderId)).toEqual([])
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: m.orderId } })
    expect(await cobrosQueNoVuelvenEnTx(prisma, m.venueId, cuenta)).toEqual([r.id])

    // Control: sin la hora del aparato, sí le toca.
    await prisma.order.update({ where: { id: m.orderId }, data: { clientCreatedAt: null } })
    await revisar(m)
    expect(await cargos(m.orderId)).toHaveLength(1)
  })

  it('quitado, no vuelve con la siguiente ronda ni al corregir las personas', async () => {
    const m = await mesa()
    await quitar(m)
    expect(await total(m.orderId)).toBe(250)
    await revisar(m)
    await updateOrderDetails(m.venueId, m.orderId, { covers: 2 })
    await updateOrderDetails(m.venueId, m.orderId, { covers: 8 })
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: m.orderId } })
    const bebidas = await prisma.menuCategory.create({ data: { venueId: m.venueId, name: 'Bebidas', slug: randomUUID() } })
    const producto = await prisma.product.create({
      data: { venueId: m.venueId, categoryId: bebidas.id, name: 'Agua', sku: randomUUID(), price: 20 },
    })
    await addItemsToOrder(m.venueId, m.orderId, [{ productId: producto.id, quantity: 1 }], version, true, undefined, undefined, {
      sincronizarCargosAutomaticos: true,
    })
    expect(await cargos(m.orderId)).toEqual([])
    expect(await total(m.orderId)).toBe(270)
  })

  it('el que se puso a mano y se quitó tampoco vuelve solo; a mano sí se puede volver a poner', async () => {
    const m = await mesa()
    const regla = await reglaDe(m)
    await quitar(m)
    await applyServiceCharge(m.venueId, m.orderId, regla.id, m.staffId)
    expect(await total(m.orderId)).toBe(275)
    await prisma.order.update({ where: { id: m.orderId }, data: { cobrosPorServicioQuitados: [] } })
    await quitar(m)
    await revisar(m)
    expect(await total(m.orderId)).toBe(250)
  })

  it('bajar las personas lo sigue quitando solo, y al volver a subir vuelve', async () => {
    const m = await mesa()
    await updateOrderDetails(m.venueId, m.orderId, { covers: 2 })
    expect(await total(m.orderId)).toBe(250)
    await updateOrderDetails(m.venueId, m.orderId, { covers: 6 })
    expect(await total(m.orderId)).toBe(275)
  })
})

describe('Las cuentas que salen de ésa lo heredan', () => {
  it('separar', async () => {
    const m = await mesa()
    await quitar(m)
    const nueva = (await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)).created.id
    await revisar(m, nueva)
    await revisar(m)
    expect([await total(m.orderId), await total(nueva)]).toEqual([160, 90])
  })

  it('quitarlo en la cuenta separada y tocar «Deshacer»: se niega y ninguna cuenta cambia', async () => {
    const m = await mesa()
    const nueva = (await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)).created.id
    await removeServiceCharge(m.venueId, nueva, (await cargos(nueva))[0].id, m.staffId)
    const antes = [await total(m.orderId), await total(nueva)]
    await expect(mergeOrders(m.venueId, m.orderId, nueva, m.staffId, { porCuenta: true, deshacerSeparacion: true })).rejects.toMatchObject({
      statusCode: 409,
    })
    expect([await total(m.orderId), await total(nueva)]).toEqual(antes)
  })

  it('dividir por puesto: con el cargo puesto se rechaza (cobraría de menos); ya quitado, se divide y no vuelve', async () => {
    const m = await mesa()
    await prisma.orderItem.update({ where: { id: m.tacos }, data: { seat: 1 } })
    await prisma.orderItem.update({ where: { id: m.refresco }, data: { seat: 2 } })
    await prisma.orderItem.update({ where: { id: m.pozole }, data: { seat: 2 } })
    await expect(splitOrderBySeat(m.venueId, m.orderId, m.staffId)).rejects.toThrow(/separa los productos en otra cuenta/i)
    expect(await total(m.orderId)).toBe(275)
    await quitar(m)
    const asiento2 = (await splitOrderBySeat(m.venueId, m.orderId, m.staffId)).created[0].id
    await updateOrderDetails(m.venueId, asiento2, { covers: 6 })
    expect([await total(m.orderId), await total(asiento2)]).toEqual([120, 130])
  })

  it('la cuenta aparte de una ronda sin red que llega tarde', async () => {
    const m = await mesa()
    await quitar(m)
    await prisma.order.update({ where: { id: m.orderId }, data: { status: 'COMPLETED', paymentStatus: 'PAID' } })
    const aparte = await cuentaAparteParaRondaTardia({
      venueId: m.venueId,
      tableId: m.tableId,
      staffId: m.staffId,
      covers: 6,
      cuentaPedida: m.orderId,
      aparato: 'tablet-1',
      dentroDeLaTx: async () => undefined,
    })
    await renglon(aparte.orderId, 'Postre', 100, 0, 9)
    await recalcular(aparte.orderId)
    await revisar(m, aparte.orderId)
    expect(await total(aparte.orderId)).toBe(100)
  })

  it('juntar: lo quitado en cualquiera de las dos no vuelve; el que traía el grupo grande se conserva', async () => {
    const otra = async (m: Mesa, covers: number) => {
      const id = (
        await prisma.order.create({
          data: {
            venueId: m.venueId,
            tableId: m.tableId,
            orderNumber: randomUUID(),
            servedById: m.staffId,
            covers,
            subtotal: 100,
            taxAmount: 0,
            total: 100,
            contratoDePrecio: 'IVA_INCLUIDO',
          },
          select: { id: true },
        })
      ).id
      await renglon(id, 'Postre', 100, 0, 9)
      return id
    }
    const con = await mesa()
    const chica = await otra(con, 2)
    await mergeOrders(con.venueId, chica, con.orderId, con.staffId)
    expect(await total(chica)).toBe(385) // ($250 + $100) + 10 %
    await revisar(con, chica)
    expect(await total(chica)).toBe(385) // y la siguiente ronda no se lo quita

    const sin = await mesa()
    const destino = await otra(sin, 6)
    await quitar(sin)
    await mergeOrders(sin.venueId, destino, sin.orderId, sin.staffId)
    await revisar(sin, destino)
    expect(await total(destino)).toBe(350)
  })
})

describe('Cambiar el catálogo no toca las mesas que ya están abiertas', () => {
  it.each([
    ['subir «desde N personas»', { autoApplyMinCovers: 8 }],
    ['cambiar el %', { value: 15 }],
    ['volverlo sólo a mano', { autoApplyMinCovers: null }],
    ['apagarlo', { active: false }],
  ])('%s: la mesa conserva su 10 %%', async (_que, cambios) => {
    const m = await mesa()
    await cambiarRegla(m, cambios)
    await revisar(m)
    expect(await total(m.orderId)).toBe(275)
  })

  it('una regla nueva no le cae a la mesa que ya estaba comiendo ni a la que se separa de ella; sí a la siguiente', async () => {
    const m = await mesa()
    await quitar(m)
    await prisma.serviceCharge.deleteMany({ where: { venueId: m.venueId } })
    await prisma.serviceCharge.create({
      data: { venueId: m.venueId, name: 'Nueva', type: 'PERCENTAGE', value: 10, autoApplyMinCovers: 6 },
    })
    await revisar(m)
    const separada = (await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)).created.id
    await revisar(m, separada)
    expect([await total(m.orderId), await total(separada)]).toEqual([160, 90])

    const siguiente = await prisma.order.create({
      data: {
        venueId: m.venueId,
        orderNumber: randomUUID(),
        covers: 6,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        contratoDePrecio: 'IVA_INCLUIDO',
      },
      select: { id: true },
    })
    await renglon(siguiente.id, 'Tacos', 100, 0, 1)
    await revisar(m, siguiente.id)
    expect(await total(siguiente.id)).toBe(110)
  })
})

describe('Sin red: el MESERO lo agrega a mano y sube después', () => {
  const subir = async (m: Mesa, serviceChargeId: string) => {
    await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } }) // negocio de prueba: sin candado de plan
    return (
      await processIntents({
        venueId: m.venueId,
        staffId: m.staffId,
        deviceId: 'tablet-1',
        authorizeIntent: () => true,
        intents: [
          {
            id: randomUUID(),
            type: 'APPLY_SERVICE_CHARGE',
            payload: { orderId: m.orderId, serviceChargeId },
            createdAtLocal: Date.now(),
          },
        ],
      })
    )[0]
  }

  it('si al subir ya se había puesto solo, el toque queda hecho: ni se rechaza ni se cobra dos veces', async () => {
    const m = await mesa()
    expect((await subir(m, (await reglaDe(m)).id)).status).toBe('ACKED')
    expect(await total(m.orderId)).toBe(275)
  })

  it('si el DUEÑO lo apagó mientras tanto, lo que el MESERO ya le dijo al cliente entra', async () => {
    const m = await mesa()
    const regla = await reglaDe(m)
    await quitar(m)
    await cambiarRegla(m, { active: false })
    expect((await subir(m, regla.id)).status).toBe('ACKED')
    expect(await total(m.orderId)).toBe(275)
  })
})
