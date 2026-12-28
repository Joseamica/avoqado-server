/** hz:39ee10e9:D9 · `change_venue_administrative_status`: qué pasa con quien trabaja ahí y con lo que paga, dicho antes del «sí». */
import { VenueStatus } from '@prisma/client'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { registerVenueAdministrationTools } from '@/mcp/tools/venueAdministration'
import { getValidTransitions } from '@/services/dashboard/superadmin.service'
import { getVenueAdministration, updateVenueStatus } from '@/services/superadmin/venueAdministration.service'
import prisma from '@/utils/prismaClient'
import { type Caso, ensena, type Parte } from '../../../__helpers__/ensenaLoQueGuarda'
import { enZ, laFila, mundoDelAsistente } from './_mundo'

const SUB = 'sub_ensena_sucursal'
const DIA = 24 * 60 * 60
/** Stripe con una sola suscripción, que recuerda lo que se le manda. */
const deStripe = { metadata: {} as Record<string, string>, pause_collection: null as unknown }
const mockMandado = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: {
    subscriptions: {
      retrieve: async () => ({
        id: SUB,
        status: 'active',
        ...deStripe,
        latest_invoice: { id: 'in_1', status: 'paid', amount_paid: 197084, billing_reason: 'subscription_cycle' },
        items: {
          data: [
            { current_period_start: Math.floor(Date.now() / 1000) - DIA, current_period_end: Math.floor(Date.now() / 1000) + 29 * DIA },
          ],
        },
      }),
      update: async (id: string, datos: { metadata: Record<string, string>; pause_collection: unknown }) => {
        mockMandado(id, datos)
        Object.assign(deStripe, { metadata: { ...deStripe.metadata, ...datos.metadata }, pause_collection: datos.pause_collection || null })
      },
    },
  },
}))
jest.mock('@/services/access/inventarioDeObligaciones', () => ({
  ...jest.requireActual('@/services/access/inventarioDeObligaciones'),
  inventarioDeObligaciones: async () => ({ vivas: [{ subscriptionId: SUB }] }),
}))

const mundo = mundoDelAsistente('sucursal', registerVenueAdministrationTools, { isSuperAdmin: true })
let nombre = ''
beforeAll(async () => {
  nombre = (await prisma.venue.findUniqueOrThrow({ where: { id: mundo.m.venueId } })).name
})
beforeEach(() => {
  mockMandado.mockClear()
})

const COMO_SE_LEE: Record<string, string> = {
  ACTIVE: 'Activa',
  SUSPENDED: 'Pausada',
  ADMIN_SUSPENDED: 'Suspendida por Avoqado',
  CLOSED: 'Cerrada',
  PENDING_ACTIVATION: 'Esperando activación',
  TRIAL: 'En prueba',
}
const VUELVE = 'Vuelve a operar: su personal ya puede entrar.'
const SIN_PAPELES = 'Sus documentos siguen sin aprobarse.'
const TARDA = 'y una terminal o tablet que ya estaba abierta puede tardar en dejar de cobrar.'
const PAUSA = [[SUB, { pause_collection: { behavior: 'void' }, metadata: { pausaPorSuspension: expect.any(String) } }]]

/** La sucursal en `desde`, y lo que se espera de pasarla a `status`. */
async function pasar(
  desde: { status: VenueStatus; suspensionReason?: string; stripeCustomerId?: string | null; kycStatus?: 'VERIFIED' },
  status: VenueStatus,
  reason?: string,
) {
  const { venueId, orgId, owner } = mundo.m
  const activa = !NON_OPERATIONAL_VENUE_STATUSES.includes(desde.status)
  await prisma.venue.update({
    where: { id: venueId },
    data: {
      suspensionReason: null,
      stripeCustomerId: null,
      kycStatus: 'NOT_SUBMITTED',
      ...desde,
      active: activa,
      statusChangedAt: null,
      statusChangedBy: null,
    },
  })
  const ficha = await getVenueAdministration(venueId)
  const deja = NON_OPERATIONAL_VENUE_STATUSES.includes(status)
  const suspensionReason = deja ? reason! : status === 'ACTIVE' ? null : ficha.venue.suspensionReason
  const fila = (de: object, a: object): Parte => ({ guarda: { tabla: 'Venue', es: { id: venueId }, de, a } }) as never
  const dice = (texto: string, de: object, a: object) => ({ ...fila(de, a), dice: texto })
  return {
    dice,
    caso: {
      ...mundo,
      conocidos: [venueId, orgId, owner, 1],
      interno: { 'Venue.statusChangedBy': 'quien confirma', 'Venue.statusChangedAt': 'la hora de ahora' } as NonNullable<Caso['interno']>,
      pedir: { venueId, status, expectedUpdatedAt: ficha.venue.updatedAt, ...(reason && { reason }) },
      datos: {
        preview: [{ campo: 'Estado del negocio', anterior: desde.status, nuevo: status }],
        reason: reason ?? null,
        instruction: expect.any(String),
      },
      contesta: ((guardado: Parameters<typeof laFila>[0]) => ({
        ...ficha,
        venue: { ...ficha.venue, status, suspensionReason, updatedAt: enZ(laFila(guardado, 'Venue').updatedAt) },
        allowedStatusTransitions: getValidTransitions(status),
        message: `${nombre} quedó «${COMO_SE_LEE[status]}».${desde.stripeCustomerId ? ' El cobro de su plan se pone al día aparte: aquí todavía no se confirma.' : ''}`,
      })) as Caso['contesta'],
    },
  }
}

