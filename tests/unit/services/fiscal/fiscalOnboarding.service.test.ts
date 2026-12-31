// tests/unit/services/fiscal/fiscalOnboarding.service.test.ts

import {
  provisionEmisor,
  uploadEmisorCsd,
  getEmisorProviderStatus,
  EmisorOnboardingDeps,
} from '../../../../src/services/fiscal/fiscalOnboarding.service'
import { ProviderHttpError } from '../../../../src/services/fiscal/providers/facturapi.provider'
import { BadRequestError, ServiceUnavailableError } from '../../../../src/errors/AppError'
import { readFileSync } from 'fs'
import { join } from 'path'

const emisor = {
  id: 'e1',
  venueId: 'v1',
  legalName: 'X SA',
  regimenFiscal: '601',
  lugarExpedicion: '64000',
  providerOrgId: null,
  csdStatus: 'NONE',
}

function deps(over: Partial<EmisorOnboardingDeps> = {}): EmisorOnboardingDeps {
  return {
    findEmisor: jest.fn().mockResolvedValue(emisor),
    accountProvider: {
      createOrganization: jest.fn().mockResolvedValue({ providerOrgId: 'org1', liveKey: 'sk_live_x', testKey: 'sk_test_x' }),
      updateOrgLegal: jest.fn().mockResolvedValue(undefined),
      uploadCsd: jest.fn().mockResolvedValue({ csdExpiresAt: new Date('2030-01-01') }),
      getOrganizationStatus: jest.fn().mockResolvedValue({ isProductionReady: false, pendingSteps: ['manifiesto'] }),
    } as any,
    updateEmisor: jest.fn().mockImplementation(async (_id, data) => ({ ...emisor, ...data })),
    encryptKey: jest.fn().mockReturnValue('ENC'),
    findVenueLogo: jest.fn().mockResolvedValue(null),
    fetchBytes: jest.fn().mockResolvedValue(Buffer.alloc(0)),
    ...over,
  }
}

// ─── provisionEmisor ─────────────────────────────────────────────────────────

