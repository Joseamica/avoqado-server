/** hz:39ee10e9:D9 · `manage_promoter_phone`: el código, desvincular y lo que mandó el celular dicen de quién es y qué se registra. */
import { randomUUID } from 'crypto'
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import prisma from '@/utils/prismaClient'
import { registerCelularesDeCampoTools } from '@/mcp/tools/celularesDeCampo'
import { generarCodigos } from '@/services/tpv/campo/celular/codigoDeCelular.service'
import { loQueSeAutoriza } from '@/mcp/envioRetenido'
import { revisarRetenido, VENTANA_EN_VUELO_MS } from '@/services/tpv/campo/celular/graciaDelCelular.service'
import type { TipoDeEnvio } from '@/services/tpv/campo/celular/envioDeCampo'
import { registrarInicioDeComida } from '@/services/tpv/campo/comidaDeCampo.service'
import { registrarVentaDeCampo } from '@/services/tpv/campo/ventaDeCampo.service'
import { type Caso, comprobarQueSeDetiene, ensena, type Parte } from '../../../__helpers__/ensenaLoQueGuarda'
import { crearCelularConSesion } from '../../../helpers/celularDeCampo'
import type { Cambio, Fila } from '../../../__helpers__/loQueCambio'
import { enZ, laFila, mundoDelAsistente, porDentro } from './_mundo'

jest.setTimeout(120_000)
const mundo = mundoDelAsistente('celular', registerCelularesDeCampoTools)
const HORA = 60 * 60_000
const enMinuto = (ms: number) => new Date(Math.floor(ms / 60_000) * 60_000)
const AYER = enMinuto(Date.now() - 26 * HORA)
const comoBase = (d: Date) => d.toISOString().slice(0, 19)
const aLas = (d: Date) => formatInTimeZone(d, 'America/Mexico_City', "'las' HH:mm 'del' d 'de' MMMM 'de' yyyy", { locale: es })
let tienda: string
let n = 0

beforeAll(async () => {
  const { venueId, orgId, owner } = mundo.m
  tienda = (await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { name: true } })).name
  const modulo = await prisma.module.upsert({
    where: { code: 'SERIALIZED_INVENTORY' },
    update: {},
    create: { code: 'SERIALIZED_INVENTORY', name: 'Artículos con serie', defaultConfig: {} },
  })
  await prisma.organizationModule.create({
    data: { organizationId: orgId, moduleId: modulo.id, enabled: true, enabledBy: owner, config: { features: { linkingNumber: true } } },
  })
  await prisma.itemCategory.create({ data: { venueId, name: 'Chip', suggestedPrice: 50 } })
})
afterAll(async () => {
  if (!mundo.m) return
  const { venueId, orgId, ana, bea } = mundo.m
  const [suyo, deLaOrg, suyas] = [{ where: { venueId } }, { where: { organizationId: orgId } }, { where: { staffId: { in: [ana, bea] } } }]
  await prisma.envioRetenidoDeCampo.deleteMany(deLaOrg)
  await prisma.ventaDeCampo.deleteMany(suyo)
  await prisma.codigoDeCelular.deleteMany(deLaOrg)
  await prisma.celularDeCampo.deleteMany(deLaOrg)
  await prisma.refreshGrant.deleteMany({ where: { session: suyas.where } })
  await prisma.session.deleteMany(suyas)
  await prisma.saleVerification.deleteMany(suyo)
  await prisma.payment.deleteMany(suyo)
  await prisma.serializedItemCustodyEvent.deleteMany({ where: { serializedItem: { venueId } } })
  await prisma.serializedItem.deleteMany(suyo)
  await prisma.itemCategory.deleteMany(suyo)
  await prisma.timeEntry.deleteMany(suyo)
  await prisma.toqueDeDescanso.deleteMany(suyo)
  await prisma.organizationModule.deleteMany(deLaOrg)
})

const conocidos = () => [mundo.m.venueId, mundo.m.orgId, mundo.m.owner, mundo.m.ana]
/** Un celular de Ana, ya conectado una vez. */
async function celular(datos: Record<string, unknown> = {}) {
  const { venueId, orgId, ana } = mundo.m
  const { celular } = await crearCelularConSesion({ staffId: ana, organizationId: orgId, venueId, role: 'WAITER' })
  return prisma.celularDeCampo.update({ where: { id: celular.id }, data: { marca: 'Samsung', modelo: 'A15', vistoAt: AYER, ...datos } })
}
async function sim(datos: Record<string, unknown> = {}) {
  const { venueId, ana, owner } = mundo.m
  const { id: categoryId } = await prisma.itemCategory.findFirstOrThrow({ where: { venueId } })
  return prisma.serializedItem.create({
    data: {
      venueId,
      categoryId,
      serialNumber: `8952140000000${String(++n).padStart(6, '0')}`,
      createdBy: owner,
      custodyState: 'PROMOTER_HELD',
      assignedPromoterId: ana,
      ...datos,
    } as never,
  })
}
/** Lo que llegó de un celular ya desvinculado y espera en «Por revisar». */
async function retenido(tipo: TipoDeEnvio, cuerpo: object, datos: Record<string, unknown> = {}) {
  const { venueId, orgId, ana } = mundo.m
  return prisma.envioRetenidoDeCampo.create({
    data: {
      organizationId: orgId,
      celularId: `cel-${++n}`,
      staffId: ana,
      venueId,
      tipo,
      huella: randomUUID(),
      cuerpoJson: JSON.stringify(cuerpo),
      motivo: 'FUERA_DE_PLAZO',
      createdAt: new Date(Date.now() - 2 * VENTANA_EN_VUELO_MS),
      ...datos,
    },
  })
}
type Retenido = Awaited<ReturnType<typeof retenido>>
const pide = (accion: string, pedir: Record<string, unknown>) => ({ venueId: mundo.m.venueId, accion, ...pedir })
const instruction = expect.any(String)
const deLoRetenido = (r: Retenido, accion: string, mas: Record<string, unknown> = {}, tambien: Record<string, unknown> = {}) => ({
  ...mundo,
  // Lo que costó esa SIM: se dice para reconocer la venta.
  conocidos: [...conocidos(), '$50.00'],
  pedir: pide(accion, { retenidoId: r.id, ...mas }),
  datos: { instruction, change: { accion, retenidoId: r.id, tipo: r.tipo, promoter: 'ana QA', sucursal: tienda, ...tambien } },
})
/** Lo que contesta al aplicarlo: qué quedó, en una frase, y lo que contestó el registro. */
const aplicado = (message: string, resultado: Fila) => ({ ok: true, estado: 'APLICADO', repetida: false, message, resultado })
const conFoto = (v: { revision: string }, message: string, resultado: Fila) =>
  aplicado(message, {
    verificationId: v.revision,
    success: true,
    status: 'PENDING',
    outcome: 'APPLIED',
    photoOutcome: 'APPLIED',
    message,
    ...resultado,
  })
const queda = (r: Retenido, estado: string) => ({
  tabla: 'envios_retenidos_de_campo',
  es: { id: r.id },
  de: { estado: 'PENDIENTE' },
  a: { estado },
})
const RESUELTO = (): NonNullable<Caso['interno']> => ({
  ...porDentro('envios_retenidos_de_campo', ['resueltoAt', 'resueltoPor', 'resultado'], 'quién lo resolvió y qué contestó el sistema'),
})

