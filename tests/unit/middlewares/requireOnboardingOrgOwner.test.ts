/**
 * S7 — la guarda de pertenencia del alta (spec 2026-09-17 § 7.7).
 *
 * 🔴 Lo que impide: leer (o escribir) el alta de OTRA organización. La lectura del progreso
 * devuelve `v2SetupData`, que trae la CLABE del negocio.
 */
import { requireOnboardingOrgOwner, requireOnboardingVenueOwner } from '@/middlewares/requireOnboardingOrgOwner.middleware'
import { prismaMock } from '@tests/__helpers__/setup'

function ctx(authContext: unknown, params: Record<string, string>) {
  const req = { authContext, params } as never
  const next = jest.fn()
  return { req, res: {} as never, next }
}

beforeEach(() => jest.clearAllMocks())

describe('requireOnboardingOrgOwner', () => {
  it('sin token → 401, y NUNCA consulta la base', async () => {
    const { req, res, next } = ctx(undefined, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }))
    expect(prismaMock.staffOrganization.findFirst).not.toHaveBeenCalled()
  })

  it('🔴 OWNER de OTRA organización → 403 ORG_OWNER_REQUIRED', async () => {
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as never)
    const { req, res, next } = ctx({ userId: 'staff-otro', role: 'OWNER' }, { organizationId: 'org-ajena' })

    await requireOnboardingOrgOwner(req, res, next)

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, code: 'ORG_OWNER_REQUIRED' }))
    // La consulta exige las cinco condiciones: quién, cuál organización, fila activa, OWNER y PERSONA activa (hz:0817eb11:D5).
    expect(prismaMock.staffOrganization.findFirst).toHaveBeenCalledWith({
      where: { staffId: 'staff-otro', organizationId: 'org-ajena', isActive: true, role: 'OWNER', staff: { active: true } },
      select: { id: true },
    })
  })

  it('🔴 hz:0817eb11:D5: el dueño dado de baja (Staff.active=false) con su fila de organización viva NO pasa', async () => {
    // La baja no toca la fila `StaffOrganization`: sólo la persona. Con un token todavía vivo, el candado debe preguntarle a la
    // base por la persona, igual que `requireOrgOwner` y `checkOwnerAccess`. El mock imita a la base: sólo contesta si el
    // `where` pide persona activa, y la persona de este caso no lo está.
    prismaMock.staffOrganization.findFirst.mockImplementation((async (args: { where?: { staff?: { active?: boolean } } }) =>
      args?.where?.staff?.active === true ? null : { id: 'so-baja' }) as never)
    const { req, res, next } = ctx({ userId: 'dueno-de-baja', role: 'OWNER' }, { organizationId: 'org-1' })

    await requireOnboardingOrgOwner(req, res, next)

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, code: 'ORG_OWNER_REQUIRED' }))
  })

  it('OWNER activo de ESA organización pasa', async () => {
    prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1' } as never)
    const { req, res, next } = ctx({ userId: 'staff-1', role: 'OWNER' }, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(req, res, next)
    expect(next).toHaveBeenCalledWith()
  })

  it('SUPERADMIN real (fila activa en la base) pasa sin consultar la organización', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'fila-sa' } as never)
    const { req, res, next } = ctx({ userId: 'sa', role: 'SUPERADMIN' }, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(req, res, next)
    expect(next).toHaveBeenCalledWith()
    expect(prismaMock.staffOrganization.findFirst).not.toHaveBeenCalled()
  })

  it('🔴 un token que DICE SUPERADMIN sin fila activa en la base NO pasa (Codex H6)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null as never)
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as never)
    const { req, res, next } = ctx({ userId: 'ex-sa', role: 'SUPERADMIN' }, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }))
  })

  it('🔴 un miembro NO-OWNER de la misma organización también recibe 403', async () => {
    // La consulta filtra por `role: 'OWNER'`, así que la membresía de un empleado no basta.
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as never)
    const { req, res, next } = ctx({ userId: 'cajero', role: 'CASHIER' }, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }))
  })
})

