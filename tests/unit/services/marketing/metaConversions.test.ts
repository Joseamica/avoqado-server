/**
 * Lo puro de la Conversions API de Meta (hz:456f47b2:D2): el hash con los ejemplos oficiales de Meta, el `fbc`, el evento
 * armado, la configuración y el envío con un `fetch` simulado. Nunca se manda nada a Meta.
 * La selección de los hitos contra Postgres vive en `tests/integration/marketing/metaConversions.integration.test.ts`.
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import {
  buildEvent,
  fbcFrom,
  hashEmail,
  hashPhone,
  metaConfig,
  runMetaConversions,
  sendToMeta,
  type MetaConfig,
} from '@/services/marketing/metaConversions.service'

const cfg: MetaConfig = { token: 'TOKEN-SECRETO', datasetId: '986897617411127', desde: new Date('2026-12-18T00:00:00Z') }

describe('hash de los datos de la persona (ejemplos oficiales de Meta)', () => {
  it('correo: sin espacios y en minúsculas, y el SHA-256 de Meta', () => {
    // developers.facebook.com/docs/marketing-api/conversions-api/parameters/customer-information-parameters
    expect(hashEmail(' John_Smith@gmail.com ')).toBe('62a14e44f765419d10fea99367361a727c12365e2520f32218d505ed9aa0f62f')
  })

  it('teléfono: código de país sin «+» ni símbolos, y el SHA-256 de Meta', () => {
    expect(hashPhone('+1 (650) 555-1212')).toBe('e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176')
  })

  it('un celular mexicano de 10 dígitos lleva el 52 delante', () => {
    expect(hashPhone('55 1234 5678')).toBe(hashPhone('+52 55 1234 5678'))
    expect(hashPhone('5512345678')).toBe(require('crypto').createHash('sha256').update('525512345678').digest('hex'))
  })

  it('lo que no es correo ni teléfono no se manda', () => {
    expect(hashEmail('')).toBeNull()
    expect(hashEmail('sin-arroba')).toBeNull()
    expect(hashPhone('')).toBeNull()
    expect(hashPhone('123')).toBeNull()
  })
})

describe('fbc', () => {
  it('fb.1.<ms en que se vio el fbclid>.<fbclid tal cual, con sus mayúsculas>', () => {
    expect(fbcFrom('IwAR2xYz_AbC', new Date('2026-12-18T10:00:00.123Z'))).toBe('fb.1.1797588000123.IwAR2xYz_AbC')
  })

  it('sin fbclid no hay fbc', () => {
    expect(fbcFrom(null, new Date())).toBeUndefined()
    expect(fbcFrom('  ', new Date())).toBeUndefined()
  })
})

describe('el evento', () => {
  const base = {
    organizationId: 'cmorg000000000000000000001',
    eventTime: new Date('2026-12-18T10:00:00.900Z'),
    emails: ['Duena@Ejemplo.mx', 'duena@ejemplo.mx '],
    phones: ['5512345678', '+52 55 1234 5678'],
    fbclid: 'IwAR2xYz',
    firstSeenAt: new Date('2026-12-17T09:00:00Z'),
  }

  it('Cuenta creada: hora en segundos, event_id fijo, sin repetidos y sin datos en claro', () => {
    const e = buildEvent({ ...base, event: 'CompleteRegistration' })
    expect(e).toEqual({
      event_name: 'CompleteRegistration',
      event_time: 1797588000,
      event_id: 'CompleteRegistration:cmorg000000000000000000001',
      action_source: 'system_generated',
      user_data: {
        em: [hashEmail('duena@ejemplo.mx')],
        ph: [hashPhone('5512345678')],
        external_id: require('crypto').createHash('sha256').update('cmorg000000000000000000001').digest('hex'),
        fbc: 'fb.1.1797498000000.IwAR2xYz',
      },
    })
    expect(JSON.stringify(e)).not.toMatch(/ejemplo\.mx|5512345678/i)
  })

  it('Pago: valor en pesos y moneda', () => {
    const e = buildEvent({ ...base, event: 'Subscribe', value: 1158.84, currency: 'MXN' })
    expect(e.custom_data).toEqual({ value: 1158.84, currency: 'MXN' })
  })

  it('sin correo, teléfono ni fbclid: sólo el id externo', () => {
    const e = buildEvent({ ...base, event: 'PrimeraVenta', emails: [], phones: [''], fbclid: null })
    expect(Object.keys(e.user_data)).toEqual(['external_id'])
    expect(e.custom_data).toBeUndefined()
  })
})

describe('configuración', () => {
  it('sin token: apagado, con la razón', () => {
    expect(metaConfig({ META_CAPI_DESDE: '2026-12-18T00:00:00Z' })).toEqual({ off: expect.stringContaining('META_CAPI_ACCESS_TOKEN') })
  })

  it('sin fecha de arranque (o inválida): apagado, para no mandar el histórico', () => {
    expect(metaConfig({ META_CAPI_ACCESS_TOKEN: 'x' })).toEqual({ off: expect.stringContaining('META_CAPI_DESDE') })
    // Un día que no existe se correría solo (31-nov → 30-nov UTC) y una fecha sin hora ni zona depende de quién la lea.
    for (const malo of ['mañana', '2026-11-31T00:00:00Z', '2026-02-30T00:00:00-06:00', '2026-12-18', '2026-12-18T00:00:00']) {
      expect([malo, metaConfig({ META_CAPI_ACCESS_TOKEN: 'x', META_CAPI_DESDE: malo })]).toEqual([
        malo,
        { off: expect.stringContaining('META_CAPI_DESDE') },
      ])
    }
  })

  it('con los dos: el dataset de siempre y el código de prueba si lo hay', () => {
    expect(metaConfig({ META_CAPI_ACCESS_TOKEN: ' t ', META_CAPI_DESDE: '2026-12-18T00:00:00-06:00' })).toEqual({
      token: 't',
      datasetId: '986897617411127',
      desde: new Date('2026-12-18T06:00:00Z'),
    })
    expect(
      metaConfig({
        META_CAPI_ACCESS_TOKEN: 't',
        META_CAPI_DESDE: '2026-12-18T00:00:00Z',
        META_DATASET_ID: '123',
        META_CAPI_TEST_EVENT_CODE: 'TEST1',
      }),
    ).toMatchObject({ datasetId: '123', testEventCode: 'TEST1' })
  })
})

describe('el envío', () => {
  const event = buildEvent({
    event: 'PrimeraVenta',
    organizationId: 'org1',
    eventTime: new Date('2026-12-18T10:00:00Z'),
    emails: [],
    phones: [],
    fbclid: null,
    firstSeenAt: new Date(),
  })

  it('POST al dataset, con el token en el cuerpo y nunca en la URL', async () => {
    const fetchImpl = jest.fn(async () => new Response(JSON.stringify({ events_received: 1 }), { status: 200 }))
    await sendToMeta({ ...cfg, testEventCode: 'TEST1' }, event, fetchImpl as unknown as typeof fetch)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://graph.facebook.com/v27.0/986897617411127/events')
    expect(url).not.toContain('TOKEN')
    expect(init.method).toBe('POST')
    const body = new URLSearchParams(String(init.body))
    expect(body.get('access_token')).toBe('TOKEN-SECRETO')
    expect(body.get('test_event_code')).toBe('TEST1')
    expect(JSON.parse(body.get('data') as string)).toEqual([event])
  })

  it('un error de Meta truena con su mensaje y sin el token', async () => {
    const fetchImpl = jest.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token TOKEN-SECRETO', code: 190 } }), { status: 400 }),
    )
    await expect(sendToMeta(cfg, event, fetchImpl as unknown as typeof fetch)).rejects.toThrow(/400.*Invalid OAuth/)
    await expect(sendToMeta(cfg, event, fetchImpl as unknown as typeof fetch)).rejects.not.toThrow(/TOKEN-SECRETO/)
  })

  it('una respuesta que no es JSON también es error', async () => {
    const fetchImpl = jest.fn(async () => new Response('<html>502</html>', { status: 502 }))
    await expect(sendToMeta(cfg, event, fetchImpl as unknown as typeof fetch)).rejects.toThrow(/502/)
  })
})

describe('apagado', () => {
  it('sin token no lee la base ni manda nada, y lo dice una sola vez en el log', async () => {
    const fetchImpl = jest.fn()
    jest.mocked(logger.info).mockClear()
    jest.mocked(prisma.$queryRaw).mockClear()
    jest.mocked(prisma.crmTeam.findUnique).mockClear()
    for (let i = 0; i < 2; i++) {
      await expect(runMetaConversions({ env: {}, fetchImpl: fetchImpl as unknown as typeof fetch })).resolves.toEqual({ mandados: 0 })
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(prisma.$queryRaw).not.toHaveBeenCalled()
    expect(prisma.crmTeam.findUnique).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(jest.mocked(logger.info).mock.calls[0][0]).toMatch(/Apagado: falta META_CAPI_ACCESS_TOKEN/)
  })

  it('un token que cae en el límite del texto recortado no se guarda a medias', async () => {
    const event = buildEvent({
      event: 'PrimeraVenta',
      organizationId: 'org1',
      eventTime: new Date(),
      emails: [],
      phones: [],
      fbclid: null,
      firstSeenAt: new Date(),
    })
    const largo = 'x'.repeat(290) + 'TOKEN-SECRETO' + 'y'.repeat(20)
    const fetchImpl = jest.fn(async () => new Response(largo, { status: 500 }))
    await expect(sendToMeta(cfg, event, fetchImpl as unknown as typeof fetch)).rejects.toThrow(/x{290}<tok/)
    await expect(sendToMeta(cfg, event, fetchImpl as unknown as typeof fetch)).rejects.not.toThrow(/TOKEN-SEC/)
  })
})