/** El código y hasta cuándo sirve nacen al guardarse: se contestan los que quedaron. */
const elCodigoDe = (staffId: string, nombre: string) => (guardado: Cambio[]) => {
  const { codigo, expiraAt } = laFila(guardado, 'codigos_de_celular')
  return {
    ok: true,
    generados: [{ staffId, nombre, telefono: null, codigo, expiraAt: enZ(expiraAt) }],
    omitidos: [],
    restantes: 0,
    message: `El código de ${nombre} es ${codigo}: vale hasta ${aLas(new Date(enZ(expiraAt)))}.`,
  }
}

ensena('manage_promoter_phone', 'el primer código', ['venueId', 'accion=GENERAR_CODIGO', 'staffId'], async () => {
  await prisma.codigoDeCelular.deleteMany({ where: { staffId: mundo.m.bea } })
  return {
    c: mundo.c,
    conocidos: [...conocidos(), mundo.m.bea],
    interno: { 'codigos_de_celular.codigo': 'se dice al terminar', 'codigos_de_celular.generadoPor': 'quien confirma' },
    pedir: pide('GENERAR_CODIGO', { staffId: mundo.m.bea }),
    mensaje: [
      {
        dice: 'Se genera un código para que bea QA active su celular. Vale 7 días y sirve una sola vez.',
        guarda: {
          tabla: 'codigos_de_celular',
          es: { staffId: mundo.m.bea, organizationId: mundo.m.orgId },
          a: { usadoAt: null, expiraAt: enSieteDias },
        },
      },
    ],
    datos: { instruction, change: { accion: 'GENERAR_CODIGO', staffId: mundo.m.bea, promoter: 'bea QA' } },
    contesta: elCodigoDe(mundo.m.bea, 'bea QA'),
  }
})
const enSieteDias = { asymmetricMatch: (v: unknown) => Math.abs(Date.parse(`${v}Z`) - Date.now() - 168 * HORA) < 60_000 }

ensena('manage_promoter_phone', 'otro código a quien ya tiene celular', ['venueId', 'accion=GENERAR_CODIGO', 'promoterName'], async () => {
  const suyo = await celular()
  await prisma.codigoDeCelular.deleteMany({ where: { staffId: mundo.m.ana } })
  await prisma.codigoDeCelular.create({
    data: {
      organizationId: mundo.m.orgId,
      staffId: mundo.m.ana,
      codigo: `VJ${String(++n).padStart(4, '0')}`,
      expiraAt: new Date(Date.now() + 24 * HORA),
      generadoPor: mundo.m.bea,
    },
  })
  return {
    c: mundo.c,
    conocidos: conocidos(),
    interno: { 'codigos_de_celular.generadoPor': 'quien confirma' },
    pedir: pide('GENERAR_CODIGO', { promoterName: 'ana' }),
    mensaje: [
      {
        dice: 'Se genera un código para que ana QA active su celular. Vale 7 días y sirve una sola vez.',
        guarda: { tabla: 'codigos_de_celular', es: { staffId: mundo.m.ana, usadoAt: null }, de: {}, a: { expiraAt: enSieteDias } },
      },
      {
        dice: 'El código que tenía sin usar deja de servir.',
        guarda: {
          tabla: 'codigos_de_celular',
          es: { staffId: mundo.m.ana },
          de: { codigo: expect.stringMatching(/^VJ/) },
          a: { codigo: expect.stringMatching(/^[A-Z0-9]{6}$/) },
        },
      },
      {
        dice: 'Su celular de ahora (Samsung A15) sigue entrando hasta que active otro con este código; entonces deja de entrar.',
        sigueIgual: { tabla: 'celulares_de_campo', es: { id: suyo.id, staffIdVinculado: mundo.m.ana } },
      },
    ],
    datos: { instruction, change: { accion: 'GENERAR_CODIGO', staffId: mundo.m.ana, promoter: 'ana QA' } },
    contesta: elCodigoDe(mundo.m.ana, 'ana QA'),
  }
})

/** Tiene un día para subir lo que traía. */
const unDiaDespues = (hora: unknown) => new Date(Date.parse(enZ(hora)) + 24 * HORA).toISOString()
const desvincula = (id: string): Parte => ({
  dice: 'Se desvincula el celular de ana QA (Samsung A15): ya no puede entrar con él.',
  guarda: { tabla: 'celulares_de_campo', es: { id }, de: { staffIdVinculado: mundo.m.ana }, a: { staffIdVinculado: null, sesionId: null } },
})
const SU_TERMINAL: Parte = {
  dice: 'Su terminal de cobro sigue igual.',
  regla: 'sólo se cierran las sesiones de ese celular: tests/integration/tpv/celularDeCampo',
}
const DESVINCULADO = (): NonNullable<Caso['interno']> => ({
  ...porDentro('celulares_de_campo', ['desvinculadoAt', 'desvinculadoPor', 'motivoDesvinculo'], 'quién lo desvinculó y cuándo'),
  ...porDentro('Session', ['revokedAt', 'revokedReason'], 'la sesión de ese celular, que se cierra'),
})

ensena(
  'manage_promoter_phone',
  'desvincular el de una persona',
  ['venueId', 'accion=DESVINCULAR', 'staffId', 'perdidoORobado=false'],
  async () => {
    const suyo = await celular({ porSubir: 3 })
    return {
      c: mundo.c,
      conocidos: [...conocidos(), suyo.sesionId],
      interno: DESVINCULADO(),
      pedir: pide('DESVINCULAR', { staffId: mundo.m.ana, perdidoORobado: false }),
      mensaje: [
        desvincula(suyo.id),
        {
          dice: `La última vez que se conectó, a ${aLas(AYER)}, le faltaba subir 3 registros.`,
          sigueIgual: { tabla: 'celulares_de_campo', es: { id: suyo.id, porSubir: 3, vistoAt: comoBase(AYER) } },
        },
        {
          dice: 'Tiene 24 horas para subir lo que traiga pendiente.',
          sigueIgual: { tabla: 'celulares_de_campo', es: { id: suyo.id, sinGracia: false } },
        },
        SU_TERMINAL,
      ],
      datos: { instruction, change: { accion: 'DESVINCULAR', celularId: suyo.id, promoter: 'ana QA', perdidoORobado: false } },
      contesta: (guardado: Cambio[]) => {
        const gracia = unDiaDespues(laFila(guardado, 'celulares_de_campo').desvinculadoAt)
        return {
          ok: true,
          ...{ yaEstaba: false, perdidoORobado: false, sinGracia: false, porSubir: 3, huellasReportadas: 0, graciaHasta: gracia },
          message: `Quedó desvinculado el celular de ana QA (Samsung A15). Puede subir lo que traía pendiente hasta ${aLas(new Date(gracia))}.`,
        }
      },
    }
  },
)

