/**
 * Planes libres C3: lo que la BASE protege del pago de un plan por SPEI, con INSERT directos (sin pasar por los servicios). Un aviso
 * con instrucción nace con su cotización, LIGADO dice a qué intento, un abono PLAN apunta a un intento que existe (Fallo #1: la única
 * FK nueva), y las llaves de reenvío (el PREPAGO de un intento y el comprobante de «Ya te pagué») no se repiten.
 * Los depósitos no se borran (trigger): la limpieza es la del fixture de C2, con `session_replication_role = replica`.
 */
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { crearFixtureDeDepositos, type FixtureDeDepositos } from '../depositos/depositos.fixture'

let f: FixtureDeDepositos
let folios = 0

beforeAll(async () => {
  f = await crearFixtureDeDepositos('PM')
})

afterAll(async () => {
  await f.limpiar()
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: [f.venueA, f.venueB] } } })
  await prisma.comprobanteDePago.deleteMany({ where: { venueId: { in: [f.venueA, f.venueB] } } })
  await prisma.intentoDePago.deleteMany({ where: { venueId: { in: [f.venueA, f.venueB] } } })
  await f.destruir()
  await prisma.$disconnect()
})

const folio = () => `AVQ-${f.sufijo.slice(-4)}${String(++folios).padStart(2, '0')}`.slice(0, 20)
const cotizacion = { motivo: 'NUEVO', planId: 'PRO', opcion: 'MES', importeCents: 115884 }

/** Un INSERT directo de un intento (para probar los CHECK). */
function intento(campos: Record<string, unknown> = {}) {
  const fila: Record<string, unknown> = {
    id: cuid(),
    venueId: f.venueA,
    folio: folio(),
    motivo: 'NUEVO',
    cotizacion: JSON.stringify(cotizacion),
    importeCents: 115884,
    updatedAt: new Date(),
    ...campos,
  }
  const columnas = Object.keys(fila).map(c => `"${c}"`)
  const valores = Object.keys(fila).map((c, i) => (c === 'cotizacion' ? `$${i + 1}::jsonb` : `$${i + 1}`))
  return prisma
    .$executeRawUnsafe(`INSERT INTO "IntentoDePago" (${columnas.join(', ')}) VALUES (${valores.join(', ')})`, ...Object.values(fila))
    .then(() => fila.id as string)
}

/** Un INSERT directo de un abono aplicado a un plan. */
function abonoPlan(campos: Record<string, unknown>) {
  const fila: Record<string, unknown> = {
    id: cuid(),
    bancoEmisor: '40012',
    fechaOperacion: '2026-12-14',
    clave: f.clave(),
    montoCents: 115884,
    aplicadoCents: 115884,
    destino: 'PLAN',
    aplicadoEn: new Date(),
    venueId: f.venueA,
    registradoPorId: f.ana,
    updatedAt: new Date(),
    ...campos,
  }
  const columnas = Object.keys(fila).map(c => `"${c}"`)
  const valores = Object.keys(fila).map((c, i) => (c === 'fechaOperacion' ? `$${i + 1}::date` : `$${i + 1}`))
  return prisma.$executeRawUnsafe(
    `INSERT INTO "DepositoRecibido" (${columnas.join(', ')}) VALUES (${valores.join(', ')})`,
    ...Object.values(fila),
  )
}

