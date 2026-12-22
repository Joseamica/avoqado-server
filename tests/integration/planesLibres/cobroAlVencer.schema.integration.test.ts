// Planes libres E1: lo que la base le pone al apunte de «cobro al vencer» (CobroAlVencer), a la compra que lo lanza (HybridPurchase) y a
// las concesiones de un contrato con plan nuevo (hybrid_grant_origin_guard): un solo apunte vivo por negocio, los CHECK, un solo
// cobro automático por apunte y la gracia de 3 días. Los INSERT por Prisma llevan al CHECK tal cual, sin pasar por ningún servicio.
import prisma from '@/utils/prismaClient'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const MINUTO = 60_000
let n = 0
const unico = (prefijo: string) => `${prefijo}-cv${stamp}-${++n}`
const venues: string[] = []
const orgs: string[] = []
const hibridos: { campaign: string; publication: string; contract: string; period: string }[] = []

async function negocio() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  orgs.push(org.id)
  venues.push(venue.id)
  return venue.id
}

const cobro = (venueId: string, campos: { estado?: string; intervalo?: string; purchaseId?: string; setupIntentId?: string } = {}) =>
  prisma.cobroAlVencer.create({
    data: {
      venueId,
      planId: 'PLAN_E1',
      publicationId: 'publicacion-vista',
      intervalo: 'MONTHLY',
      importeCents: 116_000,
      stripePaymentMethodId: unico('pm'),
      tarjetaMarca: 'visa',
      tarjetaUltimos4: '4242',
      setupIntentId: unico('seti'),
      revisionDeTarjeta: 1,
      ...campos,
    },
  })

const compra = (venueId: string, campos: { cobroAlVencerId?: string; cobroSinLaDuena?: boolean; importeMaximoCents?: number } = {}) =>
  prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: 'qa',
      quote: { schemaVersion: 1 },
      quoteHash: unico('q'),
      quoteExpiresAt: new Date(Date.now() + DIA),
      ...campos,
    },
  })

/** Un contrato híbrido con su periodo pagado de `dias` días; `planId` null = contrato clásico. */
async function hibrido(venueId: string, planId: string | null, dias: number) {
  const key = unico('hb')
  const definition = { schemaVersion: 1, kind: 'PLAN' }
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: new Date(Date.now() - DIA),
      endsAt: new Date(Date.now() + 30 * DIA),
      capacity: 5,
      audience: 'ALL',
      createdById: 'qa',
    },
  })
  const publication = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campaign.id,
      version: 1,
      name: key,
      definition,
      definitionHash: 'c'.repeat(64),
      includedFeatureCodes: ['RESERVATIONS'],
      createdById: 'qa',
    },
  })
  const purchase = await compra(venueId)
  const contract = await prisma.hybridContract.create({
    data: {
      venueId,
      purchaseId: purchase.id,
      publicationId: publication.id,
      stripeSubscriptionId: `sub_${key}`,
      stripeItemId: `si_${key}`,
      featureCodes: ['RESERVATIONS'],
      startsAt: new Date('2027-01-04T06:00:00.000Z'),
      ...(planId ? { planId, ofertaNumero: 1 } : {}),
    },
  })
  const inicio = new Date('2027-01-04T06:00:00.000Z')
  const period = await prisma.hybridPaymentPeriod.create({
    data: {
      venueId,
      stripeSubscriptionId: `sub_${key}`,
      stripeInvoiceId: `in_${key}`,
      startsAt: inicio,
      endsAt: new Date(inicio.getTime() + dias * DIA),
      fundedAmount: '999.00',
      composition: [{ contractId: contract.id, itemId: `si_${key}`, featureCodes: ['RESERVATIONS'], amount: '999.00' }],
    },
  })
  hibridos.push({ campaign: campaign.id, publication: publication.id, contract: contract.id, period: period.id })
  return { contract, period }
}

