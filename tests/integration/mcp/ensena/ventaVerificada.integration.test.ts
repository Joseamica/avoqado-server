/** hz:39ee10e9:D9 · `edit_sale_verification` y `reopen_sale_verification`: qué venta es, cuánto dinero se mueve y qué pasa con la comisión. */
import prisma from '@/utils/prismaClient'
import { registerSaleVerificationTools } from '@/mcp/tools/saleVerifications'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { materializeEntries, reconcileClawbacks } from '@/services/dashboard/cash-out/cash-out.ledger.service'
import {
  editOrgSaleVerification,
  ensayarEdicionDeVenta,
  setOrgSaleVerificationNumbers,
} from '@/services/dashboard/sale-verification.org.dashboard.service'
import { operationHash } from '@/utils/operationHash'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena, type Parte } from '../../../__helpers__/ensenaLoQueGuarda'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { confirmarMientras, mundoDelAsistente } from './_mundo'

const mundo = mundoDelAsistente('verificada', registerSaleVerificationTools)
const DIA = '2026-07-06T18:00:00Z' // lunes a mediodía en la tienda
let n = 0
type Conexion = (typeof mundo)['c']

beforeAll(async () => {
  const { venueId, orgId, owner } = mundo.m
  const modulo = await prisma.module.upsert({
    where: { code: 'SERIALIZED_INVENTORY' },
    update: {},
    create: { code: 'SERIALIZED_INVENTORY', name: 'Artículos con serie', defaultConfig: {} },
  })
  await prisma.venueModule.create({ data: { venueId, moduleId: modulo.id, enabled: true, enabledBy: owner } })
  await prisma.organizationModule.create({
    data: { organizationId: orgId, moduleId: modulo.id, enabled: true, enabledBy: owner, config: { features: { linkingNumber: true } } },
  })
  await prisma.cashOutScheduleDay.create({ data: { venueId, day: new Date('2026-07-06'), createdById: owner } })
  await prisma.cashOutCommissionRate.createMany({
    data: (['LINEA_NUEVA', 'PORTABILIDAD'] as const).map(saleType => ({
      venueId,
      saleType,
      minCount: 1,
      amount: saleType === 'LINEA_NUEVA' ? 20 : 35,
      createdById: owner,
    })),
  })
})
afterAll(async () => {
  if (!mundo.m) return
  const suyo = { where: { venueId: mundo.m.venueId } }
  await prisma.promoterCommissionEntry.deleteMany(suyo)
  await prisma.saleVerification.deleteMany(suyo)
  await prisma.cashOutScheduleDay.deleteMany(suyo)
  await prisma.cashOutCommissionRate.deleteMany(suyo)
  await prisma.venueModule.deleteMany(suyo)
  await prisma.organizationModule.deleteMany({ where: { organizationId: mundo.m.orgId } })
})

