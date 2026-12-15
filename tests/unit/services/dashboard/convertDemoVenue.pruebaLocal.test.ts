/**
 * Planes libres, B5 (E3): convertir una demo con la prueba local sin tarjeta. Con `planId`, la regla de la prueba (la misma del alta)
 * se revisa ANTES de limpiar (un 409 deja la demo como estaba) y, en la transacción de la limpieza: candado de obligaciones → Stripe →
 * invitaciones y tope → limpia → PRUEBA → CAS de la demo → ajuste del equipo (D8 parada 6). Sin `planId`, la conversión de siempre. Contra Postgres:
 * `tests/integration/onboarding/pruebaLocal.integration.test.ts`. El esquema de la ruta ya no quita `planId` ni `ligaToken`.
 */
const mockCleanDemoData = jest.fn()
jest.mock('@/services/onboarding/demoCleanup.service', () => ({
  ...jest.requireActual('@/services/onboarding/demoCleanup.service'),
  cleanDemoData: (...a: unknown[]) => mockCleanDemoData(...a),
}))
jest.mock('@/services/superadmin/kycReview.service', () => ({ notifySuperadminsNewKycSubmission: jest.fn().mockResolvedValue(undefined) }))
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({})))
jest.mock('@/services/billing/planOffer', () => ({ ...jest.requireActual('@/services/billing/planOffer'), ofertaVigente: jest.fn() }))
jest.mock('@/services/planesLibres/pruebaLocal.service', () => ({
  ...jest.requireActual('@/services/planesLibres/pruebaLocal.service'),
  puedeEmpezarPruebaLocal: jest.fn(),
  escribirPruebaLocal: jest.fn(),
}))
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  tomarCandadoDeObligaciones: jest.fn(),
  reservarLaConversion: jest.fn(),
  planQueManda: jest.fn(),
}))
jest.mock('@/services/shared/candadoDePosiciones', () => ({
  ...jest.requireActual('@/services/shared/candadoDePosiciones'),
  tomarCandado: jest.fn(),
}))
jest.mock('@/services/planesLibres/sinPlanQueStripeCobre', () => ({
  exigirQueStripeNoCobreUnPlan: jest.fn(),
  TIMEOUT_CON_STRIPE_MS: 90_000,
}))
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({
  ...jest.requireActual('@/services/planesLibres/contratoLocal.service'),
  ajustarEquipoEn: jest.fn().mockResolvedValue(0),
}))
jest.mock('@/services/access/seatCap.service', () => ({
  ...jest.requireActual('@/services/access/seatCap.service'),
  topeDeUsuarios: jest.fn(),
  lockSeatCap: jest.fn(),
}))

import { VenueStatus } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { convertDemoVenue } from '@/services/dashboard/venue.dashboard.service'
import { escribirPruebaLocal, puedeEmpezarPruebaLocal } from '@/services/planesLibres/pruebaLocal.service'
import { planQueManda, reservarLaConversion, tomarCandadoDeObligaciones } from '@/services/planesLibres/planQueManda'
import { tomarCandado as tomarCandadoDePosiciones } from '@/services/shared/candadoDePosiciones'
import { ajustarEquipoEn } from '@/services/planesLibres/contratoLocal.service'
import { exigirQueStripeNoCobreUnPlan } from '@/services/planesLibres/sinPlanQueStripeCobre'
import AppError, { ConflictError } from '@/errors/AppError'
import { lockSeatCap, topeDeUsuarios } from '@/services/access/seatCap.service'
import { ofertaVigente } from '@/services/billing/planOffer'
import { convertDemoVenueSchema } from '@/schemas/dashboard/venue.schema'

const ORG_ID = 'clorgdemoprueba0000000001'
const VENUE_ID = 'clvenuedemoprueba00000001'
const STAFF_ID = 'clstaffdemoprueba00000001'
const documentos = {
  entityType: 'PERSONA_FISICA' as const,
  idDocumentUrl: 'https://example.com/id.pdf',
  rfcDocumentUrl: 'https://example.com/rfc.pdf',
  comprobanteDomicilioUrl: 'https://example.com/domicilio.pdf',
  caratulaBancariaUrl: 'https://example.com/caratula.pdf',
}
const convertido = { id: VENUE_ID, name: 'Negocio demo', slug: 'negocio-demo', status: VenueStatus.PENDING_ACTIVATION, features: [] }
const contrato = { id: 'clcontrato000000000000001', planId: 'BASICO_2', startsAt: new Date('2026-12-08'), endsAt: new Date('2027-01-07') }
const convertir = (extra: Record<string, unknown> = {}) =>
  convertDemoVenue(ORG_ID, VENUE_ID, STAFF_ID, { ...documentos, ...extra } as Parameters<typeof convertDemoVenue>[3])

