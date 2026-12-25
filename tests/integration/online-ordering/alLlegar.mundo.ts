// tests/integration/online-ordering/alLlegar.mundo.ts
/**
 * El negocio de prueba de «Ya llegó» (pedir sin caja prendida), compartido por los archivos `alLlegar.yaLlego.*.integration.test.ts`.
 * NO es una suite: jest sólo corre `*.test.ts`. `mundoYaLlego()` se llama dentro del `describe`: registra su `beforeAll` (crea el
 * negocio), su `beforeEach` (deja la tienda en «Nadie», encendida y sin caja viva) y su `afterAll` (la limpieza acotada al negocio).
 * Los simulacros (`jest.mock`) se quedan en cada archivo: jest los sube al principio de SU archivo y desde aquí no aplicarían a tiempo.
 * Los ayudantes leen los ids del mundo al llamarse (después del `beforeAll`), nunca al importarse.
 */
import { Prisma, type OnlineOrderChargeStatus } from '@prisma/client'
import cuid from 'cuid'
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets/managers/socketManager'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import { ForbiddenError } from '@/errors/AppError'
import { ORDERING_UNAVAILABLE_MESSAGE, assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import type { EleccionDeBeneficios } from '@/services/online-ordering/beneficios.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { generateOrderNumber } from '@/services/online-ordering/orderNumber'
import type { CartItemInput } from '@/services/online-ordering/quote.service'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'
import { escribirGuardadoEnTx } from '@/services/online-ordering/alLlegar/guardado.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import * as cajaSignal from '@/services/online-ordering/alLlegar/cajaSignal.service'
import { cruzar } from '@tests/__helpers__/candadosDePostgres'

// El guardia global rechaza `av-db-25` y hosts remotos; estas suites exigen además una base desechable o la propia de la fase.
const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  !/^\/(avoqado_[a-z0-9_]+_test_[a-z0-9_]+|av-db-25-[a-z0-9-]+)$/.test(database.pathname)
) {
  throw new Error('Esta suite sólo corre contra una base desechable (avoqado_<tarea>_test_<fecha> o av-db-25-<fase>) en localhost.')
}

export const TZ = 'America/Mexico_City'
const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
export const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
const cerrado = { enabled: false, ranges: [] as Array<{ open: string; close: string }> }
export const SIN_HORARIO = {
  monday: cerrado,
  tuesday: cerrado,
  wednesday: cerrado,
  thursday: cerrado,
  friday: cerrado,
  saturday: cerrado,
  sunday: cerrado,
}
const DIAS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
/** Un día que no es hoy en el negocio: un menú sólo de ese día no aplica hoy en la tienda. */
export const OTRO_DIA = DIAS[((Number(formatInTimeZone(new Date(), TZ, 'i')) % 7) + 3) % 7]
export const PESOS = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v).toFixed(2)
export const planPerdido = () => new ForbiddenError(ORDERING_UNAVAILABLE_MESSAGE, 'PLAN_REQUIRED')
export const dormir = (ms: number) => new Promise(r => setTimeout(r, ms))
export const hastaQue = async (listo: () => Promise<boolean>, ms = 5_000) => {
  const fin = Date.now() + ms
  while (!(await listo()) && Date.now() < fin) await dormir(25)
}

/**
 * R2-5: «Por pagar» contesta sin esperar la señal de la caja; la PRUEBA espera a que se escriba (el controlador no). Se llama dentro del
 * `describe`: sigue cada aparato que se ubica y cada señal que se anota, y devuelve la espera. Ubicar el aparato es lo primero que hace
 * el controlador al anotar (antes de contestar), así que tras la respuesta basta esperar esas lecturas, un turno y luego las escrituras.
 */