/** La venta de una SIM como la deja la terminal: 1 artículo y su cobro completo. */
async function venta(
  verificacion: Record<string, unknown> = {},
  o: { importe?: number; pago?: Record<string, unknown>; comision?: 'AVAILABLE' | 'WITHDRAWN' | 'CLAWED_BACK' } = {},
) {
  const { venueId, bea } = mundo.m
  const importe = o.importe ?? 100
  const cuenta = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `SIM-${++n}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      subtotal: importe,
      taxAmount: 0,
      total: importe,
      paidAmount: importe,
      remainingBalance: 0,
      createdById: bea,
    },
  })
  const renglon = await prisma.orderItem.create({
    data: { orderId: cuenta.id, productName: 'SIM', quantity: 1, unitPrice: importe, taxAmount: 0, total: importe },
  })
  const pago = await prisma.payment.create({
    data: {
      venueId,
      orderId: cuenta.id,
      amount: importe,
      tipAmount: 0,
      method: 'CASH',
      fundsFlow: 'CASH_DRAWER',
      status: 'COMPLETED',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: importe,
      processedById: bea,
      ...o.pago,
    },
  })
  const sv = await prisma.saleVerification.create({
    data: {
      venueId,
      paymentId: pago.id,
      staffId: bea,
      photos: [],
      serialNumbers: [`895214000000000${String(n).padStart(4, '0')}`],
      status: 'PENDING',
      createdAt: new Date(DIA),
      ...verificacion,
    } as never,
  })
  if (o.comision)
    await prisma.promoterCommissionEntry.create({
      data: {
        saleVerificationId: sv.id,
        venueId,
        staffId: bea,
        saleType: 'LINEA_NUEVA',
        businessDate: new Date('2026-07-06'),
        weekStart: new Date('2026-07-06'),
        tier: 1,
        amount: 20,
        status: o.comision,
      },
    })
  return { cuenta, renglon, pago, sv }
}
type Venta = Awaited<ReturnType<typeof venta>>
const aprobada = () => ({ status: 'COMPLETED', reviewedById: mundo.m.owner, reviewedAt: new Date(DIA) })
const conocidos = () => [mundo.m.venueId, mundo.m.owner, mundo.m.bea]
/** La comisión de esa venta: la mueve la revisión de comisiones, después; aquí sólo se dice. */
const COMISION = '$20.00'
const cual = async (v: Venta) =>
  `la venta del SIM ${v.sv.serialNumbers[0]} que hizo bea QA en ${
    (await prisma.venue.findUniqueOrThrow({ where: { id: mundo.m.venueId }, select: { name: true } })).name
  } el 6 de julio de 2026`
const cambia = (v: Venta, de: Record<string, unknown>, a: Record<string, unknown>): Efecto => ({
  tabla: 'SaleVerification',
  es: { id: v.sv.id },
  de,
  a,
})
const pasa = (v: Venta, de: string, a: string): Efecto => cambia(v, { status: de }, { status: a })
const importe = (v: Venta, de: number, a: number, neto = a): Efecto[] => [
  { tabla: 'Payment', es: { id: v.pago.id }, de: { amount: de }, a: { amount: a, netAmount: neto } },
  { tabla: 'Order', es: { id: v.cuenta.id }, de: { total: de, paidAmount: de }, a: { total: a, subtotal: a, paidAmount: a } },
  { tabla: 'OrderItem', es: { id: v.renglon.id }, de: { total: de }, a: { total: a, unitPrice: a } },
]
const revisor = (): Caso['interno'] => ({
  'SaleVerification.reviewedById': [mundo.m.owner, 'quien la revisa es quien confirma'],
  'SaleVerification.reviewedAt': 'cuándo se confirma',
})
const EN_REVISION = 'En revisión por administración'
const change = (v: Venta, to: Record<string, unknown>) => ({
  change: {
    saleVerificationId: v.sv.id,
    from: { status: v.sv.status, isPortabilidad: v.sv.isPortabilidad, amount: Number(v.pago.amount) },
    to,
  },
})
const FALTA_LA_COMISION = ' Su comisión se revisa después y aparte: aquí todavía no se confirma.'
const editar = async (v: Venta, to: Record<string, unknown>, partes: Parte[], extra: Partial<Caso> = {}) => ({
  c: mundo.c,
  conocidos: conocidos(),
  pedir: { saleVerificationId: v.sv.id, reason: 'corrección de la oficina', ...to },
  mensaje: [{ dice: `Se corrige ${await cual(v)}.`, sigueIgual: { tabla: 'Staff', es: { id: mundo.m.bea } } } as Parte, ...partes],
  datos: change(v, to),
  contesta: {
    ...{ ok: true, saleVerificationId: v.sv.id, updated: to, status: to.status ?? v.sv.status },
    message: `Quedó corregida ${await cual(v)}.${partes.some(p => p.dice.includes('siguiente revisión')) ? FALTA_LA_COMISION : ''}`,
  },
  ...extra,
})

ensena('edit_sale_verification', 'importe y forma de pago', ['saleVerificationId', 'reason', 'amount', 'paymentForm=OTHER'], async () => {
  const v = await venta()
  return editar(v, { amount: 150, paymentForm: 'OTHER' }, [
    {
      dice: `El importe pasa de $100.00 a $150.00, también en su cuenta ${v.cuenta.orderNumber}, que queda pagada.`,
      guarda: importe(v, 100, 150),
    },
    {
      dice: 'La forma de pago pasa de efectivo a otro medio y deja de contar como efectivo de la caja.',
      guarda: { tabla: 'Payment', es: { id: v.pago.id }, de: { method: 'CASH' }, a: { method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED' } },
    },
  ])
})

ensena('edit_sale_verification', 'con comisión de tarjeta', ['saleVerificationId', 'reason', 'amount'], async () => {
  const v = await venta({}, { pago: { method: 'CREDIT_CARD', fundsFlow: null, feeAmount: 3.5, netAmount: 96.5 } })
  return editar(v, { amount: 150 }, [
    {
      dice: `El importe pasa de $100.00 a $150.00, también en su cuenta ${v.cuenta.orderNumber}, que queda pagada; ya sin la comisión de la tarjeta, $146.50.`,
      guarda: importe(v, 100, 150, 146.5),
    },
  ])
})

ensena('edit_sale_verification', 'a tarjeta', ['saleVerificationId', 'reason', 'paymentForm=CARD'], async () => {
  const v = await venta({}, { pago: { method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED' } })
  return editar(v, { paymentForm: 'CARD' }, [
    {
      dice: 'La forma de pago pasa de otro medio a tarjeta de crédito.',
      guarda: { tabla: 'Payment', es: { id: v.pago.id }, de: { method: 'OTHER' }, a: { method: 'CREDIT_CARD' } },
    },
  ])
})

ensena('edit_sale_verification', 'a efectivo', ['saleVerificationId', 'reason', 'paymentForm=CASH'], async () => {
  const v = await venta({}, { pago: { method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED' } })
  return editar(v, { paymentForm: 'CASH' }, [
    {
      dice: 'La forma de pago pasa de otro medio a efectivo y cuenta como efectivo de la caja.',
      guarda: { tabla: 'Payment', es: { id: v.pago.id }, de: { method: 'OTHER' }, a: { method: 'CASH', fundsFlow: 'CASH_DRAWER' } },
    },
  ])
})

ensena(
  'edit_sale_verification',
  'a línea nueva y aprobada',
  ['saleVerificationId', 'reason', 'isPortabilidad=false', 'status=COMPLETED'],
  async () => {
    const v = await venta({
      status: 'FAILED',
      isPortabilidad: true,
      portedNumber: '5512345678',
      portedNumberSource: 'TPV',
      portedNumberSetAt: new Date(DIA),
      reviewNotes: 'Falta la foto',
      rejectionReasons: ['REVIEW_ILLEGIBLE_IMAGES'],
      reviewedById: mundo.m.ana,
      reviewedAt: new Date(DIA),
    })
    return editar(
      v,
      { isPortabilidad: false, status: 'COMPLETED' },
      [
        {
          dice: 'Pasa de portabilidad a línea nueva y se borra su número portado 5512345678.',
          guarda: cambia(
            v,
            { isPortabilidad: true, portedNumber: '5512345678' },
            { isPortabilidad: false, portedNumber: null, portedNumberSource: null, portedNumberSetAt: null },
          ),
        },
        { dice: 'Pasa de «Revisar por promotor» a «Aprobada».', guarda: pasa(v, 'FAILED', 'COMPLETED') },
        {
          dice: 'Se quitan los motivos que tenía marcados.',
          guarda: cambia(v, { rejectionReasons: ['REVIEW_ILLEGIBLE_IMAGES'] }, { rejectionReasons: [] }),
        },
        {
          dice: 'En la siguiente revisión de comisiones bea QA gana la de esta venta, hoy $20.00.',
          regla: 'la da la revisión de comisiones, después: abajo, «la comisión que se anuncia es la que se da»',
        },
      ],
      { interno: revisor(), conocidos: [...conocidos(), COMISION] },
    )
  },
)

ensena('edit_sale_verification', 'a portabilidad', ['saleVerificationId', 'reason', 'isPortabilidad=true'], async () => {
  const v = await venta(aprobada(), { comision: 'AVAILABLE' })
  return editar(v, { isPortabilidad: true }, [
    { dice: 'Pasa de línea nueva a portabilidad.', guarda: cambia(v, { isPortabilidad: false }, { isPortabilidad: true }) },
    {
      dice: 'bea QA conserva la comisión de $20.00 que ya tiene por esta venta.',
      sigueIgual: { tabla: 'PromoterCommissionEntry', es: { saleVerificationId: v.sv.id, amount: 20, status: 'AVAILABLE' } },
    },
  ])
})

ensena('edit_sale_verification', 'aprobada → por corregir', ['saleVerificationId', 'reason', 'status=FAILED', 'reviewNotes'], async () => {
  const v = await venta(aprobada(), { comision: 'AVAILABLE' })
  return editar(
    v,
    { status: 'FAILED' },
    [
      { dice: 'Pasa de «Aprobada» a «Revisar por promotor».', guarda: pasa(v, 'COMPLETED', 'FAILED') },
      {
        dice: 'A bea QA le llega qué corregir: «Falta la foto de la vinculación».',
        guarda: cambia(v, { reviewNotes: null }, { reviewNotes: 'Falta la foto de la vinculación' }),
      },
      {
        dice: 'Si en la siguiente revisión de comisiones sigue sin aprobarse, a bea QA se le quita su comisión de $20.00, y aprobarla después no se la regresa.',
        regla: 'la quita la revisión de comisiones, después: abajo, «la comisión que se quita no regresa»',
      },
    ],
    {
      pedir: {
        saleVerificationId: v.sv.id,
        reason: 'documentación incompleta',
        status: 'FAILED',
        reviewNotes: 'Falta la foto de la vinculación',
      },
      interno: { 'SaleVerification.reviewedAt': 'cuándo se confirma' },
      conocidos: [...conocidos(), COMISION],
    },
  )
})

ensena('edit_sale_verification', 'rechazada', ['saleVerificationId', 'reason', 'status=REJECTED'], async () => {
  const v = await venta(aprobada(), { comision: 'WITHDRAWN' })
  return editar(
    v,
    { status: 'REJECTED' },
    [
      { dice: 'Pasa de «Aprobada» a «Rechazada».', guarda: pasa(v, 'COMPLETED', 'REJECTED') },
      {
        dice: 'Motivo: «corrección de la oficina».',
        guarda: cambia(v, { reviewNotes: null }, { reviewNotes: 'corrección de la oficina' }),
      },
      {
        dice: 'bea QA ya retiró su comisión de $20.00 por esta venta: si en la siguiente revisión de comisiones sigue sin aprobarse, queda marcada como quitada, pero no se le descuenta sola.',
        regla: 'la marca la revisión de comisiones, después: abajo, «la comisión ya retirada»',
      },
    ],
    { interno: { 'SaleVerification.reviewedAt': 'cuándo se confirma' }, conocidos: [...conocidos(), COMISION] },
  )
})

ensena('edit_sale_verification', 'de vuelta a revisión', ['saleVerificationId', 'reason', 'status=PENDING'], async () => {
  const v = await venta({ status: 'REJECTED', reviewedById: mundo.m.ana, reviewedAt: new Date(DIA), reviewNotes: 'SIM repetida' })
  return editar(v, { status: 'PENDING' }, [
    { dice: `Pasa de «Rechazada» a «${EN_REVISION}».`, guarda: pasa(v, 'REJECTED', 'PENDING') },
    {
      dice: 'Se borra el comentario que tenía: «SIM repetida».',
      guarda: cambia(v, { reviewNotes: 'SIM repetida' }, { reviewNotes: null }),
    },
    {
      dice: 'Ya no dice que la revisó ana QA.',
      guarda: cambia(v, { reviewedById: mundo.m.ana }, { reviewedById: null, reviewedAt: null }),
    },
  ])
})

ensena(
  'edit_sale_verification',
  'los números',
  ['saleVerificationId', 'reason', 'linkingNumber', 'portedNumber', 'allowNineDigits=true'],
  async () => {
    const v = await venta({ isPortabilidad: true, linkingNumber: '5511112222' })
    return {
      ...(await editar(v, {}, [])),
      pedir: {
        saleVerificationId: v.sv.id,
        reason: 'número mal capturado',
        linkingNumber: '55 1234-5678',
        portedNumber: '551234567',
        allowNineDigits: true,
      },
      mensaje: [
        {
          dice: `Se corrige ${await cual(v)}: su número de vinculación pasa de 5511112222 a 5512345678; su número portado queda en 551234567.`,
          guarda: cambia(
            v,
            { linkingNumber: '5511112222', portedNumber: null },
            { linkingNumber: '5512345678', portedNumber: '551234567' },
          ),
        },
        {
          dice: 'Queda como corregido por administración.',
          guarda: cambia(v, { linkingNumberSource: null }, { linkingNumberSource: 'BACKOFFICE', portedNumberSource: 'BACKOFFICE' }),
        },
      ],
      datos: {
        change: {
          saleVerificationId: v.sv.id,
          numbers: { linkingNumber: { from: '5511112222', to: '5512345678' }, portedNumber: { from: null, to: '551234567' } },
        },
      },
      interno: {
        'SaleVerification.linkingNumberSetAt': 'cuándo se confirma',
        'SaleVerification.portedNumberSetAt': 'cuándo se confirma',
      },
      contesta: { ok: true, saleVerificationId: v.sv.id, updated: { linkingNumber: '5512345678', portedNumber: '551234567' } },
    }
  },
)

ensena(
  'edit_sale_verification',
  'sólo el de vinculación',
  ['saleVerificationId', 'reason', 'linkingNumber', 'allowNineDigits=false'],
  async () => {
    const v = await venta()
    return {
      ...(await editar(v, {}, [])),
      pedir: { saleVerificationId: v.sv.id, reason: 'faltaba', linkingNumber: '5512345678', allowNineDigits: false },
      mensaje: [
        {
          dice: `Se corrige ${await cual(v)}: su número de vinculación queda en 5512345678.`,
          guarda: cambia(v, { linkingNumber: null }, { linkingNumber: '5512345678' }),
        },
        {
          dice: 'Queda como corregido por administración.',
          guarda: cambia(v, { linkingNumberSource: null }, { linkingNumberSource: 'BACKOFFICE' }),
        },
      ],
      datos: { change: { saleVerificationId: v.sv.id, numbers: { linkingNumber: { from: null, to: '5512345678' } } } },
      interno: { 'SaleVerification.linkingNumberSetAt': 'cuándo se confirma' },
      contesta: { ok: true, saleVerificationId: v.sv.id, updated: { linkingNumber: '5512345678' } },
    }
  },
)

ensena('reopen_sale_verification', 'con su comisión', ['saleVerificationId', 'reason'], async () => {
  const v = await venta({ ...aprobada(), reviewNotes: 'Todo en orden' }, { comision: 'AVAILABLE' })
  return {
    c: mundo.c,
    conocidos: [...conocidos(), COMISION],
    pedir: { saleVerificationId: v.sv.id, reason: 'documento incorrecto' },
    mensaje: [
      { dice: `Se reabre ${await cual(v)}: pasa de «Aprobada» a «${EN_REVISION}».`, guarda: pasa(v, 'COMPLETED', 'PENDING') },
      {
        dice: 'Ya no dice que la revisó owner QA.',
        guarda: cambia(v, { reviewedById: mundo.m.owner }, { reviewedById: null, reviewedAt: null }),
      },
      {
        dice: 'Se borra el comentario que tenía: «Todo en orden».',
        guarda: cambia(v, { reviewNotes: 'Todo en orden' }, { reviewNotes: null }),
      },
      {
        dice: 'El SIM sigue vendido y el cobro no cambia.',
        sigueIgual: { tabla: 'Payment', es: { id: v.pago.id, amount: 100, status: 'COMPLETED' } },
      },
      {
        dice: 'Si en la siguiente revisión de comisiones sigue sin aprobarse, a bea QA se le quita su comisión de $20.00, y aprobarla después no se la regresa.',
        regla: 'la quita la revisión de comisiones, después: abajo, «la comisión que se quita no regresa»',
      },
    ],
    datos: { change: { saleVerificationId: v.sv.id, from: 'COMPLETED', to: 'PENDING' } },
    contesta: {
      ...{ ok: true, saleVerificationId: v.sv.id, status: 'PENDING' },
      message: `Quedó reabierta ${await cual(v)}.${FALTA_LA_COMISION}`,
    },
  }
})

const pedirYConfirmar = async (herramienta: string, pedir: Record<string, unknown>, c: Conexion = mundo.c) => {
  const vista = await c.call(herramienta, pedir)
  const hecho = await c.call(herramienta, {
    ...vista.confirmationArguments,
    confirm: true,
    confirmationToken: vista.confirmationToken,
  })
  return { vista, hecho }
}
const comisionDe = (v: Venta) =>
  prisma.promoterCommissionEntry.findUnique({ where: { saleVerificationId: v.sv.id }, select: { amount: true, status: true } })

describe('lo que hace después la revisión de comisiones', () => {
  it('la comisión que se anuncia es la que se da', async () => {
    const v = await venta({ isPortabilidad: true })
    const { vista, hecho } = await pedirYConfirmar('edit_sale_verification', {
      saleVerificationId: v.sv.id,
      status: 'COMPLETED',
      reason: 'ya se revisó',
    })
    expect(vista.message).toContain('bea QA gana la de esta venta, hoy $35.00.')
    expect(hecho.ok).toBe(true)
    await materializeEntries(mundo.m.venueId)
    const dada = (await comisionDe(v))!
    expect({ ...dada, amount: Number(dada.amount) }).toEqual({ amount: 35, status: 'AVAILABLE' })
  })

  it('🔴 cuenta las de antes que ya se aprobaron y todavía no tienen comisión; y si otra venta la mueve, su «sí» sigue valiendo', async () => {
    const { venueId, owner } = mundo.m
    const [otroLunes, martes] = ['2026-07-13', '2026-07-14']
    await prisma.cashOutScheduleDay.create({ data: { venueId, day: new Date(otroLunes), createdById: owner } })
    const { id: nivel2 } = await prisma.cashOutCommissionRate.create({
      data: { venueId, saleType: 'LINEA_NUEVA', minCount: 2, amount: 50, createdById: owner },
    })
    try {
      const v = await venta({ createdAt: new Date(`${otroLunes}T20:00:00Z`) })
      await venta({ ...aprobada(), createdAt: new Date(`${martes}T18:00:00Z`) }) // no es de antes, ni de un día activo
      const pedir = { saleVerificationId: v.sv.id, status: 'COMPLETED', reason: 'ya se revisó' }
      const sola = await mundo.c.call('edit_sale_verification', pedir)
      expect(sola.message).toContain('bea QA gana la de esta venta, hoy $20.00.')
      await venta({ ...aprobada(), createdAt: new Date(`${otroLunes}T18:00:00Z`) })
      expect((await mundo.c.call('edit_sale_verification', pedir)).message).toContain('hoy $50.00.')
      expect(
        await mundo.c.call('edit_sale_verification', {
          ...{ ...sola.confirmationArguments, confirm: true, confirmationToken: sola.confirmationToken },
        }),
      ).toMatchObject({ ok: true, status: 'COMPLETED' })
      await materializeEntries(venueId)
      expect(Number((await comisionDe(v))!.amount)).toBe(50)
    } finally {
      await prisma.cashOutCommissionRate.delete({ where: { id: nivel2 } })
      await prisma.cashOutScheduleDay.deleteMany({ where: { venueId, day: new Date(otroLunes) } })
    }
  })

  it('🔴 una de antes sin tarifa se salta y no sube el nivel, igual que al pagarlas', async () => {
    const { venueId, owner } = mundo.m
    const lunes = '2026-07-20'
    await prisma.cashOutScheduleDay.create({ data: { venueId, day: new Date(lunes), createdById: owner } })
    // Las portabilidades sólo pagan desde la segunda de la semana: la primera no tiene tarifa.
    const { id: dePorta, minCount } = await prisma.cashOutCommissionRate.findFirstOrThrow({ where: { venueId, saleType: 'PORTABILIDAD' } })
    await prisma.cashOutCommissionRate.update({ where: { id: dePorta }, data: { minCount: 2 } })
    const { id: nivel2 } = await prisma.cashOutCommissionRate.create({
      data: { venueId, saleType: 'LINEA_NUEVA', minCount: 2, amount: 50, createdById: owner },
    })
    try {
      await venta({ ...aprobada(), isPortabilidad: true, createdAt: new Date(`${lunes}T17:00:00Z`) })
      const v = await venta({ createdAt: new Date(`${lunes}T20:00:00Z`) })
      const { vista } = await pedirYConfirmar('edit_sale_verification', {
        ...{ saleVerificationId: v.sv.id, status: 'COMPLETED', reason: 'ya se revisó' },
      })
      expect(vista.message).toContain('bea QA gana la de esta venta, hoy $20.00.')
      await materializeEntries(venueId)
      expect(Number((await comisionDe(v))!.amount)).toBe(20)
    } finally {
      await prisma.cashOutCommissionRate.delete({ where: { id: nivel2 } })
      await prisma.cashOutCommissionRate.update({ where: { id: dePorta }, data: { minCount } })
      await prisma.cashOutScheduleDay.deleteMany({ where: { venueId, day: new Date(lunes) } })
    }
  })

  it.each([
    ['AVAILABLE', 'la comisión que se quita no regresa'],
    ['WITHDRAWN', 'la comisión ya retirada'],
  ] as const)('%s · %s', async (estado, _porque) => {
    const v = await venta(aprobada(), { comision: estado })
    await pedirYConfirmar('reopen_sale_verification', { saleVerificationId: v.sv.id, reason: 'documento incorrecto' })
    await reconcileClawbacks(mundo.m.venueId)
    expect((await comisionDe(v))!.status).toBe('CLAWED_BACK')
    const { vista } = await pedirYConfirmar('edit_sale_verification', {
      saleVerificationId: v.sv.id,
      status: 'COMPLETED',
      reason: 'ya se revisó',
    })
    expect(vista.message).toContain('La comisión de $20.00 que ya se le quitó a bea QA por esta venta no regresa.')
    await materializeEntries(mundo.m.venueId)
    expect((await comisionDe(v))!.status).toBe('CLAWED_BACK')
  })
})

describe('lo que no se puede guardar se dice antes de pedir el sí', () => {
  it('una cuenta con dos artículos: el importe no se corrige aquí', async () => {
    const v = await venta()
    await prisma.orderItem.create({
      data: { orderId: v.cuenta.id, productName: 'Funda', quantity: 1, unitPrice: 0, taxAmount: 0, total: 0 },
    })
    const vista = await mundo.c.call('edit_sale_verification', { saleVerificationId: v.sv.id, amount: 150, reason: 'mal capturado' })
    expect(vista).toMatchObject({ ok: false, code: 'SALE_AMOUNT_NOT_SIMPLE' })
    expect(vista.requiresConfirmation).toBeUndefined()
  })

  it('lo mismo que ya tiene: no hay nada que confirmar', async () => {
    const v = await venta()
    const vista = await mundo.c.call('edit_sale_verification', { saleVerificationId: v.sv.id, amount: 100, reason: 'mal capturado' })
    expect(vista).toEqual({ ok: false, error: 'Esa venta ya está así: no hay nada que cambiar.' })
  })

  it('un comentario que no se va a guardar se dice', async () => {
    const v = await venta()
    const vista = await mundo.c.call('edit_sale_verification', {
      saleVerificationId: v.sv.id,
      status: 'COMPLETED',
      reviewNotes: 'todo bien',
      reason: 'ya se revisó',
    })
    expect(vista.message).toContain('El comentario «todo bien» no se guarda: sólo va en «Revisar por promotor» o «Rechazada».')
  })
})

it('quien no puede ver comisiones no lee cuánto es', async () => {
  const { m } = mundo
  await prisma.venueRolePermission.create({
    data: {
      venueId: m.venueId,
      role: 'OWNER',
      exactPermissions: ['sale-verifications:read', 'sale-verifications:reopen'],
      modifiedBy: m.owner,
    },
  })
  try {
    const scope = { ...(await resolveScope(m.owner, m.orgId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
    const c = await conectarPorElCatalogo(s => registerSaleVerificationTools(s, scope), scope)
    const v = await venta(aprobada(), { comision: 'AVAILABLE' })
    const vista = await c.call('reopen_sale_verification', { saleVerificationId: v.sv.id, reason: 'documento incorrecto' })
    await c.close()
    expect(vista.message).toContain('a bea QA se le quita su comisión, y aprobarla después no se la regresa.')
    expect(vista.message).not.toContain('$20')
  } finally {
    await prisma.venueRolePermission.deleteMany({ where: { venueId: m.venueId } })
  }
})

describe('cambia mientras se lee', () => {
  it.each([
    ['le corrigen el importe', (v: Venta) => prisma.payment.update({ where: { id: v.pago.id }, data: { amount: 120 } })],
    ['la aprueban', (v: Venta) => prisma.saleVerification.update({ where: { id: v.sv.id }, data: { status: 'COMPLETED' } })],
  ])('corregir: %s', async (_, entretanto) => {
    const v = await venta()
    await comprobarQueSeDetiene(mundo.c, 'edit_sale_verification', {
      pedir: { saleVerificationId: v.sv.id, amount: 150, reason: 'mal capturado' },
      entretanto: () => entretanto(v),
    })
  })

  it('reabrir: se queda sin su comisión', async () => {
    const v = await venta(aprobada(), { comision: 'AVAILABLE' })
    await comprobarQueSeDetiene(mundo.c, 'reopen_sale_verification', {
      pedir: { saleVerificationId: v.sv.id, reason: 'documento incorrecto' },
      entretanto: () => prisma.promoterCommissionEntry.update({ where: { saleVerificationId: v.sv.id }, data: { status: 'WITHDRAWN' } }),
    })
  })

  it('🔴 reabrir: le escriben un comentario justo al guardar', async () => {
    const v = await venta(aprobada())
    const vista = await mundo.c.call('reopen_sale_verification', { saleVerificationId: v.sv.id, reason: 'documento incorrecto' })
    const hecho = await confirmarMientras(mundo.c, 'reopen_sale_verification', vista, tx =>
      tx.saleVerification.update({ where: { id: v.sv.id }, data: { reviewNotes: 'Ojo: es de otra persona' } }),
    )
    expect(hecho).toMatchObject({ ok: false, stale: true })
    expect(await prisma.saleVerification.findUnique({ where: { id: v.sv.id } })).toMatchObject({
      status: 'COMPLETED',
      reviewNotes: 'Ojo: es de otra persona',
    })
  })

  it('🔴 corregir: le cambian el importe justo al guardar', async () => {
    const v = await venta()
    const vista = await mundo.c.call('edit_sale_verification', { saleVerificationId: v.sv.id, amount: 150, reason: 'mal capturado' })
    const hecho = await confirmarMientras(mundo.c, 'edit_sale_verification', vista, tx =>
      tx.payment.update({ where: { id: v.pago.id }, data: { amount: 120 } }),
    )
    expect(hecho).toMatchObject({ ok: false, stale: true })
    expect(Number((await prisma.payment.findUniqueOrThrow({ where: { id: v.pago.id } })).amount)).toBe(120)
  })

  it('🔴 y entre calcular y guardar: el servicio lo nota aunque la herramienta no', async () => {
    const v = await venta({ linkingNumber: '5511112222' })
    const cambio = { saleVerificationId: v.sv.id, editedById: mundo.m.owner, amount: 150, reason: 'mal capturado' }
    const visto = operationHash(await ensayarEdicionDeVenta(mundo.m.orgId, cambio))
    await prisma.payment.update({ where: { id: v.pago.id }, data: { amount: 120 } })
    await expect(editOrgSaleVerification(mundo.m.orgId, { ...cambio, visto })).rejects.toMatchObject({ code: 'LO_VISTO_CAMBIO' })
    expect(Number((await prisma.payment.findUniqueOrThrow({ where: { id: v.pago.id } })).amount)).toBe(120)
    await expect(
      setOrgSaleVerificationNumbers(mundo.m.orgId, {
        saleVerificationId: v.sv.id,
        editedById: mundo.m.owner,
        linkingNumber: '5512345678',
        visto: { linkingNumber: '5599999999', portedNumber: null },
      }),
    ).rejects.toMatchObject({ code: 'LO_VISTO_CAMBIO' })
  })
})

describe('🔴 cargar un periodo en una hoja de cálculo: página por página están todas, una vez, y ninguna de otro día', () => {
  it('del 19 al 30 de diciembre, en la hora de México y con muchas ventas a la misma hora', async () => {
    const el = (createdAt: string) => venta({ ...aprobada(), createdAt: new Date(createdAt) }, { pago: { createdAt: new Date(createdAt) } })
    const dentro: string[] = []
    for (const t of ['2026-12-19T06:00:00.000Z', '2026-12-31T05:59:59.500Z', ...Array(40).fill('2026-12-24T18:00:00.000Z')])
      dentro.push((await el(t)).sv.id)
    for (const t of ['2026-12-19T05:59:59.999Z', '2026-12-31T06:00:00.000Z']) await el(t)
    await venta({ createdAt: new Date('2026-12-24T18:00:00Z') }, { pago: { createdAt: new Date('2026-12-24T18:00:00Z') } }) // en revisión

    const pide = { status: 'COMPLETED', fromDate: '2026-12-19', toDate: '2026-12-30', compact: true, pageSize: 15 }
    const paginas = []
    let totalPages = 1
    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
      const p = await mundo.c.call('list_sale_verifications', { ...pide, pageNumber })
      totalPages = p.pagination.totalPages
      expect(p.pagination.totalCount).toBe(dentro.length)
      paginas.push(p)
    }
    const { columns } = paginas[0]
    const filas = paginas.flatMap(p => p.rows)
    expect(paginas).toHaveLength(3)
    expect(filas.map(f => f[columns.indexOf('ID Venta')]).sort()).toEqual([...dentro].sort())
    expect(new Set(filas.map(f => f[columns.indexOf('Fecha')]))).toEqual(new Set(['2026-12-19', '2026-12-24', '2026-12-30']))
  })
})