const NADA_SOLO = (id: string): Parte => ({
  dice: 'Lo que mande desde ahora no se registra solo: espera en Por revisar.',
  guarda: { tabla: 'celulares_de_campo', es: { id }, de: { sinGracia: false }, a: { sinGracia: true } },
})
ensena(
  'manage_promoter_phone',
  'desvincular uno perdido',
  ['venueId', 'accion=DESVINCULAR', 'celularId', 'perdidoORobado=true'],
  async () => {
    const suyo = await celular()
    return {
      c: mundo.c,
      conocidos: [...conocidos(), suyo.sesionId],
      interno: DESVINCULADO(),
      pedir: pide('DESVINCULAR', { celularId: suyo.id, perdidoORobado: true }),
      mensaje: [
        desvincula(suyo.id),
        {
          dice: `La última vez que se conectó, a ${aLas(AYER)}, no le faltaba subir nada.`,
          sigueIgual: { tabla: 'celulares_de_campo', es: { id: suyo.id, porSubir: 0, vistoAt: comoBase(AYER) } },
        },
        NADA_SOLO(suyo.id),
        SU_TERMINAL,
      ],
      datos: { instruction, change: { accion: 'DESVINCULAR', celularId: suyo.id, promoter: 'ana QA', perdidoORobado: true } },
      contesta: (guardado: Cambio[]) => ({
        ok: true,
        ...{ yaEstaba: false, perdidoORobado: true, sinGracia: true, porSubir: 0, huellasReportadas: 0 },
        graciaHasta: unDiaDespues(laFila(guardado, 'celulares_de_campo').desvinculadoAt),
        message: 'Quedó desvinculado el celular de ana QA (Samsung A15). Lo que mande desde ahora espera en Por revisar.',
      }),
    }
  },
)

ensena(
  'manage_promoter_phone',
  'ya estaba desvinculado y se reporta perdido',
  ['venueId', 'accion=DESVINCULAR', 'celularId', 'perdidoORobado=true'],
  async () => {
    const suyo = await celular({ staffIdVinculado: null, sesionId: null, desvinculadoAt: AYER, vistoAt: null })
    return {
      c: mundo.c,
      conocidos: conocidos(),
      pedir: pide('DESVINCULAR', { celularId: suyo.id, perdidoORobado: true }),
      mensaje: [
        {
          dice: 'El celular de ana QA (Samsung A15) ya estaba desvinculado; se marca como perdido o robado.',
          guarda: {
            tabla: 'celulares_de_campo',
            es: { id: suyo.id, staffIdVinculado: null },
            de: { sinGracia: false },
            a: { sinGracia: true },
          },
        },
        NADA_SOLO(suyo.id),
      ],
      datos: { instruction, change: { accion: 'DESVINCULAR', celularId: suyo.id, promoter: 'ana QA', perdidoORobado: true } },
      contesta: {
        ok: true,
        ...{ yaEstaba: true, perdidoORobado: true, sinGracia: true, porSubir: 0, huellasReportadas: 0 },
        ...{ desvinculadoAt: AYER.toISOString(), graciaHasta: unDiaDespues(comoBase(AYER)) },
        message: 'Quedó marcado como perdido o robado el celular de ana QA (Samsung A15). Lo que mande desde ahora espera en Por revisar.',
      },
    }
  },
)

const laVenta = (serie: string) =>
  `la venta que ana QA mandó desde su celular: SIM ${serie} por $50.00 en efectivo, en ${tienda}, a ${aLas(AYER)}`
const DE_AHORA = { asymmetricMatch: (v: unknown) => Math.abs(Date.parse(`${v}Z`) - Date.now()) < 5 * 60_000 }
/** Lo que un cobro en efectivo de la terminal deja además de lo que se dice. */
const DEL_COBRO = (): NonNullable<Caso['interno']> => ({
  'Order.status': ['COMPLETED', 'la cuenta de esa venta, cerrada'],
  'Order.paymentStatus': ['PAID', 'la cuenta de esa venta, pagada'],
  ...Object.fromEntries(['servedById', 'createdById', 'loyaltyStaffId'].map(c => [`Order.${c}`, [mundo.m.ana, 'la hizo ella']])),
  ...porDentro('Order', ['orderNumber', 'splitType', 'contratoDePrecio', 'taxAmount'], 'la cuenta de esa venta, por dentro'),
  ...porDentro('Order', ['completedAt', 'loyaltyEligibleAt', 'loyaltyProcessedAt', 'createdAt'], 'con fecha de hoy, como el cobro'),
  ...porDentro('OrderItem', ['productName', 'taxAmount', 'createdAt'], 'el renglón de esa SIM'),
  'Payment.status': ['COMPLETED', 'el cobro, hecho'],
  'Payment.processedById': [mundo.m.ana, 'la hizo ella'],
  ...porDentro('Payment', ['idempotencyKey', 'processor', 'processorData', 'posRawData', 'source'], 'cómo se reconoce el cobro'),
  ...porDentro('Payment', ['feeAmount', 'feePercentage'], 'el efectivo no lleva comisión del banco'),
  VenueTransaction: 'el mismo cobro, para el depósito',
  'VenueTransaction.status': ['SETTLED', 'el efectivo ya está en el negocio'],
  'VenueTransaction.feeAmount': 'el efectivo no lleva comisión del banco',
  ...porDentro('VenueTransaction', ['createdAt'], 'con fecha de hoy, como el cobro'),
  PaymentAllocation: 'el mismo cobro, repartido a su cuenta',
  PaymentEffect: 'el recibo y lo que se calcula después de cobrar',
  ...porDentro(
    'PaymentEffect',
    ['kind', 'payload', 'dedupeKey', 'nextAttemptAt', 'createdAt'],
    'el recibo y lo que se calcula después de cobrar',
  ),
  DigitalReceipt: 'el recibo de ese cobro',
  InventoryPosting: 'el vale de existencias de la cuenta',
  'InventoryPosting.status': ['SKIPPED', 'una SIM no se cuenta por piezas: sale por su serie'],
  'SaleVerification.createdAt': 'la hora de su celular',
  'ventas_de_campo.estado': 'la libreta de la venta del celular',
  ventas_de_campo: 'la libreta con que se reconoce la venta del celular',
  'ventas_de_campo.staffId': [mundo.m.ana, 'la hizo ella'],
  'ventas_de_campo.celularId': [expect.stringMatching(/^cel-/), 'el celular que la mandó'],
})
const cobroDeLaSim = (r: Retenido, s: { id: string; serialNumber: string }): Parte[] => [
  {
    dice: `Se registra ${laVenta(s.serialNumber)}.`,
    guarda: [
      queda(r, 'APLICADO'),
      { tabla: 'Order', es: { venueId: mundo.m.venueId }, a: { total: 50, subtotal: 50, paidAmount: 50, remainingBalance: 0 } },
      { tabla: 'OrderItem', es: { productSku: s.serialNumber }, a: { quantity: 1, unitPrice: 50, total: 50 } },
      { tabla: 'Payment', es: { venueId: mundo.m.venueId }, a: { amount: 50, netAmount: 50, tipAmount: 0, method: 'CASH' } },
    ],
  },
  {
    dice: 'La SIM queda vendida y la venta espera su revisión.',
    guarda: [
      {
        tabla: 'SerializedItem',
        es: { id: s.id },
        de: { status: 'AVAILABLE' },
        a: { status: 'SOLD', custodyState: 'SOLD', soldAt: DE_AHORA },
      },
      {
        tabla: 'SaleVerification',
        es: { staffId: mundo.m.ana },
        a: { status: 'PENDING', serialNumbers: [s.serialNumber], isPortabilidad: false },
      },
    ],
  },
]