describe('provisionEmisor', () => {
  // El webhook de Facturapi es por organización: se da de alta en cuanto la organización existe.
  it('da de alta el webhook de Facturapi del emisor recién provisionado', async () => {
    const asegurarWebhook = jest.fn().mockResolvedValue({ resultado: 'CREADO' })
    await provisionEmisor({ emisorId: 'e1', expectedVenueId: 'v1' }, deps({ asegurarWebhook }))
    expect(asegurarWebhook).toHaveBeenCalledWith('e1')
  })

  it('un fallo al dar de alta el webhook NO tumba el provisioning (queda la revisión horaria)', async () => {
    const asegurarWebhook = jest.fn().mockRejectedValue(new Error('Facturapi caído'))
    const r = await provisionEmisor({ emisorId: 'e1', expectedVenueId: 'v1' }, deps({ asegurarWebhook }))
    expect(r.providerOrgId).toBe('org1')
  })

  it('creates the org, sets legal info, stores providerOrgId + encrypted key', async () => {
    const d = deps()
    const r = await provisionEmisor({ emisorId: 'e1', expectedVenueId: 'v1' }, d)

    expect(d.accountProvider.createOrganization).toHaveBeenCalled()
    expect(d.accountProvider.updateOrgLegal).toHaveBeenCalledWith(
      expect.objectContaining({ providerOrgId: 'org1', taxSystem: '601', zip: '64000' }),
    )
    const upd = (d.updateEmisor as jest.Mock).mock.calls[0][1]
    expect(upd.providerOrgId).toBe('org1')
    expect(upd.providerKeyEnc).toBe('ENC') // live key encrypted, never plaintext
    expect(r.providerOrgId).toBe('org1')
  })

  it('encrypts the liveKey before persisting — plaintext liveKey never appears in the DB write', async () => {
    const d = deps()
    await provisionEmisor({ emisorId: 'e1', expectedVenueId: 'v1' }, d)

    expect(d.encryptKey).toHaveBeenCalledWith('sk_live_x')
    const upd = (d.updateEmisor as jest.Mock).mock.calls[0][1]
    // The raw liveKey must NOT be stored directly
    expect(upd.providerKeyEnc).toBe('ENC')
    expect(upd).not.toHaveProperty('liveKey')
  })

  it('persists providerOrgId + encrypted key BEFORE updateOrgLegal — a legal-info failure cannot orphan the org', async () => {
    // Real prod failure (2026-09-01): updateOrgLegal rejected, the org id was thrown
    // away, and every retry created ANOTHER orphaned org in the facturapi account.
    const d = deps({
      accountProvider: {
        createOrganization: jest.fn().mockResolvedValue({ providerOrgId: 'org1', liveKey: 'sk_live_x', testKey: 'sk_test_x' }),
        updateOrgLegal: jest.fn().mockRejectedValue(new Error('El campo "name" es requerido.')),
        uploadCsd: jest.fn(),
      } as any,
    })
    await expect(provisionEmisor({ emisorId: 'e1', expectedVenueId: 'v1' }, d)).rejects.toThrow(/name/)
    const upd = (d.updateEmisor as jest.Mock).mock.calls[0][1]
    expect(upd.providerOrgId).toBe('org1')
    expect(upd.providerKeyEnc).toBe('ENC')
  })

  it('retry with an existing providerOrgId reuses the org: no new createOrganization, legal update on the SAME org', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...emisor, providerOrgId: 'org-existing' }) })
    const r = await provisionEmisor({ emisorId: 'e1', expectedVenueId: 'v1' }, d)

    expect(d.accountProvider.createOrganization).not.toHaveBeenCalled()
    expect(d.accountProvider.updateOrgLegal).toHaveBeenCalledWith(expect.objectContaining({ providerOrgId: 'org-existing' }))
    expect(r.providerOrgId).toBe('org-existing')
  })

  it('tenant guard: throws when emisor belongs to another venue', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...emisor, venueId: 'OTHER' }) })
    await expect(provisionEmisor({ emisorId: 'e1', expectedVenueId: 'v1' }, d)).rejects.toThrow(/not found/)
    expect(d.accountProvider.createOrganization).not.toHaveBeenCalled()
  })

  it('tenant guard: throws when emisor is not found (null)', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue(null) })
    await expect(provisionEmisor({ emisorId: 'e1', expectedVenueId: 'v1' }, d)).rejects.toThrow(/not found/)
    expect(d.accountProvider.createOrganization).not.toHaveBeenCalled()
  })
})

// ─── getEmisorProviderStatus ─────────────────────────────────────────────────

describe('getEmisorProviderStatus', () => {
  it('unprovisioned emisor: reports provisioned=false WITHOUT calling the provider', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...emisor, providerOrgId: null }) })
    const r = await getEmisorProviderStatus({ emisorId: 'e1', expectedVenueId: 'v1' }, d)
    expect(r).toEqual({ provisioned: false, isProductionReady: false, pendingSteps: [] })
    expect((d.accountProvider as any).getOrganizationStatus).not.toHaveBeenCalled()
  })

  it('provisioned emisor: asks the PAC for the org status and returns it', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...emisor, providerOrgId: 'org1' }) })
    const r = await getEmisorProviderStatus({ emisorId: 'e1', expectedVenueId: 'v1' }, d)
    expect((d.accountProvider as any).getOrganizationStatus).toHaveBeenCalledWith('org1')
    expect(r).toEqual({ provisioned: true, isProductionReady: false, pendingSteps: ['manifiesto'] })
  })

  it('tenant guard: throws not found when the emisor belongs to another venue', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...emisor, providerOrgId: 'org1', venueId: 'OTHER' }) })
    await expect(getEmisorProviderStatus({ emisorId: 'e1', expectedVenueId: 'v1' }, d)).rejects.toThrow(/not found/)
    expect((d.accountProvider as any).getOrganizationStatus).not.toHaveBeenCalled()
  })
})