const concesion = (
  venueId: string,
  h: { contract: { id: string }; period: { id: string; startsAt: Date; endsAt: Date } },
  campos: { startsAt?: Date; endsAt?: Date } = {},
) =>
  prisma.capabilityGrant.create({
    data: {
      venueId,
      featureCode: 'RESERVATIONS',
      sourceId: unico('src'),
      contractId: h.contract.id,
      paymentPeriodId: h.period.id,
      startsAt: h.period.startsAt,
      endsAt: h.period.endsAt,
      ...campos,
    },
  })

afterAll(async () => {
  // La compra y la publicación son inmutables por trigger: se borran con los triggers apagados SÓLO en esta transacción y SÓLO por los
  // ids que creó esta suite (mismo patrón que planesPorVersion).
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.capabilityGrant.deleteMany({ where: { venueId: { in: venues } } })
    await tx.hybridPaymentPeriod.deleteMany({ where: { id: { in: hibridos.map(h => h.period) } } })
    await tx.hybridContract.deleteMany({ where: { id: { in: hibridos.map(h => h.contract) } } })
    await tx.hybridPurchase.deleteMany({ where: { venueId: { in: venues } } })
    await tx.hybridOfferPublication.deleteMany({ where: { id: { in: hibridos.map(h => h.publication) } } })
    await tx.hybridCampaign.deleteMany({ where: { id: { in: hibridos.map(h => h.campaign) } } })
    await tx.cobroAlVencer.deleteMany({ where: { venueId: { in: venues } } })
    await tx.contratoLocal.deleteMany({ where: { venueId: { in: venues } } })
  })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.$disconnect()
})

describe('CobroAlVencer: un solo apunte vivo por negocio (E1)', () => {
  it.each(['PENDIENTE', 'COBRANDO', 'REVISAR'])(
    'con uno %s, otro apunte vivo del mismo negocio falla; en otro negocio sí entra',
    async estado => {
      const a = await negocio()
      const b = await negocio()
      await cobro(a, { estado })
      await expect(cobro(a)).rejects.toMatchObject({ code: 'P2002' })
      await expect(cobro(b)).resolves.toMatchObject({ venueId: b, estado: 'PENDIENTE' })
    },
  )

  it('tras QUITADO entra uno nuevo; HECHO, FALLO, VENCIDO, REEMPLAZADO y QUITADO se juntan como historia', async () => {
    const venueId = await negocio()
    const primero = await cobro(venueId)
    await expect(cobro(venueId)).rejects.toMatchObject({ code: 'P2002' })
    await prisma.cobroAlVencer.update({ where: { id: primero.id }, data: { estado: 'QUITADO' } })
    const segundo = await cobro(venueId)
    for (const estado of ['HECHO', 'FALLO', 'VENCIDO', 'REEMPLAZADO', 'QUITADO']) await cobro(venueId, { estado })
    expect(await prisma.cobroAlVencer.count({ where: { venueId } })).toBe(7)
    // Volver a vivir a uno de la historia mientras otro está vivo también choca.
    const historia = await cobro(venueId, { estado: 'FALLO' })
    await expect(prisma.cobroAlVencer.update({ where: { id: historia.id }, data: { estado: 'REVISAR' } })).rejects.toMatchObject({
      code: 'P2002',
    })
    expect(segundo.estado).toBe('PENDIENTE')
  })

  it('la base rechaza un estado o un intervalo fuera de lo permitido', async () => {
    const venueId = await negocio()
    await expect(cobro(venueId, { estado: 'PAGADO' })).rejects.toThrow(/CobroAlVencer_estado_check/)
    await expect(cobro(venueId, { intervalo: 'WEEKLY' })).rejects.toThrow(/CobroAlVencer_intervalo_check/)
    await expect(cobro(venueId, { intervalo: 'YEARLY' })).resolves.toMatchObject({ intervalo: 'YEARLY' })
  })

  it('el SetupIntent y la compra son únicos; sin compra, varios apuntes conviven', async () => {
    const a = await negocio()
    const b = await negocio()
    const uno = await cobro(a)
    await expect(cobro(b, { setupIntentId: uno.setupIntentId })).rejects.toMatchObject({ code: 'P2002' })
    const compraDelUno = await compra(a)
    await prisma.cobroAlVencer.update({ where: { id: uno.id }, data: { purchaseId: compraDelUno.id, estado: 'HECHO' } })
    const dos = await cobro(a)
    await expect(prisma.cobroAlVencer.update({ where: { id: dos.id }, data: { purchaseId: compraDelUno.id } })).rejects.toMatchObject({
      code: 'P2002',
    })
    await expect(cobro(b, { estado: 'HECHO' })).resolves.toMatchObject({ purchaseId: null })
  })

  it('sólo existe para un negocio que existe', async () => {
    await expect(cobro('no-existe')).rejects.toMatchObject({ code: 'P2003' })
  })

  it('el negocio nace con revisionDeTarjeta 0 y el apunte con revision 1', async () => {
    const venueId = await negocio()
    expect((await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { revisionDeTarjeta: true } })).revisionDeTarjeta).toBe(
      0,
    )
    expect((await cobro(venueId)).revision).toBe(1)
  })
})