ensena('manage_promoter_phone', 'aplicar una venta', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId', 'nota'], async () => {
  const s = await sim()
  const r = await retenido('VENTA', { llave: randomUUID(), serialNumber: s.serialNumber, precioVisto: 50, ocurrioAt: AYER.toISOString() })
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO', { nota: 'ok con ella' }),
    interno: { ...RESUELTO(), ...DEL_COBRO() },
    mensaje: [
      ...cobroDeLaSim(r, s),
      {
        dice: 'El cobro cuenta hoy para las ventas y las comisiones. La venta conserva la hora de su celular: con ella se calcula la comisión de promotor que puede retirar.',
        guarda: [
          { tabla: 'Payment', es: { venueId: mundo.m.venueId }, a: { createdAt: DE_AHORA, sinCaja: false } },
          { tabla: 'PaymentEffect', es: { venueId: mundo.m.venueId, kind: 'COMMISSION' }, a: {} },
          { tabla: 'SaleVerification', es: { staffId: mundo.m.ana }, a: { createdAt: comoBase(AYER) } },
        ],
      },
      {
        dice: 'Si al confirmar ya no se puede (la SIM ya se vendió, ya no la tiene o cambió su precio), no se registra y sigue en Por revisar.',
        regla: 'lo revisa la venta al registrarse: tests/integration/tpv/ventaDeCampo',
      },
      { dice: 'Nota para la bitácora: «ok con ella».', guarda: { ...queda(r, 'APLICADO'), a: { nota: 'ok con ella' } } },
    ],
    contesta: aplicado('Quedó registrada la venta de ana QA por $50.00. Espera su revisión.', {
      repetida: false,
      precio: '50.00',
      hora: AYER.toISOString(),
    }),
  }
})

ensena('manage_promoter_phone', 'descartar una venta', ['venueId', 'accion=DESCARTAR_RETENIDO', 'retenidoId', 'nota'], async () => {
  const s = await sim()
  const r = await retenido('VENTA', { llave: randomUUID(), serialNumber: s.serialNumber, precioVisto: 50, ocurrioAt: AYER.toISOString() })
  return {
    ...deLoRetenido(r, 'DESCARTAR_RETENIDO', { nota: 'era de prueba' }),
    interno: RESUELTO(),
    mensaje: [
      {
        dice: `Se descarta ${laVenta(s.serialNumber)}. No se registra nada y ya no se puede recuperar.`,
        guarda: queda(r, 'DESCARTADO'),
      },
      {
        dice: 'Si resulta que ya estaba registrado, no se descarta: queda como aplicado.',
        regla: 'lo que pasó manda (I1): tests/integration/tpv/graciaDelCelular',
      },
      { dice: 'Nota para la bitácora: «era de prueba».', guarda: { ...queda(r, 'DESCARTADO'), a: { nota: 'era de prueba' } } },
    ],
    contesta: { ok: true, estado: 'DESCARTADO', repetida: false, message: 'Quedó descartado: no se registró nada de ana QA.' },
  }
})

/** Ana entró a las 9 h de AYER y no ha marcado su salida; `cierra` = ya salió. */
const turno = (entro: Date, cierra?: Date) =>
  prisma.timeEntry.create({
    data: {
      staffId: mundo.m.ana,
      venueId: mundo.m.venueId,
      clockInTime: entro,
      status: cierra ? 'CLOCKED_OUT' : 'CLOCKED_IN',
      clockOutTime: cierra ?? null,
    },
  })
const DE_LA_CHECADA = (): NonNullable<Caso['interno']> => ({
  ...RESUELTO(),
  ...porDentro(
    'time_entries',
    ['llaveEntrada', 'llaveSalida', 'clockInOrigenHora', 'clockOutOrigenHora', 'clockOutRecibidaAt', 'breakMinutes'],
    'cómo se reconoce la checada',
  ),
  ...porDentro('time_entries', ['notes', 'autoClockOutNote', 'limiteOlvidada'], 'la nota de que el sistema la había cerrado sola'),
  ...porDentro('time_entries', ['clockInUbicacionFalsa', 'clockInLatitude', 'clockInLongitude'], 'dónde estaba; va en los datos'),
})

ensena('manage_promoter_phone', 'aplicar una entrada', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  await prisma.timeEntry.deleteMany({ where: { staffId: mundo.m.ana } })
  const r = await retenido('ENTRADA', {
    llave: randomUUID(),
    ocurrioAt: AYER.toISOString(),
    latitude: 19.4,
    longitude: -99.1,
    ubicacionFalsa: true,
  })
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO', {}, { ubicacion: { latitude: 19.4, longitude: -99.1 } }),
    interno: DE_LA_CHECADA(),
    mensaje: [
      {
        dice: `Se registra la entrada de ana QA en ${tienda}, a ${aLas(AYER)}.`,
        guarda: [
          queda(r, 'APLICADO'),
          {
            tabla: 'time_entries',
            es: { staffId: mundo.m.ana, venueId: mundo.m.venueId },
            a: { clockInTime: comoBase(AYER), status: 'CLOCKED_IN' },
          },
        ],
      },
      {
        dice: 'El celular avisó que su ubicación podía ser falsa.',
        guarda: { tabla: 'time_entries', es: { staffId: mundo.m.ana }, a: { clockInUbicacionFalsa: true } },
      },
      {
        dice: 'Si ya tiene otra entrada a esa hora, no se registra y sigue en Por revisar.',
        regla: 'lo revisa la checada al registrarse: tests/integration/tpv/checadaDeCampo',
      },
    ],
    contesta: (guardado: Cambio[]) =>
      aplicado(`Quedó registrada la entrada de ana QA a ${aLas(AYER)}.`, {
        timeEntryId: laFila(guardado, 'time_entries').id,
        repetida: false,
        hora: AYER.toISOString(),
      }),
  }
})

ensena('manage_promoter_phone', 'aplicar una salida', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  await prisma.timeEntry.deleteMany({ where: { staffId: mundo.m.ana } })
  // El mismo día del negocio, a las 10 y a las 14.
  const dia = formatInTimeZone(AYER, 'America/Mexico_City', 'yyyy-MM-dd')
  const [entro, salio] = [new Date(`${dia}T10:00:00-06:00`), new Date(`${dia}T14:00:00-06:00`)]
  const e = await turno(entro)
  const r = await retenido('SALIDA', { llave: randomUUID(), timeEntryId: e.id, ocurrioAt: salio.toISOString() })
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO'),
    interno: DE_LA_CHECADA(),
    mensaje: [
      {
        dice: `Se registra la salida de ana QA en ${tienda}, a ${aLas(salio)}, de su entrada de ${aLas(entro)}.`,
        guarda: [
          queda(r, 'APLICADO'),
          {
            tabla: 'time_entries',
            es: { id: e.id, staffId: mundo.m.ana, clockInTime: comoBase(entro) },
            de: { status: 'CLOCKED_IN', clockOutTime: null },
            a: { status: 'CLOCKED_OUT', clockOutTime: comoBase(salio), totalHours: 4 },
          },
        ],
      },
      {
        dice: 'Si esa hora ya no es del mismo turno, o el gerente ya corrigió esa salida, sólo se anota y no cambia sus horas.',
        regla: 'salida olvidada, regla 3: tests/integration/tpv/checadaDeCampo',
      },
    ],
    contesta: aplicado(`Quedó registrada la salida de ana QA a ${aLas(salio)}: 4 horas trabajadas.`, {
      timeEntryId: e.id,
      repetida: false,
      hora: salio.toISOString(),
      totalHours: 4,
    }),
  }
})

