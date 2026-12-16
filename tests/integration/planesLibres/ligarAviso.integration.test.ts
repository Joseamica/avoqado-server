/**
 * Planes libres C5: ligar un aviso sin instrucción contra Postgres. Lo que la prueba unit no puede ver: el trigger de los depósitos
 * (`deposito_recibido_inmutable`) deja que un abono SIN_APLICAR pase del aviso al intento al que quedó LIGADO (migración
 * 20261216140000) y a ningún otro, y el CAS de las revisiones con dos conexiones de verdad.
 */
jest.mock('@/services/privateStorage.service', () => ({
  PRIVATE_PREFIX: 'private',
  signPrivateFileUrl: jest.fn(),
  buildPrivateFilePath: (scope: string, name: string) => `private/test/${scope}/${name}`,
  savePrivateFileAtPath: jest.fn(),
}))
jest.mock('@/services/planesLibres/sinPlanQueStripeCobre', () => ({ stripeCobraUnPlan: jest.fn().mockResolvedValue(false) }))

import prisma from '@/utils/prismaClient'
import { registrarAbono } from '@/services/depositos/depositos.service'
import { ligarAviso } from '@/services/planesLibres/pagoManual/avisosDePago.service'
import { crearFixtureDeDepositos, estreno, habiaEstreno, type FixtureDeDepositos } from '../depositos/depositos.fixture'

jest.setTimeout(120_000)

let f: FixtureDeDepositos
let estrenoAntes = false
let folios = 0

beforeAll(async () => {
  estrenoAntes = await habiaEstreno()
  f = await crearFixtureDeDepositos('LIG')
  await estreno(true)
})
afterEach(async () => {
  await f.limpiar()
  await prisma.intentoDePago.deleteMany({ where: { venueId: { in: [f.venueA, f.venueB] } } })
})
afterAll(async () => {
  await f.destruir()
  await estreno(estrenoAntes)
  await prisma.$disconnect()
})

const folio = () => `AVQ-${f.sufijo.slice(-4)}${String(++folios).padStart(2, '0')}`.slice(0, 20)
const conInstruccion = () =>
  prisma.intentoDePago.create({
    data: {
      venueId: f.venueA,
      folio: folio(),
      motivo: 'NUEVO',
      estado: 'INSTRUIDO',
      cotizacion: { motivo: 'NUEVO', planId: 'PRO', opcion: 'MES', importeCents: 49900 },
      importeCents: 49900,
    },
  })
const sinInstruccion = () =>
  prisma.intentoDePago.create({ data: { venueId: f.venueA, folio: folio(), motivo: 'SIN_INSTRUCCION', estado: 'AVISADO' } })
const abonoEn = (intentoId: string) =>
  prisma.$transaction(tx => registrarAbono(tx, f.spei(49900), { venueId: f.venueA, staffId: f.ana, registradoEnIntentoId: intentoId }))

describe('ligar un aviso contra la base', () => {
  it('el abono sin aplicar pasa al destino al ligar A→B y otra vez al ligar B→C (un solo nivel), con su bitácora', async () => {
    const c = await conInstruccion()
    const b = await sinInstruccion()
    const a = await sinInstruccion()
    const abono = await abonoEn(a.id)

    await ligarAviso(a.id, b.id, f.ana, { aviso: 1, intento: 1 })
    expect(await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: abono.id } })).toMatchObject({
      registradoEnIntentoId: b.id,
      revision: abono.revision + 1,
      destino: 'SIN_APLICAR',
    })

    await ligarAviso(b.id, c.id, f.ana, { aviso: 2, intento: 1 })
    expect((await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: abono.id } })).registradoEnIntentoId).toBe(c.id)
    expect(await prisma.intentoDePago.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ estado: 'LIGADO', ligadoAId: c.id })
    expect(await prisma.intentoDePago.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({ estado: 'LIGADO', ligadoAId: c.id })
    expect(await prisma.intentoDePago.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ estado: 'AVISADO', revision: 2 })
    expect(
      await prisma.activityLog.count({ where: { action: 'PLAN_AVISO_LIGADO', venueId: f.venueA, entityId: { in: [a.id, b.id] } } }),
    ).toBe(2)
  })

  it('la base sigue sin dejar que un abono cambie de aviso, salvo hacia el intento al que ese aviso quedó LIGADO', async () => {
    const destino = await conInstruccion()
    const otro = await conInstruccion()
    const aviso = await sinInstruccion()
    const abono = await abonoEn(aviso.id)
    const mover = (a: string) =>
      prisma.depositoRecibido.update({ where: { id: abono.id }, data: { registradoEnIntentoId: a, revision: { increment: 1 } } })

    // Sin ligar, a ninguno.
    await expect(mover(destino.id)).rejects.toThrow(/DEPOSITO_INMUTABLE: el aviso donde se registró no se reemplaza/)
    await ligarAviso(aviso.id, destino.id, f.ana, { aviso: 1, intento: 1 })
    // Ya en el destino: a otro intento tampoco (el destino no está LIGADO a él).
    await expect(mover(otro.id)).rejects.toThrow(/DEPOSITO_INMUTABLE: el aviso donde se registró no se reemplaza/)
    expect((await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: abono.id } })).registradoEnIntentoId).toBe(destino.id)
  })

  it('(dos conexiones) A→B y B→C a la vez: chocan en la revisión de B, una da 409 y nadie queda ligado a un LIGADO', async () => {
    const c = await conInstruccion()
    const b = await sinInstruccion()
    const a = await sinInstruccion()

    const r = await Promise.allSettled([
      ligarAviso(a.id, b.id, f.ana, { aviso: 1, intento: 1 }),
      ligarAviso(b.id, c.id, f.beto, { aviso: 1, intento: 1 }),
    ])

    expect(r.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409 })
    const ligados = await prisma.intentoDePago.findMany({
      where: { venueId: f.venueA, estado: 'LIGADO' },
      select: { ligadoAId: true },
      take: 10,
    })
    const destinos = await prisma.intentoDePago.findMany({
      where: { id: { in: ligados.map(l => l.ligadoAId!) } },
      select: { estado: true },
      take: 10,
    })
    expect(destinos.every(d => d.estado !== 'LIGADO')).toBe(true)
  })
})
