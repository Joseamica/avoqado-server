/**
 * Planes libres C2: el detector de abonos SPEI sin destino de más de 24 h, contra Postgres de verdad. Abre UN `SPEI_SIN_APLICAR` por
 * abono (llave única), los que ya tienen caso salen antes del tope y, contra `darDestino`, nunca deja abierto el caso de un abono con
 * destino (`FOR UPDATE SKIP LOCKED`).
 *
 * Run with:
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'moneyCases/abonosSinAplicar' --runInBand --ci
 */
import prisma from '@/utils/prismaClient'
import { ABONOS_POR_CORRIDA, abrirCasosDeAbonosSinAplicar } from '@/services/moneyCases/abonosSinAplicar'
import { darDestino } from '@/services/depositos/depositos.service'
import {
  BANCO_DE_AVOQADO,
  bancoDeAvoqadoConfigurado,
  casosDe,
  crearFixtureDeDepositos,
  estreno,
  habiaEstreno,
  type FixtureDeDepositos,
} from '../depositos/depositos.fixture'

jest.setTimeout(120_000)

const HORA = 3_600_000
let f: FixtureDeDepositos
let estrenoAntes = false
beforeAll(async () => {
  estrenoAntes = await habiaEstreno()
  f = await crearFixtureDeDepositos('DET')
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

/** Abonos SIN_APLICAR registrados hace `horas` (en orden: el primero es el más viejo). */
async function abonosDeHace(horas: number, cuantos = 1) {
  const ahora = Date.now()
  const datos = Array.from({ length: cuantos }, (_, i) => {
    const d = f.spei(1000 + i)
    return {
      bancoEmisor: d.bancoEmisor,
      fechaOperacion: d.fechaOperacion,
      clave: d.clave,
      montoCents: d.montoCents,
      venueId: f.venueA,
      registradoPorId: f.ana,
      createdAt: new Date(ahora - horas * HORA - (cuantos - i) * 1000),
    }
  })
  await prisma.depositoRecibido.createMany({ data: datos })
  return prisma.depositoRecibido.findMany({
    where: { clave: { in: datos.map(d => d.clave) } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: cuantos,
  })
}
const abiertosDe = (depositoId: string) =>
  prisma.moneyAnomaly.count({ where: { category: 'SPEI_SIN_APLICAR', stripeEventId: `spei-sin-aplicar:${depositoId}`, resolvedAt: null } })

it('(detector) un abono SIN_APLICAR de más de 24 h abre un solo SPEI_SIN_APLICAR aunque el detector corra dos veces; uno de 23 h no; al recibir destino, su caso se cierra por el sistema', async () => {
  const [viejo] = await abonosDeHace(25)
  const [nuevo] = await abonosDeHace(23)
  await abrirCasosDeAbonosSinAplicar()
  await abrirCasosDeAbonosSinAplicar()
  expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toEqual([
    expect.objectContaining({ stripeEventId: `spei-sin-aplicar:${viejo.id}`, resolvedAt: null }),
  ])
  expect((await casosDe('SPEI_SIN_APLICAR', f.venueA))[0].amount?.toFixed(2)).toBe('10.00')
  expect(await abiertosDe(nuevo.id)).toBe(0)

  const pedido = await f.pedido(viejo.montoCents)
  await prisma.$transaction(tx =>
    darDestino(
      tx,
      viejo.id,
      viejo.revision,
      { venueId: f.venueA, staffId: f.ana },
      { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id },
    ),
  )
  expect(await casosDe('SPEI_SIN_APLICAR', f.venueA)).toEqual([
    expect.objectContaining({ resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO', resolution: 'Recibió destino: PEDIDO_TERMINAL' }),
  ])
  // Ya con destino, el detector no lo vuelve a abrir.
  await abrirCasosDeAbonosSinAplicar()
  expect(await abiertosDe(viejo.id)).toBe(0)
})

it('(detector, dos conexiones) el detector contra darDestino: nunca queda abierto el caso de un abono con destino', async () => {
  for (let i = 0; i < 6; i++) {
    const [abono] = await abonosDeHace(30)
    const pedido = await f.pedido(abono.montoCents)
    await Promise.all([
      abrirCasosDeAbonosSinAplicar(),
      prisma.$transaction(tx =>
        darDestino(
          tx,
          abono.id,
          abono.revision,
          { venueId: f.venueA, staffId: f.ana },
          { destino: 'PEDIDO_TERMINAL', terminalOrderId: pedido.id },
        ),
      ),
    ])
    expect(await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: abono.id } })).toMatchObject({ destino: 'PEDIDO_TERMINAL' })
    expect(await abiertosDe(abono.id)).toBe(0)
  }
})

it('(detector, r10 #2) 201 abonos sin aplicar de más de 24 h, los primeros 200 ya con caso: la siguiente pasada abre el 201', async () => {
  const abonos = await abonosDeHace(48, ABONOS_POR_CORRIDA + 1)
  await prisma.moneyAnomaly.createMany({
    data: abonos.slice(0, ABONOS_POR_CORRIDA).map(a => ({
      category: 'SPEI_SIN_APLICAR',
      stripeEventId: `spei-sin-aplicar:${a.id}`,
      venueId: f.venueA,
      amount: '1.00',
      expectedState: {},
      observedState: {},
    })),
  })
  await abrirCasosDeAbonosSinAplicar()
  const ultimo = abonos[ABONOS_POR_CORRIDA]
  expect(await abiertosDe(ultimo.id)).toBe(1)
  expect(await prisma.moneyAnomaly.count({ where: { category: 'SPEI_SIN_APLICAR', venueId: f.venueA } })).toBe(ABONOS_POR_CORRIDA + 1)
})
