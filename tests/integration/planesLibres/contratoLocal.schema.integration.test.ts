// Planes libres, B1: las reglas que la base le pone a un contrato local y a sus concesiones (CHECKs, índice parcial y el
// trigger hybrid_grant_origin_guard), en una base de verdad. Cada caso usa su propio negocio; al final se borra todo.
import prisma from '@/utils/prismaClient'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
let n = 0
const unico = (prefijo: string) => `${prefijo}-cl${stamp}-${++n}`
const venues: string[] = []
const orgs: string[] = []

async function negocio() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  orgs.push(org.id)
  venues.push(venue.id)
  return venue.id
}

const contrato = (venueId: string, tipo: string, extra: { prorrogaDe?: string } = {}) =>
  prisma.contratoLocal.create({
    data: {
      venueId,
      tipo,
      planId: 'PLAN_PRUEBA',
      ofertaNumero: 1,
      featureCodes: ['RESERVATIONS'],
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 30 * DIA),
      ...extra,
    },
  })

const concesion = (venueId: string, data: { localContractId?: string; contractId?: string; paymentPeriodId?: string }) =>
  prisma.capabilityGrant.create({
    data: {
      venueId,
      featureCode: 'RESERVATIONS',
      sourceId: unico('src'),
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 33 * DIA),
      ...data,
    },
  })

afterAll(async () => {
  await prisma.capabilityGrant.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
})

describe('ContratoLocal y el origen local de las concesiones (B1)', () => {
  it('una sola PRUEBA por negocio (R2); otro tipo sí convive con ella', async () => {
    const venueId = await negocio()
    await contrato(venueId, 'PRUEBA')
    await expect(contrato(venueId, 'PRUEBA')).rejects.toThrow()
    await expect(contrato(venueId, 'CORTESIA')).resolves.toMatchObject({ tipo: 'CORTESIA' })
  })

  it('el tipo sólo puede ser PRUEBA, PREPAGO, CORTESIA o PRORROGA', async () => {
    const venueId = await negocio()
    await expect(contrato(venueId, 'PAGADO')).rejects.toThrow(/ContratoLocal_tipo_check/)
  })

  it('PRORROGA ⇔ prorrogaDe: sin él falla, y otro tipo con él también', async () => {
    const venueId = await negocio()
    await expect(contrato(venueId, 'PRORROGA')).rejects.toThrow(/ContratoLocal_prorroga_check/)
    await expect(contrato(venueId, 'PREPAGO', { prorrogaDe: 'otro' })).rejects.toThrow(/ContratoLocal_prorroga_check/)
    await expect(contrato(venueId, 'PRORROGA', { prorrogaDe: 'otro' })).resolves.toMatchObject({ tipo: 'PRORROGA' })
  })

  it('endsAt debe ir después de startsAt', async () => {
    const venueId = await negocio()
    const ahora = new Date()
    await expect(
      prisma.contratoLocal.create({
        data: { venueId, tipo: 'CORTESIA', planId: 'PLAN_PRUEBA', ofertaNumero: 1, featureCodes: [], startsAt: ahora, endsAt: ahora },
      }),
    ).rejects.toThrow(/ContratoLocal_window_check/)
  })

  it('una concesión local sin periodo pagado pasa (el par contractId/paymentPeriodId queda nulo)', async () => {
    const venueId = await negocio()
    const local = await contrato(venueId, 'PREPAGO')
    await expect(concesion(venueId, { localContractId: local.id })).resolves.toMatchObject({
      localContractId: local.id,
      contractId: null,
      paymentPeriodId: null,
    })
  })

  it('una concesión no puede tener origen local e híbrido a la vez', async () => {
    const venueId = await negocio()
    const local = await contrato(venueId, 'PREPAGO')
    // Con contractId, el trigger (BEFORE) rechaza antes que cualquier CHECK: basta con que falle.
    await expect(concesion(venueId, { localContractId: local.id, contractId: 'cualquiera' })).rejects.toThrow()
    // Con sólo el periodo, el trigger pasa (no hay contractId y el contrato local es del negocio) y los CHECK se prueban
    // en orden alfabético: CapabilityGrant_local_o_hibrido va antes que CapabilityGrant_paid_origin_pair, así que es el
    // que lo rechaza (la FK del periodo, que no existe, se revisaría después).
    await expect(concesion(venueId, { localContractId: local.id, paymentPeriodId: 'cualquiera' })).rejects.toThrow(
      /CapabilityGrant_local_o_hibrido/,
    )
  })

  it('una concesión con el contrato local de OTRO negocio falla (trigger), también al moverla', async () => {
    const a = await negocio()
    const b = await negocio()
    const deB = await contrato(b, 'PREPAGO')
    await expect(concesion(a, { localContractId: deB.id })).rejects.toThrow(/local origin mismatch/)
    const deA = await contrato(a, 'PREPAGO')
    const ok = await concesion(a, { localContractId: deA.id })
    await expect(prisma.capabilityGrant.update({ where: { id: ok.id }, data: { localContractId: deB.id } })).rejects.toThrow(
      /local origin mismatch/,
    )
  })

  it('la regla del origen pagado sigue igual: un contractId sin su periodo falla', async () => {
    const venueId = await negocio()
    await expect(concesion(venueId, { contractId: 'no-existe' })).rejects.toThrow(/paid origin mismatch/)
  })
})
