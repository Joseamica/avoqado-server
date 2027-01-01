import type { Order, Prisma, WorkOrder } from '@prisma/client'
import { libroDeLaOrden } from '@/services/fiscal/libroDeLaOrden'
import { SELECT_RENGLON } from '@/services/fiscal/librosDeOrdenes'
import { mezclaDeLaOrden } from '@/services/fiscal/mezclaDeOrden'
import { NO_ESTA_EN_CURSO } from '@/services/shared/cuentaDeEncargo'
import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import { conEncargo } from '@/services/workOrders/candado'
import { abrirCuentaEnTx, saldoDelEncargo } from '@/services/workOrders/cuenta'
import type { BorradorInput, CrearInput, RenglonInput } from '@/services/workOrders/tipos'
import prisma from '@/utils/prismaClient'
import { cruzar, enEspera, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import { alta, borrador, cuentaDeEncargo, escenarioDeEncargos, mover, pieza } from '../../__helpers__/encargos'

/** Encargos, bloque 1a-2: abrir la cuenta con lo aprobado (R5) y cuánto falta (R6). */
describe('Encargos: abrir la cuenta', () => {
  const { sucursal, persona, cliente, mandar, aprobar, limpiar } = escenarioDeEncargos()
  let venueId = ''
  let staffId = ''
  const actor = () => ({ staffId, verCostos: false, verLiga: false })

  const leer = (id: string) => prisma.workOrder.findUniqueOrThrow({ where: { id } })
  const encargo = async (
    draft: Partial<BorradorInput> = {},
    { sinAprobar = false, donde = venueId, ...cambios }: Partial<CrearInput> & { sinAprobar?: boolean; donde?: string } = {},
  ) => {
    const { id } = await crearEncargo(donde, alta(await cliente(donde), { draft: borrador(draft), ...cambios }), actor())
    if (!sinAprobar) await aprobar(id)
    return leer(id)
  }
  const deRenglones = (lines: RenglonInput[], cambios: Partial<BorradorInput> = {}) => encargo({ pieces: [pieza({ lines })], ...cambios })
  const abrir = (e: WorkOrder) => conEncargo(e.venueId, e.id, { conCuenta: true }, abrirCuentaEnTx)
  const cuantas = (e: WorkOrder) => prisma.order.count({ where: { workOrderId: e.id } })
  const completa = (id: string) =>
    prisma.order.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { sequence: 'asc' } }, orderCustomers: true } })
  const pagada = (e: WorkOrder, total = 100) =>
    cuentaDeEncargo(e, { total, abonos: [{ importe: total, cuando: new Date() }], pagadaEn: new Date() })

  beforeAll(async () => {
    staffId = await persona()
    venueId = await sucursal()
  })
  afterAll(limpiar)

  describe('nace con lo aprobado', () => {
    it('folio, origen, cliente, vendedor y un renglón por cada renglón aprobado, en su orden', async () => {
      const vendedor = await persona(venueId)
      const { id } = await encargo(
        {
          pieces: [
            pieza({
              title: 'Mesa',
              lines: [
                { concept: 'Madera', quantity: 3, unitPrice: 250.5, satProductKey: '56101519', satUnitKey: 'H87' },
                { concept: 'Hechura', quantity: 1.5, unitPrice: 400, satProductKey: '73151500', satUnitKey: 'HUR' },
              ],
            }),
            pieza({ title: 'Banca', lines: [{ concept: 'Hechura', quantity: 1, unitPrice: 0 }] }),
          ],
        },
        { sellerStaffId: vendedor, customerId: await cliente(venueId, { phone: '5550000001' }) },
      )
      const e = await prisma.workOrder.update({ where: { id }, data: { number: 142 } })

      const abierta = await abrir(e)
      const { items, orderCustomers, ...cuenta } = await completa(abierta.id)
      expect(cuenta).toEqual(abierta)
      expect(cuenta).toMatchObject({
        venueId,
        workOrderId: id,
        orderNumber: 'E-0142',
        source: 'DASHBOARD_MANUAL',
        type: 'MANUAL_ENTRY',
        status: 'CONFIRMED',
        paymentStatus: 'PENDING',
        payLater: false,
        contratoDePrecio: 'IVA_INCLUIDO',
        customerId: e.customerId,
        customerName: 'Cliente Prueba',
        customerPhone: '5550000001',
        servedById: vendedor,
        completedAt: null,
      })
      expect(orderCustomers).toMatchObject([{ customerId: e.customerId, isPrimary: true }])
      expect(items.map(i => [i.productName, i.quantity, +i.unitPrice, +i.total, i.satProductKey, i.satUnitKey])).toEqual([
        ['Mesa · Madera', 3, 250.5, 751.5, '56101519', 'H87'],
        ['Mesa · Hechura × 1.5', 1, 600, 600, '73151500', 'HUR'],
        ['Banca · Hechura', 1, 0, 0, null, null],
      ])
      for (const item of items) expect(item).toMatchObject({ categoryName: 'Encargos', productId: null, ivaTratamiento: 'IVA_16' })
      expect([+cuenta.subtotal, +cuenta.taxAmount, +cuenta.total, +cuenta.remainingBalance]).toEqual([1351.5, 0, 1351.5, 1351.5])
      expect(await prisma.payment.count({ where: { orderId: cuenta.id } })).toBe(0)
    })

    it('queda igual a la que arma la fábrica de las demás pruebas, menos el texto del renglón', async () => {
      const e = await encargo()
      const comun = async ({ id }: Order) => {
        const { items, orderCustomers, ...cuenta } = await completa(id)
        await prisma.order.delete({ where: { id } })
        const sin = (fila: object, ...campos: string[]) => Object.fromEntries(Object.entries(fila).filter(([k]) => !campos.includes(k)))
        return {
          cuenta: sin(cuenta, 'id', 'createdAt', 'updatedAt'),
          items: items.map(i => sin(i, 'id', 'orderId', 'productName', 'createdAt', 'updatedAt')),
          clientes: orderCustomers.map(c => sin(c, 'id', 'orderId', 'addedAt', 'createdAt', 'updatedAt')),
        }
      }
      expect(await comun(await abrir(e))).toEqual(await comun(await cuentaDeEncargo(e, { total: 100 })))
    })

    // $316.64 = 3 × $33.33 + 1.5 × $99.99 + 0.3333 × $200.01, cada renglón redondeado al centavo.
    it.each([
      ['IVA_16', 27297, 4367],
      ['IVA_8', 29319, 2345],
      ['IVA_0', 31664, 0],
      ['EXENTO', 31664, 0],
    ] as const)('%s: subtotal, impuesto y total cuadran al centavo', async (ivaTratamiento, baseCents, ivaCents) => {
      const e = await deRenglones(
        [
          { concept: 'Uno', quantity: 3, unitPrice: 33.33 },
          { concept: 'Dos', quantity: 1.5, unitPrice: 99.99 },
          { concept: 'Tres', quantity: 0.3333, unitPrice: 200.01 },
        ],
        { ivaTratamiento },
      )
      const { items, ...cuenta } = await completa((await abrir(e)).id)
      expect(items.map(i => +i.total)).toEqual([99.99, 149.99, 66.66])
      for (const i of items) expect([+i.unitPrice.mul(i.quantity), +i.taxAmount]).toEqual([+i.total, 0])
      expect([+cuenta.subtotal, +cuenta.taxAmount, +cuenta.total]).toEqual([316.64, 0, 316.64])

      // El desglose con que sale en los reportes de IVA y en el estado de resultados al cobrarse.
      const renglones = await prisma.orderItem.findMany({ where: { orderId: cuenta.id }, select: SELECT_RENGLON })
      const cobro = { id: 'cobro', type: null, amountCents: 31664 }
      expect(libroDeLaOrden(mezclaDeLaOrden(renglones, cuenta), [cobro]).get('cobro')).toMatchObject({
        netCents: baseCents,
        taxCents: ivaCents,
        porTratamiento: { [ivaTratamiento]: { baseCents, ivaCents } },
        aproximada: false,
      })
    })

    it('un cambio que el cliente no ha aprobado no entra', async () => {
      const e = await encargo()
      await guardarBorrador(
        venueId,
        e.id,
        { expectedVersion: e.version, draft: borrador({ ivaTratamiento: 'IVA_0', pieces: [pieza({ title: 'Otra' })] }) },
        actor(),
      )
      await mandar(e.id)
      const { items } = await completa((await abrir(await leer(e.id))).id)
      expect(items).toMatchObject([{ productName: 'Pieza · Trabajo', ivaTratamiento: 'IVA_16' }])
    })
  })

  describe('una sola', () => {
    it('dos a la vez: la segunda espera y usa la misma', async () => {
      const e = await deRenglones([{ concept: 'Trabajo', quantity: 2, unitPrice: 50 }])
      const [una, otra] = await cruzar(
        prisma,
        () => abrir(e),
        () => abrir(e),
        /"WorkOrder".*FOR UPDATE/,
      )
      expect(otra).toEqual(una)
      expect(await cuantas(e)).toBe(1)
      expect((await completa(una.id)).items).toHaveLength(1)
    })

    it('si otro la crea sin tomar el encargo y se traban, se repite y usa la del otro', async () => {
      const e = await encargo()
      let otro: Promise<Order> | undefined
      const abierta = await conEncargo(venueId, e.id, { conCuenta: true }, async (tx, tomado, cuenta) => {
        if (!otro) {
          // Postgres corta al primero que nota que se trabaron: así es siempre esta transacción, y la del otro sigue.
          await tx.$executeRaw`SET LOCAL deadlock_timeout = '10ms'`
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          otro = enEspera(cuentaDeEncargo(e, { total: 100 }))
          expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /INSERT INTO .*"Order"/ })).not.toBeNull()
        }
        return abrirCuentaEnTx(tx, tomado, cuenta)
      })
      expect(abierta).toEqual(await otro)
      expect(await cuantas(e)).toBe(1)
    })

    it('si el cobro falló después de abrirla, nadie la ve y el siguiente intento usa ésa', async () => {
      const e = await encargo()
      const { id } = await abrir(e)
      expect(await prisma.order.count({ where: { id, AND: [NO_ESTA_EN_CURSO] } })).toBe(0)
      expect((await abrir(e)).id).toBe(id)
      expect(await cuantas(e)).toBe(1)
    })

    it('con abonos, tal cual está; y también la entregada debiendo', async () => {
      const e = await encargo()
      const conAbono = await cuentaDeEncargo(e, { total: 100, abonos: [{ importe: 30, cuando: new Date() }] })
      expect(await abrir(e)).toEqual(conAbono)
      const otro = await encargo()
      const fiada = await cuentaDeEncargo(otro, { total: 100, fiada: true })
      expect(await abrir(otro)).toEqual(fiada)
    })
  })

  describe('no se abre', () => {
    const noAbre = async (e: WorkOrder, error: object, habia = 0) => {
      await expect(abrir(e)).rejects.toMatchObject(error)
      expect(await cuantas(e)).toBe(habia)
    }

    it('sin aprobar', async () => {
      const e = await encargo({}, { sinAprobar: true })
      await noAbre(e, { statusCode: 400, message: 'Este encargo todavía no está aprobado: no hay nada que cobrar.' })
      await mandar(e.id)
      await noAbre(await leer(e.id), { statusCode: 400 })
    })

    it('de $0', async () => {
      const e = await deRenglones([{ concept: 'Garantía', quantity: 1, unitPrice: 0 }])
      await noAbre(e, { statusCode: 400, message: 'Este encargo es de $0: no hay nada que cobrar.' })
    })

    it('si la que tuvo ya se cerró: cobraría todo otra vez', async () => {
      const e = await encargo()
      const { id } = await pagada(e)
      const error = { statusCode: 400, message: 'Este encargo ya no debe nada: no hay nada que cobrar.' }
      await noAbre(e, error, 1)
      await prisma.order.update({ where: { id }, data: { paymentStatus: 'REFUNDED' } })
      await noAbre(e, error, 1)
    })

    it('en una sucursal con las ventas apagadas, con el mismo 403 de siempre', async () => {
      const donde = await sucursal()
      const e = await encargo({}, { donde })
      await prisma.venue.update({ where: { id: donde }, data: { salesEnabled: false } })
      await noAbre(e, { statusCode: 403, code: 'VENUE_SALES_DISABLED' })
    })
  })

  describe('cuánto falta', () => {
    const saldo = async (e: WorkOrder) => {
      const { acordado, recibido, falta } = await saldoDelEncargo(prisma, e)
      return [+acordado, +recibido, +falta]
    }
    const lunes = new Date('2026-11-02T18:00:00.000Z')
    const devolver = (orderId: string, amount: number, vuelveADeberse: boolean) =>
      prisma.payment.create({
        data: {
          venueId,
          orderId,
          type: 'REFUND',
          amount: -amount,
          reopenedAmount: vuelveADeberse ? amount : null,
          netAmount: -amount,
          feePercentage: 0,
          feeAmount: 0,
          method: 'CASH',
          fundsFlow: 'CASH_DRAWER',
          status: 'COMPLETED',
        } satisfies Prisma.PaymentUncheckedCreateInput,
      })

    it('sin cuenta, todo lo aprobado; sin aprobar, nada', async () => {
      const e = await deRenglones([{ concept: 'Trabajo', quantity: 1, unitPrice: 1000 }])
      expect(await saldo(e)).toEqual([1000, 0, 1000])
      expect(await saldo(await encargo({}, { sinAprobar: true }))).toEqual([0, 0, 0])
      await expect(saldo({ ...e, venueId: await sucursal() })).rejects.toMatchObject({ code: 'P2025' })
    })

    it('con una sin cerrar, su saldo: la propina no cuenta y lo devuelto vuelve a deberse', async () => {
      const e = await deRenglones([{ concept: 'Trabajo', quantity: 1, unitPrice: 1000 }])
      await abrir(e)
      expect(await saldo(e)).toEqual([1000, 0, 1000])
      await prisma.order.deleteMany({ where: { workOrderId: e.id } })

      const { id } = await cuentaDeEncargo(e, { total: 1000, abonos: [{ importe: 300, cuando: lunes, propina: 50 }] })
      expect(await saldo(e)).toEqual([1000, 300, 700])
      await devolver(id, 100, true)
      expect(await saldo(e)).toEqual([1000, 200, 800])
    })

    it('todas cerradas, $0; y con otra abierta después, sólo lo de ésa', async () => {
      const e = await deRenglones([{ concept: 'Trabajo', quantity: 1, unitPrice: 1000 }])
      const { id } = await pagada(e, 800)
      expect(await saldo(e)).toEqual([1000, 800, 0])
      await devolver(id, 100, false)
      expect(await saldo(e)).toEqual([1000, 700, 0])
      await cuentaDeEncargo(e, { total: 200, abonos: [{ importe: 50, cuando: lunes }] })
      expect(await saldo(e)).toEqual([1000, 750, 150])
    })

    it('devuelto entero un cobro con propina: recibido $0, y no menos la propina', async () => {
      const e = await deRenglones([{ concept: 'Trabajo', quantity: 1, unitPrice: 1000 }])
      const cobro = { importe: 1000, propina: 100, cuando: lunes }
      const cuenta = await cuentaDeEncargo(e, { total: 1000, abonos: [cobro], pagadaEn: lunes })
      expect(await saldo(e)).toEqual([1000, 1000, 0])
      await mover(cuenta, -1000, lunes, { tipAmount: -100, netAmount: -1100 })
      expect(await saldo(e)).toEqual([1000, 0, 0])
    })

    it('lo recibido antes de usar Avoqado ya no se debe, y no es algo que se recibió aquí', async () => {
      const e = await deRenglones([{ concept: 'Trabajo', quantity: 1, unitPrice: 1000 }])
      const conAntes = (receivedBefore: number) => prisma.workOrder.update({ where: { id: e.id }, data: { receivedBefore } })
      await conAntes(300)
      expect(await saldo(e)).toEqual([1000, 0, 700])
      await conAntes(1200)
      expect(await saldo(e)).toEqual([1000, 0, 0])
    })
  })
})
