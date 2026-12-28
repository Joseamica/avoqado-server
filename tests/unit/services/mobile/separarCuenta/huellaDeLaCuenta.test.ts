// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import { Prisma } from '@prisma/client'
import {
  COLUMNAS_QUE_CUENTAN,
  COLUMNAS_QUE_NO_CUENTAN,
  huellaDe,
  huellaDeLaCuentaEnTx,
  type DatosDeLaCuenta,
} from '@/services/mobile/separarCuenta/huellaDeLaCuenta'

const D = (v: string) => new Prisma.Decimal(v)
const ANTES = new Date('2026-12-21T18:00:00.000Z')
const DESPUES = new Date('2026-12-21T19:30:00.000Z')

/** Mesa 4, 6 comensales: Tacos 120 + Refresco 40 + Pozole 90, cupón 10 % y servicio 10 % (el caso de prueba del plan). */
function cuenta(): DatosDeLaCuenta {
  return {
    cuenta: {
      id: 'ord1',
      subtotal: D('250'),
      discountAmount: D('25'),
      serviceChargeAmount: D('22.5'),
      deliveryFeeAmount: D('0'),
      taxAmount: D('34.65'),
      tipAmount: D('0'),
      total: D('247.5'),
      paidAmount: D('0'),
      remainingBalance: D('247.5'),
      thirdPartyCashDue: null,
      cashTipDue: null,
      covers: 6,
      customerId: 'cus1',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      contratoDePrecio: 'IVA_INCLUIDO',
      version: 3,
      updatedAt: ANTES,
    },
    renglones: [renglon('it1', 'Tacos', '120', 1), renglon('it2', 'Refresco', '40', 2), renglon('it3', 'Pozole', '90', 3)],
    descuentos: [
      {
        id: 'dsc1',
        orderId: 'ord1',
        discountId: 'cat1',
        couponCodeId: 'cup1',
        type: 'PERCENTAGE',
        name: 'MESA10',
        value: D('10'),
        amount: D('25'),
        taxReduction: D('3.85'),
        appliedToItemIds: ['it1', 'it2', 'it3'],
        reparto: { v: 1, renglones: { it1: 1200, it2: 400, it3: 900 } },
        usoContado: true,
        usoDevueltoAlAnular: false,
        aplicacionId: 'apl1',
        nacioEnOrderId: 'ord1',
        beneficiarioCustomerId: 'cus1',
        createdAt: ANTES,
      },
    ],
    cargos: [
      {
        id: 'chg1',
        orderId: 'ord1',
        serviceChargeId: 'svc1',
        name: 'Servicio 10 % desde 6 personas',
        type: 'PERCENTAGE',
        value: D('10'),
        amount: D('22.5'),
        taxable: true,
        isAutomatic: true,
        aplicacionId: 'apl2',
        renglones: { it1: { cents: 1080, base: 10800 }, it2: { cents: 360, base: 3600 }, it3: { cents: 810, base: 8100 } },
        createdAt: ANTES,
      },
    ],
    canjes: [],
    pagos: 0,
  }
}

function renglon(id: string, productName: string, unitPrice: string, sequence: number) {
  return {
    id,
    orderId: 'ord1',
    productId: `prod-${id}`,
    productName,
    quantity: 1,
    unitPrice: D(unitPrice),
    discountAmount: D('0'),
    taxAmount: D('0'),
    total: D(unitPrice),
    ivaTratamiento: null,
    weightQuantity: null,
    weightUnit: null,
    isCortesia: false,
    appliedDiscountId: null,
    orderPromotionId: null,
    seat: null,
    removedAt: null,
    notes: null,
    sequence,
    sentToKitchenAt: null,
    preparedAt: null,
    printedAt: null,
    createdAt: ANTES,
    updatedAt: ANTES,
  }
}

const canje = () => ({
  id: 'red1',
  couponCodeId: 'cup1',
  customerId: 'cus1',
  orderId: 'ord1',
  amountSaved: D('25'),
  aplicacionId: 'apl1',
  redeemedAt: ANTES,
})

