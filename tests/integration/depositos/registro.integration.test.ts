/**
 * Planes libres C2: el registro de abonos SPEI contra Postgres de verdad (CHECK, triggers, llaves únicas, dos conexiones).
 *
 * Alcance (Fallo #1 del contexto del bloque C): sólo los destinos PEDIDO_TERMINAL y DEVOLUCION. Lo de PLAN (aplicar con sobrante,
 * explicarlo, plan contra pedido) necesita `IntentoDePago` y llega con C3/C6. Las pruebas que el plan escribía con un sobrante de
 * PLAN se prueban aquí con una DEVOLUCION, que usa el mismo escritor de salidas.
 *
 * Run with:
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'depositos/registro' --runInBand --ci
 */
jest.mock('@/services/privateStorage.service', () => ({
  buildPrivateFilePath: (scope: string, name: string) => `private/test/${scope}/${name}`,
  savePrivateFileAtPath: jest.fn().mockResolvedValue(undefined),
}))

import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import {
  corregirAbono,
  darDestino,
  devolverDeposito,
  normalizarDeposito,
  registrarAbono,
  registrarSalida,
  tomarDevolucion,
} from '@/services/depositos/depositos.service'
import { abrirCasosDeAbonosSinAplicar } from '@/services/moneyCases/abonosSinAplicar'
import { closeMoneyCase } from '@/services/superadmin/moneyCases.service'
import {
  BANCO_DE_AVOQADO,
  bancoDeAvoqadoConfigurado,
  casosDe,
  crearFixtureDeDepositos,
  estreno,
  habiaEstreno,
  type FixtureDeDepositos,
} from './depositos.fixture'

jest.setTimeout(120_000)

let f: FixtureDeDepositos
let estrenoAntes = false
beforeAll(async () => {
  estrenoAntes = await habiaEstreno()
  f = await crearFixtureDeDepositos('REG')
})
beforeEach(async () => {
  await estreno(true)
  bancoDeAvoqadoConfigurado(BANCO_DE_AVOQADO)
})
afterEach(async () => {
  await f.limpiar()
})
afterAll(async () => {
  await f.destruir()
  await estreno(estrenoAntes)
  bancoDeAvoqadoConfigurado(undefined)
})

const quienA = () => ({ venueId: f.venueA, staffId: f.ana })
const registrar = (montoCents: number, extra: Parameters<FixtureDeDepositos['spei']>[1] = {}, r = quienA()) =>
  prisma.$transaction(tx => registrarAbono(tx, f.spei(montoCents, extra), r))
const leer = (id: string) => prisma.depositoRecibido.findUniqueOrThrow({ where: { id } })
/** La salida del banco de Avoqado, en el formato que captura el SUPERADMIN. */
const salida = (montoCents: number, extra: Partial<{ clave: string; bancoEmisor: string; bancoNuevoConfirmado: true }> = {}) => ({
  deposito: { bancoEmisor: BANCO_DE_AVOQADO, fechaOperacion: '2026-12-15', clave: extra.clave ?? f.clave(), montoCents, ...extra },
})
/** Un abono de `montoCents` ya reservado como DEVOLUCION por Ana (y tomado por ella). */
const enDevolucion = async (montoCents: number) => {
  const abono = await registrar(montoCents)
  return prisma.$transaction(tx =>
    darDestino(tx, abono.id, abono.revision, quienA(), { destino: 'DEVOLUCION', motivo: 'No era para nosotros' }),
  )
}
/** Un INSERT directo de un depósito con lo que se pida (para probar los CHECK de la base). */
const insertar = (campos: Record<string, unknown>) => {
  const base: Record<string, unknown> = {
    id: cuid(),
    bancoEmisor: '40012',
    fechaOperacion: '2026-12-14',
    clave: f.clave(),
    montoCents: 10000,
    venueId: f.venueA,
    registradoPorId: f.ana,
    updatedAt: new Date(),
    ...campos,
  }
  const columnas = Object.keys(base)
    .map(c => `"${c}"`)
    .join(', ')
  const valores = Object.keys(base)
    .map((c, i) => (c === 'fechaOperacion' ? `$${i + 1}::date` : `$${i + 1}`))
    .join(', ')
  return prisma.$executeRawUnsafe(`INSERT INTO "DepositoRecibido" (${columnas}) VALUES (${valores})`, ...Object.values(base))
}

describe('la llave y la entrada', () => {
  it('« ab 12 » y «AB12» con el mismo banco y día dan la misma llave: registrarAbono dos veces deja uno', async () => {
    const clave = `AB${f.sufijo}`.slice(0, 30)
    const a = await prisma.$transaction(tx =>
      registrarAbono(
        tx,
        normalizarDeposito({
          bancoEmisor: '40012',
          fechaOperacion: '2026-12-14',
          clave: ` ${clave.toLowerCase().replace('ab', 'a b')} `,
          montoCents: 5000,
        }),
        quienA(),
      ),
    )
    const b = await prisma.$transaction(tx =>
      registrarAbono(tx, normalizarDeposito({ bancoEmisor: '40012', fechaOperacion: '2026-12-14', clave, montoCents: 5000 }), quienA()),
    )
    expect(b.id).toBe(a.id)
    expect(await prisma.depositoRecibido.count({ where: { clave } })).toBe(1)
  })

  it('la base rechaza (INSERT directo) una clave en minúsculas, un banco «Banorte» o «600», un SIN_APLICAR con intentoId, un PLAN sin intento, un PEDIDO_TERMINAL con intento, una DEVOLUCION con terminalOrderId y una SalidaBancaria que devuelve más que su importe', async () => {
    const pedido = await f.pedido(10000)
    const ahora = new Date()
    await expect(insertar({ clave: 'abc' })).rejects.toThrow(/DepositoRecibido_clave_check/)
    await expect(insertar({ bancoEmisor: 'Banorte' })).rejects.toThrow(/DepositoRecibido_banco_check/)
    await expect(insertar({ bancoEmisor: '600' })).rejects.toThrow(/DepositoRecibido_banco_check/)
    await expect(insertar({ intentoId: 'intento-x' })).rejects.toThrow(/DepositoRecibido_forma_check/)
    await expect(insertar({ destino: 'PLAN', aplicadoCents: 10000, aplicadoEn: ahora })).rejects.toThrow(/DepositoRecibido_forma_check/)
    await expect(
      insertar({ destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id, intentoId: 'intento-y', aplicadoCents: 10000, aplicadoEn: ahora }),
    ).rejects.toThrow(/DepositoRecibido_forma_check/)
    await expect(insertar({ destino: 'DEVOLUCION', terminalOrderId: pedido.id, aplicadoEn: ahora })).rejects.toThrow(
      /DepositoRecibido_forma_check/,
    )
    const abono = await enDevolucion(10000)
    await expect(
      prisma.salidaBancaria.create({
        data: {
          bancoEmisor: '40012',
          fechaOperacion: new Date('2026-12-15T00:00:00Z'),
          clave: f.clave(),
          montoCents: 100,
          devueltoCents: 200,
          depositoId: abono.id,
          registradoPorId: f.ana,
        },
      }),
    ).rejects.toThrow(/SalidaBancaria/)
  })

  it('(r16 #2) «2001» (BANXICO) y «90601» (GBM) pasan sin confirmar, también en la base', async () => {
    const banxico = await registrar(1000, { bancoEmisor: '2001' })
    const gbm = await registrar(1000, { bancoEmisor: '90601' })
    expect([banxico.bancoEmisor, gbm.bancoEmisor]).toEqual(['2001', '90601'])
  })

  it('(r16 #2) un abono y una salida con un código fuera de la lista y bancoNuevoConfirmado: el abono queda SIN_APLICAR; la salida se guarda y suma a lo devuelto sin SPEI_SALIDA_SIN_REVISAR si el emisor es el de Avoqado configurado', async () => {
    const abono = await prisma.$transaction(tx =>
      registrarAbono(
        tx,
        normalizarDeposito({
          bancoEmisor: '99991',
          fechaOperacion: '2026-12-14',
          clave: f.clave(),
          montoCents: 3000,
          bancoNuevoConfirmado: true,
        }),
        quienA(),
      ),
    )
    expect(abono.destino).toBe('SIN_APLICAR')
    bancoDeAvoqadoConfigurado('99992')
    const reservado = await prisma.$transaction(tx =>
      darDestino(tx, abono.id, abono.revision, quienA(), { destino: 'DEVOLUCION', motivo: 'Duplicado' }),
    )
    const r = await registrarSalida(reservado.id, f.ana, {
      deposito: { bancoEmisor: '99992', fechaOperacion: '2026-12-15', clave: f.clave(), montoCents: 3000, bancoNuevoConfirmado: true },
    })
    expect(r).toMatchObject({ yaEstaba: false, enRevision: false, deMasCents: 0 })
    expect((await leer(abono.id)).devueltoCents).toBe(3000)
    expect(await casosDe('SPEI_SALIDA_SIN_REVISAR', f.venueA)).toHaveLength(0)
  })
})

