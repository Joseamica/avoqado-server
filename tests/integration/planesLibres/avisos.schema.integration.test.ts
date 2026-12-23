// Planes libres D1: lo que la base le pone a los correos del plan (AvisoDelPlan) y al conteo de toques a funciones cerradas
// (ToqueDeFuncionCerrada): la llave que impide repetir un aviso, los CHECK de tipo, estado e intentos y la FK al negocio.
// Los INSERT directos son para ver el CHECK sin pasar por ningún servicio.
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'

const stamp = `${Date.now()}${process.pid}`
const venues: string[] = []
const orgs: string[] = []
let n = 0

async function negocio() {
  const id = `neg-av${stamp}-${++n}`
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  orgs.push(org.id)
  venues.push(venue.id)
  return venue.id
}

const dia = (iso: string) => new Date(`${iso}T00:00:00.000Z`)

const aviso = (venueId: string, tipo: string, paraFecha: Date) => prisma.avisoDelPlan.create({ data: { venueId, tipo, paraFecha } })

/** Un INSERT directo de un aviso (para probar los CHECK). */
function avisoCrudo(venueId: string, campos: Record<string, unknown> = {}) {
  const fila: Record<string, unknown> = { id: cuid(), venueId, tipo: 'VENCE_7D', paraFecha: dia('2027-01-04'), ...campos }
  const columnas = Object.keys(fila).map(c => `"${c}"`)
  const valores = Object.keys(fila).map((_, i) => `$${i + 1}`)
  return prisma.$executeRawUnsafe(
    `INSERT INTO "AvisoDelPlan" (${columnas.join(', ')}) VALUES (${valores.join(', ')})`,
    ...Object.values(fila),
  )
}

afterAll(async () => {
  if (venues.length) {
    await prisma.avisoDelPlan.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.toqueDeFuncionCerrada.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  }
  if (orgs.length) await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.$disconnect()
})

describe('AvisoDelPlan y ToqueDeFuncionCerrada (D1)', () => {
  it('(integración) el mismo aviso para la misma fecha choca; otra fecha, otro tipo u otro negocio, no', async () => {
    const a = await negocio()
    const b = await negocio()
    await aviso(a, 'VENCE_7D', dia('2027-01-04'))
    await expect(aviso(a, 'VENCE_7D', dia('2027-01-04'))).rejects.toMatchObject({ code: 'P2002' })
    await expect(aviso(a, 'VENCE_7D', dia('2027-02-04'))).resolves.toMatchObject({ estado: 'PENDIENTE', intentos: 0, enviadoEn: null })
    await expect(aviso(a, 'VENCE_1D', dia('2027-01-04'))).resolves.toMatchObject({ tipo: 'VENCE_1D' })
    await expect(aviso(b, 'VENCE_7D', dia('2027-01-04'))).resolves.toMatchObject({ venueId: b })
  })

  it('(integración) la base rechaza un tipo, un estado o unos intentos fuera de lo permitido', async () => {
    const venueId = await negocio()
    await expect(avisoCrudo(venueId, { tipo: 'VENCE_MANANA' })).rejects.toThrow(/AvisoDelPlan_tipo_check/)
    await expect(avisoCrudo(venueId, { estado: 'MANDADO' })).rejects.toThrow(/AvisoDelPlan_estado_check/)
    await expect(avisoCrudo(venueId, { intentos: -1 })).rejects.toThrow(/AvisoDelPlan_intentos_check/)
    // Los siete tipos y los cuatro estados de la lista sí entran (cada tipo cabe en la misma fecha: la llave incluye el tipo).
    const tipos = ['VENCE_7D', 'VENCE_1D', 'VENCE_HOY', 'PASO_A_GRATIS', 'GRATIS_7D', 'COBRO_FALLIDO', 'IMPORTE_CAMBIO']
    const estados = ['PENDIENTE', 'ENVIADO', 'FALLIDO', 'DESCARTADO']
    for (const [i, tipo] of tipos.entries()) await avisoCrudo(venueId, { tipo, estado: estados[i % estados.length], intentos: i })
    const filas = await prisma.avisoDelPlan.findMany({ where: { venueId } })
    expect(filas).toHaveLength(tipos.length)
    expect(new Set(filas.map(f => f.estado))).toEqual(new Set(estados))
  })

  it('(integración) un toque a una función cerrada se guarda con o sin quien lo hizo, y sólo de un negocio que existe', async () => {
    const venueId = await negocio()
    const sinAutor = await prisma.toqueDeFuncionCerrada.create({ data: { venueId, featureCode: 'RESERVATIONS' } })
    const conAutor = await prisma.toqueDeFuncionCerrada.create({ data: { venueId, featureCode: 'RESERVATIONS', staffId: cuid() } })
    expect(sinAutor.staffId).toBeNull()
    expect(conAutor.staffId).not.toBeNull()
    expect(await prisma.toqueDeFuncionCerrada.count({ where: { venueId } })).toBe(2)
    await expect(prisma.toqueDeFuncionCerrada.create({ data: { venueId: cuid(), featureCode: 'RESERVATIONS' } })).rejects.toMatchObject({
      code: 'P2003',
    })
  })
})