// ─── uploadEmisorCsd ─────────────────────────────────────────────────────────

describe('uploadEmisorCsd', () => {
  const provisioned = { ...emisor, providerOrgId: 'org1' }

  it('uploads the CSD and marks the emisor ACTIVE with the expiry', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue(provisioned) })
    const r = await uploadEmisorCsd({ emisorId: 'e1', cerBase64: 'AA==', keyBase64: 'BB==', csdPassword: 'pw', expectedVenueId: 'v1' }, d)

    expect(d.accountProvider.uploadCsd).toHaveBeenCalledWith(
      expect.objectContaining({ providerOrgId: 'org1', cerBase64: 'AA==', keyBase64: 'BB==', csdPassword: 'pw' }),
    )
    const upd = (d.updateEmisor as jest.Mock).mock.calls[0][1]
    expect(upd.csdStatus).toBe('ACTIVE')
    expect(upd.csdExpiresAt).toBeInstanceOf(Date)
    expect(r.csdStatus).toBe('ACTIVE')
  })

  // hz:9d7aece9:D3: sin sello Avoqado no pudo timbrar nada; los meses que cerraron antes los facturó el contador.
  it.each([
    ['🔴 con el PRIMER sello la factura global cuenta desde hoy', 'NONE', true],
    ['🔴 una renovación no la mueve: ahí sí toca recuperar lo que se quedó sin timbrar', 'EXPIRED', false],
    ['control — volver a subir uno vigente tampoco', 'ACTIVE', false],
  ])('%s', async (_caso, csdStatus, cuentaDesdeHoy) => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...provisioned, csdStatus }) })
    await uploadEmisorCsd({ emisorId: 'e1', cerBase64: 'AA==', keyBase64: 'BB==', csdPassword: 'pw', expectedVenueId: 'v1' }, d)
    const upd = (d.updateEmisor as jest.Mock).mock.calls[0][1]
    expect('globalDesde' in upd).toBe(cuentaDesdeHoy)
  })
  it.each([
    ['🔴 prendió la global con el sello YA vencido: cuenta desde que lo renueva', '2026-10-05T18:00:00Z', true],
    ['🔴 la prendió con el sello vigente y venció después: no se mueve, toca recuperar', '2026-09-10T18:00:00Z', false],
    ['control — nunca se prendió', null, false],
  ])('%s', async (_caso, globalDesde, cuentaDesdeHoy) => {
    const vencido = {
      csdStatus: 'ACTIVE',
      csdExpiresAt: new Date('2026-10-01T06:00:00Z'),
      globalDesde: globalDesde && new Date(globalDesde),
    }
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...provisioned, ...vencido }) })
    await uploadEmisorCsd({ emisorId: 'e1', cerBase64: 'AA==', keyBase64: 'BB==', csdPassword: 'pw', expectedVenueId: 'v1' }, d)
    expect('globalDesde' in (d.updateEmisor as jest.Mock).mock.calls[0][1]).toBe(cuentaDesdeHoy)
  })

  it('rejects uploading a CSD before the org is provisioned (providerOrgId null)', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...emisor, providerOrgId: null }) })
    await expect(
      uploadEmisorCsd({ emisorId: 'e1', cerBase64: 'AA==', keyBase64: 'BB==', csdPassword: 'pw', expectedVenueId: 'v1' }, d),
    ).rejects.toThrow(/provision/i)
  })

  it('tenant guard on the emisor', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...provisioned, venueId: 'OTHER' }) })
    await expect(
      uploadEmisorCsd({ emisorId: 'e1', cerBase64: 'AA==', keyBase64: 'BB==', csdPassword: 'pw', expectedVenueId: 'v1' }, d),
    ).rejects.toThrow(/not found/)
  })

  it('tenant guard: throws when emisor is not found (null)', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue(null) })
    await expect(
      uploadEmisorCsd({ emisorId: 'e1', cerBase64: 'AA==', keyBase64: 'BB==', csdPassword: 'pw', expectedVenueId: 'v1' }, d),
    ).rejects.toThrow(/not found/)
  })

  it('csdStatus ACTIVE without null csdExpiresAt when provider returns null expiry', async () => {
    const d = deps({
      findEmisor: jest.fn().mockResolvedValue(provisioned),
      accountProvider: {
        createOrganization: jest.fn(),
        updateOrgLegal: jest.fn(),
        uploadCsd: jest.fn().mockResolvedValue({ csdExpiresAt: null }),
      } as any,
    })
    const r = await uploadEmisorCsd({ emisorId: 'e1', cerBase64: 'AA==', keyBase64: 'BB==', csdPassword: 'pw', expectedVenueId: 'v1' }, d)
    expect(r.csdStatus).toBe('ACTIVE')
  })

  // hz:b0c28cec:D1 — confundir los archivos terminaba en un 500 «Error interno». Cada rechazo de Facturapi (códigos de
  // docs.facturapi.io/docs/getting-started/errors, `OrganizationSettingsErrorCode`) sale como 400 con qué está mal y qué hacer.
  describe('hz:b0c28cec:D1 — el rechazo del CSD dice qué está mal', () => {
    const subir = (d: EmisorOnboardingDeps, cerBase64 = 'AA==') =>
      uploadEmisorCsd({ emisorId: 'e1', cerBase64, keyBase64: 'BB==', csdPassword: 'pw', expectedVenueId: 'v1' }, d)
    const conRechazo = (err: unknown) =>
      deps({
        findEmisor: jest.fn().mockResolvedValue({ ...provisioned, rfc: 'EKU9003173C9' }),
        accountProvider: { uploadCsd: jest.fn().mockRejectedValue(err) } as any,
      })

    it.each([
      ['private_key_password_incorrect', /contraseña no abre ese archivo \.key.*CSD.*no la de tu e\.firma/i],
      ['private_key_certificate_mismatch', /\.cer y el \.key no son del mismo certificado/i],
      ['csd_required', /es tu e\.firma, no tu CSD/i],
      ['certificate_expired', /ya venció/i],
      ['certificate_not_yet_valid', /todavía no está vigente/i],
      ['certificate_files_invalid', /no pudimos leer el \.cer o el \.key/i],
      ['certificate_invalid', /no pudimos leer el \.cer o el \.key/i],
      ['certificate_previous_rfc_mismatch', /de otro RFC/i],
      ['certificate_files_required', /falta el \.cer o el \.key/i],
      ['certificate_file_required', /falta el \.cer o el \.key/i],
      ['private_key_file_required', /falta el \.cer o el \.key/i],
    ])('%s ⇒ 400 con su mensaje claro y el código de Facturapi', async (code, mensaje) => {
      const d = conRechazo(new ProviderHttpError(400, code, 'texto de Facturapi'))
      const err = await subir(d).catch(e => e)
      expect(err).toBeInstanceOf(BadRequestError)
      expect(err.statusCode).toBe(400)
      expect(err.code).toBe(code)
      expect(err.message).toMatch(mensaje)
      expect(d.updateEmisor).not.toHaveBeenCalled()
    })

    it('un 4xx con código que no conocemos ⇒ 400 con el mensaje que dio Facturapi', async () => {
      const d = conRechazo(new ProviderHttpError(422, 'codigo_nuevo', 'El certificado tiene un problema nuevo.'))
      const err = await subir(d).catch(e => e)
      expect(err).toBeInstanceOf(BadRequestError)
      expect(err.message).toBe('El certificado tiene un problema nuevo.')
      expect(err.code).toBe('codigo_nuevo')
    })

    it.each([
      ['una caída del PAC (500)', new ProviderHttpError(500, null, 'Internal error')],
      ['nuestra llave rechazada (401): no es culpa del dueño', new ProviderHttpError(401, 'unauthenticated', 'La API key no es válida')],
      ['demasiadas peticiones (429)', new ProviderHttpError(429, 'rate_limit_exceeded', 'Too many')],
      ['sin red / tiempo agotado', new TypeError('fetch failed')],
    ])('%s ⇒ 503 «no pudimos conectar», nunca un 4xx que culpe al dueño', async (_caso, causa) => {
      const d = conRechazo(causa)
      const err = await subir(d).catch(e => e)
      expect(err).toBeInstanceOf(ServiceUnavailableError)
      expect(err.statusCode).toBe(503)
      expect(err.message).toMatch(/no pudimos conectar con el servicio de facturación/i)
      expect(d.updateEmisor).not.toHaveBeenCalled()
    })

    it('el log de la falla nunca lleva la contraseña ni los archivos', async () => {
      const logger = jest.requireMock('../../../../src/config/logger').default
      logger.error.mockClear()
      const d = conRechazo(new ProviderHttpError(500, null, 'Internal error'))
      await uploadEmisorCsd(
        {
          emisorId: 'e1',
          cerBase64: 'Q0VSLVNFQ1JFVE8=',
          keyBase64: 'S0VZLVNFQ1JFVE8=',
          csdPassword: 'CONTRASENA-SECRETA',
          expectedVenueId: 'v1',
        },
        d,
      ).catch(() => null)
      const lineas = JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls, logger.info.mock.calls])
      expect(logger.error).toHaveBeenCalled()
      expect(lineas).not.toMatch(/CONTRASENA-SECRETA|Q0VSLVNFQ1JFVE8|S0VZLVNFQ1JFVE8/)
    })

    // Facturapi NO revisa que el CSD sea del RFC del emisor: en la primera subida toma el RFC del certificado y lo pone en la
    // organización. Sin este candado, el negocio timbraría con un RFC distinto al que capturó.
    const cerEKU = readFileSync(join(__dirname, '../../../fixtures/cfdi/csd-prueba-sat-EKU9003173C9.cer')).toString('base64')

    it('un CSD de otro RFC ⇒ 400 antes de tocar Facturapi, con los dos RFC y qué hacer', async () => {
      const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...provisioned, rfc: 'URE180429TM6' }) })
      const err = await subir(d, cerEKU).catch(e => e)
      expect(err).toBeInstanceOf(BadRequestError)
      expect(err.code).toBe('csd_rfc_distinto_al_emisor')
      expect(err.message).toBe(
        'Ese CSD es del RFC EKU9003173C9, pero este emisor tiene el RFC URE180429TM6. Sube el CSD de URE180429TM6 o corrige el RFC del emisor.',
      )
      expect(d.accountProvider.uploadCsd).not.toHaveBeenCalled()
    })

    it('control: el CSD del mismo RFC (sin importar mayúsculas ni espacios) sí se sube', async () => {
      const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...provisioned, rfc: ' eku9003173c9 ' }) })
      const r = await subir(d, cerEKU)
      expect(d.accountProvider.uploadCsd).toHaveBeenCalledTimes(1)
      expect(r.csdStatus).toBe('ACTIVE')
    })

    it('control: un .cer que no sabemos leer no se frena aquí; decide Facturapi', async () => {
      const d = deps({ findEmisor: jest.fn().mockResolvedValue({ ...provisioned, rfc: 'URE180429TM6' }) })
      await subir(d, Buffer.from('no es un certificado').toString('base64'))
      expect(d.accountProvider.uploadCsd).toHaveBeenCalledTimes(1)
    })
  })
})