describe('la base del pago manual', () => {
  it('(integración) la base rechaza un NUEVO sin cotización, un LIGADO sin ligadoAId y un depósito PLAN de un intento que no existe', async () => {
    // Un NUEVO, RENOVAR o CAMBIO sin cotización o sin importe que cobrar.
    await expect(intento({ cotizacion: null })).rejects.toThrow(/IntentoDePago_cotizacion_check/)
    await expect(
      intento({ motivo: 'CAMBIO', importeCents: 0, cotizacion: JSON.stringify({ ...cotizacion, importeCents: 0 }) }),
    ).rejects.toThrow(/IntentoDePago_cotizacion_check/)
    await expect(intento({ motivo: 'RENOVAR', importeCents: null })).rejects.toThrow(/IntentoDePago_cotizacion_check/)
    // Un SIN_INSTRUCCION sí nace sin ella (la recibe con «Elegir qué aplicar», C5).
    const sinInstruccion = await intento({ motivo: 'SIN_INSTRUCCION', cotizacion: null, importeCents: null })
    // Motivo y estado fuera de la lista.
    await expect(intento({ motivo: 'REGALO' })).rejects.toThrow(/IntentoDePago_motivo_check/)
    await expect(intento({ estado: 'PAGADO' })).rejects.toThrow(/IntentoDePago_estado_check/)
    // LIGADO dice a qué intento, y sólo LIGADO lo dice.
    await expect(intento({ estado: 'LIGADO' })).rejects.toThrow(/IntentoDePago_ligado_check/)
    await expect(intento({ ligadoAId: sinInstruccion })).rejects.toThrow(/IntentoDePago_ligado_check/)
    const ligado = await intento({ estado: 'LIGADO', ligadoAId: sinInstruccion })
    expect(await prisma.intentoDePago.findUniqueOrThrow({ where: { id: ligado } })).toMatchObject({
      estado: 'LIGADO',
      keepStaffVenueIds: [],
      revision: 1,
    })
    // El folio no se repite.
    const { folio: usado } = await prisma.intentoDePago.findUniqueOrThrow({ where: { id: ligado }, select: { folio: true } })
    await expect(intento({ folio: usado })).rejects.toThrow(/Key \(folio\)=.* already exists/)

    // Un abono PLAN sin intento (C2) o de un intento que no existe (C3, la FK).
    await expect(abonoPlan({})).rejects.toThrow(/DepositoRecibido_forma_check/)
    await expect(abonoPlan({ intentoId: cuid() })).rejects.toThrow(/DepositoRecibido_intentoId_fkey/)
    // Con un intento que existe, entra; y el intento ya no se puede borrar.
    const conAbono = await intento()
    await abonoPlan({ intentoId: conAbono })
    await expect(prisma.intentoDePago.delete({ where: { id: conAbono } })).rejects.toThrow(/DepositoRecibido_intentoId_fkey|Foreign key/)
    expect(await prisma.intentoDePago.findUniqueOrThrow({ where: { id: conAbono }, include: { deposito: true } })).toMatchObject({
      deposito: { destino: 'PLAN', aplicadoCents: 115884 },
    })
  })

  it('(revisión de C3) la cotización es un objeto JSON y su importeCents es el de la columna', async () => {
    // Un arreglo, un texto o un número no son una cotización.
    for (const otra of ['[]', '"115884"', '115884'])
      await expect(intento({ cotizacion: otra })).rejects.toThrow(/IntentoDePago_cotizacion_objeto_check/)
    // El importe de la cotización y el de la columna no pueden decir cosas distintas, ni faltar en la cotización.
    await expect(intento({ cotizacion: JSON.stringify({ ...cotizacion, importeCents: 115883 }) })).rejects.toThrow(
      /IntentoDePago_importe_check/,
    )
    await expect(intento({ cotizacion: JSON.stringify({ motivo: 'NUEVO', planId: 'PRO' }) })).rejects.toThrow(/IntentoDePago_importe_check/)
    await expect(intento({ cotizacion: JSON.stringify({ ...cotizacion, importeCents: '115884' }) })).rejects.toThrow(
      /IntentoDePago_importe_check/,
    )
    // Iguales, entra; y un SIN_INSTRUCCION que ya recibió su cotización (C5) también debe cuadrar.
    await intento()
    await intento({ motivo: 'SIN_INSTRUCCION' })
    await expect(intento({ motivo: 'SIN_INSTRUCCION', importeCents: 1 })).rejects.toThrow(/IntentoDePago_importe_check/)
  })

  it('(integración) dos PREPAGO con el mismo clientKey de intento chocan; dos comprobantes con la misma clientKey en el negocio chocan', async () => {
    const id = await intento()
    const prepago = (startsAt: string, endsAt: string, venueId = f.venueA) =>
      prisma.contratoLocal.create({
        data: {
          venueId,
          tipo: 'PREPAGO',
          planId: 'PRO',
          ofertaNumero: 1,
          featureCodes: [],
          startsAt: new Date(startsAt),
          endsAt: new Date(endsAt),
          clientKey: `transferencia:${id}`,
        },
      })
    await prepago('2027-01-01T06:00:00.000Z', '2027-02-01T06:00:00.000Z')
    await expect(prepago('2027-03-01T06:00:00.000Z', '2027-04-01T06:00:00.000Z')).rejects.toMatchObject({ code: 'P2002' })

    const comprobante = (clientKey: string, venueId = f.venueA, intentoId = id) =>
      prisma.comprobanteDePago.create({
        data: {
          venueId,
          intentoId,
          clientKey,
          archivoPath: `private/planes-libres/${venueId}/${clientKey}.pdf`,
          mimeType: 'application/pdf',
          montoCents: 115884,
          banco: 'BBVA',
          cuentaOrigen: '1234',
          fechaOperacion: new Date('2026-12-14T00:00:00.000Z'),
        },
      })
    const clave = `cmp-${f.sufijo.toLowerCase()}`
    await comprobante(clave)
    await expect(comprobante(clave)).rejects.toMatchObject({ code: 'P2002' })
    // Otro negocio puede usar la misma llave (la llave es por negocio).
    await comprobante(clave, f.venueB, await intento({ venueId: f.venueB }))
    expect(await prisma.comprobanteDePago.count({ where: { clientKey: clave } })).toBe(2)
    // El comprobante cuelga de un intento que existe.
    await expect(
      prisma.comprobanteDePago.create({
        data: {
          venueId: f.venueA,
          intentoId: cuid(),
          clientKey: `${clave}-2`,
          archivoPath: 'x',
          mimeType: 'image/png',
          montoCents: 1,
          banco: 'x',
          cuentaOrigen: 'x',
          fechaOperacion: new Date('2026-12-14T00:00:00.000Z'),
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' })
  })
})
