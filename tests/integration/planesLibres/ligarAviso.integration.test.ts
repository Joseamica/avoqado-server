/**
 * Planes libres C5: ligar un aviso sin instrucción contra Postgres. Lo que la prueba unit no puede ver: al ligar no se mueve ningún
 * abono (el trigger de C2, `deposito_recibido_inmutable`, sigue prohibiendo cambiarlo de aviso) y el destino los lee por su conjunto
 * (`intentosDelAviso`); y el CAS de las revisiones con dos conexiones de verdad.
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
import { detalleDelAviso, intentosDelAviso, ligarAviso } from '@/services/planesLibres/pagoManual/avisosDePago.service'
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
  it('A→B y luego B→C: ningún abono se mueve, y el detalle de C enseña los registrados en A y en B, con su bitácora', async () => {
    const c = await sinInstruccion()
    const b = await sinInstruccion()
    const a = await sinInstruccion()
    const [abonoA, abonoB] = [await abonoEn(a.id), await abonoEn(b.id)]

    await ligarAviso(a.id, b.id, f.ana, { aviso: 1, intento: 1 })
    await ligarAviso(b.id, c.id, f.ana, { aviso: 2, intento: 1 })

    for (const abono of [abonoA, abonoB])
      expect(await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: abono.id } })).toMatchObject({
        registradoEnIntentoId: abono.registradoEnIntentoId,
        revision: abono.revision,
        destino: 'SIN_APLICAR',
      })
    expect(await prisma.intentoDePago.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ estado: 'LIGADO', ligadoAId: c.id })
    expect(await prisma.intentoDePago.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({ estado: 'LIGADO', ligadoAId: c.id })
    expect((await intentosDelAviso(prisma, c.id)).sort()).toEqual([a.id, b.id, c.id].sort())
    expect((await detalleDelAviso(c.id)).abonos.map(x => [x.id, x.registradoEnIntentoId]).sort()).toEqual(
      [
        [abonoA.id, a.id],
        [abonoB.id, b.id],
      ].sort(),
    )
    const bitacora = await prisma.activityLog.findMany({
      where: { action: 'PLAN_AVISO_LIGADO', venueId: f.venueA, entityId: { in: [a.id, b.id] } },
      select: { data: true },
      take: 10,
    })
    expect(bitacora).toHaveLength(2)
    for (const { data } of bitacora) expect(data).not.toHaveProperty('abonosMovidos')
  })

  it('después de ligar, la base sigue sin dejar que un abono cambie de aviso, ni hacia el destino (C2 es su único escritor)', async () => {
    const destino = await conInstruccion()
    const aviso = await sinInstruccion()
    const abono = await abonoEn(aviso.id)
    await ligarAviso(aviso.id, destino.id, f.ana, { aviso: 1, intento: 1 })

    await expect(
      prisma.depositoRecibido.update({
        where: { id: abono.id },
        data: { registradoEnIntentoId: destino.id, revision: { increment: 1 } },
      }),
    ).rejects.toThrow(/DEPOSITO_INMUTABLE: el aviso donde se registró no se reemplaza/)
    expect((await prisma.depositoRecibido.findUniqueOrThrow({ where: { id: abono.id } })).registradoEnIntentoId).toBe(aviso.id)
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