let orden: string[]

beforeEach(() => {
  jest.clearAllMocks()
  orden = []
  prismaMock.planOfferPointer.findUnique.mockReset().mockResolvedValue(null)
  prismaMock.venue.findFirst.mockResolvedValue({
    id: VENUE_ID,
    name: 'Negocio demo',
    slug: 'negocio-demo',
    status: VenueStatus.TRIAL,
  } as never)
  prismaMock.venue.update.mockResolvedValue(convertido as never)
  // El CAS de la conversión con prueba corre DENTRO de la limpieza (Codex b1b r17).
  prismaMock.venue.updateMany.mockReset().mockImplementation((async () => (orden.push('cas'), { count: 1 })) as never)
  prismaMock.venue.findUniqueOrThrow.mockResolvedValue(convertido as never)
  // La revisión de la limpieza mira primero si el negocio sigue en demo (Codex b1b r16 #6).
  prismaMock.venue.findUnique.mockResolvedValue({ status: VenueStatus.TRIAL } as never)
  prismaMock.venueFeature.findMany.mockResolvedValue([])
  // D8 (Codex b1b r13 #5): la revisión de la prueba corre DENTRO de la limpieza, como su primera sentencia.
  mockCleanDemoData
    .mockReset()
    .mockImplementation(
      async (
        _v: unknown,
        _s: unknown,
        o?: { antesDeLimpiar?: (tx: unknown) => Promise<void>; alTerminar?: (tx: unknown) => Promise<void> },
      ) => {
        await o?.antesDeLimpiar?.(prismaMock)
        orden.push('limpieza')
        await o?.alTerminar?.(prismaMock) // D8 (parada 5 «A»): la prueba, al final de la MISMA transacción
        return { canalesEnLineaSinTarifa: [] }
      },
    )
  ;(ofertaVigente as jest.Mock).mockResolvedValue({ number: 7, versionId: 'cv7', respaldo: false, definition: { schemaVersion: 2 } })
  ;(puedeEmpezarPruebaLocal as jest.Mock).mockReturnValue({ ok: true, plan: { id: 'BASICO_2' } })
  ;(tomarCandadoDePosiciones as jest.Mock).mockImplementation(async () => void orden.push('posiciones'))
  ;(lockSeatCap as jest.Mock).mockImplementation(async () => void orden.push('tope'))
  ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'NINGUNO', planId: 'FREE' })
  prismaMock.venueFeature.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.hybridContract.findFirst.mockReset().mockResolvedValue(null)
  ;(topeDeUsuarios as jest.Mock).mockResolvedValue(null)
  prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
  ;(escribirPruebaLocal as jest.Mock).mockImplementation(async () => (orden.push('prueba'), { contrato, yaExistia: false }))
  ;(exigirQueStripeNoCobreUnPlan as jest.Mock).mockImplementation(async () => void orden.push('stripe'))
})

