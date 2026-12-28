/**
 * Planes libres B4 (P5 T2): un público con «Gratis» no se decide con fotos viejas. Antes de la vista previa y antes de confirmar corre la
 * pasada del conciliador, la de verdad, contra Postgres; si no pudo leer o guardar, 503 y no se firma ni se encola nada.
 * 🔴 Aquí no sale ningún correo: el servicio de correo está simulado de punta a punta.
 */
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendEmailWithResult: jest.fn() } }))

import type { CrmAccess } from '@/services/crm/access.service'
import { createCampaign, enqueueCampaign, previewSend, updateCampaign } from '@/services/crm/email/campaigns.service'
import { contentHash } from '@/services/crm/email/templates.service'
import { crearContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import * as lector from '@/services/planesLibres/planQueManda'
import prisma from '@/utils/prismaClient'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

type Planes = Array<'GRATIS' | 'PRO' | 'PREMIUM'>

const CLAVE = `gratis${Date.now()}`
const OFERTA = 600_000 + (Date.now() % 90_000)
const DIA = 86_400_000
const ids = { orgs: [] as string[], venues: [] as string[], campanas: [] as string[], oferta: '', plantilla: '', staff: '' }
let actor: CrmAccess
let n = 0

beforeAll(async () => {
  ids.staff = (await prisma.staff.create({ data: { email: `vendedor-${CLAVE}@test.mx`, firstName: 'Rafa', lastName: 'Gratis' } })).id
  actor = { staffId: ids.staff, isSuperadmin: true, campanas: true, preparar: true, mandar: true } as unknown as CrmAccess
  ids.plantilla = (
    await prisma.crmEmailTemplate.create({
      data: {
        name: `Pásate a Pro ${CLAVE}`,
        subject: 'Hola {{negocio}}',
        blocks: [{ type: 'paragraph', text: 'Hoy usas el plan gratuito' }],
        createdById: ids.staff,
        updatedById: ids.staff,
      },
    })
  ).id
  ids.oferta = (
    await prisma.planOfferVersion.create({
      data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: CLAVE },
    })
  ).id
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  // Cada borrado va por ids de este archivo: un `where` con un valor indefinido vaciaría la tabla.
  if (ids.campanas.length) await prisma.crmCampaign.deleteMany({ where: { id: { in: ids.campanas } } })
  if (ids.plantilla) await prisma.crmEmailTemplate.deleteMany({ where: { id: ids.plantilla } })
  if (ids.venues.length) {
    const deEstos = { venueId: { in: ids.venues } }
    await prisma.payment.deleteMany({ where: deEstos })
    await prisma.order.deleteMany({ where: deEstos })
    await prisma.activityLog.deleteMany({ where: deEstos })
    await prisma.capabilityGrant.deleteMany({ where: deEstos })
    await prisma.contratoLocal.deleteMany({ where: deEstos })
    await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  }
  if (ids.orgs.length) await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  if (ids.oferta) await prisma.planOfferVersion.deleteMany({ where: { id: ids.oferta } })
  if (ids.staff) await prisma.staff.deleteMany({ where: { id: ids.staff } })
})

/** `cuantas` sucursales de una dueña en su propia ciudad: con contratos nuevos, sin plan, y clientes por lo que vendieron. */
async function duena(cuantas = 1) {
  const key = `${CLAVE}-${++n}`
  const ciudad = `Ciudad ${key}`
  const org = await prisma.organization.create({ data: { name: `Org ${key}`, email: `org-${key}@test.mx`, phone: '5555555555' } })
  ids.orgs.push(org.id)
  const venues: string[] = []
  for (let i = 1; i <= cuantas; i++) {
    const { id: venueId } = await prisma.venue.create({
      data: {
        organizationId: org.id,
        name: `Tienda ${i} ${key}`,
        slug: `v${i}-${key}`,
        status: 'ACTIVE',
        city: ciudad,
        email: `v${i}-${key}@test.mx`,
        conContratosNuevos: true,
      },
    })
    ids.venues.push(venueId)
    venues.push(venueId)
    const { id: orderId } = await prisma.order.create({
      data: { venueId, orderNumber: `ORD-${i}-${key}`, paymentStatus: 'PAID', subtotal: '100.00', taxAmount: '0.00', total: '100.00' },
    })
    await prisma.payment.create({
      data: {
        venueId,
        orderId,
        amount: '100.00',
        method: 'CASH',
        source: 'OTHER',
        status: 'COMPLETED',
        feePercentage: '0',
        feeAmount: '0',
        netAmount: '100.00',
      },
    })
  }
  return { ciudad, venues }
}