describe('lo que la base no deja', () => {
  it('no deja borrar un depósito, regresarlo a SIN_APLICAR ni cambiar su llave o su monto con destino; mientras está SIN_APLICAR, corregirAbono sí, sube la revisión, con bitácora y con el importe nuevo en su caso abierto', async () => {
    const pedido = await f.pedido(10000)
    const aplicado = await registrar(10000)
    await prisma.$transaction(tx =>
      darDestino(tx, aplicado.id, aplicado.revision, quienA(), { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id }),
    )
    await expect(prisma.depositoRecibido.delete({ where: { id: aplicado.id } })).rejects.toThrow()
    await expect(
      prisma.depositoRecibido.update({ where: { id: aplicado.id }, data: { destino: 'SIN_APLICAR', revision: { increment: 1 } } }),
    ).rejects.toThrow(/destino no cambia/)
    await expect(
      prisma.depositoRecibido.update({ where: { id: aplicado.id }, data: { montoCents: 20000, revision: { increment: 1 } } }),
    ).rejects.toThrow()
    await expect(
      prisma.depositoRecibido.update({ where: { id: aplicado.id }, data: { clave: 'OTRA', revision: { increment: 1 } } }),
    ).rejects.toThrow()

    // Sin destino: se corrige con revisión, bitácora y su caso abierto pasa al importe nuevo (Fallo #3: uno nuevo, nunca se edita).
    const libre = await registrar(5000)
    await prisma.moneyAnomaly.create({
      data: {
        category: 'SPEI_SIN_APLICAR',
        stripeEventId: `spei-sin-aplicar:${libre.id}`,
        venueId: f.venueA,
        amount: '50.00',
        expectedState: {},
        observedState: {},
      },
    })
    const corregido = await corregirAbono(libre.id, f.ana, libre.revision, f.spei(5500), 'El CEP decía $55')
    expect(corregido).toMatchObject({ montoCents: 5500, revision: libre.revision + 1, destino: 'SIN_APLICAR' })
    const casos = await casosDe('SPEI_SIN_APLICAR', f.venueA)
    expect(casos.find(c => c.stripeEventId === `spei-sin-aplicar:${libre.id}`)).toMatchObject({
      resolvedBy: 'SYSTEM',
      amount: expect.anything(),
    })
    expect(
      casos.filter(c => !c.resolvedAt).map(c => [c.stripeEventId?.startsWith(`spei-sin-aplicar:${libre.id}:`), c.amount?.toFixed(2)]),
    ).toEqual([[true, '55.00']])
    expect(await prisma.activityLog.count({ where: { action: 'DEPOSITO_SPEI_CORREGIDO', entityId: libre.id } })).toBe(1)
  })

  it('rechaza aplicado + devuelto + explicado > monto, un PEDIDO_TERMINAL que aplica 0, un devuelto o un explicado en un SIN_APLICAR y un explicado en una DEVOLUCION', async () => {
    const pedido = await f.pedido(10000)
    const ahora = new Date()
    await expect(insertar({ destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id, aplicadoCents: 0, aplicadoEn: ahora })).rejects.toThrow(
      /check/,
    )
    await expect(insertar({ devueltoCents: 10 })).rejects.toThrow(/check/)
    await expect(insertar({ explicadoCents: 10 })).rejects.toThrow(/check/)
    await expect(insertar({ destino: 'DEVOLUCION', aplicadoEn: ahora, explicadoCents: 10 })).rejects.toThrow(/check/)
    const abono = await enDevolucion(10000)
    await expect(
      prisma.depositoRecibido.update({ where: { id: abono.id }, data: { devueltoCents: 10001, revision: { increment: 1 } } }),
    ).rejects.toThrow(/DepositoRecibido_dinero_check/)
  })
})