// ─── syncEmisorLogo ──────────────────────────────────────────────────────────
// Testarudo (21-sep-2026): las facturas salían con el nombre en texto porque el logo del venue
// nunca se subía a la organización del PAC. El logo es un paso del onboarding, no un adorno.

import { syncEmisorLogo } from '../../../../src/services/fiscal/fiscalOnboarding.service'

describe('syncEmisorLogo', () => {
  const provisioned = { ...emisor, providerOrgId: 'org1' }
  const logoDeps = (over: Partial<EmisorOnboardingDeps> = {}) =>
    deps({
      findEmisor: jest.fn().mockResolvedValue(provisioned),
      findVenueLogo: jest.fn().mockResolvedValue('https://cdn/venues/testarudo/logo.jpg'),
      fetchBytes: jest.fn().mockResolvedValue(Buffer.from('JPEGBYTES')),
      accountProvider: { ...deps().accountProvider, uploadLogo: jest.fn().mockResolvedValue(undefined) } as any,
      ...over,
    })

  it('baja el logo del venue y lo sube a la organización del PAC', async () => {
    const d = logoDeps()
    const r = await syncEmisorLogo({ emisorId: 'e1', expectedVenueId: 'v1' }, d)
    expect(d.fetchBytes).toHaveBeenCalledWith('https://cdn/venues/testarudo/logo.jpg')
    expect(d.accountProvider.uploadLogo).toHaveBeenCalledWith('org1', Buffer.from('JPEGBYTES'))
    expect(r).toEqual({ synced: true })
  })

  it('sin logo en el venue: no llama al PAC y lo dice', async () => {
    const d = logoDeps({ findVenueLogo: jest.fn().mockResolvedValue(null) })
    const r = await syncEmisorLogo({ emisorId: 'e1', expectedVenueId: 'v1' }, d)
    expect(r).toEqual({ synced: false, reason: 'NO_LOGO' })
    expect(d.accountProvider.uploadLogo).not.toHaveBeenCalled()
  })

  it('emisor sin provisionar: no llama al PAC y lo dice', async () => {
    const d = logoDeps({ findEmisor: jest.fn().mockResolvedValue(emisor) })
    const r = await syncEmisorLogo({ emisorId: 'e1', expectedVenueId: 'v1' }, d)
    expect(r).toEqual({ synced: false, reason: 'NOT_PROVISIONED' })
    expect(d.accountProvider.uploadLogo).not.toHaveBeenCalled()
  })

  it('la subida al PAC tiene TIMEOUT: un uploadLogo que nunca contesta no cuelga el provisioning', async () => {
    const d = logoDeps({ accountProvider: { ...deps().accountProvider, uploadLogo: jest.fn(() => new Promise(() => {})) } as any })
    await expect(syncEmisorLogo({ emisorId: 'e1', expectedVenueId: 'v1', timeoutMs: 30 }, d)).rejects.toThrow(/tiempo/i)
  })

  it('tenant guard: emisor de otro venue → not found, sin tocar el PAC', async () => {
    const d = logoDeps()
    await expect(syncEmisorLogo({ emisorId: 'e1', expectedVenueId: 'OTRO' }, d)).rejects.toThrow(/not found/)
    expect(d.accountProvider.uploadLogo).not.toHaveBeenCalled()
  })
})

describe('provisionEmisor + logo', () => {
  it('al provisionar, sube el logo del venue en el mismo paso (best-effort: un fallo del logo no tumba el provisioning)', async () => {
    const d = deps({
      findVenueLogo: jest.fn().mockResolvedValue('https://cdn/logo.jpg'),
      fetchBytes: jest.fn().mockResolvedValue(Buffer.from('X')),
      accountProvider: { ...deps().accountProvider, uploadLogo: jest.fn().mockRejectedValue(new Error('PAC caído')) } as any,
    })
    const r = await provisionEmisor({ emisorId: 'e1', expectedVenueId: 'v1' }, d)
    expect(r.providerOrgId).toBe('org1')
    expect(d.accountProvider.uploadLogo).toHaveBeenCalledWith('org1', Buffer.from('X'))
  })
})
