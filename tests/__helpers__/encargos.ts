/** Encargos contra Postgres real: negocio, sucursales con los ajustes prendidos, clientes y cotizaciones de prueba. */
import { randomUUID } from 'crypto'
import type { Order, PaymentMethod, Prisma, WorkOrder } from '@prisma/client'
import cuid from 'cuid'
import { computeOrderBalance } from '@/services/shared/orderBalance'
import { guardarAjustes, leerAjustes } from '@/services/workOrders/ajustes.service'
import { aprobarPorPersonal, mandar as mandarCotizacion } from '@/services/workOrders/cotizacion.service'
import { folioDeEncargo } from '@/services/workOrders/reglas'
import type { AjustesInput, BorradorInput, CrearInput, PiezaInput } from '@/services/workOrders/tipos'
import prisma from '@/utils/prismaClient'

/** Lo que trae una devolución que viene de Encargos, la única puerta (con la terminal) que regresa sus abonos. */
export const DESDE_ENCARGOS = { encargo: { alTerminar: async () => undefined } }

export const pieza = (cambios: Partial<PiezaInput> = {}): PiezaInput => ({
  title: 'Pieza',
  fields: [],
  lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: 100 }],
  ...cambios,
})

export const borrador = (cambios: Partial<BorradorInput> = {}): BorradorInput => ({
  ivaTratamiento: 'IVA_16',
  pieces: [pieza()],
  depositAmount: 0,
  validUntil: '2099-12-31',
  promisedOn: null,
  promisedTime: null,
  terms: null,
  ...cambios,
})

export const alta = (customerId: string, cambios: Partial<CrearInput> = {}): CrearInput => ({
  altaKey: randomUUID(),
  customerId,
  draft: borrador(),
  ...cambios,
})

/** Sólo `Date` es simulado: los temporizadores siguen reales, que Prisma los usa. */
export const reloj = (iso: string) =>
  jest.useFakeTimers({
    now: new Date(iso),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })

/**
 * La cuenta de un encargo como la dejan sus escritores, directo en la base: sin caja, turno, comisión ni lealtad. `total` es lo
 * acordado, sin propina; sin `pagadaEn` queda sin cerrar, y `fiada` es entregada debiendo. Truena si los abonos no cuadran con eso.
 * Nace pendiente el día de su primer abono. La fecha de la venta va aparte y al final: al quedar pagada la base le pone la de ese
 * instante, y `reloj()` no mueve el reloj de la base. Un importe negativo es un abono que se le regresó mientras debía: vuelve a deberse
 * (`reopenedAmount`), como lo deja `fijarSaldoReabiertoEnTx`.
 */