/** A las 10 entró y a las 14 empezó a comer, el mismo día del negocio. */
async function comiendo() {
  await prisma.timeEntry.deleteMany({ where: { staffId: mundo.m.ana } })
  await prisma.toqueDeDescanso.deleteMany({ where: { staffId: mundo.m.ana } })
  const dia = formatInTimeZone(AYER, 'America/Mexico_City', 'yyyy-MM-dd')
  const [entro, come, termina, tope] = ['10:00', '14:00', '14:30', '14:45'].map(h => new Date(`${dia}T${h}:00-06:00`))
  return { e: await turno(entro), entro, come, termina, tope }
}

ensena('manage_promoter_phone', 'aplicar un fin de comida', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  const { e, come, termina } = await comiendo()
  const q = { staffId: mundo.m.ana, venueId: mundo.m.venueId }
  const inicio = { llave: randomUUID(), timeEntryId: e.id, ocurrioAt: come.toISOString(), origenHora: 'RELOJ_ANCLADO' as const }
  await registrarInicioDeComida(q, inicio)
  const llave = randomUUID()
  const r = await retenido('COMIDA_FIN', {
    llave,
    llaveInicio: inicio.llave,
    ocurrioAt: termina.toISOString(),
    origenHora: 'RELOJ_ANCLADO',
  })
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO'),
    interno: {
      ...DE_LA_CHECADA(),
      ...porDentro('toques_de_descanso', ['cuenta', 'horaDelAparato', 'nombra'], 'cómo se calcula el descanso'),
      ...porDentro('time_entry_breaks', ['llaveFin'], 'cómo se reconoce el descanso'),
    },
    mensaje: [
      {
        dice: `Se registra el fin de la comida de ana QA en ${tienda}, a ${aLas(termina)}.`,
        guarda: [
          queda(r, 'APLICADO'),
          { tabla: 'toques_de_descanso', es: { ...q, llave }, a: { tipo: 'REGRESO', hora: comoBase(termina) } },
          {
            tabla: 'time_entry_breaks',
            es: { timeEntryId: e.id },
            de: { endTime: comoBase(new Date(+come + 45 * 60_000)) },
            a: { endTime: comoBase(termina) },
          },
        ],
      },
      {
        dice: 'Si a esa hora ya habían pasado los 45 minutos o ya había salido, sólo se anota y la comida no cambia.',
        regla: 'tests/integration/tpv/comidaDeCampo',
      },
    ],
    contesta: aplicado(`Quedó registrado el fin de la comida de ana QA a ${aLas(termina)}.`, {
      timeEntryId: e.id,
      repetida: false,
      hora: termina.toISOString(),
    }),
  }
})

ensena('manage_promoter_phone', 'aplicar un inicio de comida', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  const { e, entro, come, tope } = await comiendo()
  const llave = randomUUID()
  const r = await retenido('COMIDA_INICIO', { llave, timeEntryId: e.id, ocurrioAt: come.toISOString(), origenHora: 'RELOJ_ANCLADO' })
  const suya = { staffId: mundo.m.ana, venueId: mundo.m.venueId }
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO'),
    interno: {
      ...DE_LA_CHECADA(),
      ...porDentro('toques_de_descanso', ['cuenta', 'horaDelAparato'], 'cómo se calcula el descanso'),
      ...porDentro('time_entry_breaks', ['llaveInicio', 'horaDelAparato'], 'cómo se reconoce el descanso'),
    },
    mensaje: [
      {
        dice: `Se registra el inicio de la comida de ana QA en ${tienda}, a ${aLas(come)}, de su entrada de ${aLas(entro)}.`,
        guarda: [
          queda(r, 'APLICADO'),
          { tabla: 'toques_de_descanso', es: { ...suya, llave }, a: { tipo: 'INICIO', hora: comoBase(come) } },
        ],
      },
      {
        dice: 'Acaba a los 45 minutos, si no marcó antes su fin o su salida.',
        guarda: [
          { tabla: 'toques_de_descanso', es: { llave }, a: { tope: comoBase(tope) } },
          { tabla: 'time_entry_breaks', es: { timeEntryId: e.id }, a: { startTime: comoBase(come), endTime: comoBase(tope) } },
        ],
      },
      {
        dice: 'Si ya registró otra comida en ese turno, o a esa hora ya había salido, no se registra y sigue en Por revisar.',
        regla: 'tests/integration/tpv/comidaDeCampo',
      },
    ],
    contesta: aplicado(`Quedó registrado el inicio de la comida de ana QA a ${aLas(come)}.`, {
      timeEntryId: e.id,
      repetida: false,
      hora: come.toISOString(),
    }),
  }
})

const pendiente = () => sim({ custodyState: 'PROMOTER_PENDING', custodyVersion: 1, assignedSupervisorId: mundo.m.owner })
const DE_LA_CUSTODIA = (): NonNullable<Caso['interno']> => ({
  ...RESUELTO(),
  ...porDentro('SerializedItem', ['promoterAcceptedAt', 'promoterRejectedAt'], 'cuándo contestó'),
  'SerializedItem.custodyVersion': [2, 'cuántas veces ha cambiado de manos'],
  ...porDentro('SerializedItemCustodyEvent', ['eventType', 'fromState', 'toState', 'serialNumber'], 'el historial de esa SIM'),
  SerializedItemCustodyEvent: 'el historial de esa SIM',
  ...Object.fromEntries(['fromStaffId', 'actorStaffId'].map(c => [`SerializedItemCustodyEvent.${c}`, [mundo.m.ana, 'contestó ella']])),
  'SerializedItemCustodyEvent.toStaffId': [expect.any(String), 'contestó ella'],
})
ensena('manage_promoter_phone', 'aplicar que aceptó sus SIMs', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  const [a, b] = [await pendiente(), await pendiente()]
  const r = await retenido('CUSTODIA_ACEPTAR', { sims: [a, b].map(s => ({ serialNumber: s.serialNumber, custodyVersion: 1 })) })
  const suya = (s: typeof a) => ({
    tabla: 'SerializedItem',
    es: { id: s.id, assignedPromoterId: mundo.m.ana },
    de: { custodyState: 'PROMOTER_PENDING' },
    a: { custodyState: 'PROMOTER_HELD' },
  })
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO'),
    interno: DE_LA_CUSTODIA(),
    mensaje: [
      {
        dice: `Se registra la respuesta de ana QA: acepta 2 SIMs (${a.serialNumber}, ${b.serialNumber}).`,
        guarda: [queda(r, 'APLICADO'), suya(a), suya(b)],
      },
      { dice: 'Quedan en sus manos; las que ya no estén asignadas a su nombre no se aceptan.', guarda: [suya(a), suya(b)] },
    ],
    contesta: aplicado('Quedaron en manos de ana QA 2 SIMs.', {
      summary: { total: 2, succeeded: 2, failed: 0 },
      results: [a, b].map(s => ({ serialNumber: s.serialNumber, status: 'ok', repetida: false })),
    }),
  }
})