describe('huellaDe: la foto del dinero de una cuenta', () => {
  const base = huellaDe(cuenta())

  it('la misma cuenta da la misma huella', () => {
    expect(huellaDe(cuenta())).toBe(base)
    expect(base).toMatch(/^[0-9a-f]{64}$/)
  })

  it('no depende del orden de las filas ni de las columnas, ni de cómo se escribe un importe', () => {
    const d = cuenta()
    d.renglones.reverse()
    d.cuenta = Object.fromEntries(Object.entries(d.cuenta).reverse())
    d.cuenta.total = D('247.50') // 247.5 y 247.50 son el mismo dinero
    expect(huellaDe(d)).toBe(base)
  })

  it('una nota de cocina o updatedAt no la cambian', () => {
    const d = cuenta()
    d.renglones[0].notes = 'sin cebolla'
    d.renglones[0].updatedAt = DESPUES
    d.renglones[1].sentToKitchenAt = DESPUES
    d.renglones[1].preparedAt = DESPUES
    d.renglones[2].course = 'Postres'
    d.cuenta.updatedAt = DESPUES
    d.cuenta.kitchenStatus = 'RECEIVED'
    expect(huellaDe(d)).toBe(base)
  })

  it('la version de la cuenta no la cambia (el Deshacer no depende de cuántas veces se tocó)', () => {
    const d = cuenta()
    d.cuenta.version = 99
    expect(huellaDe(d)).toBe(base)
  })

  it('cambia si el amount de una fila cambia sin subir version', () => {
    const descuento = cuenta()
    descuento.descuentos[0].amount = D('24.99')
    expect(huellaDe(descuento)).not.toBe(base)

    const cargo = cuenta()
    cargo.cargos[0].amount = D('22.49')
    expect(huellaDe(cargo)).not.toBe(base)

    const reparto = cuenta()
    // mismo total, otra repartición
    reparto.cargos[0].renglones = { it1: { cents: 1081, base: 10800 }, it2: { cents: 360, base: 3600 }, it3: { cents: 809, base: 8100 } }
    expect(huellaDe(reparto)).not.toBe(base)
  })

  it('cambia si el catálogo borra el descuento y discountId queda en null', () => {
    // discount.dashboard.service.ts:584-598: borrar un Discount del catálogo deja la fila de la cuenta con discountId = null.
    const d = cuenta()
    d.descuentos[0].discountId = null
    expect(huellaDe(d)).not.toBe(base)
  })

  it.each([
    ['un comensal', (d: DatosDeLaCuenta) => (d.cuenta.covers = 5)],
    ['un asiento', (d: DatosDeLaCuenta) => (d.renglones[1].seat = 2)],
    ['una marca de uso', (d: DatosDeLaCuenta) => (d.descuentos[0].usoContado = false)],
    ['un taxReduction distinto', (d: DatosDeLaCuenta) => (d.descuentos[0].taxReduction = D('3.84'))],
    ['otra clienta beneficiaria', (d: DatosDeLaCuenta) => (d.descuentos[0].beneficiarioCustomerId = null)],
    ['otra aplicación', (d: DatosDeLaCuenta) => (d.descuentos[0].aplicacionId = 'apl9')],
    ['otro precio', (d: DatosDeLaCuenta) => (d.renglones[0].unitPrice = D('121'))],
    ['un renglón menos', (d: DatosDeLaCuenta) => d.renglones.pop()],
    ['un pago más', (d: DatosDeLaCuenta) => (d.pagos = 1)],
    ['otro total en la cabecera', (d: DatosDeLaCuenta) => (d.cuenta.total = D('247.51'))],
    ['otra clienta en la cuenta', (d: DatosDeLaCuenta) => (d.cuenta.customerId = null)],
    ['la cuenta anulada', (d: DatosDeLaCuenta) => (d.cuenta.status = 'CANCELLED')],
  ])('cambia con %s', (_nombre, tocar) => {
    const d = cuenta()
    tocar(d)
    expect(huellaDe(d)).not.toBe(base)
  })

  it('cambia si aparece o cambia un CouponRedemption de la aplicación', () => {
    const conCanje = cuenta()
    conCanje.canjes = [canje()]
    const huellaConCanje = huellaDe(conCanje)
    expect(huellaConCanje).not.toBe(base)

    const otroImporte = cuenta()
    otroImporte.canjes = [{ ...canje(), amountSaved: D('12.5') }]
    expect(huellaDe(otroImporte)).not.toBe(huellaConCanje)

    const deOtraCuenta = cuenta() // el canje vive en la otra cuenta de la misma aplicación
    deOtraCuenta.canjes = [{ ...canje(), orderId: 'ord2' }]
    expect(huellaDe(deOtraCuenta)).not.toBe(huellaConCanje)
  })
})

describe('las columnas que cuentan están clasificadas una por una (nadie se cuela sin decidirlo)', () => {
  it.each([
    ['Order', 'cuenta'],
    ['OrderItem', 'renglon'],
  ] as const)('cada columna de %s cuenta o no cuenta, y nunca las dos', (modelo, clave) => {
    const escalares = Prisma.dmmf.datamodel.models
      .find(m => m.name === modelo)!
      .fields.filter(f => f.kind === 'scalar' || f.kind === 'enum')
      .map(f => f.name)
    const cuentan: readonly string[] = COLUMNAS_QUE_CUENTAN[clave]
    const noCuentan: readonly string[] = COLUMNAS_QUE_NO_CUENTAN[clave]
    expect(cuentan.filter(c => noCuentan.includes(c))).toEqual([])
    expect([...cuentan, ...noCuentan].sort()).toEqual([...escalares].sort())
  })

  it.each(['OrderDiscount', 'OrderServiceCharge', 'CouponRedemption'])(
    '%s no tiene updatedAt ni version (entra a la huella con todas sus columnas)',
    modelo => {
      const columnas = Prisma.dmmf.datamodel.models.find(m => m.name === modelo)!.fields.map(f => f.name)
      expect(columnas).not.toContain('updatedAt')
      expect(columnas).not.toContain('version')
    },
  )

  it('updatedAt, version y las notas de cocina están fuera', () => {
    expect(COLUMNAS_QUE_NO_CUENTAN.cuenta).toEqual(expect.arrayContaining(['updatedAt', 'version']))
    expect(COLUMNAS_QUE_NO_CUENTAN.renglon).toEqual(expect.arrayContaining(['updatedAt', 'notes']))
    expect(COLUMNAS_QUE_CUENTAN.cuenta).toEqual(expect.arrayContaining(['covers', 'total', 'discountAmount', 'serviceChargeAmount']))
    expect(COLUMNAS_QUE_CUENTAN.renglon).toEqual(expect.arrayContaining(['seat', 'unitPrice', 'total']))
  })
})

