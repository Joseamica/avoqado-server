/**
 * Siembra de las suites de la puerta del paquete (hz:433063d4:D18): un negocio propio y folios de la tienda con su paquete de $1,000 (10
 * clases), su titular (que no es el cliente de la cuenta) y sus cobros. Cada suite usa el suyo y lo limpia al final.
 */
import cuid from 'cuid'
import jwt from 'jsonwebtoken'
import { Prisma, type Payment, type StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { encryptGiftCardCode, generateGiftCardCode, generateOpaqueToken, hashGiftCardCode } from '@/services/giftCards/giftCardCode'
import { payGiftCardBalanceOnOrder } from '@/services/mobile/order.mobile.service'
import { retenerRenglonDePaqueteEnTx } from '@/services/shared/creditPacksOnPaidOrder'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

const D = (n: number | string) => new Prisma.Decimal(n)
const DIA = 24 * 60 * 60 * 1000
export const ILIMITADO = 99_999

export type DatosDelCobro = Partial<Prisma.PaymentUncheckedCreateInput> & { pesos?: number }
export interface OpcionesDelFolio {
  /** Los cobros, en pesos; el folio queda PAID si cubren el total (con el centavo de tolerancia). Sin más: efectivo de la caja. */
  cobros?: DatosDelCobro[]
  /** En vez de `cobros`: todo el folio se paga con esta tarjeta de regalo, por el cobro con saldo de verdad. */
  tarjeta?: { id: string; codigo: string }
  /** Cuántos renglones de paquete (1). */
  paquetes?: number
  shake?: boolean
  /** `true` = pagado y sin entregar: sin compra y con su caso `CREDIT_PACK_LINE_HELD`. */
  retenido?: boolean
  saldos?: Array<{ total: number; restantes: number; unlimited?: boolean }>
  /** La titular del renglón; `null` = sin fila de titular. */
  titular?: string | null
  /** El cliente de la cuenta. */
  cliente?: string | null
}
export interface Folio {
  orderId: string
  /** El primer renglón de paquete, su compra y su saldo. */
  linea: string
  compraId: string | null
  saldoId: string | null
  lineas: string[]
  compras: string[]
  pagos: Payment[]
}

export async function sembrarTienda(prefijo: string) {
  const run = `${prefijo}-${cuid()}`
  const orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5550000000' } })).id
  const venueId = (
    await prisma.venue.create({
      data: {
        organizationId: orgId,
        name: run,
        slug: run,
        status: 'ACTIVE',
        timezone: 'America/Mexico_City',
        seatCapExempt: true,
        giftCardSettings: { create: { enabled: true, suggestedAmounts: [500] } },
      },
    })
  ).id
  let staffId = ''

  /** Una persona del negocio: el puesto de fábrica, o con su lista EXACTA de permisos (una sola vez por puesto). */
  async function persona(role: StaffRole = 'MANAGER', exactPermissions?: string[]) {
    if (exactPermissions)
      await prisma.venueRolePermission.create({
        data: { venueId, role, permissions: [], exactPermissions, exactSince: new Date(), modifiedBy: staffId },
      })
    const { id, venues } = await prisma.staff.create({
      data: {
        email: `${cuid()}@example.test`,
        firstName: 'Lupita',
        lastName: 'Prueba',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role } },
      },
      include: { venues: true },
    })
    const token = jwt.sign({ sub: id, orgId, venueId, role }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '60m' })
    return { id, staffVenueId: venues[0].id, token }
  }
  const gerente = await persona()
  staffId = gerente.id

  let telefono = Number(String(Date.now()).slice(-8))
  const clienta = async (conTelefono = true) =>
    (
      await prisma.customer.create({
        data: { venueId, firstName: 'Ana', lastName: 'Prueba', phone: conTelefono ? `+5255${String(++telefono).padStart(8, '0')}` : null },
      })
    ).id
  const clienteDeLaCuenta = await clienta()

  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Tienda', slug: `tienda-${run}` } })).id
  const yoga = (
    await prisma.product.create({ data: { venueId, sku: `YO-${run}`, name: 'Yoga', type: 'CLASS', categoryId, price: D(200) } })
  ).id
  const packId = (
    await prisma.creditPack.create({
      data: { venueId, name: '10 clases', price: D(1000), validityDays: 30, items: { create: [{ productId: yoga, quantity: 10 }] } },
    })
  ).id
  const foto = {
    v: 1,
    creditPackId: packId,
    name: '10 clases',
    price: '1000.00',
    currency: 'MXN',
    validityDays: 30,
    items: [{ productId: yoga, quantity: 10 }],
  }
  const terminalId = (
    await prisma.terminal.create({ data: { venueId, serialNumber: `AVQD-${run}`, name: 'Terminal 2', type: 'TPV_ANDROID' } })
  ).id
  const comercioId = (
    await prisma.merchantAccount.create({
      data: {
        provider: {
          connectOrCreate: {
            where: { code: 'ANGELPAY' },
            create: { code: 'ANGELPAY', name: 'AngelPay', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
          },
        },
        externalMerchantId: `${run}-tarjeta`,
        alias: 'Tarjeta de prueba',
        credentialsEncrypted: {},
      },
    })
  ).id

  const cobro = (orderId: string, { pesos = 1000, ...o }: DatosDelCobro = {}) =>
    prisma.payment.create({
      data: {
        venueId,
        orderId,
        amount: D(pesos),
        tipAmount: D(0),
        netAmount: D(pesos),
        feeAmount: D(0),
        feePercentage: D(0),
        method: 'CASH',
        source: 'POS',
        fundsFlow: 'CASH_DRAWER',
        status: 'COMPLETED',
        type: 'REGULAR',
        splitType: 'FULLPAYMENT',
        processedById: staffId,
        ...o,
      },
    })

  async function folio(o: OpcionesDelFolio = {}): Promise<Folio> {
    const paquetes = o.paquetes ?? 1
    const total = paquetes * 1000 + (o.shake ? 100 : 0)
    const cobros = o.tarjeta ? [] : (o.cobros ?? [{ pesos: total }])
    const pagado = cobros.reduce((s, c) => s + (c.pesos ?? 1000), 0)
    const cubierta = pagado >= total - 0.01
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: cuid(),
        source: 'WEB',
        originSystem: 'AVOQADO',
        type: 'TAKEOUT',
        contratoDePrecio: 'IVA_INCLUIDO',
        customerId: o.cliente === undefined ? clienteDeLaCuenta : o.cliente,
        subtotal: D(total),
        taxAmount: D(0),
        total: D(total),
        paidAmount: D(pagado),
        remainingBalance: D(cubierta ? 0 : total - pagado),
        createdById: staffId,
        status: cubierta ? 'COMPLETED' : 'PENDING',
        paymentStatus: cubierta ? 'PAID' : pagado > 0 ? 'PARTIAL' : 'PENDING',
      },
    })
    const renglon = (productName: string, pesos: number, extra: object = {}) =>
      prisma.orderItem.create({
        data: { orderId: orden.id, productName, quantity: 1, unitPrice: D(pesos), taxAmount: D(0), total: D(pesos), ...extra },
      })
    const titular = o.titular === undefined ? await clienta() : o.titular
    const lineas: string[] = []
    for (let i = 0; i < paquetes; i++) {
      const { id } = await renglon('10 clases', 1000, { creditPackId: packId, creditPackSnapshot: foto })
      if (titular) await prisma.creditPackLineTitular.create({ data: { orderItemId: id, venueId, customerId: titular } })
      lineas.push(id)
    }
    if (o.shake) await renglon('Shake', 100)
    for (const c of cobros) await cobro(orden.id, c)
    if (o.tarjeta)
      await payGiftCardBalanceOnOrder(venueId, orden.id, {
        idempotencyKey: `folio-${cuid()}`,
        proof: { kind: 'CODE', code: o.tarjeta.codigo },
        amount: D(total),
        tip: D(0),
        staffId,
        deviceId: null,
      })
    const compras: string[] = []
    let saldoId: string | null = null
    if (o.retenido) {
      await prisma.$transaction(async tx => {
        for (const orderItemId of lineas)
          await retenerRenglonDePaqueteEnTx(tx, { venueId, orderId: orden.id, orderItemId, creditPackId: packId, motivo: 'prueba' })
      })
    } else if (cubierta || o.tarjeta) {
      for (const orderItemId of lineas) {
        const compra = await prisma.creditPackPurchase.create({
          data: {
            venueId,
            customerId: titular ?? clienteDeLaCuenta,
            creditPackId: packId,
            amountPaid: D(1000),
            orderItemId,
            expiresAt: new Date(Date.now() + 30 * DIA),
          },
        })
        compras.push(compra.id)
        for (const s of o.saldos ?? [{ total: 10, restantes: 10 }]) {
          const saldo = await prisma.creditItemBalance.create({
            data: {
              creditPackPurchaseId: compra.id,
              productId: yoga,
              originalQuantity: s.total,
              remainingQuantity: s.restantes,
              unlimited: s.unlimited ?? false,
            },
          })
          saldoId ??= saldo.id
          await prisma.creditTransaction.create({
            data: {
              venueId,
              customerId: compra.customerId,
              creditPackPurchaseId: compra.id,
              creditItemBalanceId: saldo.id,
              type: 'PURCHASE',
              quantity: s.total,
            },
          })
        }
      }
    }
    const pagos = await prisma.payment.findMany({
      where: { venueId, orderId: orden.id, type: 'REGULAR' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 10,
    })
    return { orderId: orden.id, linea: lineas[0], lineas, compraId: compras[0] ?? null, saldoId, compras, pagos }
  }

  /** Una tarjeta de regalo ACTIVA con su código real y su ACTIVATE (saldo = suma de la libreta). */
  async function tarjeta(pesos: number) {
    const c = generateGiftCardCode()
    const { id } = await prisma.giftCard.create({
      data: {
        venueId,
        organizationId: orgId,
        codeHash: hashGiftCardCode(c.normalized),
        codeEnc: encryptGiftCardCode(c.normalized),
        codeLast4: c.last4,
        pageToken: generateOpaqueToken(),
        initialAmount: D(pesos),
        balance: D(pesos),
        status: 'ACTIVE',
        activatedAt: new Date(),
        termsVersion: '2026-10-14',
        deliveryChannel: 'PRINTED',
      },
    })
    await prisma.giftCardActivity.create({ data: { giftCardId: id, venueId, type: 'ACTIVATE', amount: D(pesos), balanceAfter: D(pesos) } })
    return { id, codigo: c.display }
  }

  async function limpiar() {
    const paso = (fn: () => Promise<unknown>) => fn().catch(error => console.warn(`${prefijo}: limpieza`, String(error)))
    await paso(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await paso(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
    await paso(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await paso(() => prisma.transactionCost.deleteMany({ where: { payment: { venueId } } }))
    await paso(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await paso(() => limpiarNegocioDePrueba(venueId))
    await paso(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await paso(() => prisma.product.deleteMany({ where: { venueId } }))
    await paso(() => prisma.merchantAccount.deleteMany({ where: { id: comercioId } }))
  }

  /** Un cobro con tarjeta en NUESTRA terminal. */
  const TARJETA_TPV: DatosDelCobro = {
    method: 'CREDIT_CARD',
    source: 'TPV',
    fundsFlow: 'AVOQADO_PROCESSED',
    merchantAccountId: comercioId,
    terminalId,
    maskedPan: '411111******4242',
  }
  return {
    orgId,
    venueId,
    gerente,
    staffId,
    persona,
    clienta,
    clienteDeLaCuenta,
    yoga,
    packId,
    terminalId,
    comercioId,
    TARJETA_TPV,
    cobro,
    folio,
    tarjeta,
    limpiar,
  }
}
export type Tienda = Awaited<ReturnType<typeof sembrarTienda>>
