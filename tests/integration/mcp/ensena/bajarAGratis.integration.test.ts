/** hz:39ee10e9:D9 · `downgrade_venue_to_free`: qué plan termina, cuándo y quién pierde el acceso, con la misma cuenta que hace el recorte. */
import { randomUUID } from 'crypto'
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import prisma from '@/utils/prismaClient'
import { registerSeatTools } from '@/mcp/tools/seats'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { comprobarQueSeDetiene, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { mundoDelAsistente } from './_mundo'

const FIN = new Date('2027-01-05T18:00:00Z')
// Lo conserva mientras no venza: contado desde hoy, o la prueba caduca con el calendario.
const PLAZO = new Date(Date.now() + 10 * 86_400_000)
const DIA_DEL_PLAZO = formatInTimeZone(PLAZO, 'America/Mexico_City', "d 'de' MMMM 'de' yyyy", { locale: es })
const deStripe = { status: 'active', cancelAtPeriodEnd: false }
const mockCancelar = jest.fn()
const mockDejarDeCobrar = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  retrievePlanSubscription: async () => ({
    ...deStripe,
    currentPeriodEnd: FIN,
    createdAt: new Date('2026-06-05T18:00:00Z'),
    hasActiveDiscount: false,
    pausedUntil: null,
    interval: 'month',
    grossAmountCents: 197084,
    descuento: null,
    sinTarjeta: false,
    trialEnd: null,
    noHabraCobro: false,
  }),
  setSubscriptionCancelAtPeriodEnd: async (...a: unknown[]) => {
    mockCancelar(...a)
    deStripe.cancelAtPeriodEnd = a[1] as boolean
  },
  reintentarLaDeudaSola: async (...a: unknown[]) => mockDejarDeCobrar(...a),
}))
/** Un plan de los nuevos, sin tener que comprarlo: sólo lo usa el caso que cruza de un camino al otro. */
const mockElNuevo: { estado: unknown } = { estado: null }
const mockQuitarTarjeta = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => {
  const real = jest.requireActual('@/services/planesLibres/planQueManda')
  return { ...real, estadoDelPlan: (...a: unknown[]) => mockElNuevo.estado ?? real.estadoDelPlan(...a) }
})
jest.mock('@/services/planesLibres/cobroAlVencer/tarjeta.service', () => ({
  ...jest.requireActual('@/services/planesLibres/cobroAlVencer/tarjeta.service'),
  quitarTarjeta: (...a: unknown[]) => mockQuitarTarjeta(...a),
}))
/** Lo que alguien más hace justo después de que la herramienta comprobó lo visto y antes de que el servicio lo guarde. */
let mockEnEseInstante: (() => Promise<unknown>) | null = null
jest.mock('@/services/dashboard/seatReconciliation.service', () => {
  const real = jest.requireActual('@/services/dashboard/seatReconciliation.service')
  return {
    ...real,
    scheduleDowngradeToFree: async (...a: unknown[]) => {
      await mockEnEseInstante?.()
      return real.scheduleDowngradeToFree(...a)
    },
  }
})
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendPlanCancellationEmail: jest.fn() } }))

const mundo = mundoDelAsistente('gratis', (s, scope) => registerSeatTools(s, scope))
const SUB = 'sub_ensena_gratis'
const ids: Record<'owner' | 'ana' | 'bea', string> = { owner: '', ana: '', bea: '' }
let venue = ''
let premium = ''