ensena('manage_promoter_phone', 'aplicar que rechazó una SIM', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  const s = await pendiente()
  const r = await retenido('CUSTODIA_RECHAZAR', { serialNumber: s.serialNumber, custodyVersion: 1 })
  const rechazada = {
    tabla: 'SerializedItem',
    es: { id: s.id, assignedSupervisorId: mundo.m.owner },
    de: { custodyState: 'PROMOTER_PENDING' },
    a: { custodyState: 'PROMOTER_REJECTED' },
  }
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO'),
    interno: { ...DE_LA_CUSTODIA(), 'SerializedItemCustodyEvent.toStaffId': [null, 'nadie la tiene hasta que la recojan'] },
    mensaje: [
      { dice: `Se registra la respuesta de ana QA: rechaza la SIM ${s.serialNumber}.`, guarda: [queda(r, 'APLICADO'), rechazada] },
      {
        dice: 'Su supervisor tiene que recogerla. Si ya la aceptó o ya no la tiene, no cambia nada y sigue en Por revisar.',
        guarda: rechazada,
      },
    ],
    contesta: aplicado(`Quedó rechazada la SIM ${s.serialNumber}: su supervisor tiene que recogerla.`, {
      custodyState: 'PROMOTER_REJECTED',
      repetida: false,
    }),
  }
})

/** Una venta de Ana ya registrada desde su celular, para lo que llega después. */
async function vendida() {
  const s = await sim()
  const llave = randomUUID()
  const cuerpo = { llave, serialNumber: s.serialNumber, precioVisto: 50, ocurrioAt: AYER.toISOString() }
  const celularId = `cel-${++n}`
  await registrarVentaDeCampo({ venueId: mundo.m.venueId, orgId: mundo.m.orgId, staffId: mundo.m.ana, celularId }, cuerpo as never)
  const ficha = await prisma.ventaDeCampo.findFirstOrThrow({ where: { llave } })
  return { s, llave, cuerpo, celularId, revision: ficha.saleVerificationId!, pago: ficha.paymentId! }
}

const FOTO = 'https://firebasestorage.googleapis.com/v0/b/prueba/o/linea.jpg'
const evidencia = (v: Awaited<ReturnType<typeof vendida>>, mas: Record<string, unknown> = {}) =>
  retenido(
    'EVIDENCIA',
    {
      ventaLlave: v.llave,
      photoUrls: [FOTO],
      photoLabel: 'Vinculacion',
      linkingNumber: '5512345678',
      captureSeq: 5,
      captureDeviceId: v.celularId,
      idempotencyKey: randomUUID(),
      capturedAt: AYER.toISOString(),
      ...mas,
    },
    { celularId: v.celularId },
  )
const DE_LA_EVIDENCIA = (): NonNullable<Caso['interno']> => ({
  ...RESUELTO(),
  ...porDentro('SaleVerification', ['appliedCaptureSeqs', 'linkingNumberSource', 'linkingNumberSetAt'], 'de qué celular llegó'),
})
const laVentaDe = (v: Awaited<ReturnType<typeof vendida>>) => `la venta de la SIM ${v.s.serialNumber} por $50.00`

ensena(
  'manage_promoter_phone',
  'aplicar la foto y el número de una venta',
  ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'],
  async () => {
    const v = await vendida()
    const r = await evidencia(v)
    return {
      ...deLoRetenido(r, 'APLICAR_RETENIDO', {}, { fotos: [FOTO] }),
      interno: DE_LA_EVIDENCIA(),
      mensaje: [
        {
          dice: `Se registra la foto de vinculación y el número 5512345678 que ana QA mandó desde su celular, de ${laVentaDe(v)}.`,
          guarda: [
            queda(r, 'APLICADO'),
            {
              tabla: 'SaleVerification',
              es: { id: v.revision, serialNumbers: [v.s.serialNumber] },
              de: { photos: [], linkingNumber: null },
              a: { photos: [FOTO], linkingNumber: '5512345678' },
            },
          ],
        },
      ],
      contesta: conFoto(v, 'La foto quedó en la venta.', { linkingNumberOutcome: 'APPLIED', linkingDuplicate: false }),
    }
  },
)

ensena(
  'manage_promoter_phone',
  'la foto que faltaba en una venta regresada',
  ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'],
  async () => {
    const v = await vendida()
    await prisma.saleVerification.update({
      where: { id: v.revision },
      data: {
        status: 'FAILED',
        photos: ['https://firebasestorage.googleapis.com/borrosa.jpg'],
        linkingNumber: '5500000000',
        linkingNumberSource: 'TPV',
        rejectionReasons: ['REVIEW_ILLEGIBLE_IMAGES'],
        reviewNotes: 'no se lee',
        reviewedAt: AYER,
        reviewedById: mundo.m.owner,
      },
    })
    const r = await evidencia(v)
    const suya = { tabla: 'SaleVerification', es: { id: v.revision } }
    return {
      ...deLoRetenido(r, 'APLICAR_RETENIDO', {}, { fotos: [FOTO] }),
      interno: DE_LA_EVIDENCIA(),
      mensaje: [
        {
          dice: `Se registra la foto de vinculación y el número 5512345678 que ana QA mandó desde su celular, de ${laVentaDe(v)}.`,
          guarda: [
            queda(r, 'APLICADO'),
            { ...suya, de: { linkingNumber: '5500000000' }, a: { photos: [FOTO], linkingNumber: '5512345678' } },
          ],
        },
        {
          dice: 'Reemplaza la foto de vinculación que ya tenía.',
          guarda: { ...suya, de: { photos: ['https://firebasestorage.googleapis.com/borrosa.jpg'] }, a: { photos: [FOTO] } },
        },
        {
          dice: 'El número cambia de 5500000000 a 5512345678.',
          guarda: { ...suya, de: { linkingNumber: '5500000000' }, a: { linkingNumber: '5512345678' } },
        },
        {
          dice: 'La venta vuelve a la lista por revisar y se borra el motivo por el que se regresó.',
          guarda: {
            ...suya,
            de: { status: 'FAILED', rejectionReasons: ['REVIEW_ILLEGIBLE_IMAGES'] },
            a: { status: 'PENDING', rejectionReasons: [], reviewNotes: null },
          },
        },
      ],
      // Es el mismo número de otra venta de esta prueba: el registro lo avisa.
      contesta: conFoto(v, 'La foto quedó en la venta.', { linkingNumberOutcome: 'APPLIED', linkingDuplicate: true }),
    }
  },
)

ensena('manage_promoter_phone', 'la foto de una venta ya aprobada', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  const v = await vendida()
  await prisma.saleVerification.update({ where: { id: v.revision }, data: { status: 'COMPLETED' } })
  const r = await evidencia(v)
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO', {}, { fotos: [FOTO] }),
    interno: RESUELTO(),
    mensaje: [
      {
        dice: `La venta de la SIM ${v.s.serialNumber} por $50.00 ya se aprobó: lo que ana QA mandó desde su celular no se le agrega.`,
        sigueIgual: { tabla: 'SaleVerification', es: { id: v.revision, status: 'COMPLETED', photos: [], linkingNumber: null } },
      },
      { dice: 'Sólo se marca como aplicado.', guarda: queda(r, 'APLICADO') },
    ],
    // Ni adentro dice que la foto «se subió bien».
    contesta: aplicado('La venta ya estaba aprobada: no se le agregó nada.', {
      verificationId: v.revision,
      success: true,
      status: 'COMPLETED',
      outcome: 'SALE_ALREADY_APPROVED',
      message: 'La venta ya estaba aprobada: no se le agregó nada.',
    }),
  }
})