/** Contrata Pro (una cortesía) ahora mismo: su foto no se entera hasta la siguiente pasada. */
const contratar = (venueId: string) =>
  prisma.$transaction(tx =>
    crearContratoLocal(tx, {
      venueId,
      tipo: 'CORTESIA',
      ofertaNumero: OFERTA,
      planId: 'PRO',
      featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
      seatCap: null,
      startsAt: new Date(Date.now() - DIA),
      endsAt: new Date(Date.now() + 30 * DIA),
    }),
  )

/** Un BORRADOR para esos planes, con la prueba de su versión ya mandada. */
async function campana(ciudad: string, planes: Planes) {
  const { id } = await createCampaign(actor, { name: `Campaña ${CLAVE}`, templateId: ids.plantilla })
  ids.campanas.push(id)
  await updateCampaign(actor, id, { audience: { segmentos: [{ tipo: 'CLIENTES', ciudades: [ciudad], planes }] } })
  const { subject, blocks } = await prisma.crmCampaign.findUniqueOrThrow({ where: { id }, select: { subject: true, blocks: true } })
  await prisma.crmCampaign.update({ where: { id }, data: { testSentHash: contentHash(subject, blocks as never) } })
  return id
}

async function sigueEnBorrador(id: string) {
  expect((await prisma.crmCampaign.findUniqueOrThrow({ where: { id } })).status).toBe('BORRADOR')
  expect(await prisma.crmCampaignDelivery.count({ where: { campaignId: id } })).toBe(0)
}

const FALLAS: Array<[string, () => unknown]> = [
  [
    'la base no contesta',
    () => {
      // Ni la foto de la página ni su segunda lectura, sin transacción.
      const caida = new Error('base caída')
      jest.spyOn(lector, 'estadosDelPlanPorLote').mockRejectedValueOnce(caida).mockRejectedValueOnce(caida)
    },
  ],
  [
    'una foto no se pudo guardar',
    () => jest.spyOn(prisma, '$executeRaw').mockImplementationOnce((() => Promise.reject(new Error('base caída'))) as never),
  ],
]
const INTENTA_DE_NUEVO = { statusCode: 503, message: expect.stringMatching(/intenta de nuevo/i) }