export async function cuentaDeEncargo(
  encargo: WorkOrder,
  {
    total,
    abonos = [],
    pagadaEn,
    fiada = false,
  }: {
    total: number
    abonos?: {
      importe: number
      cuando: Date
      metodo?: PaymentMethod
      propina?: number
      /** Lo demás del cobro: su comisión, la hora del aparato. */
      mas?: Partial<Prisma.PaymentUncheckedCreateWithoutOrderInput>
    }[]
    pagadaEn?: Date
    fiada?: boolean
  },
): Promise<Order> {
  const { venueId, customerId } = encargo
  const importes = { subtotal: total, discountAmount: 0, serviceChargeAmount: 0, taxAmount: 0 }
  const estado = { status: 'CONFIRMED', contratoDePrecio: 'IVA_INCLUIDO' } as const
  const cobros = abonos.map(({ importe, propina = 0 }) => ({
    amount: importe,
    tipAmount: propina,
    ...(importe < 0 ? { type: 'REFUND' as const, reopenedAmount: -importe, reopenedTipAmount: -propina } : { type: 'REGULAR' as const }),
  }))
  const saldo = computeOrderBalance({ ...importes, ...estado }, cobros)
  if (saldo.paidAmount.greaterThan(saldo.total)) throw new Error(`Los abonos pasan del total por ${saldo.paidAmount.minus(saldo.total)}`)
  if (pagadaEn && !saldo.remainingBalance.isZero()) throw new Error(`Una cuenta pagada no debe nada: faltan ${saldo.remainingBalance}`)
  if (!pagadaEn && abonos.length > 0 && saldo.isFullyPaid) throw new Error('Los abonos cubren todo: falta decir pagadaEn')

  return prisma.$transaction(async tx => {
    const { id } = await tx.order.create({
      data: {
        venueId,
        customerId,
        workOrderId: encargo.id,
        orderNumber: folioDeEncargo(encargo.number),
        source: 'DASHBOARD_MANUAL',
        type: 'MANUAL_ENTRY',
        ...estado,
        ...importes,
        total: saldo.total,
        tipAmount: saldo.tipAmount,
        paidAmount: saldo.paidAmount,
        remainingBalance: saldo.remainingBalance,
        paymentStatus: abonos.length > 0 ? 'PARTIAL' : 'PENDING',
        payLater: fiada,
        customerName: encargo.customerName,
        customerPhone: encargo.customerPhone,
        createdById: encargo.createdByStaffId,
        servedById: encargo.sellerStaffId,
        createdAt: abonos.map(a => a.cuando).sort((a, b) => +a - +b)[0],
        orderCustomers: { create: { customerId, isPrimary: true } },
        items: {
          create: {
            productName: 'Pieza',
            categoryName: 'Encargos',
            quantity: 1,
            unitPrice: total,
            taxAmount: 0,
            total,
            ivaTratamiento: encargo.ivaTratamiento,
          },
        },
        payments: {
          create: abonos.map(({ importe, cuando, metodo = 'CASH', propina = 0, mas }, i) => ({
            venueId,
            ...cobros[i],
            netAmount: importe + propina,
            feePercentage: 0,
            feeAmount: 0,
            method: metodo,
            fundsFlow: metodo === 'CASH' ? 'CASH_DRAWER' : 'EXTERNAL_RECORDED',
            status: 'COMPLETED',
            createdAt: cuando,
            ...mas,
          })),
        },
      },
    })
    if (pagadaEn) {
      await tx.order.update({ where: { id }, data: { paymentStatus: 'PAID', status: 'COMPLETED', completedAt: pagadaEn } })
      await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
      await tx.order.update({ where: { id }, data: { createdAt: pagadaEn } })
    }
    return tx.order.findUniqueOrThrow({ where: { id } })
  })
}

/** Cierra sin cobro, como Encargos: ajusta el contenido, la deja pagada y al final le pone la fecha (la base pone la de este instante). */
export const cerrar = (id: string, cuando: Date, contenido: Prisma.OrderUncheckedUpdateInput = {}) =>
  prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
    await tx.order.update({ where: { id }, data: { ...contenido, paymentStatus: 'PAID', status: 'COMPLETED' } })
    await tx.order.update({ where: { id }, data: { createdAt: cuando } })
  })

/** Los servicios ponen la hora de verdad. Cada cosa se hizo entre `desde` y la siguiente; ya cerrado el día, se pasa a su hora. */
const FECHAS = {
  Payment: ['createdAt', 'clientCreatedAt', 'horaDelCobro'],
  Order: ['createdAt'],
  Shift: ['startTime', 'endTime'],
  CashDrawerSession: ['openedAt', 'closedAt'],
  CashDrawerEvent: ['createdAt'],
  WorkOrder: ['deliveredAt'],
}
export const ponerSuHora = (venueId: string, desfase: string, hechas: { desde: Date; hora: string }[]) =>
  prisma.$transaction(
    async tx => {
      await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
      const enUtc = (d: Date) => `'${d.toISOString().slice(0, 23)}'::timestamp`
      for (const [i, { desde, hora }] of hechas.entries()) {
        const [de, a, suHora] = [desde, hechas[i + 1]?.desde ?? new Date(), new Date(`${hora.replace(' ', 'T')}:00${desfase}`)].map(enUtc)
        for (const [tabla, columnas] of Object.entries(FECHAS))
          for (const c of columnas)
            await tx.$executeRawUnsafe(
              `UPDATE "${tabla}" SET "${c}" = ${suHora} + ("${c}" - ${de}) WHERE "venueId" = $1 AND "${c}" >= ${de} AND "${c}" < ${a}`,
              venueId,
            )
      }
    },
    { timeout: 60_000 },
  )