describe('registrar y dar destino', () => {
  it('registrarAbono: la misma llave con otro importe da DEPOSITO_IMPORTE_DISTINTO sin escribir; con el mismo importe devuelve el registrado, aunque sea de otro negocio', async () => {
    const clave = f.clave()
    const a = await registrar(7000, { clave })
    await expect(registrar(7100, { clave })).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_IMPORTE_DISTINTO' })
    expect(await leer(a.id)).toMatchObject({ montoCents: 7000, revision: 1 })
    const desdeB = await registrar(7000, { clave }, { venueId: f.venueB, staffId: f.beto })
    expect(desdeB).toMatchObject({ id: a.id, venueId: f.venueA })
  })

  it('(Codex C r1 #1) devolver con una llave ya registrada con otro importe: 409 DEPOSITO_IMPORTE_DISTINTO y UN caso SPEI_IMPORTE_DISTINTO del negocio del abono por la diferencia; repetirlo no duplica; otro importe abre otro; el cierre genérico no lo cierra (Codex C r3 #2)', async () => {
    const clave = f.clave()
    const a = await registrar(7000, { clave })
    const devolver = (monto: number) =>
      devolverDeposito({ deposito: f.spei(monto, { clave }), venueId: f.venueB, motivo: 'No era para nosotros' }, f.beto)
    await expect(devolver(7100)).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_IMPORTE_DISTINTO',
      message:
        'Revisa los datos del SPEI: este depósito ya está registrado con otro importe. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    await expect(devolver(7100)).rejects.toMatchObject({ code: 'DEPOSITO_IMPORTE_DISTINTO' })
    let casos = await casosDe('SPEI_IMPORTE_DISTINTO', f.venueA)
    expect(casos).toEqual([expect.objectContaining({ stripeEventId: `spei-importe-distinto:abono:${a.id}:7100`, resolvedAt: null })])
    expect(Number(casos[0].amount)).toBe(1)
    expect(casos[0].expectedState).toMatchObject({ depositoId: a.id, venueId: f.venueA, motivo: expect.stringContaining('otro importe') })
    expect(casos[0].observedState).toMatchObject({ tipo: 'abono', clave, guardado: '70.00', capturado: '71.00' })
    expect(await leer(a.id)).toMatchObject({ montoCents: 7000, destino: 'SIN_APLICAR', revision: 1 })

    await expect(devolver(6500)).rejects.toMatchObject({ code: 'DEPOSITO_IMPORTE_DISTINTO' })
    casos = await casosDe('SPEI_IMPORTE_DISTINTO', f.venueA)
    expect(casos.map(c => [c.stripeEventId, Number(c.amount)])).toEqual([
      [`spei-importe-distinto:abono:${a.id}:7100`, 1],
      [`spei-importe-distinto:abono:${a.id}:6500`, 5],
    ])
    // Codex C r3 #2: no se cierra con el cierre genérico (dejaría las deudas al revés); lo cierra «Corregir captura» (B2).
    await expect(
      closeMoneyCase({ id: casos[0].id, tipo: 'EXPLICADO', texto: 'Era un error de captura', montoVisto: '1.00', staffId: f.ana }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'CASO_SE_CIERRA_EN_SU_FLUJO',
      message: 'Este caso se cierra al corregir la captura en el registro de depósitos',
    })
    expect(await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: casos[0].id } })).toMatchObject({
      resolvedAt: null,
      resolvedBy: null,
    })
  })

  it('(r14 #3) abono registrado en A y darDestino desde B: 409 DEPOSITO_EN_OTRO_NEGOCIO y sigue SIN_APLICAR en A; corregirAbono a B con motivo sube la revisión, deja bitácora, mueve su caso y suelta su pedido de A; entonces darDestino en B pasa y el venueId no cambia al aplicar', async () => {
    const pedidoA = await f.pedido(8000)
    const abono = await prisma.$transaction(tx => registrarAbono(tx, f.spei(8000), { ...quienA(), registradoEnPedidoId: pedidoA.id }))
    await prisma.moneyAnomaly.create({
      data: {
        category: 'SPEI_SIN_APLICAR',
        stripeEventId: `spei-sin-aplicar:${abono.id}`,
        venueId: f.venueA,
        amount: '80.00',
        expectedState: {},
        observedState: {},
      },
    })
    const pedidoB = await f.pedido(8000, { venueId: f.venueB })
    const quienB = { venueId: f.venueB, staffId: f.beto }
    await expect(
      prisma.$transaction(tx =>
        darDestino(tx, abono.id, abono.revision, quienB, { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedidoB.id }),
      ),
    ).rejects.toMatchObject({
      code: 'DEPOSITO_EN_OTRO_NEGOCIO',
      message: `Este depósito se registró en ${f.nombreA}. Si era para este negocio, corrígelo antes de aplicarlo`,
    })
    expect(await leer(abono.id)).toMatchObject({ destino: 'SIN_APLICAR', venueId: f.venueA })

    const movido = await corregirAbono(
      abono.id,
      f.beto,
      abono.revision,
      f.spei(8000, { clave: abono.clave }),
      'Era de la sucursal B',
      f.venueB,
    )
    expect(movido).toMatchObject({ venueId: f.venueB, revision: abono.revision + 1, registradoEnPedidoId: null })
    expect(await casosDe('SPEI_SIN_APLICAR', f.venueB)).toEqual([expect.objectContaining({ resolvedAt: null })])
    expect(await prisma.activityLog.count({ where: { action: 'DEPOSITO_SPEI_CORREGIDO', entityId: abono.id } })).toBe(1)

    const aplicado = await prisma.$transaction(tx =>
      darDestino(tx, abono.id, movido.revision, quienB, { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedidoB.id }),
    )
    expect(aplicado).toMatchObject({ destino: 'PEDIDO_TERMINAL', venueId: f.venueB, aplicadoCents: 8000 })
    expect((await casosDe('SPEI_SIN_APLICAR', f.venueB)).every(c => c.resolvedBy === 'SYSTEM')).toBe(true)
  })

  it('(dos conexiones, r10 #1) cotejar, corregir y reanudar: sólo una gana; si gana la corrección, darDestino da ABONO_CAMBIO y el abono sigue SIN_APLICAR', async () => {
    for (let i = 0; i < 5; i++) {
      const pedido = await f.pedido(6000)
      const abono = await registrar(6000)
      const [aplicar, corregir] = await Promise.allSettled([
        prisma.$transaction(tx =>
          darDestino(tx, abono.id, abono.revision, quienA(), { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id }),
        ),
        corregirAbono(abono.id, f.beto, abono.revision, f.spei(6100, { clave: abono.clave }), 'El CEP decía otra cosa'),
      ])
      expect([aplicar.status, corregir.status].filter(s => s === 'fulfilled')).toHaveLength(1)
      if (corregir.status === 'fulfilled') {
        expect((aplicar as PromiseRejectedResult).reason).toMatchObject({
          code: 'ABONO_CAMBIO',
          message: 'Corrigieron este abono: vuelve a cotejarlo',
        })
        expect(await leer(abono.id)).toMatchObject({ destino: 'SIN_APLICAR', montoCents: 6100 })
      } else expect((corregir as PromiseRejectedResult).reason).toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    }
  })

  it('(dos conexiones) darDestino a la vez hacia dos pedidos: exactamente uno; el otro, DEPOSITO_YA_APLICADO «… ya se aplicó a <sucursal> el <fecha>» y nunca ABONO_CAMBIO', async () => {
    for (let i = 0; i < 5; i++) {
      const [p1, p2] = await Promise.all([f.pedido(4000), f.pedido(4000)])
      const abono = await registrar(4000)
      const r = await Promise.allSettled(
        [p1, p2].map(p =>
          prisma.$transaction(tx =>
            darDestino(tx, abono.id, abono.revision, quienA(), { destino: 'PEDIDO_TERMINAL', terminalOrderId: p.id }),
          ),
        ),
      )
      expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
      const perdedor = r.find(x => x.status === 'rejected') as PromiseRejectedResult
      expect(perdedor.reason).toMatchObject({
        code: 'DEPOSITO_YA_APLICADO',
        // Codex C r4 #1: el otro pedido es OTRO destino; el caso lo abre el envoltorio de quien llama (aquí no hay).
        message: expect.stringMatching(
          new RegExp(
            `^Este depósito ya se aplicó a ${f.nombreA} el \\d{1,2}-[a-z]{3}\\. Quedó un caso en «Casos de dinero» para revisarlo$`,
          ),
        ),
        caso: expect.objectContaining({ category: 'SPEI_DESTINO_EN_CONFLICTO' }),
      })
    }
  })

  it('un depósito reservado o devuelto no recibe otro destino, con su texto exacto', async () => {
    const pedido = await f.pedido(2000)
    const reservado = await enDevolucion(2000)
    const aPedido = (d: { id: string; revision: number }) =>
      prisma.$transaction(tx => darDestino(tx, d.id, d.revision, quienA(), { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id }))
    const conCaso = '. Quedó un caso en «Casos de dinero» para revisarlo' // Codex C r4 #1: un pedido es OTRO destino
    await expect(aPedido(reservado)).rejects.toMatchObject({
      code: 'DEPOSITO_EN_DEVOLUCION',
      message: `Este depósito se está devolviendo${conCaso}`,
    })
    await registrarSalida(reservado.id, f.ana, salida(2000))
    await expect(aPedido(await leer(reservado.id))).rejects.toMatchObject({
      code: 'DEPOSITO_DEVUELTO',
      message: `Este depósito ya fue devuelto${conCaso}`,
    })
  })

  it('devolver un abono incompleto ligado a un pedido y luego pagar el mismo pedido con otro SPEI: se aplica; un segundo PEDIDO_TERMINAL del mismo pedido da PEDIDO_YA_PAGADO', async () => {
    const pedido = await f.pedido(9000)
    const incompleto = await devolverDeposito(
      { deposito: f.spei(5000), venueId: f.venueA, motivo: 'Faltaba para el total', pedidoDeLaDevolucionId: pedido.id },
      f.ana,
    )
    expect(incompleto).toMatchObject({ destino: 'DEVOLUCION', pedidoDeLaDevolucionId: pedido.id, devolucionTomadaPor: f.ana })
    const completo = await registrar(9000)
    await prisma.$transaction(tx =>
      darDestino(tx, completo.id, completo.revision, quienA(), { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id }),
    )
    const otro = await registrar(9000)
    await expect(
      prisma.$transaction(tx =>
        darDestino(tx, otro.id, otro.revision, quienA(), { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PEDIDO_YA_PAGADO' })
    expect(await leer(otro.id)).toMatchObject({ destino: 'SIN_APLICAR' })
  })
})

describe('devoluciones y salidas', () => {
  it('reservar abre SPEI_DEVOLUCION; la salida lo cierra como SYSTEM / DEVUELTO; reenviarla da yaEstaba', async () => {
    const abono = await enDevolucion(5000)
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toEqual([
      expect.objectContaining({ stripeEventId: `spei-devolucion:${abono.id}`, resolvedAt: null }),
    ])
    const s = salida(5000)
    const r = await registrarSalida(abono.id, f.ana, s)
    expect(r).toMatchObject({ yaEstaba: false, deMasCents: 0, enRevision: false })
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toEqual([
      expect.objectContaining({ resolvedBy: 'SYSTEM', resolutionKind: 'DEVUELTO' }),
    ])
    const otraVez = await registrarSalida(abono.id, f.ana, s)
    expect(otraVez).toMatchObject({ yaEstaba: true, salida: { id: r.salida.id } })
    expect(await prisma.salidaBancaria.count({ where: { depositoId: abono.id } })).toBe(1)
  })

  it('(r12 #2) se deben $50: salida de $40 → $40 devueltos, $10 pendientes y el caso abierto por $10; salida de $10 → cerrado; una de $60 → todo a SPEI_SALIDA_DE_MAS; devueltoCents es la suma de sus salidas', async () => {
    const abono = await enDevolucion(5000)
    await registrarSalida(abono.id, f.ana, salida(4000))
    expect((await leer(abono.id)).devueltoCents).toBe(4000)
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toEqual([expect.objectContaining({ resolvedAt: null })])
    expect((await casosDe('SPEI_DEVOLUCION', f.venueA))[0].amount?.toFixed(2)).toBe('10.00')
    await registrarSalida(abono.id, f.ana, salida(1000))
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toEqual([
      expect.objectContaining({ resolvedBy: 'SYSTEM', resolutionKind: 'DEVUELTO' }),
    ])
    const sumas = await prisma.salidaBancaria.aggregate({ where: { depositoId: abono.id }, _sum: { devueltoCents: true } })
    expect((await leer(abono.id)).devueltoCents).toBe(sumas._sum.devueltoCents)
    expect((await leer(abono.id)).devueltoCents).toBe(5000)

    // Otra deuda de $50 con UNA salida de $60: $50 devueltos y $10 en SPEI_SALIDA_DE_MAS.
    const otro = await enDevolucion(5000)
    const deMas = await registrarSalida(otro.id, f.ana, salida(6000))
    expect(deMas).toMatchObject({ deMasCents: 1000, salida: { montoCents: 6000, devueltoCents: 5000 } })
    expect((await leer(otro.id)).devueltoCents).toBe(5000)
    expect((await casosDe('SPEI_SALIDA_DE_MAS', f.venueA)).map(c => c.amount?.toFixed(2))).toEqual(['10.00'])
  })

  it('(prueba decisiva de Astra) dos devoluciones intentan usar la misma salida a la vez: sólo una cierra, la otra da SALIDA_YA_USADA con su caso abierto; repetir la que cerró devuelve el resultado anterior', async () => {
    const [a, b] = [await enDevolucion(3000), await enDevolucion(3000)]
    const s = salida(3000)
    const r = await Promise.allSettled([registrarSalida(a.id, f.ana, s), registrarSalida(b.id, f.beto, s)])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'SALIDA_YA_USADA' })
    const gano = r[0].status === 'fulfilled' ? a : b
    const perdio = gano === a ? b : a
    expect(await prisma.moneyAnomaly.findFirst({ where: { stripeEventId: `spei-devolucion:${perdio.id}` } })).toMatchObject({
      resolvedAt: null,
    })
    const otraVez = await registrarSalida(gano.id, f.ana, s)
    expect(otraVez.yaEstaba).toBe(true)
    // Codex C r2 #1: la misma salida para dos devoluciones deja su caso (uno por devolución e importe, aunque se repita).
    await expect(registrarSalida(perdio.id, f.ana, s)).rejects.toMatchObject({
      code: 'SALIDA_YA_USADA',
      message: 'Esa transferencia de salida ya cerró otra devolución. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    expect((await casosDe('SPEI_SALIDA_EN_OTRA_DEVOLUCION', f.venueA)).map(c => c.stripeEventId)).toEqual([
      `spei-salida-en-otra:${otraVez.salida.id}:${perdio.id}:3000`,
    ])
  })

  it('(Codex C r2 #1) la salida que ya cerró la devolución de A, capturada por otro importe en la devolución de B: 409 SALIDA_YA_USADA y UN caso SPEI_SALIDA_EN_OTRA_DEVOLUCION en A por lo capturado; repetirla no duplica; otro importe abre otro; B sigue debiendo todo; el cierre genérico no lo cierra (Codex C r3 #2)', async () => {
    const enA = await enDevolucion(50000)
    const quienB = { venueId: f.venueB, staffId: f.beto }
    const abonoB = await registrar(50000, {}, quienB)
    const enB = await prisma.$transaction(tx =>
      darDestino(tx, abonoB.id, abonoB.revision, quienB, { destino: 'DEVOLUCION', motivo: 'No era para nosotros' }),
    )
    const clave = f.clave()
    // La primera captura, por error en la devolución de A y por $500 (el banco dice $400): cierra A.
    const r = await registrarSalida(enA.id, f.ana, salida(50000, { clave }))
    await expect(registrarSalida(enB.id, f.beto, salida(40000, { clave }))).rejects.toMatchObject({
      statusCode: 409,
      code: 'SALIDA_YA_USADA',
      message: 'Esa transferencia de salida ya cerró otra devolución. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    await expect(registrarSalida(enB.id, f.beto, salida(40000, { clave }))).rejects.toMatchObject({ code: 'SALIDA_YA_USADA' })
    let casos = await casosDe('SPEI_SALIDA_EN_OTRA_DEVOLUCION', f.venueA)
    expect(casos).toEqual([
      expect.objectContaining({ stripeEventId: `spei-salida-en-otra:${r.salida.id}:${enB.id}:40000`, resolvedAt: null }),
    ])
    expect(Number(casos[0].amount)).toBe(400)
    expect(casos[0].expectedState).toMatchObject({
      salidaId: r.salida.id,
      depositoId: enA.id,
      venueId: f.venueA,
      motivo: expect.stringContaining('dos devoluciones'),
    })
    expect(casos[0].observedState).toMatchObject({
      clave,
      depositoLigado: enA.id,
      depositoIntentado: enB.id,
      guardado: '500.00',
      capturado: '400.00',
    })
    expect(await casosDe('SPEI_SALIDA_EN_OTRA_DEVOLUCION', f.venueB)).toEqual([])
    expect(await leer(enA.id)).toMatchObject({ devueltoCents: 50000 })
    expect(await leer(enB.id)).toMatchObject({ devueltoCents: 0 })

    await expect(registrarSalida(enB.id, f.beto, salida(50000, { clave }))).rejects.toMatchObject({ code: 'SALIDA_YA_USADA' })
    casos = await casosDe('SPEI_SALIDA_EN_OTRA_DEVOLUCION', f.venueA)
    expect(casos.map(c => [c.stripeEventId, Number(c.amount)])).toEqual([
      [`spei-salida-en-otra:${r.salida.id}:${enB.id}:40000`, 400],
      [`spei-salida-en-otra:${r.salida.id}:${enB.id}:50000`, 500],
    ])
    // Codex C r3 #2: «Explicado» no lo desaparece (A seguiría devuelta y B en revisión); lo cierra «Corregir captura» (B2).
    for (const tipo of ['EXPLICADO', 'DEVUELTO'] as const)
      await expect(
        closeMoneyCase({ id: casos[0].id, tipo, texto: 'La primera captura fue un error', montoVisto: '400.00', staffId: f.ana }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CASO_SE_CIERRA_EN_SU_FLUJO',
        message: 'Este caso se cierra al corregir la captura en el registro de depósitos',
      })
    expect(await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: casos[0].id } })).toMatchObject({
      resolvedAt: null,
      resolvedBy: null,
    })
  })

  it('(Codex C r1 #1) la misma salida con otro importe: 409 SALIDA_IMPORTE_DISTINTO y UN caso SPEI_IMPORTE_DISTINTO en el negocio del abono; repetirla no duplica ni cambia lo devuelto', async () => {
    const abono = await enDevolucion(5000)
    const clave = f.clave()
    const r = await registrarSalida(abono.id, f.ana, salida(2000, { clave }))
    await expect(registrarSalida(abono.id, f.ana, salida(2500, { clave }))).rejects.toMatchObject({
      statusCode: 409,
      code: 'SALIDA_IMPORTE_DISTINTO',
      message: 'Esa transferencia de salida ya está registrada con otro importe. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    await expect(registrarSalida(abono.id, f.ana, salida(2500, { clave }))).rejects.toMatchObject({ code: 'SALIDA_IMPORTE_DISTINTO' })
    const casos = await casosDe('SPEI_IMPORTE_DISTINTO', f.venueA)
    expect(casos).toEqual([expect.objectContaining({ stripeEventId: `spei-importe-distinto:salida:${r.salida.id}:2500` })])
    expect(Number(casos[0].amount)).toBe(5)
    expect(casos[0].observedState).toMatchObject({ tipo: 'salida', clave, guardado: '20.00', capturado: '25.00' })
    expect(await leer(abono.id)).toMatchObject({ devueltoCents: 2000 })
  })

  it('(r11 #3, r14 #2, Codex C r3 #3) la salida con la clave del abono original: 409 SALIDA_ES_UN_ABONO con su caso y no cierra nada; con un banco emisor que no es el configurado, se guarda, suma a lo devuelto y abre SPEI_SALIDA_SIN_REVISAR', async () => {
    const abono = await enDevolucion(2500)
    await expect(
      registrarSalida(abono.id, f.ana, {
        deposito: { bancoEmisor: abono.bancoEmisor, fechaOperacion: '2026-12-14', clave: abono.clave, montoCents: 2500 },
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'SALIDA_ES_UN_ABONO' })
    expect((await casosDe('SPEI_SENTIDO_EN_CONFLICTO', f.venueA)).map(c => c.stripeEventId)).toEqual([
      `spei-sentido-en-conflicto:abono:${abono.id}:${abono.id}:2500`,
    ])
    expect((await leer(abono.id)).devueltoCents).toBe(0)
    const r = await registrarSalida(abono.id, f.ana, salida(2500, { bancoEmisor: '40014' }))
    expect(r.enRevision).toBe(true)
    expect((await leer(abono.id)).devueltoCents).toBe(2500)
    expect(await casosDe('SPEI_SALIDA_SIN_REVISAR', f.venueA)).toEqual([
      expect.objectContaining({ stripeEventId: `spei-salida-sin-revisar:${r.salida.id}` }),
    ])
  })

  describe('(Codex C r3 #3) la llave en el otro sentido abre su caso, en los dos órdenes', () => {
    const motivo =
      'La misma clave SPEI se capturó como depósito recibido y como devolución: coteja en el banco a qué cuenta llegó (CEP) y corrige la captura equivocada'

    it('el abono ya aplicado a un pedido de A y luego la salida de una devolución de B con su llave: 409 SALIDA_ES_UN_ABONO, UN caso SPEI_SENTIDO_EN_CONFLICTO en A con las dos versiones, nada escrito; reintentar no lo duplica', async () => {
      const pedido = await f.pedido(10000)
      const registrado = await registrar(10000)
      const abono = await prisma.$transaction(tx =>
        darDestino(tx, registrado.id, registrado.revision, quienA(), { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id }),
      )
      const quienB = { venueId: f.venueB, staffId: f.beto }
      const deB = await registrar(7000, {}, quienB)
      const enB = await prisma.$transaction(tx =>
        darDestino(tx, deB.id, deB.revision, quienB, { destino: 'DEVOLUCION', motivo: 'No era para nosotros' }),
      )
      const conLaLlave = {
        deposito: { bancoEmisor: abono.bancoEmisor, fechaOperacion: '2026-12-14', clave: abono.clave, montoCents: 7000 },
      }

      for (let i = 0; i < 2; i++)
        await expect(registrarSalida(enB.id, f.beto, conLaLlave)).rejects.toMatchObject({
          statusCode: 409,
          code: 'SALIDA_ES_UN_ABONO',
          message:
            'Esa clave es de un depósito que recibimos, no de la transferencia de salida. Quedó un caso en «Casos de dinero» para revisarlo',
        })
      const casos = await casosDe('SPEI_SENTIDO_EN_CONFLICTO', f.venueA)
      expect(casos).toEqual([
        expect.objectContaining({ stripeEventId: `spei-sentido-en-conflicto:abono:${abono.id}:${enB.id}:7000`, resolvedAt: null }),
      ])
      expect(Number(casos[0].amount)).toBe(70)
      expect(casos[0].expectedState).toEqual({
        existente: {
          id: abono.id,
          tipo: 'abono',
          venueId: f.venueA,
          importe: '100.00',
          destino: 'PEDIDO_TERMINAL',
          aplicadoCents: 10000,
        },
        venueId: f.venueA,
        motivo,
      })
      expect(casos[0].observedState).toMatchObject({
        intentado: { tipo: 'salida', importe: '70.00', depositoId: enB.id },
        bancoEmisor: abono.bancoEmisor,
        fechaOperacion: '2026-12-14',
        clave: abono.clave,
      })
      expect(await casosDe('SPEI_SENTIDO_EN_CONFLICTO', f.venueB)).toEqual([])
      expect(await prisma.salidaBancaria.count({ where: { clave: abono.clave } })).toBe(0)
      expect(await leer(enB.id)).toMatchObject({ devueltoCents: 0, revision: enB.revision })
      expect(await leer(abono.id)).toMatchObject({ destino: 'PEDIDO_TERMINAL', revision: abono.revision })
    })

    it('la salida ya registrada en una devolución de A y luego un abono con su llave capturado en B (devolverDeposito, un llamador de verdad): 409 ABONO_ES_UNA_SALIDA, UN caso en B con las dos versiones, no se crea el depósito; reintentar no lo duplica', async () => {
      const deuda = await enDevolucion(2000)
      const s = salida(2000)
      const r = await registrarSalida(deuda.id, f.ana, s)
      const devolver = () =>
        devolverDeposito({ deposito: normalizarDeposito({ ...s.deposito, montoCents: 2100 }), venueId: f.venueB, motivo: 'No era' }, f.beto)

      for (let i = 0; i < 2; i++)
        await expect(devolver()).rejects.toMatchObject({
          statusCode: 409,
          code: 'ABONO_ES_UNA_SALIDA',
          message:
            'Esa clave es de una transferencia que salió de Avoqado (una devolución), no de un depósito recibido. Quedó un caso en «Casos de dinero» para revisarlo',
        })
      const casos = await casosDe('SPEI_SENTIDO_EN_CONFLICTO', f.venueB)
      expect(casos).toEqual([
        expect.objectContaining({ stripeEventId: `spei-sentido-en-conflicto:salida:${r.salida.id}:${f.venueB}:2100`, resolvedAt: null }),
      ])
      expect(Number(casos[0].amount)).toBe(21)
      expect(casos[0].expectedState).toEqual({
        existente: { id: r.salida.id, tipo: 'salida', venueId: f.venueA, importe: '20.00', depositoId: deuda.id },
        venueId: f.venueB,
        motivo,
      })
      expect(casos[0].observedState).toMatchObject({
        intentado: { tipo: 'abono', importe: '21.00', venueId: f.venueB, registradoEnIntentoId: null, registradoEnPedidoId: null },
        bancoEmisor: BANCO_DE_AVOQADO,
        fechaOperacion: '2026-12-15',
        clave: s.deposito.clave,
      })
      expect(await casosDe('SPEI_SENTIDO_EN_CONFLICTO', f.venueA)).toEqual([])
      expect(await prisma.depositoRecibido.count({ where: { clave: s.deposito.clave } })).toBe(0)
      expect(await leer(deuda.id)).toMatchObject({ devueltoCents: 2000 })
    })
  })

  it('(Codex C r1 #3, dos conexiones) el abono con la clave K se está registrando y llega la salida con la misma K: la salida espera el candado de la llave y da SALIDA_ES_UN_ABONO; K nunca queda en las dos tablas', async () => {
    const abono = await enDevolucion(2000)
    const s = salida(2000)
    let soltar!: () => void
    const suelta = new Promise<void>(r => (soltar = r))
    const registrando = prisma.$transaction(
      async tx => {
        const a = await registrarAbono(tx, normalizarDeposito(s.deposito), quienA())
        await suelta
        return a
      },
      { timeout: 60_000 },
    )
    await new Promise(r => setTimeout(r, 500))
    const saliendo = registrarSalida(abono.id, f.beto, s)
    await new Promise(r => setTimeout(r, 1500))
    soltar()
    const [a, sal] = await Promise.allSettled([registrando, saliendo])
    expect(a.status).toBe('fulfilled')
    expect(sal).toMatchObject({ status: 'rejected', reason: { code: 'SALIDA_ES_UN_ABONO' } })
    expect(await prisma.salidaBancaria.count({ where: { clave: s.deposito.clave } })).toBe(0)
    expect((await leer(abono.id)).devueltoCents).toBe(0)
  })

  it('(Codex C r2 #2) «Corregir abono» con la clave de una salida ya registrada: 400 ABONO_ES_UNA_SALIDA y el abono no cambia', async () => {
    const deuda = await enDevolucion(2000)
    const s = salida(2000)
    await registrarSalida(deuda.id, f.ana, s)
    const libre = await registrar(2000)
    await expect(
      corregirAbono(libre.id, f.ana, libre.revision, normalizarDeposito(s.deposito), 'El CEP decía otra clave'),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'ABONO_ES_UNA_SALIDA',
      message: 'Esa clave es de una transferencia que salió de Avoqado (una devolución), no de un depósito recibido',
    })
    expect(await leer(libre.id)).toMatchObject({ clave: libre.clave, revision: libre.revision })
    expect(await prisma.depositoRecibido.count({ where: { clave: s.deposito.clave } })).toBe(0)
  })

  it('(Codex C r2 #2, dos conexiones) la salida con la clave K ya está escrita y sin confirmar, y llega «Corregir abono» a K: la corrección espera el candado de la llave y da ABONO_ES_UNA_SALIDA; K nunca queda en las dos tablas', async () => {
    const deuda = await enDevolucion(2000)
    const libre = await registrar(2000)
    const s = salida(2000)
    // Detiene la salida DESPUÉS de escribir su fila: al cerrar el caso de la deuda espera esta fila del caso.
    let soltar!: () => void
    const suelta = new Promise<void>(r => (soltar = r))
    const deteniendo = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT "id" FROM "MoneyAnomaly" WHERE "stripeEventId" = ${`spei-devolucion:${deuda.id}`} FOR UPDATE`
        await suelta
      },
      { timeout: 60_000 },
    )
    await new Promise(r => setTimeout(r, 500))
    const saliendo = registrarSalida(deuda.id, f.beto, s)
    await new Promise(r => setTimeout(r, 1000))
    const corrigiendo = corregirAbono(libre.id, f.ana, libre.revision, normalizarDeposito(s.deposito), 'El CEP decía otra clave')
    await new Promise(r => setTimeout(r, 1500))
    soltar()
    const [, sal, cor] = await Promise.allSettled([deteniendo, saliendo, corrigiendo])
    expect(sal.status).toBe('fulfilled')
    expect(cor).toMatchObject({ status: 'rejected', reason: { code: 'ABONO_ES_UNA_SALIDA' } })
    expect(await prisma.salidaBancaria.count({ where: { clave: s.deposito.clave } })).toBe(1)
    expect(await prisma.depositoRecibido.count({ where: { clave: s.deposito.clave } })).toBe(0)
    expect(await leer(libre.id)).toMatchObject({ clave: libre.clave, revision: libre.revision })
  })

  it('(r13 #3) sin SPEI_BANCO_DE_AVOQADO: tomar la devolución da 503 FALTA_BANCO_DE_AVOQADO sin escribir; una salida que llega sin él se guarda, suma a lo devuelto y abre SPEI_SALIDA_SIN_REVISAR', async () => {
    const abono = await enDevolucion(1500)
    bancoDeAvoqadoConfigurado(undefined)
    await expect(tomarDevolucion(abono.id, f.beto, abono.revision)).rejects.toMatchObject({
      statusCode: 503,
      code: 'FALTA_BANCO_DE_AVOQADO',
    })
    const r = await registrarSalida(abono.id, f.ana, salida(1500))
    expect(r.enRevision).toBe(true)
    expect((await leer(abono.id)).devueltoCents).toBe(1500)
    expect(await casosDe('SPEI_SALIDA_SIN_REVISAR', f.venueA)).toHaveLength(1)
  })

  it('(revisión final, Importante 1) sin SPEI_BANCO_DE_AVOQADO, reservar desde depositos/devolucion SÍ registra el abono (familia A) y da 503 FALTA_BANCO_DE_AVOQADO; nada más se escribe; reintentar da el mismo abono y otra vez 503; a las 24 h abre SPEI_SIN_APLICAR', async () => {
    bancoDeAvoqadoConfigurado(undefined)
    const p = await f.pedido(1500)
    const d = f.spei(1500)
    const devolver = () => devolverDeposito({ deposito: d, venueId: f.venueA, motivo: 'Duplicado', pedidoDeLaDevolucionId: p.id }, f.ana)
    await expect(devolver()).rejects.toMatchObject({ statusCode: 503, code: 'FALTA_BANCO_DE_AVOQADO' })
    const abono = await prisma.depositoRecibido.findFirstOrThrow({ where: { clave: d.clave } })
    expect(abono).toMatchObject({
      destino: 'SIN_APLICAR',
      venueId: f.venueA,
      registradoEnPedidoId: p.id,
      aplicadoCents: 0,
      devolucionTomadaPor: null,
      motivo: null,
    })
    expect(await prisma.depositoRecibido.count({ where: { clave: d.clave } })).toBe(1)
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toHaveLength(0)
    expect(
      (await prisma.activityLog.findMany({ where: { entityId: abono.id }, select: { action: true }, take: 10 })).map(l => l.action),
    ).toEqual(['DEPOSITO_SPEI_REGISTRADO'])

    await expect(devolver()).rejects.toMatchObject({ statusCode: 503, code: 'FALTA_BANCO_DE_AVOQADO' })
    expect(await leer(abono.id)).toMatchObject({ id: abono.id, destino: 'SIN_APLICAR', revision: abono.revision })
    expect(await prisma.depositoRecibido.count({ where: { clave: d.clave } })).toBe(1)

    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.$executeRaw`UPDATE "DepositoRecibido" SET "createdAt" = (now() AT TIME ZONE 'utc') - interval '25 hours' WHERE "id" = ${abono.id}`
    })
    await abrirCasosDeAbonosSinAplicar()
    expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toEqual([
      expect.objectContaining({ stripeEventId: expect.stringContaining(abono.id), resolvedAt: null }),
    ])
  })

  it('(Codex C r7 #2) sin SPEI_BANCO_DE_AVOQADO, «Devolver» desde B un abono ya aplicado a un pedido de A: 409 DEPOSITO_YA_APLICADO con UN caso SPEI_DESTINO_EN_CONFLICTO en A, no el 503; nada más se escribe; reintentar (también sin motivo) no duplica el caso', async () => {
    const p = await f.pedido(1500)
    const d = f.spei(1500)
    const registrado = await prisma.$transaction(tx => registrarAbono(tx, d, quienA()))
    const aplicado = await prisma.$transaction(tx =>
      darDestino(tx, registrado.id, registrado.revision, quienA(), { destino: 'PEDIDO_TERMINAL', terminalOrderId: p.id }),
    )
    bancoDeAvoqadoConfigurado(undefined)
    const devolverDesdeB = (motivo: string) => devolverDeposito({ deposito: d, venueId: f.venueB, motivo }, f.ana)

    await expect(devolverDesdeB('No era para nosotros')).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_YA_APLICADO' })
    const casos = await casosDe('SPEI_DESTINO_EN_CONFLICTO', f.venueA)
    expect(casos).toEqual([
      expect.objectContaining({ stripeEventId: `spei-destino-en-conflicto:${registrado.id}:${f.venueB}`, resolvedAt: null }),
    ])
    expect(await leer(registrado.id)).toMatchObject({
      destino: 'PEDIDO_TERMINAL',
      terminalOrderId: p.id,
      revision: aplicado.revision,
      motivo: null,
      devolucionTomadaPor: null,
    })
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toHaveLength(0)
    expect(await casosDe('SPEI_DEVOLUCION', f.venueB)).toHaveLength(0)

    await expect(devolverDesdeB('  ')).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_YA_APLICADO' })
    expect(await casosDe('SPEI_DESTINO_EN_CONFLICTO', f.venueA)).toHaveLength(1)
    expect(await leer(registrado.id)).toMatchObject({ destino: 'PEDIDO_TERMINAL', revision: aplicado.revision })
  })

  it('(Codex C r7 #2, regresión) con la cuenta configurada, una devolución sin motivo de un abono libre sigue dando 400 MOTIVO_REQUERIDO y el abono queda SIN_APLICAR', async () => {
    const d = f.spei(1700)
    await expect(devolverDeposito({ deposito: d, venueId: f.venueA, motivo: '  ' }, f.ana)).rejects.toMatchObject({
      statusCode: 400,
      code: 'MOTIVO_REQUERIDO',
    })
    const abono = await prisma.depositoRecibido.findFirst({ where: { clave: d.clave } })
    expect(abono === null || abono.destino === 'SIN_APLICAR').toBe(true)
    expect(await casosDe('SPEI_DEVOLUCION', f.venueA)).toHaveLength(0)
  })

  it('(dos conexiones, r11 #4 y r12) dos SUPERADMIN tocan «Devolver» a la vez: uno lo toma y el otro ve «La está devolviendo <persona>»; los dos registran a la vez una salida por lo pendiente: la primera lo cubre, la segunda abre SPEI_SALIDA_DE_MAS con tomadaPor, y ninguna se pierde', async () => {
    const d = f.spei(4400)
    const abono = await prisma.$transaction(tx => registrarAbono(tx, d, quienA()))
    // Reservado sin toma: una devolución que nadie ha tomado (la toma se suelta en la base sólo para esta preparación).
    const reservado = await prisma.$transaction(tx =>
      darDestino(tx, abono.id, abono.revision, quienA(), { destino: 'DEVOLUCION', motivo: 'No era' }),
    )
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.depositoRecibido.update({ where: { id: reservado.id }, data: { devolucionTomadaPor: null, devolucionTomadaEn: null } })
    })
    const r = await Promise.allSettled([
      tomarDevolucion(abono.id, f.ana, reservado.revision),
      tomarDevolucion(abono.id, f.beto, reservado.revision),
    ])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    const quienLaTomo = r[0].status === 'fulfilled' ? 'Ana' : 'Beto'
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
      code: 'DEVOLUCION_TOMADA',
      message: `La está devolviendo ${quienLaTomo} Súper`,
    })

    const s = await Promise.all([registrarSalida(abono.id, f.ana, salida(4400)), registrarSalida(abono.id, f.beto, salida(4400))])
    expect(s.map(x => x.deMasCents).sort((a, b) => a - b)).toEqual([0, 4400])
    // A quien no la tomó se le dice quién la está devolviendo; su salida igual se guarda.
    expect(s.map(x => x.tomadaPor).filter(Boolean)).toEqual([`La está devolviendo ${quienLaTomo} Súper`])
    expect(await prisma.salidaBancaria.count({ where: { depositoId: abono.id } })).toBe(2)
    expect((await leer(abono.id)).devueltoCents).toBe(4400)
  })

  it('(r11 #4) una salida para un abono sin pendiente se guarda en un SPEI_SALIDA_DE_MAS; repetirla da yaEstaba; su clave ya no cierra otra deuda; el cierre genérico sí lo cierra', async () => {
    const abono = await enDevolucion(1000)
    await registrarSalida(abono.id, f.ana, salida(1000))
    const s = salida(700)
    const deMas = await registrarSalida(abono.id, f.ana, s)
    expect(deMas).toMatchObject({ deMasCents: 700, yaEstaba: false })
    expect((await registrarSalida(abono.id, f.ana, s)).yaEstaba).toBe(true)
    const otro = await enDevolucion(700)
    await expect(registrarSalida(otro.id, f.ana, s)).rejects.toMatchObject({ code: 'SALIDA_YA_USADA' })
    const [caso] = await casosDe('SPEI_SALIDA_DE_MAS', f.venueA)
    await expect(
      closeMoneyCase({ id: caso.id, tipo: 'EXPLICADO', texto: 'La dueña la regresó', montoVisto: '7.00', staffId: f.ana }),
    ).resolves.toMatchObject({
      id: caso.id,
    })
  })
})

describe('sin estreno (r10 #3)', () => {
  it('registrar, devolver y corregir dan REGISTRO_SIN_ESTRENO sin escribir', async () => {
    const libre = await registrar(1200)
    await estreno(false)
    const d = f.spei(1300)
    await expect(registrar(1300, { clave: d.clave })).rejects.toMatchObject({
      code: 'REGISTRO_SIN_ESTRENO',
      message: 'Esto se abre al publicar la primera oferta v2',
    })
    await expect(devolverDeposito({ deposito: d, venueId: f.venueA, motivo: 'Duplicado' }, f.ana)).rejects.toMatchObject({
      code: 'REGISTRO_SIN_ESTRENO',
    })
    await expect(
      corregirAbono(libre.id, f.ana, libre.revision, f.spei(1250, { clave: libre.clave }), 'Otro importe'),
    ).rejects.toMatchObject({
      code: 'REGISTRO_SIN_ESTRENO',
    })
    expect(await prisma.depositoRecibido.count({ where: { clave: d.clave } })).toBe(0)
    expect(await leer(libre.id)).toMatchObject({ montoCents: 1200, revision: 1 })
  })
})
