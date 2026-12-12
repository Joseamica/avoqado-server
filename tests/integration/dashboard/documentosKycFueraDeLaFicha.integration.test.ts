/**
 * 🔴 Las ligas del KYC (INE, carátula bancaria…) y posConfig no salen en la ficha de la sucursal (hz:9ec1f8a5:D2).
 *
 * Antes, cualquiera con `venues:read` (casi todo el personal) recibía en `GET /dashboard/venues/:venueId` las ligas públicas
 * de los documentos del dueño. Ahora el omit global las esconde y sólo las piden: la ficha cuando la abre el dueño o un
 * administrador (o el superadmin), «Enviar a revisión» y la revisión del superadmin. Contra base real: el omit global sólo
 * existe en el cliente construido.
 *
 * Correr (base desechable): npx jest --selectProjects=integration --runInBand --ci \
 *   --testPathPattern documentosKycFueraDeLaFicha
 */
import prisma from '@/utils/prismaClient'
import { getVenueById } from '@/services/dashboard/venue.dashboard.service'
import { puedeVerDocumentosKyc, submitKycForReview } from '@/services/dashboard/venueKyc.service'
import { getPendingKycVenues, getVenueKycDetails } from '@/services/superadmin/kycReview.service'

jest.mock('@/services/superadmin/kycReview.service', () => ({
  ...jest.requireActual('@/services/superadmin/kycReview.service'),
  notifySuperadminsNewKycSubmission: jest.fn().mockResolvedValue(undefined),
}))

const DOCS = {
  idDocumentUrl: 'https://example.test/ine.pdf',
  rfcDocumentUrl: 'https://example.test/rfc.pdf',
  comprobanteDomicilioUrl: 'https://example.test/domicilio.pdf',
  caratulaBancariaUrl: 'https://example.test/caratula.pdf',
}

const suf = `kyc-ficha-${process.pid}-${Date.now()}`
let orgId = ''
let venueId = ''
let duenoId = ''
let meseroId = ''

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: suf, email: `${suf}@example.test`, phone: '5500000000' } })).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: suf, slug: suf, entityType: 'PERSONA_FISICA', posConfig: { llave: 'secreta' }, ...DOCS },
    })
  ).id
  const persona = async (rol: 'OWNER' | 'WAITER') => {
    const id = (await prisma.staff.create({ data: { email: `${rol}-${suf}@staff.test`, firstName: rol, lastName: 'KYC', active: true } }))
      .id
    await prisma.staffVenue.create({ data: { staffId: id, venueId, role: rol, active: true, pin: rol === 'OWNER' ? '4821' : '7310' } })
    return id
  }
  duenoId = await persona('OWNER')
  meseroId = await persona('WAITER')
})

afterAll(async () => {
  if (!venueId) return
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { id: { in: [duenoId, meseroId].filter(Boolean) } } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

const ficha = async (userId: string, role: string) =>
  getVenueById(orgId, venueId, { conDocumentosKyc: await puedeVerDocumentosKyc(venueId, { userId, role } as any) })

describe('ligas del KYC y posConfig fuera de la ficha de la sucursal', () => {
  it('🔴 el MESERO recibe la ficha sin las ligas del KYC ni posConfig', async () => {
    const v: Record<string, unknown> = await ficha(meseroId, 'WAITER')
    expect(v.name).toBe(suf)
    for (const campo of [...Object.keys(DOCS), 'posConfig']) expect(v[campo]).toBeUndefined()
  })

  it('el DUEÑO sigue viendo sus documentos (página «Documentos» y el asistente de conversión)', async () => {
    const v: Record<string, unknown> = await ficha(duenoId, 'OWNER')
    expect(v).toMatchObject(DOCS)
    expect(v.posConfig).toBeUndefined() // nadie lo lee
  })

  it('una lectura cualquiera de la sucursal no las trae (omit global)', async () => {
    const v: Record<string, unknown> | null = await prisma.venue.findUnique({ where: { id: venueId } })
    for (const campo of [...Object.keys(DOCS), 'posConfig']) expect(v?.[campo]).toBeUndefined()
  })

  it('🔴 nadie recibe en la ficha el PIN del personal, ni el MESERO ni el DUEÑO (hz:82a72277:D1)', async () => {
    for (const [id, rol] of [
      [meseroId, 'WAITER'],
      [duenoId, 'OWNER'],
    ] as const) {
      const v = (await ficha(id, rol)) as unknown as { staff: Array<Record<string, unknown>> }
      expect(v.staff).toHaveLength(2)
      for (const fila of v.staff) {
        expect(fila).not.toHaveProperty('pin')
        expect(fila.role).toBeDefined() // lo demás de la fila sigue viajando
      }
    }
  })

  it('regresión: el PIN sigue guardado (el login por PIN lo lee pidiéndolo)', async () => {
    const fila = await prisma.staffVenue.findFirst({ where: { venueId, staffId: meseroId }, select: { pin: true } })
    expect(fila?.pin).toBe('7310')
  })

  it('regresión: la revisión del superadmin sigue recibiendo las ligas', async () => {
    const detalle = await getVenueKycDetails(venueId)
    expect(JSON.stringify(detalle)).toContain(DOCS.caratulaBancariaUrl)
  })

  it('regresión: «Enviar a revisión» sigue viendo los documentos subidos (no dice que faltan)', async () => {
    await expect(submitKycForReview(venueId, duenoId, 'OWNER', { userId: duenoId })).resolves.toMatchObject({ kycStatus: 'PENDING_REVIEW' })
  })

  it('regresión: la lista del superadmin sigue trayendo las ligas de lo que está por revisar', async () => {
    const pendientes: Array<Record<string, unknown>> = await getPendingKycVenues()
    expect(pendientes.find(v => v.id === venueId)).toMatchObject(DOCS)
  })
})

describe('Codex r1 de D2: sólo desde la sesión del panel', () => {
  it('🔴 un DUEÑO con sesión de terminal (PIN en la TPV) o del POS no recibe las ligas', async () => {
    expect(await puedeVerDocumentosKyc(venueId, { userId: duenoId, role: 'OWNER', terminalSerialNumber: 'AVQD-123' } as any)).toBe(false)
    expect(await puedeVerDocumentosKyc(venueId, { userId: duenoId, role: 'OWNER', origen: 'POS' } as any)).toBe(false)
  })

  it('🔴 «Ver como» un ADMIN no recibe las ligas', async () => {
    expect(await puedeVerDocumentosKyc(venueId, { userId: duenoId, role: 'OWNER', isImpersonating: true } as any)).toBe(false)
  })

  it('regresión: el mismo DUEÑO desde su panel sí las recibe', async () => {
    expect(await puedeVerDocumentosKyc(venueId, { userId: duenoId, role: 'OWNER', venueId } as any)).toBe(true)
  })
})
