/** hz:39ee10e9:D9 · `release_terminal_payment`: qué cobro es, qué pasa con la cuenta y con la terminal, y qué quedó de verdad. */
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { registerTerminalTools } from '@/mcp/tools/terminals'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import { terminalIdentityKey } from '@/utils/terminalSerial'
import prisma from '@/utils/prismaClient'
import { listaExacta } from '../../../__helpers__/listaExacta'
import { ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { mundoDelAsistente, porDentro } from './_mundo'

const SERIE = `AVQD-ENSENA${process.pid}`
const LLAVE = terminalIdentityKey(SERIE)!
const HACE_26 = () => new Date(Date.now() - 26 * 60_000 - 5_000)

const conexiones: Array<{ close: () => Promise<void> }> = []
afterAll(async () => {
  for (const c of conexiones) await c.close()
  const { venueId } = mundo.m
  await prisma.terminalPaymentAttemptLink.deleteMany({ where: { venueId } })
  await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.terminal.deleteMany({ where: { venueId } })
  await prisma.venueRolePermission.deleteMany({ where: { venueId } })
})
const mundo = mundoDelAsistente('duda', registerTerminalTools)
let terminalId = ''
beforeAll(async () => {
  const { venueId, ana } = mundo.m
  terminalId = (
    await prisma.terminal.create({ data: { venueId, serialNumber: SERIE, name: 'Caja 1', type: 'TPV_ANDROID', status: 'ACTIVE' } })
  ).id
  await prisma.staffVenue.updateMany({ where: { venueId, staffId: ana }, data: { role: 'CASHIER' } })
  // Sin panel tampoco se entra por Claude o ChatGPT, y de fábrica una cajera no lo trae (hz:e255fb63:D1): aquí el dueño se lo dio.
  await prisma.venueRolePermission.create({
    data: { venueId, role: 'CASHIER', modifiedBy: ana, ...listaExacta('CASHIER', ['panel:access']) },
  })
})

/** El asistente conectado como otra persona del mismo negocio. */
async function como(staffId: string, extra: Partial<McpScope> = {}) {
  const scope = { ...(await resolveScope(staffId, mundo.m.orgId)), ...extra, scopes: ['mcp:read', 'mcp:write'] } as McpScope
  const c = await conectarPorElCatalogo(s => registerTerminalTools(s, scope), scope)
  conexiones.push(c)
  return { ...mundo, c }
}

let folio = 0
/** Una cuenta con su cobro en duda: la terminal lo recibió y nunca dijo cómo terminó. */
async function enDuda({
  conCuenta = true,
  ...datos
}: Partial<Prisma.TerminalPaymentRequestUncheckedCreateInput> & { conCuenta?: boolean } = {}) {
  const { venueId, ana } = mundo.m
  const orden = conCuenta
    ? await prisma.order.create({
        data: {
          venueId,
          orderNumber: `D-${++folio}`,
          subtotal: 460,
          taxAmount: 0,
          total: 460,
          remainingBalance: 460,
          createdById: ana,
          status: 'PENDING',
          paymentStatus: 'PENDING',
        },
      })
    : null
  const cobro = await prisma.terminalPaymentRequest.create({
    data: {
      requestId: randomUUID(),
      venueId,
      terminalId: LLAVE,
      orderId: orden?.id ?? null,
      amountCents: 46_000,
      tipCents: 4_600,
      status: 'UNKNOWN',
      senderDevice: 'tablet de la barra',
      createdAt: HACE_26(),
      acknowledgedAt: HACE_26(),
      expiresAt: new Date(Date.now() - 20 * 60_000),
      deliveryProvenance: {
        deliveries: [
          {
            protocol: 'DURABLE',
            ackVersion: 1,
            cancelDispositionVersion: 1,
            probeVersion: 1,
            socketId: 'el-de-entonces',
            at: HACE_26().toISOString(),
            replay: false,
          },
        ],
      },
      ...datos,
    },
  })
  const intento = randomUUID()
  await prisma.terminalPaymentAttemptLink.create({ data: { attemptId: intento, requestId: cobro.requestId, venueId, terminalId: LLAVE } })
  return { orden, cobro, intento }
}
/** El cobro aprobado, registrado por la terminal pero todavía sin ligar a su solicitud. */
const pagoDe = ({ orden, cobro, intento }: Awaited<ReturnType<typeof enDuda>>) =>
  prisma.payment.create({
    data: {
      venueId: mundo.m.venueId,
      orderId: orden!.id,
      amount: 460,
      tipAmount: 46,
      method: 'CREDIT_CARD',
      source: 'TPV',
      splitType: 'FULLPAYMENT',
      status: 'COMPLETED',
      processedById: mundo.m.ana,
      feePercentage: 0,
      feeAmount: 0,
      netAmount: 506,
      terminalId,
      idempotencyKey: intento,
      processorData: { terminalPaymentRequestId: cobro.requestId, deviceSerialNumber: SERIE },
    } as Prisma.PaymentUncheckedCreateInput,
  })

const pide = (requestId: string, mas: object = {}) => ({ venueId: mundo.m.venueId, requestId, ...mas })
const loQueTrae = (orderId: string | null) => ({
  terminalId: LLAVE,
  amount: 460,
  tip: 46,
  orderId,
  senderDevice: 'tablet de la barra',
  ageMinutes: 26,
  terminalReturnedAt: null,
  instruction: expect.any(String),
})
const conocidos = () => [mundo.m.venueId, mundo.m.owner, mundo.m.ana, 1]
const COBRO = 'cobro de $460.00 más $46.00 de propina'

ensena('release_terminal_payment', 'el pago ya estaba', ['venueId', 'requestId', 'slotOnly=false', 'verifiedUncharged=false'], async () => {
  const d = await enDuda()
  const pago = await pagoDe(d)
  return {
    ...mundo,
    conocidos: conocidos(),
    interno: porDentro('TerminalPaymentRequest', ['closedVia', 'resultJson'], 'por dónde se cerró: el mismo cierre de la terminal'),
    pedir: pide(d.cobro.requestId, { slotOnly: false, verifiedUncharged: false }),
    mensaje: [
      {
        dice: `En la terminal «Caja 1» hay un ${COBRO} de la cuenta ${d.orden!.orderNumber}, de hace 26 minutos, sin confirmar.`,
        sigueIgual: { tabla: 'TerminalPaymentRequest', es: { id: d.cobro.id, amountCents: 46_000, tipCents: 4_600, orderId: d.orden!.id } },
      },
      {
        dice: 'Al confirmar se busca ese pago: si aparece y es claro que es el de este cobro, queda como cobrado; si no, todo sigue igual.',
        guarda: [
          {
            tabla: 'TerminalPaymentRequest',
            es: { id: d.cobro.id },
            de: { status: 'UNKNOWN', paymentId: null },
            a: { status: 'COMPLETED', paymentId: pago.id, lateResult: true },
          },
          {
            tabla: 'Payment',
            es: { id: pago.id, orderId: d.orden!.id, amount: 460 },
            de: { terminalPaymentRequestId: null },
            a: { terminalPaymentRequestId: d.cobro.requestId },
          },
        ],
      },
      { dice: 'Mientras tanto, no vuelvas a pasar la tarjeta.', regla: 'es un consejo: no guarda nada' },
    ],
    datos: loQueTrae(d.orden!.id),
    contesta: {
      ok: false,
      released: false,
      status: 'COMPLETED',
      paymentId: pago.id,
      message: `Ese cobro sí pasó: quedó como cobrado en la cuenta ${d.orden!.orderNumber}. Revisa que no se haya pagado dos veces.`,
    },
  }
})

ensena('release_terminal_payment', 'el pago no aparece: todo sigue igual', ['venueId', 'requestId', 'reason'], async () => {
  const d = await enDuda()
  return {
    ...mundo,
    conocidos: conocidos(),
    pedir: pide(d.cobro.requestId, { reason: 'la cajera pregunta' }),
    mensaje: [
      {
        dice: `En la terminal «Caja 1» hay un ${COBRO} de la cuenta ${d.orden!.orderNumber}, de hace 26 minutos, sin confirmar.`,
        sigueIgual: { tabla: 'TerminalPaymentRequest', es: { id: d.cobro.id, amountCents: 46_000, tipCents: 4_600, orderId: d.orden!.id } },
      },
      {
        dice: 'Al confirmar se busca ese pago: si aparece y es claro que es el de este cobro, queda como cobrado; si no, todo sigue igual.',
        sigueIgual: { tabla: 'TerminalPaymentRequest', es: { id: d.cobro.id, status: 'UNKNOWN', paymentId: null } },
      },
      { dice: 'Mientras tanto, no vuelvas a pasar la tarjeta.', regla: 'es un consejo: no guarda nada' },
    ],
    datos: loQueTrae(d.orden!.id),
    contesta: {
      ok: false,
      released: false,
      status: 'UNKNOWN',
      message:
        'No cambió nada: todavía no se encuentra un pago que se pueda identificar como el de ese cobro. No vuelvas a pasar la tarjeta; consúltalo otra vez en un minuto.',
    },
  }
})

ensena(
  'release_terminal_payment',
  'soporte deja de esperar a la terminal',
  ['venueId', 'requestId', 'reason', 'slotOnly=true'],
  async () => {
    const d = await enDuda()
    const cuenta = `la cuenta ${d.orden!.orderNumber}`
    return {
      ...(await como(mundo.m.owner, { isSuperAdmin: true })),
      conocidos: conocidos(),
      pedir: pide(d.cobro.requestId, { slotOnly: true, reason: 'la PAX se reinició' }),
      mensaje: [
        {
          dice: `Se deja de esperar a la terminal «Caja 1» por su ${COBRO} de ${cuenta}, de hace 26 minutos: ese cobro queda sin confirmar.`,
          guarda: {
            tabla: 'TerminalPaymentRequest',
            es: { id: d.cobro.id, amountCents: 46_000, tipCents: 4_600, orderId: d.orden!.id, paymentId: null },
            de: { status: 'UNKNOWN', failureCode: null },
            a: { status: 'TIMED_OUT', failureCode: 'MANUAL_RELEASE' },
          },
        },
        {
          dice: `En alrededor de un minuto el sistema decide solo si se cobró; hasta entonces ${cuenta} no se puede volver a cobrar.`,
          regla: 'el caso de abajo la deja correr hasta que decide',
        },
        {
          dice: 'La terminal no estaba apartada: puede cobrar otras ventas.',
          regla: '`predicadoDeBloqueo`: sólo la aparta un cobro en vuelo',
        },
        {
          dice: 'Si su pago ya está registrado y se puede identificar como el de ese cobro, queda como cobrado; si no se puede, o hay otra señal de que se cobró, sigue sin confirmar.',
          regla: 'los dos casos de abajo',
        },
        { dice: 'Motivo: «la PAX se reinició».', regla: 'en la bitácora' },
      ],
      datos: loQueTrae(d.orden!.id),
      contesta: {
        ok: true,
        released: true,
        status: 'TIMED_OUT',
        message: `Ya no se espera a la terminal «Caja 1»: ese cobro sigue sin confirmar y ${cuenta} todavía no se puede volver a cobrar. En alrededor de un minuto el sistema decide solo.`,
      },
    }
  },
)

ensena(
  'release_terminal_payment',
  'la cajera declara que no se cobró',
  ['venueId', 'requestId', 'reason', 'verifiedUncharged=true'],
  async () => {
    const d = await enDuda()
    const cuenta = `la cuenta ${d.orden!.orderNumber}`
    return {
      ...(await como(mundo.m.ana)),
      conocidos: conocidos(),
      interno: porDentro(
        'TerminalPaymentRequest',
        ['operatorReconciliation', 'resultJson', 'executionClosedAt'],
        'quién lo declaró y cuándo',
      ),
      pedir: pide(d.cobro.requestId, { verifiedUncharged: true, reason: 'la pantalla dice cancelado' }),
      mensaje: [
        {
          dice: `Vas a DECLARAR que alguien miró la terminal «Caja 1» y su ${COBRO} de ${cuenta}, de hace 26 minutos, no se cobró.`,
          guarda: {
            tabla: 'TerminalPaymentRequest',
            es: { id: d.cobro.id, amountCents: 46_000, tipCents: 4_600, orderId: d.orden!.id, paymentId: null },
            de: { status: 'UNKNOWN', failureCode: null },
            a: { status: 'FAILED', failureCode: 'OPERATOR_RECONCILED_NO_CHARGE' },
          },
        },
        { dice: `Queda a tu nombre, y ${cuenta} se puede volver a cobrar.`, regla: 'el caso de abajo lo comprueba' },
        { dice: 'Si aparece cualquier señal de que sí se cobró, no se registra.', regla: '`reconcileUncharged`, en `integration/tpv`' },
        { dice: 'Motivo: «la pantalla dice cancelado».', regla: 'en la bitácora' },
      ],
      datos: loQueTrae(d.orden!.id),
      contesta: {
        ok: true,
        released: true,
        status: 'FAILED',
        message: `Quedó registrado que no se cobró: ${cuenta} se puede volver a cobrar.`,
      },
    }
  },
)

ensena(
  'release_terminal_payment',
  'declara uno que nunca llegó a la terminal',
  ['venueId', 'requestId', 'verifiedUncharged=true'],
  async () => {
    const requestId = randomUUID()
    return {
      ...(await como(mundo.m.ana)),
      conocidos: conocidos(),
      interno: porDentro(
        'TerminalPaymentRequest',
        ['operatorReconciliation', 'resultJson', 'deliveryProvenance', 'expiresAt', 'executionClosedAt', 'terminalId', 'amountCents'],
        'es la constancia, no un cobro: no tiene terminal, importe ni cuenta',
      ),
      pedir: pide(requestId, { verifiedUncharged: true }),
      mensaje: [
        {
          dice: 'De ese cobro no hay registro: el punto de venta lo quiso mandar a la terminal y nunca llegó, así que no se sabe de cuánto era ni de qué cuenta.',
          regla: 'se vio que no hay fila; si llega antes del «sí», se detiene (abajo)',
        },
        {
          dice: 'Vas a DECLARAR que alguien miró la terminal y no se cobró: queda una constancia a tu nombre y la venta se puede volver a cobrar.',
          guarda: {
            tabla: 'TerminalPaymentRequest',
            es: { requestId, venueId: mundo.m.venueId },
            a: { status: 'FAILED', failureCode: 'OPERATOR_RECONCILED_NO_CHARGE' },
          },
        },
        { dice: 'Si aparece cualquier señal de que sí se cobró, no se registra.', regla: '`reconcileUncharged`, en `integration/tpv`' },
      ],
      datos: { instruction: expect.any(String) },
      contesta: {
        ok: true,
        released: true,
        status: 'FAILED',
        message: 'Quedó registrado que ese cobro no pasó. La venta ya puede volver a cobrarse.',
      },
    }
  },
)

describe('lo que se dice de después', () => {
  const pedir = async (c: typeof mundo.c, args: object) => {
    const v = await c.call('release_terminal_payment', args as Record<string, unknown>)
    return {
      v,
      si: () => c.call('release_terminal_payment', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken }),
    }
  }
  const sigueCercada = (orderId: string) => terminalPaymentService.hasChargeBlockingOrderCancel(mundo.m.venueId, orderId)
  const fila = (id: string) => prisma.terminalPaymentRequest.findUniqueOrThrow({ where: { id } })

  it('soporte deja de esperar: la cuenta sigue cercada, y el sistema decide solo en su siguiente vuelta', async () => {
    const d = await enDuda()
    const { c } = await como(mundo.m.owner, { isSuperAdmin: true })
    const { si } = await pedir(c, pide(d.cobro.requestId, { slotOnly: true, reason: 'la PAX se reinició' }))
    expect(await si()).toMatchObject({ released: true })
    expect(await sigueCercada(d.orden!.id)).toBe(true)
    await terminalPaymentService.cerrarSinRespuestaVencidas(new Date(Date.now() + 60_000))
    expect(await fila(d.cobro.id)).toMatchObject({ status: 'FAILED', failureCode: 'NO_EVIDENCE_AFTER_WINDOW' })
    expect(await sigueCercada(d.orden!.id)).toBe(false)
  })

  it('🔴 soporte deja de esperar y su pago ya estaba registrado: queda como cobrado, y así se dice', async () => {
    const d = await enDuda()
    const { id: paymentId } = await pagoDe(d)
    const { c } = await como(mundo.m.owner, { isSuperAdmin: true })
    const { v, si } = await pedir(c, pide(d.cobro.requestId, { slotOnly: true, reason: 'la PAX se reinició' }))
    expect(v.message).toContain(
      'Si su pago ya está registrado y se puede identificar como el de ese cobro, queda como cobrado; si no se puede, o hay otra señal de que se cobró, sigue sin confirmar.',
    )
    expect(await si()).toMatchObject({
      released: false,
      status: 'COMPLETED',
      paymentId,
      message: expect.stringContaining('Ese cobro sí pasó'),
    })
    expect(await fila(d.cobro.id)).toMatchObject({ status: 'COMPLETED', paymentId })
  })

  it('🔴 aparece un pago que no se puede ligar: no dice que «todavía no aparece»', async () => {
    const d = await enDuda()
    await pagoDe(d)
    const cierre = jest
      .spyOn(terminalPaymentService as unknown as { closeRowFromPaymentTx: () => Promise<unknown> }, 'closeRowFromPaymentTx')
      .mockResolvedValueOnce({ bound: false, reason: 'TERMINAL_MISMATCH' })
    try {
      const { si } = await pedir(mundo.c, pide(d.cobro.requestId))
      expect(await si()).toMatchObject({
        ...{ ok: false, released: false, status: 'UNKNOWN' },
        message: `Apareció un pago de ese cobro, pero no coincide y no se pudo ligar: sigue sin confirmar. No vuelvas a cobrar la cuenta ${d.orden!.orderNumber} hasta que Avoqado lo revise.`,
      })
      expect(cierre).toHaveBeenCalledTimes(1)
    } finally {
      cierre.mockRestore()
    }
  })

  it('la cajera lo declara: la cuenta se puede volver a cobrar', async () => {
    const d = await enDuda()
    const { c } = await como(mundo.m.ana)
    expect(await sigueCercada(d.orden!.id)).toBe(true)
    const { si } = await pedir(c, pide(d.cobro.requestId, { verifiedUncharged: true }))
    expect(await si()).toMatchObject({ released: true })
    expect(await sigueCercada(d.orden!.id)).toBe(false)
  })

  it('🔴 el sistema decidió mientras la persona leía: se lo dice y no toca nada', async () => {
    const d = await enDuda()
    const { si } = await pedir(mundo.c, pide(d.cobro.requestId))
    await terminalPaymentService.cerrarSinRespuestaVencidas(new Date(Date.now() + 60_000))
    const antes = await fila(d.cobro.id)
    expect(await si()).toMatchObject({ ok: false, outcome: 'NOT_CHARGED', error: expect.stringContaining('no se cobró') })
    expect(await fila(d.cobro.id)).toEqual(antes)
  })

  it('🔴 el pago entró mientras se declaraba que no se cobró: no lo contradice', async () => {
    const d = await enDuda()
    const { c } = await como(mundo.m.ana)
    const { si } = await pedir(c, pide(d.cobro.requestId, { verifiedUncharged: true }))
    const pago = await pagoDe(d)
    const r = await si().catch((e: Error) => ({ ok: false, released: false, error: e.message }))
    expect(r).toMatchObject({ ok: false })
    expect(await fila(d.cobro.id)).not.toMatchObject({ failureCode: 'OPERATOR_RECONCILED_NO_CHARGE' })
    expect(pago.status).toBe('COMPLETED')
  })

  it('🔴 dijo que no había registro y ya llegó: se detiene', async () => {
    const requestId = randomUUID()
    const { c } = await como(mundo.m.ana)
    const { si } = await pedir(c, pide(requestId, { verifiedUncharged: true }))
    const d = await enDuda({ requestId, conCuenta: false })
    expect(await si()).toMatchObject({ ok: false, stale: true })
    expect(await fila(d.cobro.id)).toMatchObject({ status: 'UNKNOWN' })
  })
})