export function seguirSenalesDeCaja() {
  const ubicar = cajaSignal.terminalDeLaCaja
  const anotar = cajaSignal.anotarSenalDeCaja
  const aparatos: Promise<unknown>[] = []
  const escrituras: Promise<unknown>[] = []
  const espias: jest.SpyInstance[] = []
  beforeEach(() => {
    espias.push(
      jest.spyOn(cajaSignal, 'terminalDeLaCaja').mockImplementation((...a: Parameters<typeof ubicar>) => {
        const p = ubicar(...a)
        aparatos.push(p)
        return p
      }),
      jest.spyOn(cajaSignal, 'anotarSenalDeCaja').mockImplementation((...a: Parameters<typeof anotar>) => {
        const p = anotar(...a)
        escrituras.push(p)
        return p
      }),
    )
  })
  afterEach(() => espias.splice(0).forEach(e => e.mockRestore()))
  return async () => {
    await Promise.allSettled(aparatos.splice(0))
    await new Promise(r => setImmediate(r))
    await Promise.allSettled(escrituras.splice(0))
  }
}

const HORA = 3_600_000
/** El comercio con el que se cobró en línea: el cargo lo exige. Quien lo crea lo borra (antes que la sucursal). */
export const comercioDePrueba = async (venueId: string, codigo: string) => {
  const proveedor = await prisma.paymentProvider.create({ data: { code: codigo, name: codigo, type: 'PAYMENT_PROCESSOR' } })
  const comercio = await prisma.ecommerceMerchant.create({
    data: {
      venueId,
      businessName: codigo,
      contactEmail: 'itest-pagado-al-llegar@example.test',
      publicKey: cuid(),
      secretKeyHash: cuid(),
      providerId: proveedor.id,
      providerCredentials: {},
    },
  })
  return { comercioId: comercio.id, proveedorId: proveedor.id }
}

let nPagado = 0
/** Un pedido pagado con tarjeta que espera su llegada, como lo deja el cobro: 2 × Flautas, $200, vigente una hora más. */
export const pagadoEnEspera = async (
  m: { venueId: string; productoP: string },
  comercioId: string,
  o: {
    cargo?: OnlineOrderChargeStatus
    /** Hace cuántas horas se pidió y se pagó. */
    hace?: number
    pedido?: Partial<Prisma.OnlineOrderUncheckedCreateWithoutOrderInput>
    cuenta?: Partial<Prisma.OrderUncheckedCreateInput>
  } = {},
) => {
  const { venueId } = m
  const cargo = o.cargo ?? 'CAPTURED'
  const cobrado = cargo === 'CAPTURED'
  const createdAt = new Date(Date.now() - (o.hace ?? 0) * HORA)
  const pickupDeadlineAt = new Date(Date.now() + HORA)
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `L${String(++nPagado).padStart(3, '0')}${cuid().slice(-4).toUpperCase()}`,
      source: 'WEB',
      type: 'PICKUP',
      subtotal: 200,
      taxAmount: 0,
      total: 200,
      status: cobrado ? 'COMPLETED' : 'PENDING',
      paymentStatus: cobrado ? 'PAID' : 'PENDING',
      paidAmount: cobrado ? 200 : 0,
      remainingBalance: cobrado ? 0 : 200,
      completedAt: cobrado ? createdAt : null,
      createdAt,
      ...o.cuenta,
      items: {
        create: {
          productId: m.productoP,
          productName: 'Flautas',
          quantity: 2,
          unitPrice: 100,
          taxAmount: 0,
          total: 200,
          createdAt,
          updatedAt: createdAt,
        },
      },
      onlineOrder: {
        create: {
          venueId,
          trackingToken: cuid(),
          acceptDeadlineAt: createdAt,
          paymentMode: 'CARD_ONLINE',
          requiresAcceptance: false,
          status: 'AWAITING_ARRIVAL',
          pickupDeadlineAt,
          createdAt,
          ...o.pedido,
        },
      },
    },
    select: { id: true, orderNumber: true, onlineOrder: { select: { id: true } } },
  })
  await prisma.onlineOrderCharge.create({
    data: {
      venueId,
      onlineOrderId: orden.onlineOrder!.id,
      ecommerceMerchantId: comercioId,
      idempotencyKey: cuid(),
      trackingToken: cuid(),
      customerPhone: '',
      request: {},
      requestHash: cuid(),
      checkoutExpiresAt: pickupDeadlineAt,
      platformFeeBps: 0,
      applicationFeeCents: 0,
      amount: 200,
      status: cargo,
      merchantSnapshot: {},
    },
  })
  return { orderId: orden.id, folio: orden.orderNumber }
}