ensena(
  'change_venue_administrative_status',
  'pausar una que paga',
  ['venueId', 'expectedUpdatedAt', 'reason', 'status=SUSPENDED'],
  async () => {
    const { dice, caso } = await pasar({ status: 'ACTIVE', stripeCustomerId: 'cus_1' }, 'SUSPENDED', 'No ha pagado')
    return {
      ...caso,
      mensaje: [
        dice(`${nombre} pasa de «Activa» a «Pausada».`, { status: 'ACTIVE' }, { status: 'SUSPENDED' }),
        dice(
          `Deja de operar: sólo sus propietarios y administradores pueden abrir el panel, ${TARDA}`,
          { active: true },
          { active: false },
        ),
        dice('Motivo: «No ha pagado».', { suspensionReason: null }, { suspensionReason: 'No ha pagado' }),
        { dice: 'Si paga un plan, su renovación se detiene y lo que ya pagó se respeta.', regla: 'en Stripe: es lo que se le mandó' },
      ],
      mandado: { leer: () => mockMandado.mock.calls, es: PAUSA },
    }
  },
)

ensena('change_venue_administrative_status', 'reactivar una que pagaba', ['venueId', 'expectedUpdatedAt', 'status=ACTIVE'], async () => {
  Object.assign(deStripe, {
    metadata: { pausaPorSuspension: `${mundo.m.venueId}|${new Date().toISOString()}|` },
    pause_collection: { behavior: 'void' },
  })
  const { dice, caso } = await pasar({ status: 'SUSPENDED', suspensionReason: 'No ha pagado', stripeCustomerId: 'cus_1' }, 'ACTIVE')
  return {
    ...caso,
    mensaje: [
      dice(`${nombre} pasa de «Pausada» a «Activa».`, { status: 'SUSPENDED' }, { status: 'ACTIVE' }),
      dice(VUELVE, { active: false }, { active: true }),
      dice('Se borra el motivo que tenía: «No ha pagado».', { suspensionReason: 'No ha pagado' }, { suspensionReason: null }),
      { dice: SIN_PAPELES, sigueIgual: { tabla: 'Venue', es: { id: mundo.m.venueId, kycStatus: 'NOT_SUBMITTED' } } },
      {
        dice: 'Si pagaba un plan, su renovación sigue mientras no se haya vencido lo que ya pagó; si ya venció, lo tiene que contratar otra vez.',
        regla: 'en Stripe: es lo que se le mandó; vencida, en `cobroDeSucursalSuspendida.test.ts`',
      },
    ],
    mandado: { leer: () => mockMandado.mock.calls, es: [[SUB, { pause_collection: '', metadata: { pausaPorSuspension: '' } }]] },
  }
})

ensena(
  'change_venue_administrative_status',
  'la suspende Avoqado, y no paga nada',
  ['venueId', 'expectedUpdatedAt', 'reason', 'status=ADMIN_SUSPENDED'],
  async () => {
    const { dice, caso } = await pasar({ status: 'ACTIVE' }, 'ADMIN_SUSPENDED', 'Contracargo')
    return {
      ...caso,
      mensaje: [
        dice(`${nombre} pasa de «Activa» a «Suspendida por Avoqado».`, { status: 'ACTIVE' }, { status: 'ADMIN_SUSPENDED' }),
        dice(
          `Deja de operar: sólo sus propietarios y administradores pueden abrir el panel, ${TARDA}`,
          { active: true },
          { active: false },
        ),
        dice('Motivo: «Contracargo».', { suspensionReason: null }, { suspensionReason: 'Contracargo' }),
      ],
    }
  },
)