describe('requireOnboardingVenueOwner', () => {
  it('resuelve la organización del local y deja pasar a su OWNER', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-1' } as never)
    prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1' } as never)
    const { req, res, next } = ctx({ userId: 'staff-1', role: 'OWNER' }, { venueId: 'venue-1' })

    await requireOnboardingVenueOwner(req, res, next)
    expect(next).toHaveBeenCalledWith()
  })

  it('🔴 un local que no existe responde 403, no 404: un 404 confirmaría qué ids son reales', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(null as never)
    const { req, res, next } = ctx({ userId: 'staff-1', role: 'OWNER' }, { venueId: 'no-existe' })

    await requireOnboardingVenueOwner(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, code: 'ORG_OWNER_REQUIRED' }))
  })

  it('el local de OTRA organización → 403', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-ajena' } as never)
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as never)
    const { req, res, next } = ctx({ userId: 'staff-1', role: 'OWNER' }, { venueId: 'venue-ajeno' })

    await requireOnboardingVenueOwner(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }))
  })
})

// ─── Auditoría (hallazgo del /full-testing del 25-sep): un 403 del alta no dejaba rastro ─────────
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))
import { logAction } from '@/services/dashboard/activity-log.service'

describe('auditoría de los rechazos del alta', () => {
  function ctxHttp(authContext: unknown, params: Record<string, string>) {
    const req = {
      authContext,
      params,
      method: 'PUT',
      originalUrl: '/api/v1/onboarding/organizations/org-ajena/step/1',
      ip: '1.2.3.4',
      get: () => 'ua',
    } as never
    return { req, res: {} as never, next: jest.fn() }
  }

  const alTerminarLaBitacora = () => new Promise(r => setImmediate(r))

  it('🔴 el 403 de un OWNER ajeno queda en ActivityLog como PERMISSION_DENIED', async () => {
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as never)
    prismaMock.organization.findUnique.mockResolvedValue({ id: 'org-ajena' } as never)
    const { req, res, next } = ctxHttp({ userId: 'staff-otro', role: 'OWNER' }, { organizationId: 'org-ajena' })

    await requireOnboardingOrgOwner(req, res, next)
    await alTerminarLaBitacora()

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }))
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'staff-otro',
        // Codex ronda 7, P2: en la COLUMNA, o la bitácora del negocio atacado no lo muestra.
        organizationId: 'org-ajena',
        action: 'PERMISSION_DENIED',
        entity: 'onboarding',
        data: expect.objectContaining({ reason: 'ORG_OWNER_REQUIRED', organizationId: 'org-ajena', method: 'PUT' }),
      }),
    )
  })

  it('🔴 el 403 por venue ajeno también', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-ajena' } as never)
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as never)
    const { req, res, next } = ctxHttp({ userId: 'staff-otro', role: 'OWNER' }, { venueId: 'v-ajeno' })

    await requireOnboardingVenueOwner(req, res, next)
    await alTerminarLaBitacora()

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PERMISSION_DENIED',
        venueId: 'v-ajeno',
        organizationId: 'org-ajena',
        data: expect.objectContaining({ venueId: 'v-ajeno' }),
      }),
    )
  })

  it('🔴 un id inventado NO va a las columnas (rompería la llave foránea): sólo al detalle', async () => {
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as never)
    prismaMock.organization.findUnique.mockResolvedValue(null as never)
    const { req, res, next } = ctxHttp({ userId: 'staff-otro', role: 'OWNER' }, { organizationId: 'org-inventada' })

    await requireOnboardingOrgOwner(req, res, next)
    await alTerminarLaBitacora()

    const asiento = (logAction as jest.Mock).mock.calls.at(-1)[0]
    expect(asiento.organizationId ?? null).toBeNull()
    expect(asiento.data).toMatchObject({ organizationId: 'org-inventada' })
  })

  // Codex código r2 #3: la `?liga=` de un plan oculto cotiza ese plan mientras siga vigente; en la bitácora va tapada, como en el
  // registro de peticiones (`redactUrlSecrets`). El resto de la URL queda legible.
  it('🔴 r2 #3: un 403 con ?liga= guarda la URL con la liga tapada', async () => {
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as never)
    prismaMock.organization.findUnique.mockResolvedValue({ id: 'org-ajena' } as never)
    const conLiga = (url: string) => {
      const { req, res, next } = ctxHttp({ userId: 'staff-otro', role: 'OWNER' }, { organizationId: 'org-ajena' })
      Object.assign(req, { method: 'GET', originalUrl: url })
      return { req, res, next }
    }
    const a = conLiga('/api/v1/onboarding/organizations/org-ajena/progress?liga=secreto_de_la_liga_123')
    await requireOnboardingOrgOwner(a.req, a.res, a.next)
    await alTerminarLaBitacora()
    const asiento = (logAction as jest.Mock).mock.calls.at(-1)[0]
    expect(asiento.data.path).toBe('/api/v1/onboarding/organizations/org-ajena/progress?liga=%5Bredactado%5D')
    expect(JSON.stringify(asiento)).not.toContain('secreto_de_la_liga_123')

    // Sin query, la URL de siempre.
    const b = conLiga('/api/v1/onboarding/organizations/org-ajena/progress')
    await requireOnboardingOrgOwner(b.req, b.res, b.next)
    await alTerminarLaBitacora()
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data.path).toBe('/api/v1/onboarding/organizations/org-ajena/progress')
  })

  it('sin sesión (401) o con acceso, no se escribe nada', async () => {
    ;(logAction as jest.Mock).mockClear()
    const anon = ctxHttp(undefined, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(anon.req, anon.res, anon.next)
    prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1' } as never)
    const ok = ctxHttp({ userId: 'staff-1', role: 'OWNER' }, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(ok.req, ok.res, ok.next)
    expect(logAction).not.toHaveBeenCalled()
  })
})

