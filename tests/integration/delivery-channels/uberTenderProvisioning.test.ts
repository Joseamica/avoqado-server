import { DeliveryProvider, PaymentMethod } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ensureDeliveryTenderType } from '@/services/delivery-channels/core/deliveryTenderProvisioning.service'
import { normalizeTenderName, updateTenderType } from '@/services/dashboard/tenderType.dashboard.service'

// Spec paso 6: al activar el canal, el tipo de pago del proveedor se crea SOLO.
// Sin él, el Payment queda en method=OTHER y se pierden comisión, forma SAT y
// clasificación de arqueo. Idempotente: si el dueño ya lo creó a mano, se reusa.
describe('auto-provisión del tender de delivery (durable)', () => {
  let venueId: string
  let orgId: string

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org tender ${Date.now()}`, email: `t${Date.now()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: { organizationId: orgId, name: `Venue tender ${Date.now()}`, slug: `vt-${Date.now()}` },
    })
    venueId = venue.id
  })

  afterAll(async () => {
    // 🔴 jest-circus corre `afterAll` aunque `beforeAll` haya lanzado: sin ids propios no se borra nada (un filtro
    // `undefined` borraría la tabla entera).
    if (!orgId || !venueId) return
    // Antes era «best-effort» para que un fallo aquí no enmascarara los resultados; jest los reporta igual y además pone el
    // archivo en rojo, así que ya no se traga: si la limpieza falla, se ve (hz:52819893:D13).
    await prisma.venueTenderTypeRevision.deleteMany({ where: { venueId } })
    await prisma.venueTenderType.deleteMany({ where: { venueId } })
    await prisma.shift.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('crea el tender del proveedor con defaults conservadores', async () => {
    const t = await ensureDeliveryTenderType(venueId, DeliveryProvider.UBER_EATS)
    expect(t.name).toBe('Uber Eats')
    expect(t.baseMethod).toBe(PaymentMethod.OTHER) // el schema lo exige para filas custom
    expect(t.countsAsPhysicalCash).toBe(false) // no entra al cajón
    expect(t.captureTip).toBe(false) // la propina la liquida la plataforma
    expect(t.commissionPercent).toBeNull() // decisión comercial del venue: NO se inventa
    expect(t.satFormaPago).toBe('31') // «Intermediario pagos»: la app no informa la forma (RMF 2.7.1.37); el dueño la puede cambiar
    expect(t.isSystem).toBe(false)
  })

  it('es IDEMPOTENTE: llamarlo otra vez devuelve el mismo, no duplica', async () => {
    const a = await ensureDeliveryTenderType(venueId, DeliveryProvider.UBER_EATS)
    const b = await ensureDeliveryTenderType(venueId, DeliveryProvider.UBER_EATS)
    expect(b.id).toBe(a.id)
    const n = await prisma.venueTenderType.count({ where: { venueId, normalizedName: normalizeTenderName('Uber Eats') } })
    expect(n).toBe(1)
  })

  it('respeta el que el DUEÑO ya creó a mano: lo reusa y NO lo pisa', async () => {
    const propio = await prisma.venueTenderType.create({
      data: {
        venueId,
        name: 'Rappi',
        normalizedName: normalizeTenderName('Rappi'),
        baseMethod: PaymentMethod.OTHER,
        isSystem: false,
        countsAsPhysicalCash: false,
        captureTip: true, // el dueño la quiere así
        commissionPercent: '28.5',
        satFormaPago: '03', // y ya la configuró
        revision: 1,
      },
    })
    const t = await ensureDeliveryTenderType(venueId, DeliveryProvider.RAPPI)
    expect(t.id).toBe(propio.id)
    expect(t.captureTip).toBe(true) // NO se pisó
    expect(t.commissionPercent?.toString()).toBe('28.5')
    expect(t.satFormaPago).toBe('03')
  })

  // hz:e1c9f36f:D4 (Codex r1 #5): el negocio ya tenía «Uber Eats» hecha a mano cuando conecta la app, o el servidor anterior la creó vacía
  // durante la publicación. Recibe la 31 a la vista del dueño, en su misma revisión (subirla rechazaría el cobro de una caja abierta).
  it('🔴 la que ya existía y NUNCA tuvo forma del SAT ⇒ recibe la 31 y se ve en «Formas de pago»; la que el dueño vació, no', async () => {
    const v = await prisma.venue.create({ data: { organizationId: orgId, name: 'Venue a mano', slug: `vm-${Date.now()}` } })
    const crear = (name: string, formas: (string | null)[]) =>
      prisma.venueTenderType.create({
        data: {
          venueId: v.id,
          name,
          normalizedName: normalizeTenderName(name),
          baseMethod: PaymentMethod.OTHER,
          satFormaPago: formas[formas.length - 1],
          revision: formas.length,
          revisions: {
            create: formas.map((satFormaPago, i) => ({
              revision: i + 1,
              name,
              countsAsPhysicalCash: false,
              captureTip: true,
              satFormaPago,
              createdBy: 'dueno',
            })),
          },
        },
      })
    const aMano = await crear('Uber Eats', [null])
    await crear('Rappi', ['31', null]) // el dueño la dejó «No facturable» a propósito
    expect(await ensureDeliveryTenderType(v.id, DeliveryProvider.UBER_EATS)).toMatchObject({
      id: aMano.id,
      satFormaPago: '31',
      revision: 1,
    })
    expect((await ensureDeliveryTenderType(v.id, DeliveryProvider.RAPPI)).satFormaPago).toBeNull()
    const guardada = await prisma.venueTenderType.findUniqueOrThrow({ where: { id: aMano.id }, include: { revisions: true } })
    expect(guardada).toMatchObject({ satFormaPago: '31', revision: 1, captureTip: true })
    expect(guardada.revisions.map(r => [r.revision, r.satFormaPago])).toEqual([[1, '31']])
    // Si después el dueño la quita, el siguiente pedido no se la regresa.
    await updateTenderType(v.id, aMano.id, 1, { satFormaPago: null })
    expect((await ensureDeliveryTenderType(v.id, DeliveryProvider.UBER_EATS)).satFormaPago).toBeNull()
    await prisma.activityLog.deleteMany({ where: { venueId: v.id } })
    await prisma.venueTenderTypeRevision.deleteMany({ where: { venueId: v.id } })
    await prisma.venueTenderType.deleteMany({ where: { venueId: v.id } })
    await prisma.venue.delete({ where: { id: v.id } })
  })

  // Codex r1 #3: Deliverect todavía no revierte la venta cuando el pedido se cancela afuera; con la 31 se facturaría un pedido cancelado.
  it('Deliverect nace SIN forma del SAT', async () => {
    expect((await ensureDeliveryTenderType(venueId, DeliveryProvider.DELIVERECT)).satFormaPago).toBeNull()
    expect((await ensureDeliveryTenderType(venueId, DeliveryProvider.DELIVERECT)).satFormaPago).toBeNull()
  })

  it('crea una revisión inicial (el snapshot que congela el cobro)', async () => {
    const t = await ensureDeliveryTenderType(venueId, DeliveryProvider.DIDI_FOOD)
    const rev = await prisma.venueTenderTypeRevision.findFirst({ where: { venueId, tenderTypeId: t.id, revision: t.revision } })
    expect(rev).not.toBeNull()
    expect(rev!.name).toBe('DiDi Food')
    expect(rev!.satFormaPago).toBe('31')
  })

  it('dos activaciones concurrentes ⇒ UN solo tender (la carrera la resuelve el unique)', async () => {
    const rs = await Promise.all([
      ensureDeliveryTenderType(venueId, DeliveryProvider.DELIVERECT),
      ensureDeliveryTenderType(venueId, DeliveryProvider.DELIVERECT),
      ensureDeliveryTenderType(venueId, DeliveryProvider.DELIVERECT),
    ])
    expect(new Set(rs.map(r => r.id)).size).toBe(1)
  })
})