describe('HybridPurchase: un solo cobro automático por apunte (E1)', () => {
  it('una compra nace sin cobro automático ni tope', async () => {
    const venueId = await negocio()
    await expect(compra(venueId)).resolves.toMatchObject({ cobroAlVencerId: null, cobroSinLaDuena: false, importeMaximoCents: null })
  })

  it('una segunda compra automática del mismo apunte falla; «Pagar ahora» (sin cobroSinLaDuena) y otro apunte, no', async () => {
    const venueId = await negocio()
    const apunte = await cobro(venueId)
    const otro = await cobro(await negocio())
    await expect(
      compra(venueId, { cobroAlVencerId: apunte.id, cobroSinLaDuena: true, importeMaximoCents: 120_000 }),
    ).resolves.toMatchObject({
      cobroSinLaDuena: true,
      importeMaximoCents: 120_000,
    })
    await expect(compra(venueId, { cobroAlVencerId: apunte.id, cobroSinLaDuena: true, importeMaximoCents: 120_000 })).rejects.toMatchObject(
      {
        code: 'P2002',
      },
    )
    // «Pagar ahora» del mismo apunte, las veces que haga falta: no es el cobro automático.
    await expect(compra(venueId, { cobroAlVencerId: apunte.id })).resolves.toMatchObject({ cobroSinLaDuena: false })
    await expect(compra(venueId, { cobroAlVencerId: apunte.id })).resolves.toMatchObject({ cobroSinLaDuena: false })
    // Otro apunte tiene su propio cobro automático.
    await expect(compra(venueId, { cobroAlVencerId: otro.id, cobroSinLaDuena: true, importeMaximoCents: 120_000 })).resolves.toMatchObject({
      cobroAlVencerId: otro.id,
    })
  })

  it('E6 ⚠️3: cerrada (CANCELLED o EXPIRED) la compra automática, el mismo apunte puede tener otra; mientras vive, no', async () => {
    const venueId = await negocio()
    const apunte = await cobro(venueId)
    const automatica = { cobroAlVencerId: apunte.id, cobroSinLaDuena: true, importeMaximoCents: 120_000 }
    const primera = await compra(venueId, automatica)
    await expect(compra(venueId, automatica)).rejects.toMatchObject({ code: 'P2002' })
    await prisma.hybridPurchase.update({ where: { id: primera.id }, data: { status: 'CANCELLED' } })
    const segunda = await compra(venueId, automatica)
    await expect(compra(venueId, automatica)).rejects.toMatchObject({ code: 'P2002' })
    await prisma.hybridPurchase.update({ where: { id: segunda.id }, data: { status: 'EXPIRED' } })
    await expect(compra(venueId, automatica)).resolves.toMatchObject({ cobroAlVencerId: apunte.id, status: 'QUOTED' })
  })

  it('E6: un cobro automático sin tope no entra; «Pagar ahora» sin tope sí', async () => {
    const venueId = await negocio()
    const apunte = await cobro(venueId)
    await expect(compra(venueId, { cobroAlVencerId: apunte.id, cobroSinLaDuena: true })).rejects.toThrow(
      /HybridPurchase_tope_del_cobro_sin_la_duena/,
    )
    await expect(compra(venueId, { cobroAlVencerId: apunte.id })).resolves.toMatchObject({
      cobroSinLaDuena: false,
      importeMaximoCents: null,
    })
  })
})