ensena('change_venue_administrative_status', 'cerrarla', ['venueId', 'expectedUpdatedAt', 'reason', 'status=CLOSED'], async () => {
  const { dice, caso } = await pasar({ status: 'TRIAL' }, 'CLOSED', 'Ya no abre')
  return {
    ...caso,
    mensaje: [
      dice(`${nombre} pasa de «En prueba» a «Cerrada».`, { status: 'TRIAL' }, { status: 'CLOSED' }),
      dice(`Deja de operar: nadie de su equipo puede entrar, ${TARDA}`, { active: true }, { active: false }),
      dice('Motivo: «Ya no abre».', { suspensionReason: null }, { suspensionReason: 'Ya no abre' }),
    ],
  }
})

ensena(
  'change_venue_administrative_status',
  'del alta a esperar su activación',
  ['venueId', 'expectedUpdatedAt', 'status=PENDING_ACTIVATION'],
  async () => {
    const { dice, caso } = await pasar({ status: 'ONBOARDING' }, 'PENDING_ACTIVATION')
    return {
      ...caso,
      mensaje: [dice(`${nombre} pasa de «En alta» a «Esperando activación».`, { status: 'ONBOARDING' }, { status: 'PENDING_ACTIVATION' })],
    }
  },
)

ensena('change_venue_administrative_status', 'del alta a prueba', ['venueId', 'expectedUpdatedAt', 'status=TRIAL'], async () => {
  const { dice, caso } = await pasar({ status: 'ONBOARDING' }, 'TRIAL')
  return { ...caso, mensaje: [dice(`${nombre} pasa de «En alta» a «En prueba».`, { status: 'ONBOARDING' }, { status: 'TRIAL' })] }
})

ensena(
  'change_venue_administrative_status',
  'del alta a operar, con sus documentos aprobados',
  ['venueId', 'expectedUpdatedAt', 'status=ACTIVE'],
  async () => {
    const { dice, caso } = await pasar({ status: 'ONBOARDING', kycStatus: 'VERIFIED' }, 'ACTIVE')
    return { ...caso, mensaje: [dice(`${nombre} pasa de «En alta» a «Activa».`, { status: 'ONBOARDING' }, { status: 'ACTIVE' })] }
  },
)

it('lo que no se puede, no se ofrece: ni el estado que no toca ni suspender sin motivo', async () => {
  const { caso } = await pasar({ status: 'ACTIVE' }, 'SUSPENDED')
  const pedir = (mas: object) => mundo.c.call('change_venue_administrative_status', { ...caso.pedir, ...mas })
  for (const [status, comoSeLlama] of [
    ['ONBOARDING', 'En alta'],
    ['LIVE_DEMO', 'Demo público'],
  ])
    expect(await pedir({ status })).toEqual({ ok: false, error: `${nombre} está «Activa»: no puede pasar a «${comoSeLlama}».` })
  expect(await pedir({})).toMatchObject({ ok: false, needsInput: true, field: 'reason' })
})

it('🔴 otra persona la cambió mientras se leía: no guarda nada', async () => {
  const { caso } = await pasar({ status: 'ACTIVE' }, 'SUSPENDED', 'No ha pagado')
  const v = await mundo.c.call('change_venue_administrative_status', caso.pedir)
  await updateVenueStatus(
    mundo.m.venueId,
    { status: 'CLOSED', reason: 'Ya no abre', expectedUpdatedAt: caso.pedir.expectedUpdatedAt },
    mundo.m.owner,
  )
  // Contesta su texto tal cual («Los datos cambiaron. Vuelve a consultar la ficha…»), que no es JSON.
  const confirmar = { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken }
  await expect(mundo.c.call('change_venue_administrative_status', confirmar)).rejects.toThrow('Los datos')
  expect(await prisma.venue.findUnique({ where: { id: mundo.m.venueId } })).toMatchObject({
    status: 'CLOSED',
    suspensionReason: 'Ya no abre',
  })
})