describe('convertDemoVenue con planId (prueba local)', () => {
  // C2 + D8 paradas 6 y 7 «A» (Codex b1b r21–r22): obligaciones → Stripe, y la limpieza sigue con los candados de develop; todo en
  // UNA transacción, sin otra después, y sin el tope ni las filas de las invitaciones.
  it('todo en la limpieza: Stripe → limpia → PRUEBA → CAS; sin transacción aparte, sin el tope ni invitaciones; nadie vuelve solo', async () => {
    const r = await convertir({ planId: 'BASICO_2', ligaToken: 'liga-1' })

    expect(puedeEmpezarPruebaLocal).toHaveBeenCalledWith(expect.objectContaining({ number: 7 }), 'BASICO_2', 'liga-1')
    expect(orden).toEqual(['stripe', 'limpieza', 'prueba', 'cas'])
    expect(exigirQueStripeNoCobreUnPlan).toHaveBeenCalledTimes(1)
    expect(mockCleanDemoData).toHaveBeenCalledWith(VENUE_ID, STAFF_ID, expect.objectContaining({ timeoutExtraMs: 90_000 }))
    // Codex b1b r25 #2: la ficha de quien convierte, con FOR KEY SHARE, ya sin Stripe.
    const claves: string[] = []
    for (const [q] of prismaMock.$queryRaw.mock.calls) claves.push(String((q as { strings?: string[] }).strings ?? q))
    expect(claves.some(q => q.includes('"Staff"') && q.includes('FOR KEY SHARE'))).toBe(true)
    // D8 parada 10 «A»: aparta su reserva después de las obligaciones y antes de Stripe; el recorte del fin del Pro la ve y se repite
    // después (seatReconciliation.service.test.ts).
    const turno = (f: unknown) => (f as jest.Mock).mock.invocationCallOrder[0]
    expect(reservarLaConversion).toHaveBeenCalledWith(prismaMock, VENUE_ID)
    expect(turno(tomarCandadoDeObligaciones)).toBeLessThan(turno(reservarLaConversion))
    expect(turno(reservarLaConversion)).toBeLessThan(turno(exigirQueStripeNoCobreUnPlan))
    // Codex b1b r28 #1, r29 #2–#4: ni las posiciones antes de la limpieza (la limpieza toma las suyas, aquí simulada) ni el tope de
    // usuarios: aceptar, «Activo», «Reenviar» y «Dar sucursales» no esperan a la conversión.
    expect(tomarCandadoDePosiciones).not.toHaveBeenCalled()
    expect(lockSeatCap).not.toHaveBeenCalled()
    // Codex b1b r21: ni una fila de las invitaciones (el borrado de la demo las toma después de la fila del negocio).
    for (const [q] of prismaMock.$queryRaw.mock.calls)
      expect(String((q as { strings?: string[] }).strings ?? q)).not.toMatch(/"Invitation"/)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.venue.updateMany).toHaveBeenCalledWith({
      where: { id: VENUE_ID, status: VenueStatus.TRIAL },
      data: expect.objectContaining({ status: VenueStatus.PENDING_ACTIVATION, kycStatus: 'PENDING_REVIEW' }),
    })
    // D8 (Codex b1b r9 #3): la oferta y el plan decididos ANTES de limpiar viajan a la limpieza, que ya no los vuelve a decidir.
    expect(escribirPruebaLocal).toHaveBeenCalledWith(
      prismaMock,
      VENUE_ID,
      { planId: 'BASICO_2', ligaToken: 'liga-1', staffId: STAFF_ID },
      { vigente: expect.objectContaining({ number: 7 }), plan: expect.objectContaining({ id: 'BASICO_2' }) },
    )
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
    expect(r).toMatchObject({ id: VENUE_ID, pruebaLocal: { id: contrato.id, planId: 'BASICO_2', yaExistia: false } })
  })

  it('🔴 un plan que no pasa la regla → 409 con su código y la demo queda igual (ni limpieza ni transacción)', async () => {
    ;(puedeEmpezarPruebaLocal as jest.Mock).mockReturnValue({ ok: false, codigo: 'PLAN_FUERA_DE_VENTA', mensaje: 'fuera' })
    await expect(convertir({ planId: 'OCULTO_B5', ligaToken: 'mala' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_FUERA_DE_VENTA',
    })
    expect(mockCleanDemoData).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
  })

  it('C2: el plan de la prueba trae tope (la demo era sin límite) → recorta DENTRO de la limpieza con el tope nuevo, leído con tx', async () => {
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(3)
    ;(ajustarEquipoEn as jest.Mock).mockImplementation(async () => (orden.push('recorta'), 0))
    await convertir({ planId: 'BASICO_2' })
    expect(topeDeUsuarios).toHaveBeenCalledWith(VENUE_ID, expect.any(Date), prismaMock)
    expect(ajustarEquipoEn).toHaveBeenCalledWith(prismaMock, VENUE_ID, { cap: 3, sinEsperar: true })
    expect(orden).toEqual(['stripe', 'limpieza', 'prueba', 'cas', 'recorta'])
  })

  // D8 parada 6: el ajuste es de la misma transacción; si falla, la limpieza se deshace entera y no se avisa de documentos.
  it('🔴 el ajuste del equipo falla → el error sube, no se convierte ni se avisa de documentos', async () => {
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(3)
    ;(ajustarEquipoEn as jest.Mock).mockRejectedValueOnce(new Error('se cayó la base'))
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toThrow('se cayó la base')
    const { notifySuperadminsNewKycSubmission } = jest.requireMock('@/services/superadmin/kycReview.service')
    expect(notifySuperadminsNewKycSubmission).not.toHaveBeenCalled()
  })

  it('C2: el plan de la prueba es sin límite → no recorta', async () => {
    await convertir({ planId: 'BASICO_2' })
    expect(ajustarEquipoEn).not.toHaveBeenCalled()
  })

  // C1: ya manda un plan pagado → 409 ANTES de limpiar (la demo queda como estaba).
  it.each(['CLASICO', 'HIBRIDO'])(
    'C1: ya manda un plan %s pagado → 409 PLAN_YA_ACTIVO sin limpiar ni abrir la transacción de la conversión',
    async fuente => {
      ;(planQueManda as jest.Mock).mockResolvedValue({ fuente, planId: 'PRO' })
      prismaMock.venueFeature.findFirst.mockResolvedValue({ id: 'clvf' } as never)
      await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_YA_ACTIVO' })
      expect(orden).toEqual([]) // la revisión va dentro de la limpieza y la deshace: nada se borró
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
      expect(exigirQueStripeNoCobreUnPlan).not.toHaveBeenCalled()
    },
  )

  // D8 (parada 3, «A»): Stripe todavía puede cobrarle un plan (suspendido por un cobro fallido, una compra abierta ya pagada).
  it('🔴 Stripe puede cobrarle un plan → 409 ANTES de limpiar: la demo queda como estaba', async () => {
    ;(exigirQueStripeNoCobreUnPlan as jest.Mock).mockRejectedValueOnce(new ConflictError('con tarjeta', 'PLAN_CLASICO_CON_TARJETA'))
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_CLASICO_CON_TARJETA' })
    expect(orden).toEqual([]) // la limpieza se deshizo antes de borrar
    expect(escribirPruebaLocal).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  // Codex b1b r13 #5: un «no pude ver» de Stripe deja la demo intacta (antes la dejaba limpia y sin convertir).
  it('🔴 Stripe no contesta → 503 y la demo queda como estaba (nada se limpió ni se convirtió)', async () => {
    ;(exigirQueStripeNoCobreUnPlan as jest.Mock).mockRejectedValueOnce(
      new AppError(
        'No pudimos revisar los cobros de este negocio a tiempo. Inténtalo en unos minutos.',
        503,
        true,
        'OBLIGATIONS_UNVERIFIED',
      ),
    )
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ statusCode: 503, code: 'OBLIGATIONS_UNVERIFIED' })
    expect(orden).toEqual([])
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  // Codex b1b r14 #2: si la limpieza ni siquiera arranca, la revisión no corrió: no se convierte (antes se tragaba el error y seguía).
  it('🔴 la limpieza no arranca (sin conexión) → no se convierte ni se escribe la prueba', async () => {
    mockCleanDemoData.mockRejectedValueOnce(new Error('Timed out fetching a new connection from the connection pool'))
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toThrow('Timed out fetching a new connection')
    expect(exigirQueStripeNoCobreUnPlan).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(escribirPruebaLocal).not.toHaveBeenCalled()
  })

  // Codex b1b r16 #6: otra pestaña ya lo convirtió: la revisión de la limpieza no habla con Stripe (no le cierra su liga).
  it('la limpieza encuentra el negocio ya convertido → no revisa Stripe; 409', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ status: VenueStatus.PENDING_ACTIVATION } as never)
    mockCleanDemoData.mockImplementationOnce(async (_v: unknown, _s: unknown, o?: { antesDeLimpiar?: (tx: unknown) => Promise<void> }) => {
      await o?.antesDeLimpiar?.(prismaMock)
      return { skippedReason: 'NOT_DEMO', canalesEnLineaSinTarifa: [] }
    })
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ code: 'VENUE_ALREADY_CONVERTED' })
    expect(exigirQueStripeNoCobreUnPlan).not.toHaveBeenCalled()
  })

  // Codex b1b r16 #5: el reintento de una conversión a medias usa su PRUEBA, aunque la oferta haya cambiado.
  it('🔴 reintento con la PRUEBA ya escrita → no vuelve a decidir la oferta', async () => {
    prismaMock.contratoLocal.findFirst.mockResolvedValue({ ...contrato, tipo: 'PRUEBA', venueId: VENUE_ID } as never)
    ;(puedeEmpezarPruebaLocal as jest.Mock).mockReturnValue({ ok: false, codigo: 'PLAN_FUERA_DE_VENTA', mensaje: 'retirado' })
    ;(escribirPruebaLocal as jest.Mock).mockImplementation(async () => (orden.push('prueba'), { contrato, yaExistia: true }))
    const r = await convertir({ planId: 'BASICO_2' })
    expect(puedeEmpezarPruebaLocal).not.toHaveBeenCalled()
    expect(r).toMatchObject({ pruebaLocal: { id: contrato.id, yaExistia: true } })
  })

  it('REGRESIÓN: sin planId, la limpieza no revisa nada (la conversión de siempre)', async () => {
    await convertir().catch(() => undefined)
    expect(mockCleanDemoData.mock.calls[0]).toHaveLength(2)
    expect(exigirQueStripeNoCobreUnPlan).not.toHaveBeenCalled()
  })

  // R3 (Codex b1b r2 #3): un Pro de prueba o regalado por el SUPERADMIN, sin Stripe, no bloquea la conversión con prueba local.
  it('R3: manda un CLASICO sin Stripe (prueba o regalo del SUPERADMIN) → limpia y convierte con la prueba', async () => {
    ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'CLASICO', planId: 'PRO' })
    const r = await convertir({ planId: 'BASICO_2' })
    expect(orden).toEqual(['stripe', 'limpieza', 'prueba', 'cas'])
    expect(r).toMatchObject({ pruebaLocal: { id: contrato.id, yaExistia: false } })
  })

  // C4 (Codex b1b r1 #4): una respuesta perdida que se reintenta contesta como la primera vez.
  describe('C4: repetir con planId cuando ya no es demo', () => {
    const prueba = { ...contrato, tipo: 'PRUEBA', venueId: VENUE_ID }
    beforeEach(() => {
      prismaMock.venue.findUniqueOrThrow.mockResolvedValue(convertido as never)
    })

    it('ya no es demo y TIENE su PRUEBA → éxito con yaExistia, sin limpiar ni candados', async () => {
      prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE_ID, status: VenueStatus.PENDING_ACTIVATION } as never)
      prismaMock.contratoLocal.findFirst.mockResolvedValue(prueba as never)
      const r = await convertir({ planId: 'BASICO_2' })
      expect(r).toMatchObject({
        id: VENUE_ID,
        canalesEnLineaSinTarifa: [],
        pruebaLocal: { id: contrato.id, planId: 'BASICO_2', yaExistia: true },
      })
      expect(mockCleanDemoData).not.toHaveBeenCalled()
      expect(lockSeatCap).not.toHaveBeenCalled()
      expect(prismaMock.contratoLocal.findFirst.mock.calls[0][0]).toMatchObject({ where: { venueId: VENUE_ID, tipo: 'PRUEBA' } })
    })

    // D8 parada 6: la conversión, la prueba y el ajuste confirmaron juntos; el reintento no tiene nada que terminar.
    it('ya convertida con PRUEBA y el equipo NO cabe → el reintento sólo contesta (el ajuste quedó con la conversión)', async () => {
      prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE_ID, status: VenueStatus.PENDING_ACTIVATION } as never)
      prismaMock.contratoLocal.findFirst.mockResolvedValue(prueba as never)
      ;(topeDeUsuarios as jest.Mock).mockResolvedValue(1)
      prismaMock.staffVenue.count.mockResolvedValue(2 as never)
      const r = await convertir({ planId: 'BASICO_2' })
      expect(r).toMatchObject({ pruebaLocal: { yaExistia: true } })
      expect(ajustarEquipoEn).not.toHaveBeenCalled()
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
    })

    it('ya no es demo y SIN PRUEBA → el 400 de hoy', async () => {
      prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE_ID, status: VenueStatus.PENDING_ACTIVATION } as never)
      await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ statusCode: 400 })
    })

    it('REGRESIÓN: sin planId, ya no es demo → el 400 de hoy aunque tenga PRUEBA', async () => {
      prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE_ID, status: VenueStatus.PENDING_ACTIVATION } as never)
      prismaMock.contratoLocal.findFirst.mockResolvedValue(prueba as never)
      await expect(convertir()).rejects.toMatchObject({ statusCode: 400 })
    })

    it('la limpieza ve que ya no es demo y la otra pestaña dejó su PRUEBA → éxito con yaExistia', async () => {
      mockCleanDemoData.mockResolvedValue({ skippedReason: 'NOT_DEMO', canalesEnLineaSinTarifa: [] })
      prismaMock.contratoLocal.findFirst.mockResolvedValue(prueba as never)
      const r = await convertir({ planId: 'BASICO_2' })
      expect(r).toMatchObject({ pruebaLocal: { id: contrato.id, yaExistia: true } })
    })
  })

  // C5 (Codex b1b r1 #5): pedir la prueba nunca corre el paso de Stripe.
  it('C5: con planId, el servicio no toca Stripe aunque llegue paymentMethodId (el esquema ya lo rechaza)', async () => {
    await convertir({ planId: 'BASICO_2', paymentMethodId: 'pm_test_1' })
    expect(prismaMock.organization.findUnique).not.toHaveBeenCalled()
  })

  it('🔴 la limpieza encuentra el negocio ya convertido al cambiar su estado → 409 y no se convierte', async () => {
    prismaMock.venue.updateMany.mockResolvedValue({ count: 0 } as never)
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ statusCode: 409, code: 'VENUE_ALREADY_CONVERTED' })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  // D8 (parada 5 «A»): la conversión nunca escribe la prueba ni habla con Stripe; sin la de la limpieza, no convierte.
  it('🔴 sin la PRUEBA de la limpieza (no corrió su final) → 409 y no se ajusta nada', async () => {
    mockCleanDemoData.mockImplementationOnce(async () => ({ canalesEnLineaSinTarifa: [] }))
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ statusCode: 409, code: 'VENUE_ALREADY_CONVERTED' })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('la limpieza ve que ya no es demo → 409 sin abrir la transacción de la conversión', async () => {
    mockCleanDemoData.mockResolvedValue({ skippedReason: 'NOT_DEMO', canalesEnLineaSinTarifa: [] })
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ code: 'VENUE_ALREADY_CONVERTED' })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  // R5 (Codex b1b r2 #5): una espera vencida es 409, nunca 500. D8 parada 6: todo va DENTRO de la limpieza, así que se deshace
  // entera: ni prueba, ni conversión, ni aviso de documentos.
  it('🔴 la limpieza se agota esperando (P2028) → 409 COBRO_EN_CURSO y la demo queda como estaba', async () => {
    mockCleanDemoData.mockRejectedValueOnce(Object.assign(new Error('Transaction already closed'), { code: 'P2028' }))
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    expect(orden).toEqual([])
    expect(escribirPruebaLocal).not.toHaveBeenCalled()
    const { notifySuperadminsNewKycSubmission } = jest.requireMock('@/services/superadmin/kycReview.service')
    expect(notifySuperadminsNewKycSubmission).not.toHaveBeenCalled()
  })

  it('si la prueba truena dentro de la limpieza, el error sube y no se convierte', async () => {
    ;(escribirPruebaLocal as jest.Mock).mockRejectedValue(new Error('cambió la oferta'))
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toThrow('cambió la oferta')
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('REGRESIÓN: sin planId, la conversión de siempre (sin regla de prueba ni transacción nueva)', async () => {
    const r = await convertir()
    expect(puedeEmpezarPruebaLocal).not.toHaveBeenCalled()
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(r).toEqual({ ...convertido, canalesEnLineaSinTarifa: [] })
  })
})

