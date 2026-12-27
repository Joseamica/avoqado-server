/** hz:39ee10e9:D9 · `set_launch_campaign_featured`: qué oferta queda destacada en un giro y si hoy se puede contratar. Sólo la usa Avoqado. */
import prisma from '@/utils/prismaClient'
import { registerLaunchCampaignTools } from '@/mcp/tools/launchCampaigns'
import { ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { confirmarMientras, mundoDelAsistente } from './_mundo'

const mundo = mundoDelAsistente('vitrina', registerLaunchCampaignTools, { isSuperAdmin: true })
const DESTACADA = 'la oferta destacada de Hospedaje'
let n = 0

/** Una oferta a la venta hoy en el giro de Hospedaje. */
async function oferta(name: string, cambios: Record<string, unknown> = {}) {
  const code = `D9V${Date.now().toString(36)}${++n}`.toUpperCase()
  return prisma.launchCampaign.create({
    data: {
      code,
      name,
      landingSlug: code.toLowerCase(),
      planTier: 'PRO',
      vertical: 'HOSPITALITY',
      advertisedPriceCents: 2200,
      discountMonths: 3,
      listPriceCentsSnapshot: 115884,
      discountAmountCents: 113684,
      stripeCouponId: `cupon-${code}`,
      validFrom: new Date(Date.now() - 86_400_000),
      validUntil: new Date(Date.now() + 86_400_000),
      redemptionCap: 10,
      createdById: mundo.m.owner,
      status: 'ACTIVE',
      activatedAt: new Date(),
      ...cambios,
    } as never,
  })
}
beforeEach(() => prisma.launchCampaign.deleteMany({ where: { vertical: 'HOSPITALITY' } }))
afterAll(() => prisma.launchCampaign.deleteMany({ where: { vertical: 'HOSPITALITY' } }))

const caso = (o: { code: string }, featured: boolean) => ({
  c: mundo.c,
  interno: { 'LaunchCampaign.updatedById': [mundo.m.owner, 'quién lo pidió'] as [unknown, string] },
  conocidos: [mundo.m.owner],
  pedir: { code: o.code, featured },
  contesta: { ok: true, codigo: o.code, giro: 'HOSPITALITY', vitrina: featured },
})
const datos = (ocupaHoy: string | null, ocupara: string | null, motivoSiNo: string | null = null) => ({
  giro: 'HOSPITALITY',
  ocupaHoy,
  ocupara,
  seVendeHoy: !motivoSiNo,
  motivoSiNo,
})
const pasaA = (o: { id: string }, a: boolean) => ({
  tabla: 'LaunchCampaign',
  es: { id: o.id },
  de: { featuredForVertical: !a },
  a: { featuredForVertical: a },
})
const sigue = (o: { id: string }, featuredForVertical: boolean) => ({ tabla: 'LaunchCampaign', es: { id: o.id, featuredForVertical } })

ensena('set_launch_campaign_featured', 'ponerla donde había otra', ['code', 'featured=true'], async () => {
  const [a, b] = [await oferta('Oferta A', { featuredForVertical: true }), await oferta('Oferta B')]
  return {
    ...caso(b, true),
    mensaje: [
      { dice: `«Oferta B» (${b.code}) queda como ${DESTACADA}`, guarda: pasaA(b, true) },
      { dice: `y «Oferta A» (${a.code}) deja de serlo.`, guarda: pasaA(a, false) },
    ],
    datos: datos(a.code, b.code),
  }
})

ensena('set_launch_campaign_featured', 'ponerla en pausa donde no había', ['code', 'featured=true'], async () => {
  const b = await oferta('Oferta B', { status: 'PAUSED' })
  return {
    ...caso(b, true),
    mensaje: [
      { dice: `«Oferta B» (${b.code}) queda como ${DESTACADA}, que hoy no tiene ninguna.`, guarda: pasaA(b, true) },
      {
        dice: `Hoy nadie puede contratar «Oferta B» (${b.code}): está en pausa.`,
        sigueIgual: { tabla: 'LaunchCampaign', es: { id: b.id, status: 'PAUSED' } },
      },
    ],
    datos: datos(null, b.code, 'PAUSED'),
  }
})

ensena('set_launch_campaign_featured', 'quitar la que está', ['code', 'featured=false'], async () => {
  const a = await oferta('Oferta A', { featuredForVertical: true })
  return {
    ...caso(a, false),
    mensaje: [
      {
        dice: `«Oferta A» (${a.code}) deja de ser ${DESTACADA}, que se queda sin ninguna hasta que pongas otra.`,
        guarda: pasaA(a, false),
      },
    ],
    datos: datos(a.code, null),
  }
})

ensena('set_launch_campaign_featured', 'quitar una que no estaba, con otra puesta', ['code', 'featured=false'], async () => {
  const [a, b] = [await oferta('Oferta A', { featuredForVertical: true, status: 'PAUSED' }), await oferta('Oferta B')]
  return {
    ...caso(b, false),
    mensaje: [
      { dice: `«Oferta B» (${b.code}) no era ${DESTACADA}: no cambia nada`, sigueIgual: sigue(b, false) },
      { dice: `y sigue «Oferta A» (${a.code}).`, sigueIgual: sigue(a, true) },
      {
        dice: `Hoy nadie puede contratar «Oferta A» (${a.code}): está en pausa.`,
        sigueIgual: { tabla: 'LaunchCampaign', es: { id: a.id, status: 'PAUSED' } },
      },
    ],
    datos: datos(a.code, a.code),
  }
})

it('🔴 otra tomó el lugar justo al guardar: no quita a la que no se anunció, y lo dice', async () => {
  const [a, b, c] = [await oferta('Oferta A', { featuredForVertical: true }), await oferta('Oferta B'), await oferta('Oferta C')]
  const v = await mundo.c.call('set_launch_campaign_featured', { code: b.code, featured: true })
  const contesta = await confirmarMientras(mundo.c, 'set_launch_campaign_featured', v, async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('launch-campaign-featured:HOSPITALITY'))::text`
    await tx.launchCampaign.update({ where: { id: a.id }, data: { featuredForVertical: false } })
    await tx.launchCampaign.update({ where: { id: c.id }, data: { featuredForVertical: true } })
  })
  expect(contesta).toMatchObject({ ok: false, stale: true, needsInput: true })
  const queda = await prisma.launchCampaign.findMany({
    where: { vertical: 'HOSPITALITY', featuredForVertical: true },
    select: { id: true },
  })
  expect(queda).toEqual([{ id: c.id }])
})

it('ponerla cuando ya estaba, y quitarla cuando no hay ninguna: dice que no cambia nada', async () => {
  const a = await oferta('Oferta A', { featuredForVertical: true })
  expect((await mundo.c.call('set_launch_campaign_featured', { code: a.code, featured: true })).mensaje).toBe(
    `«Oferta A» (${a.code}) ya era ${DESTACADA}: no cambia nada.`,
  )
  await prisma.launchCampaign.update({ where: { id: a.id }, data: { featuredForVertical: false } })
  expect((await mundo.c.call('set_launch_campaign_featured', { code: a.code, featured: false })).mensaje).toBe(
    `«Oferta A» (${a.code}) no era ${DESTACADA}: no cambia nada y sigue sin ninguna.`,
  )
})