export interface OpcionesDelMundo {
  /** Va en slugs, correos y llaves: dos archivos nunca chocan. */
  clave: string
  /** `assertOrderingPlan` está simulado en el archivo: cada prueba lo deja pasando. Sin simular, los lanzadores son los reales. */
  planSimulado?: boolean
  /** Negocio exento del plan (`seatCapExempt`): con los lanzadores reales, el plan pasa. */
  exento?: boolean
  /** El archivo abona saldo a favor: su libreta no se puede borrar (trigger), así que su negocio se queda en la base desechable. */
  conLibreta?: boolean
}

export function mundoYaLlego(o: OpcionesDelMundo) {
  const RUN = Date.now()
  const SELLO = String(RUN).slice(-6)
  const m = {
    RUN,
    SELLO,
    orgId: undefined as string | undefined,
    venueId: '',
    productoP: '',
    productoB: '',
    productoX: '',
    categoriaB: '',
    extraM1: '',
    cajeraA: '',
    cajeraB: '',
    cocinera: '',
    soloCobra: '',
    staffIds: [] as string[],
  }
  let seq = 0
  let nClienta = 0
  let nDescuento = 0

  /** Un pedido guardado como lo deja el POST público (el escritor real, sin pasar por el POST): por default 2 × P = $200. */
  const guardado = (
    g: {
      items?: CartItemInput[]
      total?: string
      customerId?: string | null
      telefono?: string
      beneficios?: EleccionDeBeneficios | null
      valeHasta?: Date
      /** El nombre de la clienta (por default «Clienta ITEST»). */
      nombre?: string
    } = {},
  ) => {
    const n = ++seq
    const llave = `yallego-${o.clave}-${RUN}-${n}`.padEnd(40, 'x')
    const total = g.total ?? '200.00'
    const telefono = g.telefono ?? `+5256${SELLO}${String(n % 100).padStart(2, '0')}`
    return escribirGuardadoEnTx(prisma, {
      venueId: m.venueId,
      folio: generateOrderNumber(),
      trackingToken: generateTrackingToken(),
      idempotencyKey: llave,
      requestHash: llave,
      request: {
        items: g.items ?? [{ productId: m.productoP, quantity: 2 }],
        expectedTotal: total,
        customer: { name: g.nombre ?? 'Clienta ITEST', phone: telefono, email: null },
        note: null,
        channel: 'QR',
        whatsappConsent: false,
        beneficios: g.beneficios ?? null,
      },
      total: new Prisma.Decimal(total),
      verifiedPhone: telefono,
      customerId: g.customerId ?? null,
      valeHasta: g.valeHasta ?? new Date(Date.now() + 60 * 60_000),
      abrimos: null,
      salidaDeReservaId: null,
    })
  }
  const convertir = (id: string, c: Partial<Parameters<typeof yaLlego>[0]> = {}) =>
    yaLlego({ venueId: m.venueId, guardadoId: id, staffId: m.cajeraA, ...c })
  const llegadas = (id: string) => prisma.activityLog.count({ where: { venueId: m.venueId, action: 'ONLINE_ORDER_ARRIVED', entityId: id } })
  const totalDe = async (orderId: string) => PESOS((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).total)
  const cuentaDe = (orderId: string) =>
    prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true, customerId: true } })
  /** Nada escrito por «Ya llegó»: ni cuenta `guardado:<id>` ni bitácora, y el guardado sigue en `status`. */
  const sinEscribir = async (g: { id: string }, status: 'GUARDADO' | 'CANCELADO' = 'GUARDADO') => {
    expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({
      status,
      orderId: null,
      llegoAt: null,
    })
    expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(0)
    expect(await llegadas(g.id)).toBe(0)
  }
  /**
   * «Cóbralo como venta nueva» lo cerró (Rumbo A): CANCELADO con su hora y el desenlace escrito, sin cuenta ni llegada, y UNA bitácora
   * del cierre con quién fue.
   */
  const cerradoSinConvertir = async (g: { id: string; folio: string }, desenlace: Record<string, unknown>, staffId = m.cajeraA) => {
    await sinEscribir(g, 'CANCELADO')
    const fila = await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })
    expect(fila.cerradoAt).toBeInstanceOf(Date)
    expect(fila.desenlaceDeCierre).toEqual(desenlace)
    const bitacora = await prisma.activityLog.findMany({
      where: { venueId: m.venueId, action: 'ONLINE_ORDER_CLOSED_NOT_CONVERTIBLE', entityId: g.id },
      select: { staffId: true, entity: true, data: true },
      take: 5,
    })
    expect(bitacora).toEqual([{ staffId, entity: 'OnlineOrderGuardado', data: { folio: g.folio, ...desenlace } }])
  }
  /** Cancelar simulado (Ruling 1): una transacción que toma la fila con `FOR UPDATE` y la pasa a CANCELADO con su `cerradoAt`. */
  const cancelar = (id: string) =>
    prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM "OnlineOrderGuardado" WHERE id = ${id} FOR UPDATE`
      return tx.onlineOrderGuardado.updateMany({
        where: { id, venueId: m.venueId, status: 'GUARDADO' },
        data: { status: 'CANCELADO', cerradoAt: new Date() },
      })
    })
  /** Los vales de inventario que corren sin esperarlos (cierre en $0, cobro) terminaron. */
  const postingsQuietos = () =>
    hastaQue(
      async () => (await prisma.inventoryPosting.count({ where: { venueId: m.venueId, status: { in: ['PENDING', 'APPLYING'] } } })) === 0,
      10_000,
    )
  /** Un cruce forzado (`cruzar`), sin trabajo en segundo plano: la transacción aparcada tiene que ser la de `primero`. */
  const cruce = async <A, B>(primero: () => Promise<A>, segundo: () => Promise<B>, espera: RegExp, antesDelSegundo?: () => void) => {
    await postingsQuietos()
    return cruzar(prisma, primero, segundo, espera, antesDelSegundo)
  }
  /** Las comandas de la cuenta, armándolas como lo haría el barrido (el armado tras el commit está simulado). */
  const comandas = async (orderId: string) => {
    for (let i = 0; i < 3; i++) {
      const marca = await prisma.order.findUnique({ where: { id: orderId }, select: { kitchenPendingAt: true } })
      if (!marca?.kitchenPendingAt) break
      await authorKitchenTickets({ venueId: m.venueId, orderId, trigger: 'SWEEP' })
    }
    return prisma.kdsOrder.count({ where: { venueId: m.venueId, orderId } })
  }
  /**
   * Una clienta con sus `puntos`; con `premio`, su cartilla completa y un premio PENDING de `premio` pesos; con `grupo`, sola en un grupo
   * suyo (para un descuento automático sólo de ella).
   */
  const clienta = async (c: { premio?: number; puntos?: number; grupo?: boolean } = {}) => {
    const n = ++nClienta
    const phone = `+5255${SELLO}${String(n).padStart(2, '0')}`
    const grupoId = c.grupo ? (await prisma.customerGroup.create({ data: { venueId: m.venueId, name: `grupo-${o.clave}-${n}` } })).id : null
    const ficha = await prisma.customer.create({
      data: { venueId: m.venueId, firstName: `Clienta ${n}`, phone, loyaltyPoints: c.puntos ?? 0, customerGroupId: grupoId },
    })
    let premioId = ''
    if (c.premio !== undefined) {
      const cartilla = await prisma.stampCard.create({
        data: { customerId: ficha.id, venueId: m.venueId, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
      })
      premioId = (
        await prisma.stampReward.create({
          data: {
            stampCardId: cartilla.id,
            customerId: ficha.id,
            venueId: m.venueId,
            rewardType: 'FIXED_AMOUNT',
            rewardValue: c.premio,
            rewardLabel: 'Café gratis',
            status: 'PENDING',
          },
        })
      ).id
    }
    return { id: ficha.id, phone, premioId, grupoId }
  }
  /** Un cupón de cuenta del 10 % sobre lo que queda; `usos` es el tope de usos del código. */
  const cupon = async (usos: number | null = null) => {
    const n = ++nDescuento
    const d = await prisma.discount.create({
      data: { venueId: m.venueId, name: `Diez ${n}`, type: 'PERCENTAGE', value: 10, scope: 'ORDER', isAutomatic: false, active: true },
    })
    const codigo = `YL${n}${SELLO}`
    const couponCodeId = (await prisma.couponCode.create({ data: { discountId: d.id, code: codigo, maxUses: usos } })).id
    return { discountId: d.id, codigo, couponCodeId }
  }
  /** Una promoción automática de `monto` pesos para el grupo de una sola clienta; con `tope`, cuenta sus usos. */
  const automatico = (grupoId: string, monto = 10, tope: number | null = null) =>
    prisma.discount.create({
      data: {
        venueId: m.venueId,
        name: `Grupo ${++nDescuento}`,
        type: 'FIXED_AMOUNT',
        value: monto,
        scope: 'ORDER',
        customerGroupId: grupoId,
        isAutomatic: true,
        isStackable: true,
        active: true,
        maxTotalUses: tope,
      },
    })
  /** Otra caja gasta un beneficio: el código del cupón llega a su tope, el premio se canjea o los puntos se van en otra compra. */
  const agotarCupon = (id: string) => prisma.couponCode.update({ where: { id }, data: { currentUses: 1 } })
  const usarPremio = (id: string) => prisma.stampReward.update({ where: { id }, data: { status: 'REDEEMED', redeemedAt: new Date() } })
  const gastarPuntos = (id: string) => prisma.customer.update({ where: { id }, data: { loyaltyPoints: 0 } })
  const puntosDe = async (id: string) => (await prisma.customer.findUniqueOrThrow({ where: { id } })).loyaltyPoints
  const usosDe = async (id: string) => (await prisma.discount.findUniqueOrThrow({ where: { id } })).currentUses
  /**
   * Otra caja entre el intento real de «Ya llegó» y su prueba: `otraCaja` corre en cuanto la transacción del intento real se revierte
   * (sus candados ya se soltaron) y antes de la primera vuelta de la prueba. Devuelve el espía, que cuenta todas las transacciones.
   * Antes de espiar, espera a que no quede trabajo en segundo plano: la transacción espiada tiene que ser la de «Ya llegó».
   */
  const entreElIntentoYLaPrueba = async (otraCaja: () => Promise<unknown>) => {
    await postingsQuietos()
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    return jest.spyOn(prisma, '$transaction').mockImplementationOnce(((cuerpo: unknown, opciones?: unknown) =>
      original(cuerpo, opciones).catch(async (e: unknown) => {
        await otraCaja()
        throw e
      })) as never)
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: {
        name: `ITEST Ya llego ${o.clave} Org`,
        slug: `itest-yallego-${o.clave}-org-${RUN}`,
        email: `itest-yallego-${o.clave}-${RUN}@test.com`,
        phone: '5550000000',
      },
    })
    m.orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: `ITEST Ya llego ${o.clave}`,
        slug: `itest-yallego-${o.clave}-${RUN}`,
        organizationId: org.id,
        timezone: TZ,
        seatCapExempt: o.exento ?? false,
      },
    })
    m.venueId = venue.id
    const producto = async (nombre: string, precio: number) => {
      const categoria = await prisma.menuCategory.create({
        data: { venueId: m.venueId, name: nombre, slug: `${nombre.toLowerCase()}-${o.clave}-${RUN}` },
      })
      const p = await prisma.product.create({
        data: {
          venueId: m.venueId,
          name: nombre,
          sku: `YALLEGO-${o.clave}-${nombre}-${RUN}`,
          price: precio,
          categoryId: categoria.id,
          availableOnline: true,
        },
      })
      return { productId: p.id, categoryId: categoria.id }
    }
    m.productoP = (await producto('Flautas', 100)).productId
    const b = await producto('Gorditas', 100)
    m.productoB = b.productId
    m.categoriaB = b.categoryId
    m.productoX = (await producto('Tacos', 100)).productId
    // Un grupo de extras obligatorio con dos opciones: retirar una deja el pedido que la eligió sin su extra.
    const grupo = await prisma.modifierGroup.create({
      data: { venueId: m.venueId, name: `Salsa ${o.clave} ${RUN}`, required: true, minSelections: 1, maxSelections: 1 },
    })
    m.extraM1 = (await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Verde', price: 10 } })).id
    await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Roja', price: 5 } })
    await prisma.productModifierGroup.create({ data: { productId: m.productoX, groupId: grupo.id } })
    await prisma.onlineOrderingSettings.create({
      data: {
        venueId: m.venueId,
        enabled: true,
        minOrderAmount: 0,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: false,
        prepareOnArrival: true,
      },
    })
    await prisma.loyaltyConfig.create({
      data: {
        venueId: m.venueId,
        active: true,
        stampsEnabled: true,
        pointsPerDollar: 1,
        redemptionRate: 0.01,
        minPointsRedeem: 1,
        stampsRequired: 7,
      },
    })
    // Un negocio con pantalla de cocina: la comanda se marca y se puede contar.
    await prisma.printStation.create({
      data: {
        venueId: m.venueId,
        name: 'Cocina',
        isDefault: true,
        hasKitchenDisplay: true,
        kitchenDisplaySince: new Date(Date.now() - 24 * 3_600_000),
      },
    })
    const persona = async (clave: string, role: 'CASHIER' | 'KITCHEN', permissionSetId?: string) => {
      const s = await prisma.staff.create({
        data: { email: `itest-yallego-${o.clave}-${clave}-${RUN}@test.com`, firstName: 'Caja', lastName: 'ITEST', active: true },
      })
      m.staffIds.push(s.id)
      await prisma.staffVenue.create({ data: { venueId: m.venueId, staffId: s.id, role, ...(permissionSetId ? { permissionSetId } : {}) } })
      return s.id
    }
    m.cajeraA = await persona('a', 'CASHIER')
    m.cajeraB = await persona('b', 'CASHIER')
    m.cocinera = await persona('cocina', 'KITCHEN')
    const soloCobrar = await prisma.permissionSet.create({
      data: { venueId: m.venueId, name: `Solo cobrar ${o.clave} ${RUN}`, permissions: ['payments:create', 'orders:read'] },
    })
    m.soloCobra = await persona('solo-cobra', 'CASHIER', soloCobrar.id)
    clearPublicMenuCache()
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets: new Map() }, to: () => ({ emit: jest.fn() }) })
    ;(terminalRegistry.getTerminal as jest.Mock).mockReturnValue(undefined)
    if (o.planSimulado !== false) {
      jest
        .mocked(assertOrderingPlan)
        .mockReset()
        .mockResolvedValue(undefined as never)
    }
    // «Nadie», encendida, sin pausa, con horario y sin caja viva: «Ya llegó» no depende de nada de esto.
    await prisma.onlineOrderingSettings.update({
      where: { venueId: m.venueId },
      data: {
        enabled: true,
        minOrderAmount: 0,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: false,
        prepareOnArrival: true,
        manualPause: false,
        pausedUntil: null,
        hours: HORARIO,
        lastToPayPollAt: null,
        lastInboxPollAt: null,
      },
    })
    clearPublicMenuCache()
  })

  afterAll(async () => {
    // Limpieza acotada: sin venueId NO se borra nada.
    if (!m.venueId) return
    await postingsQuietos()
    if (o.conLibreta) {
      // Sus cuentas se quedan en la base que comparten todas las pruebas: con «demo» en el slug, el vigilante de dinero no las cuenta y no
      // le quitan su lugar a lo que busca otra prueba (lista a lo más 30 por regla).
      await prisma.venue.update({ where: { id: m.venueId }, data: { slug: `demo-itest-yallego-${o.clave}-${RUN}` } })
      return
    }
    const v = { venueId: m.venueId }
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: `venue:${m.venueId}` } })
    await prisma.moneyAnomaly.deleteMany({ where: { expectedState: { path: ['venueId'], equals: m.venueId } } })
    await prisma.kdsOrderItem.deleteMany({ where: { kdsOrder: v } })
    await prisma.kdsOrder.deleteMany({ where: v })
    await prisma.paymentEffect.deleteMany({ where: v })
    await prisma.inventoryPosting.deleteMany({ where: v })
    await prisma.venueTransaction.deleteMany({ where: v })
    await prisma.payment.deleteMany({ where: v })
    await prisma.terminalPaymentRequest.deleteMany({ where: v })
    await prisma.notification.deleteMany({ where: v })
    await prisma.posSyncIntent.deleteMany({ where: v })
    await prisma.walletPassOutbox.deleteMany({ where: v })
    await prisma.stampReward.deleteMany({ where: v })
    await prisma.stampCard.deleteMany({ where: v })
    await prisma.loyaltyTransaction.deleteMany({ where: { customer: v } })
    await prisma.onlineOrderCharge.deleteMany({ where: v })
    await prisma.onlineOrderGuardado.deleteMany({ where: v })
    await prisma.onlineOrderingCajaSignal.deleteMany({ where: v })
    await prisma.onlineOrder.deleteMany({ where: v })
    await prisma.couponRedemption.deleteMany({ where: { couponCode: { discount: v } } })
    await prisma.order.deleteMany({ where: v })
    await prisma.couponCode.deleteMany({ where: { discount: v } })
    await prisma.discount.deleteMany({ where: v })
    await prisma.shift.deleteMany({ where: v })
    await prisma.activityLog.deleteMany({ where: v })
    await prisma.productModifierGroup.deleteMany({ where: { product: v } })
    await prisma.modifier.deleteMany({ where: { group: v } })
    await prisma.modifierGroup.deleteMany({ where: v })
    await prisma.menuCategoryAssignment.deleteMany({ where: { menu: v } })
    await prisma.menu.deleteMany({ where: v })
    await prisma.product.deleteMany({ where: v })
    await prisma.menuCategory.deleteMany({ where: v })
    await prisma.printStation.deleteMany({ where: v })
    await prisma.customer.deleteMany({ where: v })
    await prisma.customerGroup.deleteMany({ where: v })
    await prisma.loyaltyConfig.deleteMany({ where: v })
    await prisma.onlineOrderingSettings.deleteMany({ where: v })
    await prisma.staffVenue.deleteMany({ where: v })
    await prisma.permissionSet.deleteMany({ where: v })
    if (m.staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: m.staffIds } } })
    await prisma.venue.deleteMany({ where: { id: m.venueId } })
    if (m.orgId) await prisma.organization.deleteMany({ where: { id: m.orgId } })
  })

  return Object.assign(m, {
    guardado,
    convertir,
    llegadas,
    totalDe,
    cuentaDe,
    sinEscribir,
    cerradoSinConvertir,
    cancelar,
    postingsQuietos,
    cruce,
    comandas,
    clienta,
    cupon,
    automatico,
    agotarCupon,
    usarPremio,
    gastarPuntos,
    puntosDe,
    usosDe,
    entreElIntentoYLaPrueba,
  })
}