ensena('manage_promoter_phone', 'los números que no se guardan', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  const v = await vendida()
  await prisma.saleVerification.update({
    where: { id: v.revision },
    data: { linkingNumber: '5500000000', linkingNumberSource: 'BACKOFFICE' },
  })
  const r = await evidencia(v, { portedNumber: '5599999999' })
  const igual = { tabla: 'SaleVerification', es: { id: v.revision, linkingNumber: '5500000000', portedNumber: null } }
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO', {}, { fotos: [FOTO] }),
    interno: DE_LA_EVIDENCIA(),
    mensaje: [
      {
        dice: `Se registra la foto de vinculación que ana QA mandó desde su celular, de ${laVentaDe(v)}.`,
        guarda: [queda(r, 'APLICADO'), { tabla: 'SaleVerification', es: { id: v.revision }, de: { photos: [] }, a: { photos: [FOTO] } }],
      },
      { dice: 'El número 5512345678 no se guarda: el que tiene lo puso la oficina.', sigueIgual: igual },
      { dice: 'El número portado 5599999999 no se guarda: la venta no es de portabilidad.', sigueIgual: igual },
    ],
    contesta: conFoto(v, 'La foto quedó en la venta. El número 5512345678 no se guardó. El número portado 5599999999 no se guardó.', {
      linkingNumberOutcome: 'LOCKED_BY_BACKOFFICE',
      portedNumberOutcome: 'NOT_PORTABILIDAD',
    }),
  }
})

ensena('manage_promoter_phone', 'la venta ya tiene una foto más nueva', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  const v = await vendida()
  const nueva = ['https://firebasestorage.googleapis.com/nueva.jpg']
  await prisma.saleVerification.update({
    where: { id: v.revision },
    data: { photos: nueva, appliedCaptureSeqs: { PHOTO_VINCULACION: { [v.celularId]: 9 } } },
  })
  const r = await evidencia(v)
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO', {}, { fotos: [FOTO] }),
    interno: RESUELTO(),
    mensaje: [
      {
        dice: `La venta de la SIM ${v.s.serialNumber} por $50.00 ya tiene la foto de vinculación o una más nueva de ese celular: no se le agrega nada.`,
        sigueIgual: { tabla: 'SaleVerification', es: { id: v.revision, photos: nueva, linkingNumber: null } },
      },
      { dice: 'Sólo se marca como aplicado; no se registra otra vez.', guarda: queda(r, 'APLICADO') },
    ],
    contesta: aplicado('La venta ya tenía esa foto o una más nueva: no se le agregó nada.', {
      verificationId: v.revision,
      recuperado: true,
      paymentId: v.pago,
    }),
  }
})

ensena('manage_promoter_phone', 'el negocio no captura números', ['venueId', 'accion=APLICAR_RETENIDO', 'retenidoId'], async () => {
  const v = await vendida()
  const r = await evidencia(v)
  await prisma.organizationModule.updateMany({ where: { organizationId: mundo.m.orgId }, data: { config: {} } })
  return {
    ...deLoRetenido(r, 'APLICAR_RETENIDO', {}, { fotos: [FOTO] }),
    interno: DE_LA_EVIDENCIA(),
    mensaje: [
      {
        dice: `Se registra la foto de vinculación que ana QA mandó desde su celular, de ${laVentaDe(v)}.`,
        guarda: [queda(r, 'APLICADO'), { tabla: 'SaleVerification', es: { id: v.revision }, de: { photos: [] }, a: { photos: [FOTO] } }],
      },
      {
        dice: 'El número 5512345678 no se guarda: este negocio no lo captura.',
        sigueIgual: { tabla: 'SaleVerification', es: { id: v.revision, linkingNumber: null } },
      },
    ],
    contesta: conFoto(v, 'La foto quedó en la venta. El número 5512345678 no se guardó.', { linkingNumberOutcome: 'DISABLED' }),
  }
})
it('…y vuelve a capturarlos', () =>
  prisma.organizationModule.updateMany({
    where: { organizationId: mundo.m.orgId },
    data: { config: { features: { linkingNumber: true } } },
  }))