/** Un movimiento suelto. Negativo y sin más: una devolución que no vuelve a deberse, como la de una venta ya pagada. */
export const mover = (
  { id: orderId, venueId }: { id: string; venueId: string },
  amount: number,
  createdAt: Date,
  mas: Partial<Prisma.PaymentUncheckedCreateInput> = {},
) =>
  prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount,
      netAmount: amount,
      feePercentage: 0,
      feeAmount: 0,
      method: 'CASH',
      fundsFlow: 'CASH_DRAWER',
      status: 'COMPLETED',
      type: amount < 0 ? 'REFUND' : 'REGULAR',
      createdAt,
      ...mas,
    },
  })

export function escenarioDeEncargos() {
  const venueIds: string[] = []
  const staffIds: string[] = []
  let orgId: string | undefined

  const negocio = async () => {
    orgId ??= (
      await prisma.organization.create({
        data: { name: 'ITEST Encargos', email: `itest-encargos-${randomUUID()}@example.test`, phone: '5550000000' },
      })
    ).id
    return orgId
  }

  const ajustar = async (venueId: string, cambios: Partial<AjustesInput> = {}) => {
    const { version, enabled, fields, stages } = await leerAjustes(venueId, { verCostos: false })
    return guardarAjustes(
      venueId,
      {
        enabled: enabled || version === 0,
        preset: 'general',
        itemNoun: 'pieza',
        depositPercent: 50,
        validityDays: 7,
        ivaTratamiento: 'IVA_16',
        terms: null,
        howToPay: null,
        contactPhone: null,
        satProductKey: null,
        satUnitKey: null,
        fields: version === 0 ? [{ label: 'Medidas', visibleToCustomer: false }] : fields,
        stages: version === 0 ? [{ name: 'Por empezar' }] : stages.map(({ id, name }) => ({ id, name })),
        expectedVersion: version,
        ...cambios,
      },
      { staffId: await persona(), verCostos: false },
    )
  }

  /** Con Encargos prendido, un dato privado («Medidas») y una etapa. */
  const sucursal = async (timezone = 'America/Mexico_City') => {
    const nombre = `itest-encargos-${randomUUID()}`
    const { id } = await prisma.venue.create({ data: { organizationId: await negocio(), name: nombre, slug: nombre, timezone } })
    venueIds.push(id)
    await ajustar(id)
    return id
  }

  /** Con `venueId`, además trabaja en esa sucursal. */
  const persona = async (venueId?: string, activa = true) => {
    const { id } = await prisma.staff.create({
      data: { email: `itest-encargos-${randomUUID()}@example.test`, firstName: 'Persona', lastName: 'Prueba' },
    })
    staffIds.push(id)
    if (venueId) await prisma.staffVenue.create({ data: { staffId: id, venueId, role: 'MANAGER', active: activa } })
    return id
  }

  const cliente = async (venueId: string, cambios: Partial<Prisma.CustomerUncheckedCreateInput> = {}) =>
    (await prisma.customer.create({ data: { venueId, firstName: 'Cliente', lastName: 'Prueba', ...cambios } })).id

  const foto = async (itemId: string) => {
    const nombre = randomUUID()
    const { id } = await prisma.workOrderFile.create({
      data: { itemId, clientKey: nombre, path: `private/test/encargos/${nombre}.png`, mimeType: 'image/png', sizeBytes: 1 },
    })
    return id
  }

  const mandar = async (workOrderId: string) => {
    const { venueId, version } = await prisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } })
    await mandarCotizacion(venueId, workOrderId, version, { staffId: await persona(), verCostos: false, verLiga: true })
  }

  /** El personal aprueba lo más nuevo que falta. */
  const aprobar = async (workOrderId: string) => {
    const { venueId, version } = await prisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } })
    const { number } = await prisma.workOrderQuote.findFirstOrThrow({ where: { workOrderId }, orderBy: { number: 'desc' } })
    await aprobarPorPersonal(
      venueId,
      workOrderId,
      { expectedVersion: version, quoteNumber: number },
      { staffId: await persona(), verCostos: false, verLiga: true },
    )
  }

  /** `n` encargos de un jalón, como los deja el servicio: para llenar la lista y el tablero. Aprobados si traen etapa. */
  const muchos = async (venueId: string, n: number, { stageId, piezas = 1 }: { stageId?: string; piezas?: number } = {}) => {
    const customerId = await cliente(venueId)
    const { _max } = await prisma.workOrder.aggregate({ where: { venueId }, _max: { number: true } })
    const ahora = new Date()
    const filas = Array.from({ length: n }, (_, i) => ({ id: cuid(), quoteId: cuid(), number: (_max.number ?? 0) + i + 1 }))
    const items = filas.flatMap(f => Array.from({ length: piezas }, (_, position) => ({ ...f, itemId: cuid(), position })))
    await prisma.workOrder.createMany({
      data: filas.map(({ id, number }) => ({
        id,
        number,
        venueId,
        customerId,
        customerName: `Cliente ${number}`,
        altaKey: cuid(),
        publicToken: cuid(),
        ivaTratamiento: 'IVA_16',
      })),
    })
    await prisma.workOrderQuote.createMany({
      data: filas.map(f => ({
        id: f.quoteId,
        workOrderId: f.id,
        number: 1,
        ivaTratamiento: 'IVA_16',
        total: 100,
        depositAmount: 0,
        validUntil: ahora,
        ...(stageId && { sentAt: ahora, acceptedAt: ahora, acceptedVia: 'STAFF' }),
      })),
    })
    await prisma.workOrderItem.createMany({
      data: items.map(i => ({
        id: i.itemId,
        workOrderId: i.id,
        title: `Pieza ${i.position}`,
        ...(stageId && { stageId, addedAt: ahora }),
      })),
    })
    await prisma.workOrderQuoteItem.createMany({
      data: items.map(i => ({
        quoteId: i.quoteId,
        itemId: i.itemId,
        position: i.position,
        title: `Pieza ${i.position}`,
        total: 100,
        fields: [],
      })),
    })
    if (stageId)
      await prisma.$executeRaw`
        UPDATE "WorkOrder" w SET status = 'ACCEPTED', "currentQuoteId" = q.id, "acceptedQuoteId" = q.id
        FROM "WorkOrderQuote" q WHERE q."workOrderId" = w.id AND w.id = ANY(${filas.map(f => f.id)})`
    return items.map(i => i.itemId)
  }

  const limpiar = async () => {
    // Sin fixture no se limpia nada: un filtro con ids undefined borraría tablas enteras.
    if (orgId && venueIds.length > 0) {
      const deEstas = { venueId: { in: venueIds } }
      await prisma.activityLog.deleteMany({ where: deEstas })
      await prisma.order.deleteMany({ where: deEstas })
      await prisma.shift.deleteMany({ where: deEstas })
      await prisma.workOrder.deleteMany({ where: deEstas })
      await prisma.customer.deleteMany({ where: deEstas })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
    await prisma.$disconnect()
  }

  return { sucursal, ajustar, persona, cliente, foto, mandar, aprobar, muchos, limpiar }
}

/**
 * Con otras sucursales cobrando al mismo tiempo, la base de pruebas sí contesta «Vuelve a intentarlo»: la persona vuelve a tocar, y es la
 * misma petición con su misma llave.
 */
export const insiste =
  (hace: () => Promise<unknown>, veces = 5) =>
  (): Promise<unknown> =>
    hace().catch(e => {
      if (e.code !== 'PAYMENT_RETRY_REQUIRED' || !veces) throw e
      return insiste(hace, veces - 1)()
    })