describe('huellaDeLaCuentaEnTx: lee con tope y llama a la misma huella', () => {
  function txFalsa(datos: DatosDeLaCuenta = cuenta(), extra: { descuentos?: unknown[] } = {}) {
    return {
      order: { findUnique: jest.fn().mockResolvedValue(datos.cuenta) },
      orderItem: { findMany: jest.fn().mockResolvedValue(datos.renglones) },
      orderDiscount: { findMany: jest.fn().mockResolvedValue(extra.descuentos ?? datos.descuentos) },
      orderServiceCharge: { findMany: jest.fn().mockResolvedValue(datos.cargos) },
      couponRedemption: { findMany: jest.fn().mockResolvedValue(datos.canjes) },
      payment: { count: jest.fn().mockResolvedValue(datos.pagos) },
    }
  }

  it('da la misma huella que huellaDe con las mismas filas', async () => {
    const tx = txFalsa()
    await expect(huellaDeLaCuentaEnTx(tx as never, 'ord1')).resolves.toBe(huellaDe(cuenta()))
  })

  it('la cabecera se lee sólo con sus columnas que cuentan (nada de updatedAt, version ni notas)', async () => {
    const tx = txFalsa()
    await huellaDeLaCuentaEnTx(tx as never, 'ord1')
    const { select, where } = tx.order.findUnique.mock.calls[0][0]
    expect(where).toEqual({ id: 'ord1' })
    expect(Object.keys(select).sort()).toEqual([...COLUMNAS_QUE_CUENTAN.cuenta].sort())
    expect(select).not.toHaveProperty('version')
    expect(select).not.toHaveProperty('updatedAt')
  })

  it('toda lectura de filas lleva tope', async () => {
    const tx = txFalsa()
    await huellaDeLaCuentaEnTx(tx as never, 'ord1')
    for (const lector of [tx.orderItem.findMany, tx.orderDiscount.findMany, tx.orderServiceCharge.findMany, tx.couponRedemption.findMany]) {
      expect(lector.mock.calls[0][0].take).toEqual(expect.any(Number))
    }
  })

  it('busca el canje por la cuenta y por la aplicación de sus descuentos (la otra cuenta puede tenerlo)', async () => {
    const tx = txFalsa()
    await huellaDeLaCuentaEnTx(tx as never, 'ord1')
    expect(tx.couponRedemption.findMany.mock.calls[0][0].where).toEqual({ OR: [{ orderId: 'ord1' }, { aplicacionId: { in: ['apl1'] } }] })
  })

  it('una cuenta sin aplicaciones sólo busca el canje de la cuenta', async () => {
    const datos = cuenta()
    datos.descuentos = []
    const tx = txFalsa(datos)
    await huellaDeLaCuentaEnTx(tx as never, 'ord1')
    expect(tx.couponRedemption.findMany.mock.calls[0][0].where).toEqual({ orderId: 'ord1' })
  })

  it('una cuenta que no existe no tiene huella', async () => {
    const tx = txFalsa()
    tx.order.findUnique.mockResolvedValue(null)
    await expect(huellaDeLaCuentaEnTx(tx as never, 'ord1')).rejects.toThrow('ord1')
  })

  it('si una lectura se topa, falla en vez de calcular una huella de una cuenta cortada', async () => {
    const tx = txFalsa()
    tx.orderItem.findMany.mockResolvedValue(Array.from({ length: 2001 }, (_, i) => renglon(`it${i}`, 'x', '1', i)))
    await expect(huellaDeLaCuentaEnTx(tx as never, 'ord1')).rejects.toThrow(/demasiado grande/)
  })

  it('el tope es un rechazo de negocio con su código (400), no un error interno', async () => {
    const tx = txFalsa()
    tx.orderDiscount.findMany.mockResolvedValue(Array.from({ length: 2001 }, () => ({})))
    await expect(huellaDeLaCuentaEnTx(tx as never, 'ord1')).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_DEMASIADO_GRANDE' })
  })
})
