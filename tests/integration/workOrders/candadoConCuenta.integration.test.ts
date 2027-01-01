import { OrderStatus, PaymentStatus, type Order, type WorkOrder } from '@prisma/client'
import logger from '@/config/logger'
import { lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { conEncargo } from '@/services/workOrders/candado'
import prisma from '@/utils/prismaClient'
import { REINTENTO_POR_INTERBLOQUEO } from '@/utils/serializableRetry'
import { aTiempo, cruzar, enEspera, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import { alta, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'

/**
 * Encargos, bloque 1a-2: la cuenta se toma ANTES que el encargo (R11), porque un cobro ya la tiene cuando le toca pedirlo. Cada cruce se
 * comprueba en Postgres.
 */
describe('Encargos: la cuenta primero', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  const POR_EL_ENCARGO = /"WorkOrder".*FOR UPDATE/
  let venueId = ''
  let staffId = ''

  const encargo = async () => {
    const { id } = await crearEncargo(venueId, alta(await cliente(venueId)), { staffId, verCostos: false, verLiga: false })
    return prisma.workOrder.findUniqueOrThrow({ where: { id } })
  }
  const pagada = (e: WorkOrder) => cuentaDeEncargo(e, { total: 100, abonos: [{ importe: 100, cuando: new Date() }], pagadaEn: new Date() })
  /** Entra por `conCuenta` y anota con qué cuenta le tocó correr cada vez; la que recibe ya está tomada: nadie más la puede tomar. */
  const entrar = (e: WorkOrder) => {
    const vistas: (string | null)[] = []
    const fin = conEncargo(venueId, e.id, { conCuenta: true }, async (_tx, tomado, cuenta) => {
      expect(tomado.id).toBe(e.id)
      vistas.push(cuenta?.id ?? null)
      expect(await prisma.$queryRaw`SELECT 1 FROM "Order" WHERE id = ${cuenta?.id} FOR UPDATE SKIP LOCKED`).toEqual([])
      return cuenta
    })
    return { vistas, fin: enEspera(fin) }
  }

  beforeAll(async () => {
    staffId = await persona()
    venueId = await sucursal()
  })
  afterAll(limpiar)

  it('quien ya tiene la cuenta puede pedir el encargo mientras otro entra por `conCuenta`: ninguna se traba', async () => {
    const e = await encargo()
    const { id: cuentaId } = await cuentaDeEncargo(e, { total: 100 })
    const intentos = REINTENTO_POR_INTERBLOQUEO.intentos
    REINTENTO_POR_INTERBLOQUEO.intentos = 1 // sin repetir: si se traban, una truena
    try {
      let otra!: ReturnType<typeof entrar>
      await prisma.$transaction(
        async tx => {
          await lockExistingOrderForPayment(tx, { venueId, orderId: cuentaId })
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          otra = entrar(e)
          expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"Order"/ })).not.toBeNull()
          await aTiempo(tx.$queryRaw`SELECT 1 FROM "WorkOrder" WHERE id = ${e.id} FOR UPDATE`, 5_000, 'el encargo lo tiene la otra')
        },
        { timeout: 30_000 },
      )
      expect((await otra.fin)?.id).toBe(cuentaId)
      expect(otra.vistas).toEqual([cuentaId])
    } finally {
      REINTENTO_POR_INTERBLOQUEO.intentos = intentos
    }
  })

  it('si entre buscar y tomar nació otra cuenta, repite y entrega ésa', async () => {
    const e = await encargo()
    let otra!: ReturnType<typeof entrar>
    const [nueva] = await cruzar(
      prisma,
      () => cuentaDeEncargo(e, { total: 100 }),
      () => (otra = entrar(e)).fin,
      POR_EL_ENCARGO,
    )
    expect((await otra.fin)?.id).toBe(nueva.id)
    expect(otra.vistas).toEqual([nueva.id])
  })

  it('si entre buscar y tomar se pagó la que había, repite y entrega que ya no hay', async () => {
    const e = await encargo()
    const { id } = await cuentaDeEncargo(e, { total: 100 })
    let otra!: ReturnType<typeof entrar>
    await cruzar(
      prisma,
      () => prisma.$transaction(tx => tx.order.update({ where: { id }, data: { paymentStatus: 'PAID', status: 'COMPLETED' } })),
      () => (otra = entrar(e)).fin,
      /"Order"/,
    )
    expect(await otra.fin).toBeNull()
    expect(otra.vistas).toEqual([null])
  })

  describe('si el índice único salta de todos modos', () => {
    /** Abre otra cuenta cuando no ve ninguna sin cerrar, como hará el adicional de un encargo ya pagado. */
    const abrirOtra = (e: WorkOrder, vistas: (string | null)[]) =>
      conEncargo(venueId, e.id, { conCuenta: true }, async (tx, _encargo, cuenta): Promise<Order> => {
        vistas.push(cuenta?.id ?? null)
        return (
          cuenta ??
          tx.order.create({
            data: { venueId, workOrderId: e.id, contratoDePrecio: 'IVA_INCLUIDO', subtotal: 50, taxAmount: 0, total: 50 },
          })
        )
      })

    it('porque un reembolso reabrió la pagada, se repite entera y encuentra ésa', async () => {
      const e = await encargo()
      const { id } = await pagada(e)
      const vistas: (string | null)[] = []
      const [, cuenta] = await cruzar(
        prisma,
        () => prisma.$transaction(tx => tx.order.update({ where: { id }, data: { paymentStatus: 'PARTIAL', status: 'CONFIRMED' } })),
        () => abrirOtra(e, vistas),
        /INSERT INTO .*"Order"/,
      )
      expect(cuenta.id).toBe(id)
      expect(vistas).toEqual([null, id])
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(1)
    })

    it('se rinde a la cuarta con el aviso de siempre y deja el choque en el registro; otro choque no se repite', async () => {
      const aviso = jest.spyOn(logger, 'warn')
      const deEsteEncargo = () => (aviso.mock.calls as unknown[][]).filter(([, meta]) => (meta as { id?: string } | undefined)?.id === e.id)
      const e = await encargo()
      await cuentaDeEncargo(e, { total: 100 })
      let veces = 0
      const otraDeTodosModos = conEncargo(venueId, e.id, { conCuenta: true }, async tx => {
        veces++
        await tx.order.create({
          data: { venueId, workOrderId: e.id, contratoDePrecio: 'IVA_INCLUIDO', subtotal: 50, taxAmount: 0, total: 50 },
        })
      })
      await expect(otraDeTodosModos).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CHANGED' })
      expect(veces).toBe(4)
      expect(deEsteEncargo()).toEqual([
        [expect.stringContaining('conEncargo'), { venueId, id: e.id, error: expect.objectContaining({ code: 'P2002' }) }],
      ])

      veces = 0
      const repetida = conEncargo(venueId, e.id, { conCuenta: true }, async tx => {
        veces++
        const version = await tx.workOrderQuote.findFirstOrThrow({ where: { workOrderId: e.id } })
        await tx.workOrderQuote.create({ data: { ...version, id: undefined } })
      })
      await expect(repetida).rejects.toMatchObject({ code: 'P2002' })
      expect(veces).toBe(1)
      expect(deEsteEncargo()).toHaveLength(1)
    })
  })

  it('lo que ve sin cerrar es exactamente lo que cuida el índice único', async () => {
    for (const paymentStatus of Object.values(PaymentStatus))
      for (const status of Object.values(OrderStatus)) {
        const e = await encargo()
        const { id } = await cuentaDeEncargo(e, { total: 100, fiada: true })
        await prisma.$transaction([
          prisma.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`,
          prisma.order.update({ where: { id }, data: { paymentStatus, status } }),
        ])
        const cabeOtra = await cuentaDeEncargo(e, { total: 50 }).then(
          () => true,
          error => {
            expect(error).toMatchObject({ code: 'P2002' })
            return false
          },
        )
        if (cabeOtra) await prisma.order.deleteMany({ where: { workOrderId: e.id, id: { not: id } } })
        expect([paymentStatus, status, (await entrar(e).fin)?.id ?? null]).toEqual([paymentStatus, status, cabeOtra ? null : id])
      }
  })

  it('sin pedirla, el encargo se toma aunque alguien tenga su cuenta', async () => {
    const e = await encargo()
    const { id } = await cuentaDeEncargo(e, { total: 100 })
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM "Order" WHERE id = ${id} FOR UPDATE`
      const sinPedirla = conEncargo(venueId, e.id, {}, async (_tx, tomado) => tomado.id)
      expect(await aTiempo(sinPedirla, 4_000, 'esperó la cuenta')).toBe(e.id)
    })
  })
})