describe('un público con «Gratis» corre antes la pasada del conciliador', () => {
  it('🔴 la vista previa: quien contrató hace un minuto ya no sale en Gratis; a su otra tienda, sin plan, sí le llega', async () => {
    const { ciudad, venues } = await duena(2)
    const id = await campana(ciudad, ['GRATIS'])
    // Ninguna tiene foto todavía: sin la pasada no saldría nadie.
    await expect(previewSend(actor, id)).resolves.toMatchObject({ total: 2 })
    // La foto de la primera sigue diciendo «sin plan»: sólo la pasada se entera.
    await contratar(venues[0])
    await expect(previewSend(actor, id)).resolves.toMatchObject({ total: 1 })
    await expect(previewSend(actor, await campana(ciudad, ['PRO']))).resolves.toMatchObject({ total: 1 })
  })

  it('🔴 confirmar: si alguien contrató después de la vista previa, 409 «El público cambió» y no sale ninguno', async () => {
    const { ciudad, venues } = await duena(2)
    const id = await campana(ciudad, ['GRATIS', 'PREMIUM'])
    const { token, total } = await previewSend(actor, id)
    expect(total).toBe(2)
    await contratar(venues[0])
    await expect(enqueueCampaign(actor, id, token!)).rejects.toMatchObject({ statusCode: 409, code: 'CRM_CAMPANA_PUBLICO_CAMBIO' })
    await sigueEnBorrador(id)

    const nueva = await previewSend(actor, id)
    await expect(enqueueCampaign(actor, id, nueva.token!)).resolves.toEqual({ total: 1 })
  })

  // Codex P5 r4 #3: si tocaba poner al día las fotos se decidía con el público leído ANTES del candado.
  it('🔴 confirmar: alguien la pasó a Pro y la regresa a Gratis antes del candado: 409 «La campaña cambió» y no sale ninguno', async () => {
    const { ciudad, venues } = await duena(2)
    const id = await campana(ciudad, ['GRATIS'])
    const { token } = await previewSend(actor, id)
    const { audience } = await prisma.crmCampaign.findUniqueOrThrow({ where: { id }, select: { audience: true } })
    await contratar(venues[0]) // su foto todavía dice «sin plan»
    await updateCampaign(actor, id, { audience: { segmentos: [{ tipo: 'CLIENTES', ciudades: [ciudad], planes: ['PRO'] }] } })

    const deVerdad = prisma.crmCampaign.findUnique.bind(prisma.crmCampaign)
    jest.spyOn(prisma.crmCampaign, 'findUnique').mockImplementationOnce((async (q: never) => {
      const leida = await deVerdad(q)
      await prisma.crmCampaign.update({ where: { id }, data: { audience: audience as object } })
      return leida
    }) as never)
    await expect(enqueueCampaign(actor, id, token!)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CRM_CAMPANA_CAMBIO',
      message: 'La campaña cambió desde la vista previa: revísala y confirma otra vez',
    })
    await sigueEnBorrador(id)
  })

  it.each(FALLAS)('🔴 si %s: 503 «intenta de nuevo», sin firmar ni encolar; al siguiente intento sale', async (_nombre, falla) => {
    const { ciudad } = await duena()
    const id = await campana(ciudad, ['GRATIS'])
    falla()
    await expect(previewSend(actor, id)).rejects.toMatchObject(INTENTA_DE_NUEVO)

    const { token } = await previewSend(actor, id)
    falla()
    await expect(enqueueCampaign(actor, id, token!)).rejects.toMatchObject(INTENTA_DE_NUEVO)
    await sigueEnBorrador(id)
    await expect(enqueueCampaign(actor, id, token!)).resolves.toEqual({ total: 1 })
  })

  it('sin «Gratis» no la corre, ni en la vista previa ni al confirmar; una campaña que ya se manda tampoco', async () => {
    const { ciudad, venues } = await duena()
    await contratar(venues[0])
    // Su foto la deja otra vista previa con Gratis.
    await previewSend(actor, await campana(ciudad, ['GRATIS']))
    const id = await campana(ciudad, ['PRO'])
    const pasada = jest.spyOn(lector, 'estadosDelPlanPorLote')
    const { token } = await previewSend(actor, id)
    await expect(enqueueCampaign(actor, id, token!)).resolves.toEqual({ total: 1 })
    expect(pasada).not.toHaveBeenCalled()

    await prisma.crmCampaign.update({
      where: { id },
      data: { audience: { segmentos: [{ tipo: 'CLIENTES', ciudades: [ciudad], planes: ['GRATIS'] }] } },
    })
    await expect(enqueueCampaign(actor, id, token!)).rejects.toMatchObject({ statusCode: 409, code: 'CRM_CAMPANA_NO_EDITABLE' })
    expect(pasada).not.toHaveBeenCalled()
  })
})