beforeAll(async () => {
  const { venueId } = mundo.m
  await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: false } })
  venue = (await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).name
  const f = await prisma.feature.upsert({
    where: { code: 'PLAN_PREMIUM' },
    update: {},
    create: { code: 'PLAN_PREMIUM', name: 'Plan Avoqado Premium', category: 'OPERATIONS', monthlyPrice: 1699 },
  })
  premium = f.name
  await prisma.venueFeature.create({
    data: { venueId, featureId: f.id, active: true, monthlyPrice: 1699, stripeSubscriptionId: SUB, startDate: new Date('2026-06-05') },
  })
  for (const quien of ['owner', 'ana', 'bea'] as const)
    ids[quien] = (await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId: mundo.m[quien] } })).id
})
beforeEach(async () => {
  Object.assign(deStripe, { status: 'active', cancelAtPeriodEnd: false })
  mockCancelar.mockClear()
  mockDejarDeCobrar.mockClear()
  await todosDentro()
})
afterEach(async () => {
  mockEnEseInstante = null
  await prisma.invitation.deleteMany({ where: { venueId: mundo.m.venueId } })
})

const todosDentro = async () => {
  await prisma.staffVenue.updateMany({
    where: { venueId: mundo.m.venueId },
    data: { active: true, endDate: null, deactivatedBySeatCap: false },
  })
  await prisma.staffVenue.updateMany({ where: { venueId: mundo.m.venueId, id: { not: ids.owner } }, data: { role: 'WAITER' } })
  await prisma.venue.update({ where: { id: mundo.m.venueId }, data: { pendingSeatReconciliation: null as never, seatCapExempt: false } })
}
const invitar = () =>
  prisma.invitation.create({
    data: {
      email: 'nueva@example.test',
      role: 'WAITER',
      status: 'PENDING',
      token: `d9-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 86_400_000),
      organizationId: mundo.m.orgId,
      venueId: mundo.m.venueId,
      invitedById: mundo.m.owner,
    } as never,
  })
const nombre = () => `${/^plan\b/i.test(premium) ? '' : 'plan '}${premium} de ${venue}`
/** Lo que queda en la base es la elección; el plan termina en Stripe, y por eso se revisa lo que se le mandó. */
const comun = (keepStaffVenueIds: string[]) => ({
  c: mundo.c,
  // Lo que cuesta hoy el plan, sin y con IVA: es de la lista de precios, aquí no se guarda.
  conocidos: [mundo.m.venueId, mundo.m.owner, 1699, 1970.84],
  interno: { 'Venue.pendingSeatReconciliation': 'la elección que ya se dijo, con la hora en que se hizo' },
  pedir: { venueId: mundo.m.venueId, keepStaffVenueIds },
})
const EN_STRIPE = '«mandado»: la suscripción se marca para no renovarse'
const AL_TERMINAR = '«lo que anunció es lo que pasa», abajo'

/** Al terminar contesta cómo quedó el plan, igual que «Tu plan»: sigue siendo el de hoy, y ya no se renueva. */
const elPlanDespues = () => {
  const [price, hasta] = [{ base: 1699, gross: 1970.84, currency: 'MXN' }, FIN.toISOString()]
  return {
    ok: true,
    planState: {
      ...{ hasPlan: true, state: 'canceling', planTier: 'PREMIUM', planName: premium, interval: 'month', price, currentPeriodEnd: hasta },
      ...{ cancelAtPeriodEnd: true, trialEndsAt: null, suspendedAt: null, gracePeriodEndsAt: null, paymentMethod: null },
      ...{ stripeSubscriptionId: SUB, grandfathered: false, retentionOfferEligible: true, pauseOfferEligible: false },
      ...{ trialModality: null, basicPlan: null, basicOffer: null },
      origin: {
        ...{ kind: 'CLASSIC', tier: 'PREMIUM', price, interval: 'month', currentPeriodEnd: hasta, cancelAt: hasta, subscriptionId: SUB },
        ...{ contractId: null, contractRevision: null, paymentIssue: null, discount: null },
      },
    },
  }
}

/** Termina el plan de verdad y dice quién quedó con acceso. */
async function terminar(): Promise<string[]> {
  const fila = { venueId_featureId: { venueId: mundo.m.venueId, featureId: (await laFila()).featureId } }
  await prisma.venueFeature.update({ where: fila, data: { active: false } })
  await executeSeatReconciliation(mundo.m.venueId)
  await prisma.venueFeature.update({ where: fila, data: { active: true } })
  const activos = await prisma.staffVenue.findMany({
    where: { venueId: mundo.m.venueId, active: true },
    include: { staff: true },
  })
  return activos.map(p => `${p.staff.firstName} ${p.staff.lastName}`).sort()
}
const laFila = () => prisma.venueFeature.findFirstOrThrow({ where: { venueId: mundo.m.venueId } })

ensena('downgrade_venue_to_free', 'elige quién se queda', ['venueId', 'keepStaffVenueIds'], async () => ({
  ...comun([ids.owner, ids.ana]),
  mensaje: [
    { dice: `Se cancela el ${nombre()}: lo conservas hasta el 5 de enero de 2027 y ya no se renueva.`, regla: EN_STRIPE },
    {
      dice: 'Si al terminar no tienes otro plan, pasa a Gratis, de 2 usuarios: se quedan owner QA y ana QA; pierden el acceso bea QA y quien agregues después. Los propietarios siempre se quedan: si llega otro y ya no hay lugar, puede ocupar el de alguien más.',
      regla: AL_TERMINAR,
    },
    { dice: 'Nadie se borra: con un plan que tenga lugar los vuelves a activar en Equipo.', regla: AL_TERMINAR },
  ],
  datos: {
    change: {
      label: 'Plan',
      from: 'PREMIUM',
      to: 'FREE (el 5 de enero de 2027)',
      until: FIN.toISOString(),
      keepUsers: 2,
      stay: ['owner QA', 'ana QA'],
      leave: ['bea QA'],
    },
  },
  contesta: elPlanDespues(),
  mandado: { leer: () => mockCancelar.mock.calls, es: [[SUB, true]] },
}))

ensena(
  'downgrade_venue_to_free',
  'el equipo ya cabe: la selección no se usa',
  ['venueId', 'keepStaffVenueIds', 'reason=TOO_EXPENSIVE', 'comment'],
  async () => {
    await prisma.staffVenue.update({ where: { id: ids.bea }, data: { active: false } })
    await invitar()
    const caso = comun([ids.owner])
    return {
      ...caso,
      pedir: { ...caso.pedir, reason: 'TOO_EXPENSIVE', comment: 'Está caro' },
      mensaje: [
        { dice: `Se cancela el ${nombre()}: lo conservas hasta el 5 de enero de 2027 y ya no se renueva.`, regla: EN_STRIPE },
        {
          dice: 'Si al terminar no tienes otro plan, pasa a Gratis, de 2 usuarios: cabe todo tu equipo de hoy (owner QA y ana QA). Si entonces son más, pierde el acceso primero quien lleve más tiempo sin entrar, nunca los propietarios.',
          regla: AL_TERMINAR,
        },
        { dice: 'Las invitaciones pendientes que ya no quepan se cancelan: hoy sería 1 de 1.', regla: AL_TERMINAR },
      ],
      datos: {
        change: {
          label: 'Plan',
          from: 'PREMIUM',
          to: 'FREE (el 5 de enero de 2027)',
          until: FIN.toISOString(),
          keepUsers: 2,
          stay: ['owner QA', 'ana QA'],
          leave: [],
          reason: 'TOO_EXPENSIVE',
          comment: 'Está caro',
        },
      },
      contesta: elPlanDespues(),
      mandado: { leer: () => mockCancelar.mock.calls, es: [[SUB, true, expect.objectContaining({ comment: 'Está caro' })]] },
    }
  },
)

describe('lo que anunció es lo que pasa', () => {
  const pedir = async (keepStaffVenueIds: string[]) => {
    const vista = await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds })
    expect(vista.requiresConfirmation).toBe(true)
    const args = { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }
    expect(await mundo.c.call('downgrade_venue_to_free', args)).toMatchObject({ ok: true })
    return vista
  }

  it('al terminar se queda exactamente quien se dijo, y se cancela la invitación que ya no cabe', async () => {
    await invitar()
    const vista = await pedir([ids.owner, ids.bea])
    expect(vista.message).toContain('se quedan owner QA y bea QA; pierden el acceso ana QA')
    expect(await terminar()).toEqual([...vista.change.stay].sort())
    expect(await prisma.invitation.findMany({ where: { venueId: mundo.m.venueId }, select: { status: true } })).toEqual([
      { status: 'REVOKED' },
    ])
  })

  it('dice cuántas invitaciones se cancelarían hoy, y si caben todas', async () => {
    await invitar()
    await invitar()
    expect((await pedir([ids.owner, ids.bea])).message).toMatch(/se cancelan: hoy serían 2 de 2\.$/)
    await prisma.staffVenue.updateMany({ where: { id: { in: [ids.ana, ids.bea] } }, data: { active: false } })
    await prisma.invitation.deleteMany({ where: { venueId: mundo.m.venueId } })
    await invitar()
    const vista = await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds: [] })
    expect(vista.message).toMatch(/se cancelan: hoy caben todas\.$/)
  })

  it('con dos propietarios, a quien se eligió además no le queda lugar: lo dice', async () => {
    await prisma.staffVenue.update({ where: { id: ids.ana }, data: { role: 'OWNER', startDate: new Date('2026-01-01') } })
    const vista = await pedir([ids.ana, ids.bea])
    expect(vista.message).toContain('se quedan ana QA y owner QA; pierden el acceso bea QA')
    expect(await terminar()).toEqual(['ana QA', 'owner QA'])
  })

  it('sin tope de usuarios (cliente de antes de los planes) nadie pierde el acceso', async () => {
    await prisma.venue.update({ where: { id: mundo.m.venueId }, data: { seatCapExempt: true } })
    const vista = await pedir([ids.owner, ids.ana])
    expect(vista.message).toContain('tu equipo no cambia, porque este negocio no tiene tope de usuarios.')
    expect(await terminar()).toEqual(['ana QA', 'bea QA', 'owner QA'])
    expect(vista.change).toMatchObject({ keepUsers: 3, leave: [] })
  })
})

it('debiendo un pago: ya no se intenta cobrar y dice hasta cuándo lo conserva', async () => {
  const { id } = await laFila()
  await prisma.venueFeature.update({ where: { id }, data: { endDate: PLAZO, gracePeriodEndsAt: PLAZO } })
  deStripe.status = 'past_due'
  const vista = await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds: [ids.owner, ids.ana] })
  expect(vista.message).toContain(
    `Se cancela el ${nombre()} y ya no se intentará cobrar el pago pendiente: lo conservas hasta el ${DIA_DEL_PLAZO}.`,
  )
  expect(vista.change).toMatchObject({ to: `FREE (el ${DIA_DEL_PLAZO})`, until: PLAZO.toISOString() })
  await mundo.c.call('downgrade_venue_to_free', {
    ...vista.confirmationArguments,
    confirm: true,
    confirmationToken: vista.confirmationToken,
  })
  expect(mockDejarDeCobrar).toHaveBeenCalledWith(SUB, false)
  expect((await laFila()).endDate).toEqual(PLAZO)
  await prisma.venueFeature.update({ where: { id }, data: { endDate: null, gracePeriodEndsAt: null } })
})

it('cancelado y debiendo: la fecha es la de su plazo para pagar, no la del periodo', async () => {
  const { id } = await laFila()
  await prisma.venueFeature.update({ where: { id }, data: { endDate: PLAZO, gracePeriodEndsAt: PLAZO } })
  Object.assign(deStripe, { status: 'past_due', cancelAtPeriodEnd: true })
  const vista = await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds: [ids.owner, ids.ana] })
  await prisma.venueFeature.update({ where: { id }, data: { endDate: null, gracePeriodEndsAt: null } })
  expect(vista.message).toContain(`El ${nombre()} ya estaba cancelado y termina el ${DIA_DEL_PLAZO}.`)
  expect(vista.change.until).toBe(PLAZO.toISOString())
})

it('un propietario que llega después se queda, en el lugar de otra persona', async () => {
  const pedido = { venueId: mundo.m.venueId, keepStaffVenueIds: [ids.owner, ids.ana] }
  const vista = await mundo.c.call('downgrade_venue_to_free', pedido)
  await mundo.c.call('downgrade_venue_to_free', {
    ...vista.confirmationArguments,
    confirm: true,
    confirmationToken: vista.confirmationToken,
  })
  await prisma.staffVenue.update({ where: { id: ids.bea }, data: { role: 'OWNER' } })
  expect(await terminar()).toEqual(['bea QA', 'owner QA'])
})

it('un propietario más, con lugar libre: se queda sin quitarle el suyo a nadie', async () => {
  const vista = await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds: [ids.owner] })
  expect(vista.message).toContain('se queda owner QA; pierden el acceso ana QA, bea QA y quien agregues después.')
  await mundo.c.call('downgrade_venue_to_free', {
    ...vista.confirmationArguments,
    confirm: true,
    confirmationToken: vista.confirmationToken,
  })
  await prisma.staffVenue.update({ where: { id: ids.bea }, data: { role: 'OWNER' } })
  expect(await terminar()).toEqual(['bea QA', 'owner QA'])
})

describe('con un plan de los nuevos («Tu plan»): la regla y cómo está hoy', () => {
  const basico = { fuente: 'HIBRIDO', planId: 'BASICO_2', planName: 'Básico' }
  const vista = async (estado: object, seatCapExempt = false) => {
    await prisma.venue.update({ where: { id: mundo.m.venueId }, data: { conContratosNuevos: true, seatCapExempt } })
    const ob = { id: 'c1', revision: 1, planId: 'BASICO_2', ofertaNumero: 2, sigueHasta: null }
    mockElNuevo.estado = { manda: basico, ...estado, obligacion: { ...ob, ...(estado as { obligacion?: object }).obligacion } }
    return (await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds: [] })).message as string
  }
  afterEach(async () => {
    mockElNuevo.estado = null
    await prisma.venue.update({ where: { id: mundo.m.venueId }, data: { conContratosNuevos: false } })
  })

  it('sobra gente hoy: quién, por qué orden y hasta cuándo llega lo pagado', async () => {
    await invitar()
    const m = await vista({ obligacion: { sigueHasta: new Date('2027-01-05T06:00:00Z') } })
    expect(m).toMatch(/; lo que ya pagó se respeta: hoy llega hasta el 4 de enero de 2027\. Con este plan no se elige quién se queda: /)
    const van = m.match(
      /Sin otro plan caben 2: con tu equipo de hoy \(3 personas y 1 invitación pendiente\) perdería el acceso (\w+ QA) y se cancelaría 1 invitación\./,
    )
    // Y al terminar es esa misma persona.
    await prisma.venue.update({ where: { id: mundo.m.venueId }, data: { conContratosNuevos: false } })
    expect(await terminar()).toEqual(['ana QA', 'bea QA', 'owner QA'].filter(p => p !== van![1]))
  })

  // «Quitar tarjeta» en el panel ya había guardado una elección: vale hasta que se vuelva a pagar, también si ahora lo quita el asistente.
  it.each([
    ['sigue vigente: se quedan los de esa elección, no los que entraron más recientemente', 0, ['ana QA', 'owner QA']],
    ['ya se pagó después de elegir: vuelve a decidir el orden', -1, ['bea QA', 'owner QA']],
  ])('había elegido quién se queda y %s', async (_caso, pagos, quedan) => {
    await prisma.staff.update({ where: { id: mundo.m.bea }, data: { lastLoginAt: new Date() } })
    await prisma.venue.update({
      where: { id: mundo.m.venueId },
      data: { pendingSeatReconciliation: { keepStaffVenueIds: [ids.owner, ids.ana], scheduledFor: '', createdAt: '', ligadaA: { pagos } } },
    })
    const m = await vista({})
    expect(m).toContain(
      pagos === 0
        ? 'Ya habías elegido quién se queda y así sigue: al terminar se quedan owner QA y ana QA, y quien no esté ahí pierde el acceso, nunca los propietarios.'
        : 'Con este plan no se elige quién se queda: ',
    )
    expect(m).toContain(`con tu equipo de hoy (3 personas) perdería el acceso ${pagos === 0 ? 'bea' : 'ana'} QA.`)
    await prisma.venue.update({ where: { id: mundo.m.venueId }, data: { conContratosNuevos: false } })
    expect(await terminar()).toEqual(quedan)
    await prisma.staff.update({ where: { id: mundo.m.bea }, data: { lastLoginAt: null } })
  })

  it('cabe el equipo y no la invitación: dice que se cancela y que hay que volver a mandarla', async () => {
    await prisma.staffVenue.update({ where: { id: ids.bea }, data: { active: false } })
    await invitar()
    expect(await vista({})).toMatch(
      /con tu equipo de hoy \(2 personas y 1 invitación pendiente\) se cancelaría 1 invitación\. Nadie se borra: los vuelves a activar en Equipo; una invitación cancelada se tiene que volver a mandar\.$/,
    )
    await prisma.venue.update({ where: { id: mundo.m.venueId }, data: { conContratosNuevos: false } })
    expect(await terminar()).toEqual(['ana QA', 'owner QA'])
    expect(await prisma.invitation.count({ where: { venueId: mundo.m.venueId, status: 'REVOKED' } })).toBe(1)
  })

  it('hoy caben todos, y otro plan manda encima o ninguno', async () => {
    await prisma.staffVenue.update({ where: { id: ids.bea }, data: { active: false } })
    expect(await vista({ manda: { fuente: 'LOCAL', planId: 'PREMIUM_2', planName: 'Premium' } })).toMatch(
      / se respeta\. Hoy usas el plan Premium\. .* Sin otro plan caben 2: con tu equipo de hoy \(2 personas\) nadie lo perdería\./,
    )
    expect(await vista({ manda: { fuente: 'NINGUNO', planId: 'FREE', planName: 'Gratis' } })).toContain(' Hoy no tienes un plan activo. ')
  })

  it('sin tope de usuarios: su equipo no cambia', async () => {
    expect(await vista({}, true)).toMatch(/ se respeta\. Tu equipo no cambia, porque este negocio no tiene tope de usuarios\.$/)
  })
})

it('sin permiso de ver al equipo: cuántas personas, no quiénes', async () => {
  const { m } = mundo
  const scope = { ...(await resolveScope(m.owner, m.orgId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
  scope.perVenueAccess.set(m.venueId, {
    ...scope.perVenueAccess.get(m.venueId)!,
    role: 'ADMIN',
    corePermissions: ['billing:subscriptions:manage'],
  } as never)
  const c = await conectarPorElCatalogo(s => registerSeatTools(s, scope), scope)
  try {
    const v = await c.call('downgrade_venue_to_free', { venueId: m.venueId, keepStaffVenueIds: [ids.owner, ids.ana] })
    expect(v.message).toContain('se quedan 2 personas; pierden el acceso 1 persona y quien agregues después.')
    expect(v.change).toMatchObject({ keepUsers: 2, stay: ['2 personas'], leave: ['1 persona'] })
    expect(JSON.stringify(v)).not.toMatch(/(ana|bea) QA/)
  } finally {
    await c.close()
  }
})

it('ya estaba cancelado: no dice que lo cancela otra vez', async () => {
  deStripe.cancelAtPeriodEnd = true
  const vista = await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds: [ids.owner, ids.ana] })
  expect(vista.message).toContain(`El ${nombre()} ya estaba cancelado y termina el 5 de enero de 2027.`)
})

it('🔴 si cambia el equipo mientras se lee, no se programa nada', async () => {
  await prisma.staffVenue.update({ where: { id: ids.bea }, data: { active: false } })
  await comprobarQueSeDetiene(mundo.c, 'downgrade_venue_to_free', {
    pedir: { venueId: mundo.m.venueId, keepStaffVenueIds: [] },
    entretanto: async () => {
      await prisma.staffVenue.update({ where: { id: ids.ana }, data: { active: false } })
      await prisma.staffVenue.update({ where: { id: ids.bea }, data: { active: true } })
    },
  })
  expect(mockCancelar).not.toHaveBeenCalled()
})

it.each([
  ['reactivan a otra persona: no guarda una selección que se dijo que no se usaba', { bea: true }],
  ['el negocio ya tiene otra suscripción: no cancela la que nadie vio', { suscripcion: 'sub_otra' }],
])('🔴 en el instante del sí, %s', async (_caso, cambia) => {
  await prisma.staffVenue.update({ where: { id: ids.bea }, data: { active: false } })
  const { id } = await laFila()
  const vista = await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds: [ids.owner] })
  expect(vista.message).toContain('cabe todo tu equipo de hoy (owner QA y ana QA)')
  mockEnEseInstante = () =>
    'bea' in cambia
      ? prisma.staffVenue.update({ where: { id: ids.bea }, data: { active: true } })
      : prisma.venueFeature.update({ where: { id }, data: { stripeSubscriptionId: cambia.suscripcion } })
  const contesta = await mundo.c.call('downgrade_venue_to_free', {
    ...vista.confirmationArguments,
    confirm: true,
    confirmationToken: vista.confirmationToken,
  })
  await prisma.venueFeature.update({ where: { id }, data: { stripeSubscriptionId: SUB } })
  expect(contesta).toMatchObject({ ok: false, stale: true })
  expect(mockCancelar).not.toHaveBeenCalled()
  expect((await prisma.venue.findUniqueOrThrow({ where: { id: mundo.m.venueId } })).pendingSeatReconciliation).toBeNull()
})

it('cambia el puesto de alguien y se quedan los mismos: la confirmación sigue sirviendo', async () => {
  const vista = await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds: [ids.owner, ids.ana] })
  await prisma.staffVenue.update({ where: { id: ids.ana }, data: { role: 'CASHIER' } })
  expect(
    await mundo.c.call('downgrade_venue_to_free', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    }),
  ).toMatchObject({ ok: true })
})

it('🔴 contrató un plan nuevo entre la vista previa y el sí: no detiene ese cobro', async () => {
  const conPlanNuevo = (conContratosNuevos: boolean) =>
    prisma.venue.update({ where: { id: mundo.m.venueId }, data: { conContratosNuevos } })
  try {
    await comprobarQueSeDetiene(mundo.c, 'downgrade_venue_to_free', {
      pedir: { venueId: mundo.m.venueId, keepStaffVenueIds: [ids.owner, ids.ana] },
      entretanto: async () => {
        mockElNuevo.estado = { manda: { fuente: 'HIBRIDO', planName: 'Básico' }, obligacion: { id: 'c1', revision: 1, planId: 'BASICO_2' } }
        await conPlanNuevo(true)
      },
    })
    expect(mockQuitarTarjeta).not.toHaveBeenCalled()
  } finally {
    mockElNuevo.estado = null
    await conPlanNuevo(false)
  }
})

it.each([
  ['sin elegir', [], 'Debes elegir hasta 2 usuarios que conservarán su acceso.'],
  ['sin el propietario', ['ana'], 'El propietario debe conservar su acceso. Inclúyelo en la selección.'],
])('%s: lo dice en vez de pedir el sí', async (_caso, quienes, error) => {
  const keepStaffVenueIds = (quienes as Array<keyof typeof ids>).map(q => ids[q])
  expect(await mundo.c.call('downgrade_venue_to_free', { venueId: mundo.m.venueId, keepStaffVenueIds })).toEqual({ ok: false, error })
})