describe('hybrid_grant_origin_guard: la gracia de 3 días sólo con un plan nuevo (E1)', () => {
  it('un contrato con plan nuevo acepta la concesión hasta el fin de su periodo MENSUAL + 3 días, y ni un minuto más', async () => {
    const venueId = await negocio()
    const h = await hibrido(venueId, 'PLAN_E1', 31)
    const fin = h.period.endsAt.getTime()
    await expect(concesion(venueId, h, { endsAt: new Date(fin + 3 * DIA) })).resolves.toMatchObject({ contractId: h.contract.id })
    await expect(concesion(venueId, h, { endsAt: new Date(fin + 3 * DIA + MINUTO) })).rejects.toThrow(/paid origin mismatch/)
  })

  it('un contrato con plan nuevo ANUAL acepta la concesión hasta el fin de su periodo + 3 días', async () => {
    const venueId = await negocio()
    const h = await hibrido(venueId, 'PLAN_E1', 365)
    await expect(concesion(venueId, h, { endsAt: new Date(h.period.endsAt.getTime() + 3 * DIA) })).resolves.toMatchObject({
      contractId: h.contract.id,
    })
  })

  it('un contrato clásico (sin plan nuevo) sigue sin pasar del fin de su periodo: ni un minuto', async () => {
    const venueId = await negocio()
    const h = await hibrido(venueId, null, 31)
    const fin = h.period.endsAt.getTime()
    await expect(concesion(venueId, h, { endsAt: new Date(fin + MINUTO) })).rejects.toThrow(/paid origin mismatch/)
    await expect(concesion(venueId, h, { endsAt: new Date(fin + DIA) })).rejects.toThrow(/paid origin mismatch/)
    await expect(concesion(venueId, h, { endsAt: new Date(fin) })).resolves.toMatchObject({ contractId: h.contract.id })
  })

  it('lo demás del origen pagado sigue igual: no empieza antes del periodo ni se mueve después con una fecha pasada de la gracia', async () => {
    const venueId = await negocio()
    const h = await hibrido(venueId, 'PLAN_E1', 31)
    await expect(concesion(venueId, h, { startsAt: new Date(h.period.startsAt.getTime() - MINUTO) })).rejects.toThrow(
      /paid origin mismatch/,
    )
    const ok = await concesion(venueId, h)
    await expect(
      prisma.capabilityGrant.update({ where: { id: ok.id }, data: { endsAt: new Date(h.period.endsAt.getTime() + 3 * DIA + MINUTO) } }),
    ).rejects.toThrow(/paid origin mismatch/)
    await expect(concesion(venueId, { contract: { id: 'no-existe' }, period: h.period })).rejects.toThrow(/paid origin mismatch/)
  })

  it('la regla del origen local sigue igual: el contrato local de otro negocio falla', async () => {
    const a = await negocio()
    const b = await negocio()
    const deB = await prisma.contratoLocal.create({
      data: {
        venueId: b,
        tipo: 'PREPAGO',
        planId: 'PLAN_E1',
        ofertaNumero: 1,
        featureCodes: ['RESERVATIONS'],
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 30 * DIA),
      },
    })
    await expect(
      prisma.capabilityGrant.create({
        data: {
          venueId: a,
          featureCode: 'RESERVATIONS',
          sourceId: unico('src'),
          localContractId: deB.id,
          startsAt: new Date(),
          endsAt: new Date(Date.now() + 33 * DIA),
        },
      }),
    ).rejects.toThrow(/local origin mismatch/)
  })
})