describe('convertDemoVenueSchema — planId y ligaToken llegan al servicio', () => {
  const cuerpo = (extra: Record<string, unknown>) => convertDemoVenueSchema.safeParse({ body: { ...documentos, ...extra } })

  it('C5: planId con paymentMethodId → 400 en español', () => {
    const r = cuerpo({ planId: 'BASICO_2', paymentMethodId: 'pm_test_1' })
    expect(r.success).toBe(false)
    expect(!r.success && r.error.issues.map(i => i.message)).toContain('Elige una sola forma de empezar: prueba gratis o tarjeta.')
    expect(cuerpo({ paymentMethodId: 'pm_test_1' }).success).toBe(true)
  })

  it('los conserva cuando son válidos (validateRequest quita lo que el esquema no declara)', () => {
    const r = cuerpo({ planId: 'BASICO_2', ligaToken: 'x'.repeat(64) })
    expect(r.success && r.data.body).toMatchObject({ planId: 'BASICO_2', ligaToken: 'x'.repeat(64) })
  })

  it.each([
    [{ planId: 'basico' }, 'El plan no es válido.'],
    [{ planId: 'A' }, 'El plan no es válido.'],
    [{ ligaToken: '' }, 'La liga no es válida.'],
    [{ ligaToken: 'x'.repeat(65) }, 'La liga no es válida.'],
  ])('rechaza %j en español', (extra, mensaje) => {
    const r = cuerpo(extra)
    expect(r.success).toBe(false)
    expect(!r.success && r.error.issues.map(i => i.message)).toContain(mensaje)
  })
})