describe('hz:9ec1f8a5:D3 · el alta sólo desde el panel de la persona', () => {
  // El progreso del alta trae la CLABE y las ligas del KYC (INE, carátula). Una sesión de aparato abierta por PIN (TPV o POS)
  // o la de la ayuda por WhatsApp es de un aparato compartido: no entra al alta aunque sea del dueño.
  it.each([
    ['TPV (PIN en la terminal)', { terminalSerialNumber: 'AVQD-123' }],
    ['POS (PIN en la tablet)', { origen: 'POS' }],
    ['ayuda por WhatsApp', { venueId: 'support-personal' }],
  ])('🔴 el DUEÑO con sesión de %s → 403 PANEL_SESSION_REQUIRED, sin consultar la organización', async (_n, extra) => {
    prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1' } as never)
    const { req, res, next } = ctx({ userId: 'staff-1', role: 'OWNER', ...extra }, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, code: 'PANEL_SESSION_REQUIRED' }))
    expect(prismaMock.staffOrganization.findFirst).not.toHaveBeenCalled()
  })

  it('🔴 también en las rutas por sucursal (requireOnboardingVenueOwner)', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-1' } as never)
    prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1' } as never)
    const { req, res, next } = ctx({ userId: 'staff-1', role: 'OWNER', terminalSerialNumber: 'AVQD-1' }, { venueId: 'v-1' })
    await requireOnboardingVenueOwner(req, res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, code: 'PANEL_SESSION_REQUIRED' }))
  })

  it('regresión: el mismo DUEÑO desde su panel (con la sucursal en el token) pasa', async () => {
    prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1' } as never)
    const { req, res, next } = ctx({ userId: 'staff-1', role: 'OWNER', venueId: 'v-1' }, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(req, res, next)
    expect(next).toHaveBeenCalledWith()
  })

  it('🔴 Codex r1: un SUPERADMIN que entró por PIN a un aparato tampoco abre el alta', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'fila-sa' } as never)
    for (const extra of [{ terminalSerialNumber: 'AVQD-1' }, { origen: 'POS' }]) {
      const { req, res, next } = ctx({ userId: 'sa', role: 'SUPERADMIN', ...extra }, { organizationId: 'org-1' })
      await requireOnboardingOrgOwner(req, res, next)
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, code: 'PANEL_SESSION_REQUIRED' }))
      const v = ctx({ userId: 'sa', role: 'SUPERADMIN', ...extra }, { venueId: 'v-1' })
      await requireOnboardingVenueOwner(v.req, v.res, v.next)
      expect(v.next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, code: 'PANEL_SESSION_REQUIRED' }))
    }
  })

  it('regresión: el SUPERADMIN real sigue pasando (destraba altas)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'fila-sa' } as never)
    const { req, res, next } = ctx({ userId: 'sa', role: 'SUPERADMIN' }, { organizationId: 'org-1' })
    await requireOnboardingOrgOwner(req, res, next)
    expect(next).toHaveBeenCalledWith()
  })
})