for (const [accion, fin] of [
  ['APLICAR_RETENIDO', 'Sólo se marca como aplicado; no se registra otra vez.'],
  ['DESCARTAR_RETENIDO', 'No se puede descartar: queda como aplicado.'],
] as const)
  it(`${accion} · eso ya estaba registrado: lo dice antes, y no se registra otra vez`, async () => {
    const v = await vendida()
    const r = await retenido('VENTA', v.cuerpo, { celularId: v.celularId })
    const { c, pedir } = deLoRetenido(r, accion)
    const vista = await c.call('manage_promoter_phone', pedir)
    expect(vista.message).toBe(
      `La venta que ana QA mandó desde su celular: SIM ${v.s.serialNumber} por $50.00 en efectivo, en ${tienda}, a ${aLas(AYER)}: eso ya estaba registrado. ${fin}`,
    )
    const cobros = await prisma.payment.count({ where: { venueId: mundo.m.venueId } })
    const hecho = await c.call('manage_promoter_phone', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(hecho).toMatchObject({ ok: true, estado: 'APLICADO', message: expect.stringContaining('ya estaba registrado') })
    expect(await prisma.payment.count({ where: { venueId: mundo.m.venueId } })).toBe(cobros)
  })

it('🔴 de sus SIM sólo consta una: dice cuál falta, antes y al terminar', async () => {
  const [a, b] = [await pendiente(), await pendiente()]
  const sims = [a, b].map(s => ({ serialNumber: s.serialNumber, custodyVersion: 1 }))
  const yaAplicado = await retenido('CUSTODIA_ACEPTAR', { sims: [sims[0]] })
  const aplicar = async (r: Retenido) => {
    const vista = await mundo.c.call('manage_promoter_phone', pide('APLICAR_RETENIDO', { retenidoId: r.id }))
    const hecho = await mundo.c.call('manage_promoter_phone', {
      ...{ ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken },
    })
    return { vista, hecho }
  }
  await aplicar(yaAplicado)
  const { vista, hecho } = await aplicar(await retenido('CUSTODIA_ACEPTAR', { sims }))
  const falta = `Falta la SIM ${b.serialNumber}: no consta que la aceptara.`
  expect(vista.message).toBe(
    `La respuesta de ana QA: acepta 2 SIMs (${a.serialNumber}, ${b.serialNumber}): eso ya estaba registrado. ${falta} Sólo se marca como aplicado; no se registra otra vez.`,
  )
  expect(hecho.message).toBe(`Eso ya estaba registrado: sólo quedó marcado como aplicado. ${falta}`)
  expect(await prisma.serializedItem.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({ custodyState: 'PROMOTER_PENDING' })
})

it('lo que ya se sabe que no se puede se dice antes de pedir el sí', async () => {
  const reciente = await retenido('ENTRADA', { llave: randomUUID() }, { createdAt: new Date() })
  const ilegible = await retenido('VENTA', { serialNumber: 'X' })
  const sinEntrada = await retenido('SALIDA', { llave: randomUUID(), timeEntryId: 'no-existe' })
  const sinVenta = await retenido('EVIDENCIA', {
    ventaLlave: randomUUID(),
    photoUrls: ['https://firebasestorage.googleapis.com/x.jpg'],
    photoLabel: 'Vinculacion',
    captureSeq: 1,
    captureDeviceId: 'x',
    idempotencyKey: randomUUID(),
    capturedAt: AYER.toISOString(),
  })
  const v = await vendida()
  await prisma.saleVerification.update({ where: { id: v.revision }, data: { status: 'REJECTED' } })
  const deRechazada = await evidencia(v)
  const aplicado = await retenido('ENTRADA', { llave: randomUUID() }, { estado: 'APLICADO' })
  const descartado = await retenido('ENTRADA', { llave: randomUUID() }, { estado: 'DESCARTADO' })
  for (const [r, accion, contesta] of [
    [reciente, 'DESCARTAR_RETENIDO', { ok: false, code: 'DESCARTE_MUY_PRONTO' }],
    [ilegible, 'APLICAR_RETENIDO', { ok: false, rechazo: { code: 'CUERPO_INVALIDO' } }],
    [sinEntrada, 'APLICAR_RETENIDO', { ok: false, rechazo: { code: 'ENTRADA_NO_ENCONTRADA' } }],
    [sinVenta, 'APLICAR_RETENIDO', { ok: false, rechazo: { code: 'VENTA_PENDIENTE' } }],
    [deRechazada, 'APLICAR_RETENIDO', { ok: false, rechazo: { code: 'SALE_REJECTED' } }],
    [aplicado, 'DESCARTAR_RETENIDO', { ok: false, code: 'YA_APLICADO' }],
    [descartado, 'APLICAR_RETENIDO', { ok: false, code: 'YA_RESUELTO' }],
    [
      aplicado,
      'APLICAR_RETENIDO',
      { ok: true, repetida: true, message: 'Ese envío de ana QA ya estaba aplicado: no hay nada que cambiar.' },
    ],
    [
      descartado,
      'DESCARTAR_RETENIDO',
      { ok: true, repetida: true, message: 'Ese envío de ana QA ya estaba descartado: no hay nada que cambiar.' },
    ],
  ] as const) {
    const vista = await mundo.c.call('manage_promoter_phone', pide(accion, { retenidoId: r.id }))
    expect(vista).toMatchObject(contesta)
    expect(vista).not.toHaveProperty('confirmationToken')
  }
  // Un celular ya desvinculado no se desvincula otra vez.
  const suelto = await celular({ staffIdVinculado: null, sesionId: null, desvinculadoAt: AYER })
  expect(await mundo.c.call('manage_promoter_phone', pide('DESVINCULAR', { celularId: suelto.id }))).toMatchObject({
    ok: false,
    error: `El celular de ana QA (Samsung A15) ya estaba desvinculado desde ${aLas(AYER)}: no hay nada que cambiar.`,
  })
  // Quien no vende con series no recibe código.
  await prisma.staffVenue.updateMany({ where: { staffId: mundo.m.owner, venueId: mundo.m.venueId }, data: { active: true } })
  expect(await mundo.c.call('manage_promoter_phone', pide('GENERAR_CODIGO', { staffId: mundo.m.owner }))).toMatchObject({
    ok: false,
    error: 'owner QA no vende en una tienda con inventario serializado: no se le genera código.',
  })
})

it('un turno de otro día que sigue abierto se dice, y se cierra al registrar la entrada', async () => {
  await prisma.timeEntry.deleteMany({ where: { staffId: mundo.m.ana } })
  const viejo = await turno(new Date(AYER.getTime() - 48 * HORA))
  const r = await retenido('ENTRADA', { llave: randomUUID(), ocurrioAt: AYER.toISOString() })
  const vista = await mundo.c.call('manage_promoter_phone', pide('APLICAR_RETENIDO', { retenidoId: r.id }))
  expect(vista.message).toContain(
    `Tiene abierto el turno de ${aLas(viejo.clockInTime)}: si ya es de otro día, se cierra como salida olvidada.`,
  )
  await mundo.c.call('manage_promoter_phone', { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
  expect(await prisma.timeEntry.findUniqueOrThrow({ where: { id: viejo.id } })).toMatchObject({
    status: 'CLOCKED_OUT',
    salidaOlvidada: true,
  })
})

it('🔴 un turno abierto en una sucursal que quien pregunta no puede ver: se dice, sin su hora', async () => {
  await prisma.timeEntry.deleteMany({ where: { staffId: mundo.m.ana } })
  const { orgId, ana, venueId } = mundo.m
  const r = await retenido('ENTRADA', { llave: randomUUID(), ocurrioAt: AYER.toISOString() })
  const otra = await prisma.venue.create({ data: { organizationId: orgId, name: 'Otra', slug: `otra-${randomUUID()}` } })
  try {
    const { id } = await turno(new Date(AYER.getTime() - 48 * HORA))
    await prisma.timeEntry.update({ where: { id }, data: { venueId: otra.id } })
    const visto = await revisarRetenido({ retenidoId: r.id, organizationId: orgId, accion: 'APLICAR', venueIds: [venueId] })
    expect(visto).toMatchObject({ turnoAbierto: null, turnoEnOtraSucursal: true })
    expect(loQueSeAutoriza(visto, 'APLICAR')).toContain(
      'Tiene un turno abierto en otra sucursal: si ya es de otro día, se cierra como salida olvidada.',
    )
  } finally {
    await prisma.timeEntry.deleteMany({ where: { staffId: ana } })
    await prisma.venue.delete({ where: { id: otra.id } })
  }
})

it('una hora de hace más de 7 días ya no se acepta: lo dice antes', async () => {
  await prisma.timeEntry.deleteMany({ where: { staffId: mundo.m.ana } })
  const r = await retenido('ENTRADA', { llave: randomUUID(), ocurrioAt: new Date(AYER.getTime() - 240 * HORA).toISOString() })
  const vista = await mundo.c.call('manage_promoter_phone', pide('APLICAR_RETENIDO', { retenidoId: r.id }))
  expect(vista.message).toContain('La hora de su celular ya no se acepta: queda con la hora en que confirmes.')
  await mundo.c.call('manage_promoter_phone', { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
  const { clockInTime } = await prisma.timeEntry.findFirstOrThrow({ where: { staffId: mundo.m.ana } })
  expect(Date.now() - clockInTime.getTime()).toBeLessThan(60_000)
})

describe('si cambia entre leer y decir que sí, no se hace', () => {
  it('ya se lo generaron desde el panel', async () => {
    await comprobarQueSeDetiene(mundo.c, 'manage_promoter_phone', {
      pedir: pide('GENERAR_CODIGO', { staffId: mundo.m.ana }),
      entretanto: () => generarCodigos({ organizationId: mundo.m.orgId, generadoPor: mundo.m.owner, staffIds: [mundo.m.ana] }),
    })
  })
  it('vinculó otro celular', async () => {
    await celular()
    await comprobarQueSeDetiene(mundo.c, 'manage_promoter_phone', {
      pedir: pide('DESVINCULAR', { staffId: mundo.m.ana }),
      entretanto: () => celular(),
    })
  })
  it('otra persona ya registró esa venta', async () => {
    const s = await sim()
    const celularId = `cel-${++n}`
    const cuerpo = { llave: randomUUID(), serialNumber: s.serialNumber, precioVisto: 50, ocurrioAt: AYER.toISOString() }
    const r = await retenido('VENTA', cuerpo, { celularId })
    await comprobarQueSeDetiene(mundo.c, 'manage_promoter_phone', {
      pedir: pide('DESCARTAR_RETENIDO', { retenidoId: r.id }),
      entretanto: () =>
        registrarVentaDeCampo({ venueId: mundo.m.venueId, orgId: mundo.m.orgId, staffId: mundo.m.ana, celularId }, cuerpo as never),
    })
  })
})
