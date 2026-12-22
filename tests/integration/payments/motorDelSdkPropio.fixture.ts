/**
 * Negocio de prueba del motor del SDK propio (S-motor-1 y S-motor-2). NO es una suite: jest sólo corre `*.test.ts`.
 *
 * La forma de producción de Blumon TPV: una terminal PAX (`AVQD-<serial>`) con su afiliación (el serial crudo en la cuenta y en la
 * configuración de pagos de la sucursal), un dueño y un gerente (los que reciben el aviso) y un cajero (la sesión de la terminal y
 * de `/fast`). Los seriales salen al azar en cada corrida (`99` + 8 dígitos): nunca chocan con otra suite de la misma base. Todo lo
 * que la prueba crea se borra por su sucursal, sus folios y sus seriales.
 */
import { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { llaveDeBlumonHuerfano } from '@/services/moneyCases/casosDelVigilante'
import { buildBlumonEventId, processBlumonPaymentWebhook, type BlumonWebhookPayload } from '@/services/tpv/blumon-webhook.service'
import { guardarResultadoDelReverso, type CuerpoDelReporte } from '@/services/tpv/reversoDelMotor.service'

/** Un folio del motor: 32 hexadecimales en minúsculas. La venta del SDK de Blumon trae un UUID CON guiones. */
export const folioDelMotor = () => randomUUID().replace(/-/g, '')

export const serialAlAzar = () => `99${String(Math.floor(Math.random() * 100_000_000)).padStart(8, '0')}`
const numeroDeOperacion = () => 1 + Math.floor(Math.random() * 2_000_000_000)

/** Un aviso de Blumon TPV aprobado (la forma del de producción), sin datos de una tarjeta real. */
export const avisoAprobado = (serialNumber: string, reference: string): BlumonWebhookPayload => ({
  lastFour: '1234',
  cardType: 'CREDITO',
  brand: 'VISA',
  bank: 'BANCO',
  amount: '20.00',
  reference,
  authorizationCode: '123456',
  operationType: 'VENTA',
  operationNumber: numeroDeOperacion(),
  membership: 'MEM-BLUMON',
  serialNumber,
  codeResponse: '00',
  descriptionResponse: 'APROBADA',
})

const atras = (haceMs: number) => new Date(Date.now() - haceMs)

export type NegocioDelMotor = Awaited<ReturnType<typeof crearNegocioDelMotor>>

export async function crearNegocioDelMotor(etiqueta: string) {
  const s = `${etiqueta}-${randomUUID().slice(0, 8)}`
  const crudo = serialAlAzar()
  const folios = new Set<string>()
  const seriales = new Set<string>()
  const cuentas: string[] = []
  const personas: string[] = []

  const organizationId = (
    await prisma.organization.create({
      data: { name: `Motor ${s}`, email: `motor-${s}@example.test`, phone: '5500000000' },
      select: { id: true },
    })
  ).id
  const venueId = (
    await prisma.venue.create({
      data: {
        organizationId,
        name: `Motor ${s}`,
        slug: `motor-${s}`,
        timezone: 'America/Mexico_City',
        currency: 'MXN',
        seatCapExempt: true,
      },
      select: { id: true },
    })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  const proveedor = await prisma.paymentProvider.upsert({
    where: { code: 'BLUMON' },
    update: {},
    create: { code: 'BLUMON', name: 'Blumon', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
  })

  /** Una afiliación de Blumon TPV: el serial va crudo, sin `AVQD-`. */
  const cuenta = async (serial: string) => {
    seriales.add(serial)
    const { id } = await prisma.merchantAccount.create({
      data: {
        providerId: proveedor.id,
        externalMerchantId: `motor-${randomUUID()}`,
        alias: 'Blumon de prueba',
        credentialsEncrypted: {},
        blumonSerialNumber: serial,
        active: true,
      },
      select: { id: true },
    })
    cuentas.push(id)
    return id
  }
  const merchantId = await cuenta(crudo)
  await prisma.venuePaymentConfig.create({ data: { venueId, primaryAccountId: merchantId } })
  const terminalId = (
    await prisma.terminal.create({
      data: {
        venueId,
        name: 'PAX Caja 1',
        type: 'TPV_ANDROID',
        brand: 'PAX',
        serialNumber: `AVQD-${crudo}`,
        assignedMerchantIds: [merchantId],
      },
      select: { id: true },
    })
  ).id

  const persona = async (rol: 'OWNER' | 'MANAGER' | 'CASHIER', enLaOrganizacion: 'OWNER' | 'MEMBER' | null) => {
    const { id } = await prisma.staff.create({
      data: { email: `motor-${s}-${rol.toLowerCase()}@example.test`, firstName: rol, lastName: 'Motor', active: true },
      select: { id: true },
    })
    personas.push(id)
    await prisma.staffVenue.create({ data: { staffId: id, venueId, role: rol, active: true } })
    if (enLaOrganizacion) {
      await prisma.staffOrganization.create({
        data: { staffId: id, organizationId, role: enLaOrganizacion, isPrimary: true, isActive: true },
      })
    }
    return id
  }
  const duenoId = await persona('OWNER', 'OWNER')
  const gerenteId = await persona('MANAGER', null)
  const cajeroId = await persona('CASHIER', 'MEMBER')

  /** Un folio nuevo, anotado para la limpieza. */
  const folio = () => {
    const nuevo = folioDelMotor()
    folios.add(nuevo)
    return nuevo
  }

  /** La sesión de la terminal: el JWT del cajero con el serial del aparato y la sucursal, como el que firma el login. */
  const token = (o: { serial?: string; venueId?: string } = {}) =>
    jwt.sign(
      { sub: cajeroId, orgId: organizationId, venueId: o.venueId ?? venueId, role: 'CASHIER', terminalSerialNumber: o.serial ?? crudo },
      process.env.ACCESS_TOKEN_SECRET as string,
      { expiresIn: '15m' },
    )

  /**
   * El aviso de una venta APROBADA como lo deja el procesador (`PENDING`, `type` VENTA, la sucursal y la terminal si el serial es el
   * de la terminal física; sin las dos si es una afiliación virtual), con su hora en el pasado. Va directo a la tabla: por el
   * procesador, su conciliación en línea espera ~5 s por aviso. `codeResponse: null` = un aviso sin código.
   */
  const avisoDeVenta = async (o: {
    reference: string
    haceMs: number
    serial?: string
    codeResponse?: string | null
    operationNumber?: number
  }) => {
    const serial = o.serial ?? crudo
    const payload: BlumonWebhookPayload = { ...avisoAprobado(serial, o.reference) }
    if (o.operationNumber !== undefined) payload.operationNumber = o.operationNumber
    if (o.codeResponse === null) {
      delete payload.codeResponse
      delete payload.descriptionResponse
    } else if (o.codeResponse) {
      payload.codeResponse = o.codeResponse
    }
    const deLaTerminal = serial === crudo
    return prisma.providerEventLog.create({
      data: {
        provider: 'PAYMENT_PROCESSOR',
        eventId: buildBlumonEventId(payload),
        type: 'VENTA',
        payload: payload as unknown as Prisma.InputJsonValue,
        venueId: deLaTerminal ? venueId : null,
        terminalId: deLaTerminal ? terminalId : null,
        status: 'PENDING',
        createdAt: atras(o.haceMs),
      },
    })
  }

  /** Un aviso por el procesador REAL (un rechazo o un reverso se guardan al instante), con su hora movida al pasado. */
  const webhook = async (cambios: Partial<BlumonWebhookPayload> & { reference: string }, haceMs = 0) => {
    const payload = { ...avisoAprobado(crudo, cambios.reference), ...cambios } as BlumonWebhookPayload
    const eventId = buildBlumonEventId(payload)
    if (!eventId) throw new Error('el aviso de prueba no tiene llave')
    await processBlumonPaymentWebhook(payload)
    const fila = await prisma.providerEventLog.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'PAYMENT_PROCESSOR', eventId } },
    })
    if (!haceMs) return fila
    return prisma.providerEventLog.update({ where: { id: fila.id }, data: { createdAt: atras(haceMs) } })
  }

  /** El resultado del reverso que reporta la terminal (S-motor-1), por el servicio real y con la sesión de la terminal. */
  const reporte = (folioDelReporte: string, cuerpo: Omit<CuerpoDelReporte, 'reversadoEn'>) =>
    guardarResultadoDelReverso({
      venueId,
      folio: folioDelReporte,
      jwtVenueId: venueId,
      terminalSerial: crudo,
      staffId: cajeroId,
      cuerpo: { ...cuerpo, reversadoEn: new Date().toISOString() },
    })

  /** Un cobro guardado con el folio: en `referenceNumber` (como `/fast`) o sólo en la llave de idempotencia. */
  const pago = async (
    folioDelPago: string,
    o: {
      por?: 'referencia' | 'llave'
      status?: 'COMPLETED' | 'PENDING'
      type?: 'REGULAR' | 'FAST' | 'REFUND'
      amount?: number
      propina?: number
      autorizacion?: string
      operacion?: number | string
      cuenta?: string
    } = {},
  ) => {
    const amount = o.amount ?? 20
    const order = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `motor-${randomUUID()}`,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        subtotal: 20,
        taxAmount: 0,
        total: 20,
        paidAmount: 20,
        remainingBalance: 0,
      },
      select: { id: true },
    })
    return prisma.payment.create({
      data: {
        venueId,
        orderId: order.id,
        amount,
        tipAmount: o.propina ?? 0,
        method: 'CREDIT_CARD',
        status: o.status ?? 'COMPLETED',
        type: o.type ?? 'REGULAR',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: amount,
        merchantAccountId: o.cuenta ?? merchantId,
        ...(o.por === 'llave' ? { idempotencyKey: folioDelPago } : { referenceNumber: folioDelPago }),
        ...(o.autorizacion ? { authorizationNumber: o.autorizacion, cardBrand: 'VISA' as const } : {}),
        ...(o.operacion === undefined ? {} : { processorData: { blumonOperationNumber: o.operacion } }),
      },
      select: { id: true },
    })
  }

  /** Pone una afiliación (propia u otra) en una ranura de la configuración de pagos de esta sucursal. */
  const enLaConfiguracion = (cuentaId: string, ranura: 'secondaryAccountId' | 'tertiaryAccountId') =>
    prisma.venuePaymentConfig.update({
      where: { venueId },
      data: ranura === 'secondaryAccountId' ? { secondaryAccountId: cuentaId } : { tertiaryAccountId: cuentaId },
    })

  /** Una afiliación VIRTUAL de la misma terminal (el serial + un dígito): existe sólo en `MerchantAccount`. */
  const afiliacionVirtual = async () => {
    const serial = `${crudo}2`
    const id = await cuenta(serial)
    await prisma.terminal.update({ where: { id: terminalId }, data: { assignedMerchantIds: { push: id } } })
    return { merchantId: id, serial }
  }

  /**
   * Borra lo que dejó una prueba: avisos (también los de un serial que no es de nadie, por su folio) y sus casos de dinero, marcadores,
   * reportes, notificaciones, cobros y cuentas.
   */
  const limpiarEventos = async () => {
    const llaves = [...folios].flatMap(f => [`aviso-motor-${f}`, `aviso-motor-correccion-${f}`, `motor-reverso-${f}`])
    const eventos = await prisma.providerEventLog.findMany({
      where: {
        OR: [
          { venueId },
          { eventId: { in: llaves } },
          ...[...seriales].map(serial => ({ payload: { path: ['serialNumber'], equals: serial } })),
          ...[...folios].map(f => ({ payload: { path: ['reference'], equals: f } })),
        ],
      },
      select: { id: true },
    })
    const ids = eventos.map(e => e.id)
    await prisma.moneyAnomaly.deleteMany({ where: { stripeEventId: { in: ids.map(llaveDeBlumonHuerfano) } } })
    await prisma.providerEventLog.deleteMany({ where: { id: { in: ids } } })
    await prisma.notification.deleteMany({ where: { venueId } })
    // El orden de `webhookCheckpoint.fixture`: lo que un cobro por `/fast` puede dejar colgando de la venta.
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
    await prisma.shift.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
  }

  /** Todo lo del negocio. Si otra sucursal usa una de sus afiliaciones, se destruye esa primero. */
  const destruir = async () => {
    await limpiarEventos()
    // Por persona también: la bitácora de cerrar un caso de dinero no lleva sucursal.
    await prisma.activityLog.deleteMany({ where: { OR: [{ venueId }, { organizationId }, { staffId: { in: personas } }] } })
    await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
    await prisma.venuePaymentConfig.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.staffOrganization.deleteMany({ where: { organizationId } })
    await prisma.staff.deleteMany({ where: { id: { in: personas } } })
    await prisma.merchantAccount.deleteMany({ where: { id: { in: cuentas } } })
    await prisma.venueSettings.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: organizationId } })
  }

  return {
    organizationId,
    venueId,
    crudo,
    merchantId,
    terminalId,
    duenoId,
    gerenteId,
    cajeroId,
    folio,
    token,
    avisoDeVenta,
    webhook,
    reporte,
    pago,
    enLaConfiguracion,
    afiliacionVirtual,
    limpiarEventos,
    destruir,
  }
}
