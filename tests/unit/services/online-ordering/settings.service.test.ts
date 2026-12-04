import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import { isWithinHours } from '@/services/online-ordering/hours'
import { cardOnlineAvailable } from '@/services/online-ordering/card/merchant'
import { settingsPatchBody } from '@/schemas/online-ordering.schema'
import { guardadoVivo, guardadoVivoWhere } from '@/services/online-ordering/alLlegar/vivo'
import { cumpleWhere } from '@tests/__helpers__/baseEnMemoria'
import {
  AL_LLEGAR_CERRADOS_VISIBLES_MS,
  AL_LLEGAR_SENAL_VENTANA_MS,
  FOLIO_DEVICE_WINDOW_MS,
  MAX_AL_LLEGAR_PER_PHONE,
  MAX_AL_LLEGAR_PER_VENUE,
  ONLINE_ORDERS_AL_LLEGAR_HEADER,
} from '@/services/online-ordering/constants'
import {
  buildVenueContact,
  DEFAULT_CONFIG,
  getSettings,
  pauseOnlineOrdering,
  storeRequirements,
  updateSettings,
} from '@/services/online-ordering/settings.service'

const row = (o: Record<string, unknown> = {}) => ({
  id: 'set1',
  venueId: 'v1',
  enabled: true,
  minOrderAmount: new Prisma.Decimal('50.00'),
  defaultPrepMinutes: 20,
  acceptsPayAtPickup: true,
  manualPause: false,
  pausedUntil: null,
  hours: null,
  lastInboxPollAt: null,
  requiresAcceptance: true,
  lastToPayPollAt: null,
  ...o,
})

const dia = (enabled: boolean, open = '09:00', close = '18:00') => ({ enabled, ranges: enabled ? [{ open, close }] : [] })
const semana = () => ({
  monday: dia(true),
  tuesday: dia(true),
  wednesday: dia(true),
  thursday: dia(true),
  friday: dia(true),
  saturday: dia(true, '10:00', '14:00'),
  sunday: dia(false),
})

/** Un negocio con domicilio, teléfono y aviso de privacidad PUBLICADO (una versión propia, no la plantilla). */
const VENUE_COMPLETO = { name: 'Flautas', address: 'Av. Coyoacán 123', city: 'CDMX', state: 'CDMX', zipCode: '04000', phone: '5512345678' }
const AVISO = { id: 'pnv1', content: 'Aviso', contentHash: 'h', language: 'es', createdAt: new Date('2026-10-01T00:00:00Z') }
const conRequisitos = (venue: Record<string, unknown> = VENUE_COMPLETO, aviso: unknown = AVISO) => {
  prismaMock.venue.findUnique.mockResolvedValue(venue as any)
  prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue(aviso as any)
}

describe('buildVenueContact', () => {
  it('une domicilio, ciudad, estado y CP con «, » y recorta el teléfono', () => {
    expect(buildVenueContact({ address: 'Av. Coyoacán 123', city: 'CDMX', state: 'CDMX', zipCode: '04000', phone: '5512345678' })).toEqual({
      address: 'Av. Coyoacán 123, CDMX, CDMX, 04000',
      phone: '5512345678',
    })
  })

  it('todo nulo o en blanco ⇒ { address: null, phone: null }', () => {
    expect(buildVenueContact({ address: null, city: null, state: null, zipCode: null, phone: null })).toEqual({
      address: null,
      phone: null,
    })
    expect(buildVenueContact({ address: '  ', city: '', state: ' ', zipCode: '', phone: '   ' })).toEqual({ address: null, phone: null })
  })

  it('salta las partes vacías y recorta cada una', () => {
    expect(
      buildVenueContact({ address: '  Av. Coyoacán 123 ', city: '', state: null, zipCode: ' 04000 ', phone: ' 55 1234 5678 ' }),
    ).toEqual({
      address: 'Av. Coyoacán 123, 04000',
      phone: '55 1234 5678',
    })
  })
})

describe('storeRequirements', () => {
  it('con domicilio, teléfono y una versión PROPIA del aviso, todo se cumple', async () => {
    conRequisitos()
    await expect(storeRequirements('v1')).resolves.toEqual({ address: true, phone: true, privacyNotice: true })
  })

  it('sin teléfono y sólo con la PLANTILLA del aviso (sin versión propia), faltan teléfono y aviso', async () => {
    conRequisitos({ ...VENUE_COMPLETO, phone: '  ' }, null)
    await expect(storeRequirements('v1')).resolves.toEqual({ address: true, phone: false, privacyNotice: false })
  })

  it('sin ningún dato de domicilio falta el domicilio', async () => {
    conRequisitos({ ...VENUE_COMPLETO, address: null, city: null, state: null, zipCode: null })
    await expect(storeRequirements('v1')).resolves.toMatchObject({ address: false })
  })

  it('r5: con `db` explícito lee de ahí (no del cliente raíz); el aviso está publicado ⇔ existe al menos una versión propia', async () => {
    const db = (venue: unknown, version: unknown) =>
      ({
        venue: { findUnique: jest.fn().mockResolvedValue(venue) },
        privacyNoticeVersion: { findFirst: jest.fn().mockResolvedValue(version) },
      }) as any
    const conVersion = db(VENUE_COMPLETO, { id: 'pnv1' })
    await expect(storeRequirements('v1', conVersion)).resolves.toEqual({ address: true, phone: true, privacyNotice: true })
    expect(conVersion.privacyNoticeVersion.findFirst).toHaveBeenCalledWith({ where: { venueId: 'v1' }, select: { id: true } })
    // Sin versión propia el aviso NO está publicado (la plantilla de precarga no cuenta) y no se arma ninguna plantilla.
    const sinVersion = db(VENUE_COMPLETO, null)
    await expect(storeRequirements('v1', sinVersion)).resolves.toEqual({ address: true, phone: true, privacyNotice: false })
    expect(sinVersion.venue.findUnique).toHaveBeenCalledTimes(1)
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.privacyNoticeVersion.findFirst).not.toHaveBeenCalled()
  })

  it('ronda 1: el domicilio exige la CALLE; ciudad, estado y CP solos no bastan', async () => {
    conRequisitos({ ...VENUE_COMPLETO, address: '   ' })
    await expect(storeRequirements('v1')).resolves.toEqual({ address: false, phone: true, privacyNotice: true })
  })
})

describe('settings.service', () => {
  // Los casos que ENCIENDEN la tienda necesitan un negocio que cumpla los requisitos (R18); cada caso puede cambiarlo.
  beforeEach(() => conRequisitos())

  it('sin fila devuelve los defaults: apagado y sin latido', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    await expect(getSettings('v1')).resolves.toEqual({ ...DEFAULT_CONFIG, lastInboxPollAt: null, lastToPayPollAt: null })
    expect(DEFAULT_CONFIG.enabled).toBe(false)
    expect(DEFAULT_CONFIG.requiresAcceptance).toBe(true)
  })

  it('convierte Decimal a número de pesos y la pausa a ISO', async () => {
    const until = new Date('2026-10-15T20:00:00.000Z')
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ pausedUntil: until }) as any)
    const s = await getSettings('v1')
    expect(s.minOrderAmount).toBe(50)
    expect(s.pausedUntil).toBe(until.toISOString())
  })

  it('con fila existente: upsert sólo con los campos del parche, audita y NO relee el horario de reservas', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row() as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ minOrderAmount: new Prisma.Decimal('80.00') }) as any)

    const out = await updateSettings('v1', { minOrderAmount: 80 }, 'staff1')

    const call = prismaMock.onlineOrderingSettings.upsert.mock.calls[0][0] as any
    expect(call.where).toEqual({ venueId: 'v1' })
    expect(call.update).toEqual({ minOrderAmount: 80 })
    expect(out.minOrderAmount).toBe(80)
    expect(prismaMock.reservationSettings.findUnique).not.toHaveBeenCalled()
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: 'staff1', venueId: 'v1', action: 'ONLINE_ORDERING_SETTINGS_UPDATED' }),
    )
  })

  it('no deja encendida una tienda sin ningún medio de pago', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row() as any)
    await expect(updateSettings('v1', { acceptsPayAtPickup: false }, 'staff1')).rejects.toMatchObject({
      code: 'NO_PAYMENT_MODE',
      statusCode: 400,
    })
    expect(prismaMock.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
  })

  it('A6: lee, combina, valida y escribe DENTRO de una transacción con el candado del negocio (también la primera vez); la bitácora sale después', async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      onlineOrderingSettings: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue(row()) },
      reservationSettings: { findUnique: jest.fn().mockResolvedValue(null) },
      venue: { findUnique: jest.fn().mockResolvedValue(VENUE_COMPLETO) },
      privacyNoticeVersion: { findFirst: jest.fn().mockResolvedValue({ id: 'pnv1' }) },
    }
    ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (fn: any) => fn(tx))

    await updateSettings('v1', { enabled: true }, 'staff1')

    expect(tx.$executeRaw).toHaveBeenCalledTimes(1)
    const [strings, key] = tx.$executeRaw.mock.calls[0]
    expect((strings as string[]).join('?')).toContain('pg_advisory_xact_lock(hashtext(?))')
    expect(key).toBe('online-ordering-settings:v1')
    const lockAt = tx.$executeRaw.mock.invocationCallOrder[0]
    for (const later of [
      tx.onlineOrderingSettings.findUnique.mock.invocationCallOrder[0],
      tx.reservationSettings.findUnique.mock.invocationCallOrder[0],
      tx.onlineOrderingSettings.upsert.mock.invocationCallOrder[0],
    ]) {
      expect(lockAt).toBeLessThan(later)
    }
    // Nada de leer-combinar-escribir corre en el cliente raíz, fuera del candado.
    expect(prismaMock.onlineOrderingSettings.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    expect(prismaMock.reservationSettings.findUnique).not.toHaveBeenCalled()
    expect((logAction as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(
      tx.onlineOrderingSettings.upsert.mock.invocationCallOrder[0],
    )
    // Ronda 1: encender una tienda apagada revisa los requisitos DESPUÉS de tomar el candado (sobre el estado que leyó ahí).
    expect(tx.venue.findUnique.mock.invocationCallOrder[0]).toBeGreaterThan(
      tx.onlineOrderingSettings.findUnique.mock.invocationCallOrder[0],
    )
    // r5: ...y con la MISMA conexión de la transacción, no con el cliente raíz (con el pool lleno de esperas del candado se atoraría).
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.privacyNoticeVersion.findFirst).not.toHaveBeenCalled()
  })

  it('r5: encender una tienda apagada lee los requisitos con el tx de la transacción y NUNCA con el cliente raíz (que retiene otra conexión)', async () => {
    const raiz = new Error('cliente raíz usado dentro de la transacción: con el pool lleno de esperas del candado se atora')
    prismaMock.venue.findUnique.mockRejectedValue(raiz)
    prismaMock.privacyNoticeVersion.findFirst.mockRejectedValue(raiz)
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      onlineOrderingSettings: {
        findUnique: jest.fn().mockResolvedValue(row({ enabled: false })),
        upsert: jest.fn().mockResolvedValue(row({ enabled: true })),
      },
      venue: { findUnique: jest.fn().mockResolvedValue(VENUE_COMPLETO) },
      privacyNoticeVersion: { findFirst: jest.fn().mockResolvedValue({ id: 'pnv1' }) },
    }
    ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (fn: any) => fn(tx))

    await expect(updateSettings('v1', { enabled: true }, 'staff1')).resolves.toMatchObject({ enabled: true })

    expect(tx.venue.findUnique).toHaveBeenCalledWith({ where: { id: 'v1' }, select: { address: true, phone: true } })
    expect(tx.privacyNoticeVersion.findFirst).toHaveBeenCalledWith({ where: { venueId: 'v1' }, select: { id: true } })
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.privacyNoticeVersion.findFirst).not.toHaveBeenCalled()
  })

  it('r5: con el tx, un negocio sin teléfono ni aviso sigue siendo 400 STORE_REQUIREMENTS_MISSING y no escribe', async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      onlineOrderingSettings: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
      reservationSettings: { findUnique: jest.fn() },
      venue: { findUnique: jest.fn().mockResolvedValue({ ...VENUE_COMPLETO, phone: null }) },
      privacyNoticeVersion: { findFirst: jest.fn().mockResolvedValue(null) },
    }
    ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (fn: any) => fn(tx))
    await expect(updateSettings('v1', { enabled: true }, 'staff1')).rejects.toMatchObject({
      code: 'STORE_REQUIREMENTS_MISSING',
      details: { missing: ['phone', 'privacyNotice'] },
    })
    expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })

  it('R18: encender una tienda APAGADA sin teléfono es 400 STORE_REQUIREMENTS_MISSING con lo que falta, y no guarda ni audita nada', async () => {
    conRequisitos({ ...VENUE_COMPLETO, phone: null })
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ enabled: false }) as any)
    await expect(updateSettings('v1', { enabled: true }, 'staff1')).rejects.toMatchObject({
      statusCode: 400,
      code: 'STORE_REQUIREMENTS_MISSING',
      details: { missing: ['phone'] },
      message: 'Para encender la tienda falta el teléfono del negocio.',
    })
    expect(prismaMock.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('R18: sin fila previa (nunca configurada) cuenta como apagada; sin nada de lo exigido lista los tres faltantes, en orden', async () => {
    conRequisitos({ address: null, city: null, state: null, zipCode: null, phone: null }, null)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    await expect(updateSettings('v1', { enabled: true, minOrderAmount: 50 }, 'staff1')).rejects.toMatchObject({
      code: 'STORE_REQUIREMENTS_MISSING',
      details: { missing: ['address', 'phone', 'privacyNotice'] },
      message: 'Para encender la tienda faltan el domicilio del negocio, el teléfono del negocio y el aviso de privacidad publicado.',
    })
    expect(prismaMock.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
  })

  it('ronda 1: sin calle (sólo ciudad, estado y CP) encender una tienda apagada falta el domicilio', async () => {
    conRequisitos({ ...VENUE_COMPLETO, address: null })
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ enabled: false }) as any)
    await expect(updateSettings('v1', { enabled: true }, 'staff1')).rejects.toMatchObject({
      code: 'STORE_REQUIREMENTS_MISSING',
      details: { missing: ['address'] },
      message: 'Para encender la tienda falta el domicilio del negocio.',
    })
  })

  it('R18: con domicilio, teléfono y aviso publicado, encender se guarda', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ enabled: false }) as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ enabled: true }) as any)
    await expect(updateSettings('v1', { enabled: true }, 'staff1')).resolves.toMatchObject({ enabled: true })
    expect((prismaMock.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ enabled: true })
  })

  it('R18: apagar, cambiar otros campos o repetir enabled:true en una tienda YA encendida NUNCA exige requisitos (ni los consulta)', async () => {
    conRequisitos({ address: null, city: null, state: null, zipCode: null, phone: null }, null)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row() as any) // encendida
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row() as any)
    await expect(updateSettings('v1', { minOrderAmount: 50 }, 'staff1')).resolves.toBeDefined()
    await expect(updateSettings('v1', { enabled: false }, 'staff1')).resolves.toBeDefined()
    await expect(updateSettings('v1', { manualPause: true, pausedUntil: null }, 'staff1')).resolves.toBeDefined()
    // Ronda 1: el panel manda el formulario entero (con enabled:true) al cambiar el mínimo de una tienda que ya estaba encendida.
    await expect(updateSettings('v1', { enabled: true, minOrderAmount: 60 }, 'staff1')).resolves.toBeDefined()
    expect(prismaMock.onlineOrderingSettings.upsert).toHaveBeenCalledTimes(4)
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.privacyNoticeVersion.findFirst).not.toHaveBeenCalled()
  })

  it('A6: lo que se rechaza por validación (sin medio de pago) se rechaza bajo el candado y no escribe', async () => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      onlineOrderingSettings: { findUnique: jest.fn().mockResolvedValue(row({ enabled: true })), upsert: jest.fn() },
      reservationSettings: { findUnique: jest.fn() },
    }
    ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (fn: any) => fn(tx))
    await expect(updateSettings('v1', { acceptsPayAtPickup: false }, 'staff1')).rejects.toMatchObject({ code: 'NO_PAYMENT_MODE' })
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1)
    expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('la primera vez precarga el horario de reservas si existe y es válido (R16)', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    prismaMock.reservationSettings.findUnique.mockResolvedValue({ operatingHours: semana() } as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ hours: semana() }) as any)

    await updateSettings('v1', { enabled: true }, 'staff1')

    const call = prismaMock.onlineOrderingSettings.upsert.mock.calls[0][0] as any
    expect(call.create).toMatchObject({ venueId: 'v1', enabled: true, hours: semana() })
    expect(call.update).toEqual({ enabled: true })
  })

  it('un horario de reservas inválido no se precarga', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    prismaMock.reservationSettings.findUnique.mockResolvedValue({
      operatingHours: { ...semana(), monday: dia(true, '25:00', '30:00') },
    } as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row() as any)

    await updateSettings('v1', { enabled: true }, 'staff1')

    expect((prismaMock.onlineOrderingSettings.upsert.mock.calls[0][0] as any).create.hours).toBeUndefined()
  })

  it('H5: un horario de reservas NOCTURNO (22:00–02:00) se precarga y a la 01:00 la tienda está en horario', async () => {
    const nocturno = { ...semana(), friday: dia(true, '22:00', '02:00') }
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    prismaMock.reservationSettings.findUnique.mockResolvedValue({ operatingHours: nocturno } as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ hours: nocturno }) as any)

    await updateSettings('v1', { enabled: true }, 'staff1')

    const hours = (prismaMock.onlineOrderingSettings.upsert.mock.calls[0][0] as any).create.hours
    expect(hours).toEqual(nocturno)
    // sábado 17-oct-2026 01:00 CDMX = 07:00Z: todavía es la franja del viernes
    expect(isWithinHours(hours, new Date('2026-10-17T07:00:00Z'), 'America/Mexico_City')).toBe(true)
  })

  it('pausar desde el piso escribe pausedUntil y audita PAUSED (R12)', async () => {
    prismaMock.onlineOrderingSettings.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ manualPause: false } as any)
    const now = new Date('2026-10-14T18:30:00.000Z')

    await expect(pauseOnlineOrdering('v1', 30, 'staff1', now)).resolves.toEqual({
      pausedUntil: '2026-10-14T19:00:00.000Z',
      manualPause: false,
    })

    expect(prismaMock.onlineOrderingSettings.updateMany).toHaveBeenCalledWith({
      where: { venueId: 'v1' },
      data: { pausedUntil: new Date('2026-10-14T19:00:00.000Z') },
    })
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDERING_PAUSED', staffId: 'staff1', venueId: 'v1' }))
  })

  /** La instrucción de «Reanudar» (`$executeRaw` con plantilla): su texto con `?` en cada valor, y los valores. */
  const sqlDeReanudar = () => {
    const [partes, ...valores] = (prismaMock.$executeRaw as jest.Mock).mock.calls[0] as [string[], ...unknown[]]
    return { texto: partes.join('?'), valores }
  }

  it('reanudar es UNA instrucción sobre la fila: quita la pausa temporal, sube el corte sólo si sube y audita RESUMED', async () => {
    ;(prismaMock.$executeRaw as jest.Mock).mockResolvedValue(1)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ manualPause: false } as any)
    const now = new Date('2026-10-14T18:30:00.000Z')
    await expect(pauseOnlineOrdering('v1', null, 'staff1', now)).resolves.toEqual({ pausedUntil: null, manualPause: false })
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1)
    const { texto, valores } = sqlDeReanudar()
    expect(texto).toMatch(/UPDATE "OnlineOrderingSettings"\s+SET "pausedUntil" = NULL,/)
    // D662 parte 2 (v3): «Reanudar» también quita la pausa sola: el corte sube a este momento, y nunca baja (`GREATEST` ignora un NULL).
    expect(texto).toMatch(/"autoPauseResumedAt" = GREATEST\("autoPauseResumedAt", \?\)/)
    expect(texto).toMatch(/WHERE "venueId" = \?$/)
    expect(valores).toContain('v1')
    expect(valores).toContainEqual(Prisma.sql`(${now} AT TIME ZONE 'UTC')`)
    expect(prismaMock.onlineOrderingSettings.updateMany).not.toHaveBeenCalled()
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDERING_RESUMED' }))
  })

  it('🔴 Codex p2v5-r4 #4: «Reanudar» no abre una transacción interactiva (su tope de 2 s para conseguir conexión fallaba antes que develop)', async () => {
    ;(prismaMock.$executeRaw as jest.Mock).mockResolvedValue(1)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ manualPause: false } as any)
    await pauseOnlineOrdering('v1', null, 'staff1')
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1)
  })

  it('reanudar una tienda nunca configurada responde ONLINE_ORDERING_NOT_CONFIGURED (la instrucción no tocó ninguna fila)', async () => {
    ;(prismaMock.$executeRaw as jest.Mock).mockResolvedValue(0)
    await expect(pauseOnlineOrdering('v1', null, 'staff1')).rejects.toMatchObject({
      statusCode: 400,
      code: 'ONLINE_ORDERING_NOT_CONFIGURED',
    })
  })

  it('D662 parte 2: pausar 15/30/60 NO toca autoPauseResumedAt (al vencer, la tienda sigue pausada sola)', async () => {
    prismaMock.onlineOrderingSettings.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ manualPause: false } as any)
    for (const m of [15, 30, 60] as const) await pauseOnlineOrdering('v1', m, 'staff1')
    for (const [arg] of prismaMock.onlineOrderingSettings.updateMany.mock.calls as any[]) {
      expect(arg.data).not.toHaveProperty('autoPauseResumedAt')
    }
  })

  it('🔴 Codex p2v5-r3 #8: pausar 15/30/60 es UNA escritura simple, como en develop (sin transacción interactiva que pida otra conexión)', async () => {
    prismaMock.onlineOrderingSettings.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ manualPause: false } as any)
    for (const m of [15, 30, 60] as const) await pauseOnlineOrdering('v1', m, 'staff1')
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderingSettings.updateMany).toHaveBeenCalledTimes(3)
  })

  it('M-8: reanudar con la pausa del GERENTE puesta lo dice (`manualPause: true`): la tienda sigue frenada aunque `pausedUntil` sea null', async () => {
    ;(prismaMock.$executeRaw as jest.Mock).mockResolvedValue(1)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ manualPause: true } as any)
    await expect(pauseOnlineOrdering('v1', null, 'staff1')).resolves.toEqual({ pausedUntil: null, manualPause: true })
    expect(prismaMock.onlineOrderingSettings.findUnique).toHaveBeenCalledWith({ where: { venueId: 'v1' }, select: { manualPause: true } })
  })

  it('pausar no crea la fila: una tienda nunca configurada responde ONLINE_ORDERING_NOT_CONFIGURED', async () => {
    prismaMock.onlineOrderingSettings.updateMany.mockResolvedValue({ count: 0 })
    await expect(pauseOnlineOrdering('v1', 15, 'staff1')).rejects.toMatchObject({
      statusCode: 400,
      code: 'ONLINE_ORDERING_NOT_CONFIGURED',
    })
    expect(prismaMock.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
  })

  describe('fase 2: switch de tarjeta (acceptsCardOnline)', () => {
    const MERCHANT = {
      id: 'em1',
      active: true,
      chargesEnabled: true,
      providerCredentials: { connectAccountId: 'acct_1' },
      provider: { code: 'STRIPE_CONNECT' },
    }
    const AVISO_TARJETA = 'Conecta tu cuenta de Stripe en Ligas de pago para aceptar tarjeta.'

    it('A (founder, 2-nov): prender sin comercio Stripe cobrable SÍ guarda la preferencia y audita; cobra cuando Stripe pueda', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ acceptsCardOnline: false }) as any)
      prismaMock.ecommerceMerchant.findMany.mockResolvedValue([{ ...MERCHANT, chargesEnabled: false }] as any)
      prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ acceptsCardOnline: true }) as any)
      await expect(updateSettings('v1', { acceptsCardOnline: true }, 'staff1')).resolves.toMatchObject({ acceptsCardOnline: true })
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'ONLINE_ORDERING_CARD_TOGGLED', data: { from: false, to: true } }),
      )
    })

    it('S1b: un patch con la tarjeta deja su bitácora DENTRO de la transacción: el relleno nunca la adelanta y no se pierde si falla', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ acceptsCardOnline: false }) as any)
      prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ acceptsCardOnline: false }) as any)
      await updateSettings('v1', { acceptsCardOnline: false }, 'staff1')
      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          staffId: 'staff1',
          venueId: 'v1',
          action: 'ONLINE_ORDERING_SETTINGS_UPDATED',
          entity: 'OnlineOrderingSettings',
          entityId: 'set1',
          data: expect.objectContaining({ changed: ['acceptsCardOnline'], patch: { acceptsCardOnline: false } }),
        }),
      })
      // Sin duplicarla afuera.
      expect(logAction).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDERING_SETTINGS_UPDATED' }))
    })

    it('un patch sin la tarjeta sigue con su bitácora de siempre, fuera de la transacción', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({}) as any)
      prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ minOrderAmount: 50 }) as any)
      await updateSettings('v1', { minOrderAmount: 50 }, 'staff1')
      expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
      expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDERING_SETTINGS_UPDATED' }))
    })

    it('prender con comercio cobrable guarda y audita ONLINE_ORDERING_CARD_TOGGLED { from, to }', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ acceptsCardOnline: false }) as any)
      prismaMock.ecommerceMerchant.findMany.mockResolvedValue([MERCHANT] as any)
      prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ acceptsCardOnline: true }) as any)
      const out = await updateSettings('v1', { acceptsCardOnline: true }, 'staff1')
      expect(out.acceptsCardOnline).toBe(true)
      expect((prismaMock.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ acceptsCardOnline: true })
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          staffId: 'staff1',
          venueId: 'v1',
          action: 'ONLINE_ORDERING_CARD_TOGGLED',
          entity: 'OnlineOrderingSettings',
          data: { from: false, to: true },
        }),
      )
    })

    it('apagar audita from:true,to:false y no consulta el comercio', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ acceptsCardOnline: true }) as any)
      prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ acceptsCardOnline: false }) as any)
      await updateSettings('v1', { acceptsCardOnline: false }, 'staff1')
      expect(prismaMock.ecommerceMerchant.findMany).not.toHaveBeenCalled()
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'ONLINE_ORDERING_CARD_TOGGLED', data: { from: true, to: false } }),
      )
    })

    it('repetir el mismo valor (el panel manda el formulario entero) no consulta el comercio ni escribe CARD_TOGGLED', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ acceptsCardOnline: true }) as any)
      prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ acceptsCardOnline: true }) as any)
      await updateSettings('v1', { acceptsCardOnline: true, minOrderAmount: 60 }, 'staff1')
      expect(prismaMock.ecommerceMerchant.findMany).not.toHaveBeenCalled()
      // Sin CARD_TOGGLED ni otra entrada afuera: la del patch, con la tarjeta adentro, va dentro de la transacción.
      expect(logAction).not.toHaveBeenCalled()
      expect(prismaMock.activityLog.create).toHaveBeenCalledTimes(1)
    })

    it('con tarjeta prendida y Stripe cobrable se puede quitar pagar al recoger (la tarjeta cuenta como medio de pago)', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ acceptsCardOnline: true }) as any)
      prismaMock.ecommerceMerchant.findMany.mockResolvedValue([MERCHANT] as any)
      prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ acceptsCardOnline: true, acceptsPayAtPickup: false }) as any)
      await expect(updateSettings('v1', { acceptsPayAtPickup: false }, 'staff1')).resolves.toMatchObject({ acceptsPayAtPickup: false })
    })

    it('encendida con pagar al recoger apagado y tarjeta prendida con Stripe cobrable: se permite', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(
        row({ enabled: false, acceptsPayAtPickup: false, acceptsCardOnline: true }) as any,
      )
      prismaMock.ecommerceMerchant.findMany.mockResolvedValue([MERCHANT] as any)
      prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(
        row({ enabled: true, acceptsPayAtPickup: false, acceptsCardOnline: true }) as any,
      )
      await expect(updateSettings('v1', { enabled: true }, 'staff1')).resolves.toMatchObject({ enabled: true, acceptsPayAtPickup: false })
    })

    it('encender con los dos medios apagados es 400 NO_PAYMENT_MODE y no escribe', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(
        row({ enabled: false, acceptsPayAtPickup: false, acceptsCardOnline: false }) as any,
      )
      await expect(updateSettings('v1', { enabled: true }, 'staff1')).rejects.toMatchObject({ statusCode: 400, code: 'NO_PAYMENT_MODE' })
      expect(prismaMock.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    })

    it('A: quitar pagar al recoger con la tarjeta prendida pero SIN Stripe cobrable es 400 NO_PAYMENT_MODE y no escribe', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ acceptsCardOnline: true }) as any)
      prismaMock.ecommerceMerchant.findMany.mockResolvedValue([{ ...MERCHANT, chargesEnabled: false }] as any)
      await expect(updateSettings('v1', { acceptsPayAtPickup: false }, 'staff1')).rejects.toMatchObject({
        statusCode: 400,
        code: 'NO_PAYMENT_MODE',
        message:
          'Sin «Pagar al recoger» la tienda sólo cobraría con tarjeta, y tu cuenta de Stripe todavía no puede cobrar: déjalo prendido o conecta tu Stripe en Ligas de pago.',
      })
      expect(prismaMock.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    })

    it('A: encender con pagar al recoger apagado y la tarjeta prendida SIN Stripe cobrable es 400 NO_PAYMENT_MODE', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(
        row({ enabled: false, acceptsPayAtPickup: false, acceptsCardOnline: true }) as any,
      )
      prismaMock.ecommerceMerchant.findMany.mockResolvedValue([] as any)
      await expect(updateSettings('v1', { enabled: true }, 'staff1')).rejects.toMatchObject({ statusCode: 400, code: 'NO_PAYMENT_MODE' })
      expect(prismaMock.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    })

    it('A: otro cambio con la cuenta Stripe caída (sólo tarjeta) no consulta Stripe ni bloquea: la tienda ya se ve en pausa por sí sola', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ acceptsPayAtPickup: false, acceptsCardOnline: true }) as any)
      prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(
        row({ acceptsPayAtPickup: false, acceptsCardOnline: true, minOrderAmount: 60 }) as any,
      )
      await expect(
        updateSettings('v1', { minOrderAmount: 60, acceptsPayAtPickup: false, acceptsCardOnline: true }, 'staff1'),
      ).resolves.toBeTruthy()
      expect(prismaMock.ecommerceMerchant.findMany).not.toHaveBeenCalled()
    })

    it('A (founder, 2-nov): getSettings devuelve acceptsCardOnline; sin fila viene PRENDIDO', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ acceptsCardOnline: true }) as any)
      await expect(getSettings('v1')).resolves.toMatchObject({ acceptsCardOnline: true })
      expect(DEFAULT_CONFIG.acceptsCardOnline).toBe(true)
    })
  })
})

describe('tienda híbrida T5: «¿Quién confirma?» y sus candados', () => {
  beforeEach(() => conRequisitos())
  const ahora = Date.now()
  const hace = (dias: number) => new Date(ahora - dias * 86_400_000)
  const conTx = (existing: unknown) => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      onlineOrderingSettings: {
        findUnique: jest.fn().mockResolvedValue(existing),
        upsert: jest.fn().mockImplementation(async (a: any) => row({ ...(existing as any), ...a.update })),
      },
      reservationSettings: { findUnique: jest.fn().mockResolvedValue(null) },
      venue: { findUnique: jest.fn().mockResolvedValue(VENUE_COMPLETO) },
      privacyNoticeVersion: { findFirst: jest.fn().mockResolvedValue({ id: 'pnv1' }) },
      activityLog: { create: jest.fn() },
    }
    ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (fn: any) => fn(tx))
    return tx
  }
  const NADIE = { enabled: true, requiresAcceptance: false, hours: semana(), lastToPayPollAt: hace(1) }

  it('sin fila: getSettings devuelve requiresAcceptance:true y lastToPayPollAt null (R10), sin consultar nada más', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    const s = await getSettings('v1')
    expect(s).toMatchObject({ requiresAcceptance: true, lastToPayPollAt: null })
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })

  it('la primera fila nace en «Mi equipo»: el servidor nunca elige «Nadie» solo (R37)', async () => {
    const tx = conTx(null)
    await updateSettings('v1', { minOrderAmount: 10 }, 's1')
    const c = tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any
    expect(c.create.requiresAcceptance).toBeUndefined()
    expect(c.create.venueId).toBe('v1')
  })

  it('elegir «Nadie» guarda acceptsPayAtPickup = true en la misma escritura', async () => {
    const tx = conTx(row({ enabled: false, acceptsPayAtPickup: false, lastToPayPollAt: hace(1) }))
    await updateSettings('v1', { requiresAcceptance: false }, 's1')
    expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({
      requiresAcceptance: false,
      acceptsPayAtPickup: true,
    })
  })

  it('R9: en el mismo parche, requiresAcceptance:false gana sobre acceptsPayAtPickup:false', async () => {
    const tx = conTx(row({ enabled: false }))
    await updateSettings('v1', { requiresAcceptance: false, acceptsPayAtPickup: false }, 's1')
    expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update.acceptsPayAtPickup).toBe(true)
  })

  it('en «Nadie», apagar «pagar en caja» responde 400 PAY_AT_PICKUP_REQUIRED y no escribe', async () => {
    const tx = conTx(row(NADIE))
    await expect(updateSettings('v1', { acceptsPayAtPickup: false }, 's1')).rejects.toMatchObject({
      statusCode: 400,
      code: 'PAY_AT_PICKUP_REQUIRED',
      message: 'Con "Nadie" se paga en caja',
    })
    expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
  })

  it('encender en «Nadie» sin horario: 400 HOURS_REQUIRED; con la tienda apagada sí se guarda', async () => {
    const tx = conTx(row({ ...NADIE, enabled: false, hours: null }))
    await expect(updateSettings('v1', { enabled: true }, 's1')).rejects.toMatchObject({
      statusCode: 400,
      code: 'HOURS_REQUIRED',
      message: 'Pon tu horario: con "Nadie", los folios se cancelan al cierre',
    })
    expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    const tx2 = conTx(row({ ...NADIE, enabled: false, requiresAcceptance: true, hours: null }))
    await updateSettings('v1', { requiresAcceptance: false }, 's1')
    expect(tx2.onlineOrderingSettings.upsert).toHaveBeenCalledTimes(1)
  })

  it('R8: quitar el horario con la tienda encendida en «Nadie» es 400 HOURS_REQUIRED', async () => {
    const tx = conTx(row(NADIE))
    await expect(updateSettings('v1', { hours: null }, 's1')).rejects.toMatchObject({ code: 'HOURS_REQUIRED' })
    expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
  })

  it('R8: pasar a «Nadie» con la tienda encendida y sin horario es 400 HOURS_REQUIRED', async () => {
    const tx = conTx(row({ enabled: true, requiresAcceptance: true, hours: null, lastToPayPollAt: hace(1) }))
    await expect(updateSettings('v1', { requiresAcceptance: false }, 's1')).rejects.toMatchObject({ code: 'HOURS_REQUIRED' })
    expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
  })

  it('encender en «Nadie» sin latido de folios en 7 días: 409 NO_FOLIO_DEVICE; con latido reciente sí', async () => {
    for (const lastToPayPollAt of [null, hace(8)]) {
      const tx = conTx(row({ ...NADIE, enabled: false, lastToPayPollAt }))
      await expect(updateSettings('v1', { enabled: true }, 's1')).rejects.toMatchObject({
        statusCode: 409,
        code: 'NO_FOLIO_DEVICE',
        message: 'Ningún aparato puede cobrar folios todavía: actualiza la terminal o el POS',
      })
      expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    }
    const ok = conTx(row({ ...NADIE, enabled: false, lastToPayPollAt: hace(6) }))
    await updateSettings('v1', { enabled: true }, 's1')
    expect(ok.onlineOrderingSettings.upsert).toHaveBeenCalledTimes(1)
  })

  it('pasar a «Nadie» con la tienda encendida sin latido: 409; con la tienda apagada sí se guarda', async () => {
    conTx(row({ enabled: true, hours: semana(), lastToPayPollAt: null }))
    await expect(updateSettings('v1', { requiresAcceptance: false }, 's1')).rejects.toMatchObject({ code: 'NO_FOLIO_DEVICE' })
    const off = conTx(row({ enabled: false, hours: semana(), lastToPayPollAt: null }))
    await updateSettings('v1', { requiresAcceptance: false }, 's1')
    expect(off.onlineOrderingSettings.upsert).toHaveBeenCalledTimes(1)
  })

  it('una tienda YA encendida en «Nadie» no repite el candado del latido al cambiar otra cosa', async () => {
    const tx = conTx(row({ ...NADIE, lastToPayPollAt: null }))
    await updateSettings('v1', { minOrderAmount: 5 }, 's1')
    expect(tx.onlineOrderingSettings.upsert).toHaveBeenCalledTimes(1)
  })

  it('la bitácora trae { de, a } de requiresAcceptance cuando cambia, y no cuando se repite', async () => {
    conTx(row({ enabled: false, lastToPayPollAt: hace(1), hours: semana() }))
    await updateSettings('v1', { requiresAcceptance: false }, 's1')
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data.requiresAcceptance).toEqual({ de: true, a: false })
    ;(logAction as jest.Mock).mockClear()
    conTx(row({ ...NADIE, enabled: false }))
    await updateSettings('v1', { requiresAcceptance: false }, 's1')
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data.requiresAcceptance).toBeUndefined()
  })

  describe('D661: el interruptor propio de la tarjeta en «Nadie» (cardOnlineNadie, r1 #7 y #10)', () => {
    const MIN = 60_000

    it('apagado de fábrica: sin fila, getSettings dice cardOnlineNadie false', async () => {
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
      await expect(getSettings('v1')).resolves.toMatchObject({ cardOnlineNadie: false })
      expect(DEFAULT_CONFIG.cardOnlineNadie).toBe(false)
    })

    it('prender cardOnlineNadie sin caja capaz en 7 días → 409 NO_CARD_ALERT_DEVICE', async () => {
      // En los dos modos: el interruptor es el consentimiento para cuando la tienda esté en «Nadie».
      for (const modo of [{ requiresAcceptance: false }, { requiresAcceptance: true }]) {
        for (const lastCardAlertPollAt of [null, hace(8)]) {
          const tx = conTx(row({ ...NADIE, ...modo, cardOnlineNadie: false, lastCardAlertPollAt }))
          await expect(updateSettings('v1', { cardOnlineNadie: true }, 's1')).rejects.toMatchObject({
            statusCode: 409,
            code: 'NO_CARD_ALERT_DEVICE',
          })
          expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
        }
      }
      // Sin fila (nunca configurada) tampoco hay caja que haya avisado.
      const sinFila = conTx(null)
      await expect(updateSettings('v1', { cardOnlineNadie: true }, 's1')).rejects.toMatchObject({ code: 'NO_CARD_ALERT_DEVICE' })
      expect(sinFila.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    })

    it('con una caja capaz que avisó en los últimos 7 días se prende, y la bitácora trae { de, a }', async () => {
      const tx = conTx(row({ ...NADIE, cardOnlineNadie: false, lastCardAlertPollAt: hace(6) }))
      const out = await updateSettings('v1', { cardOnlineNadie: true }, 's1')
      expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ cardOnlineNadie: true })
      expect(out.cardOnlineNadie).toBe(true)
      expect((logAction as jest.Mock).mock.calls.at(-1)[0].data.cardOnlineNadie).toEqual({ de: false, a: true })
    })

    it('apagarlo o repetirlo ya prendido no pide la caja (sólo PRENDER lo exige)', async () => {
      const apagar = conTx(row({ ...NADIE, cardOnlineNadie: true, lastCardAlertPollAt: null }))
      await updateSettings('v1', { cardOnlineNadie: false }, 's1')
      expect((apagar.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ cardOnlineNadie: false })
      const repetir = conTx(row({ ...NADIE, cardOnlineNadie: true, lastCardAlertPollAt: null }))
      await updateSettings('v1', { cardOnlineNadie: true, minOrderAmount: 5 }, 's1')
      expect(repetir.onlineOrderingSettings.upsert).toHaveBeenCalledTimes(1)
    })

    it('pasar de «Mi equipo» a «Nadie» no prende la tarjeta', async () => {
      // «Mi equipo» con su tarjeta PRENDIDA (la de fábrica), Stripe listo y una caja que avisó hace 1 min.
      const tx = conTx(
        row({
          enabled: true,
          hours: semana(),
          requiresAcceptance: true,
          acceptsCardOnline: true,
          cardOnlineNadie: false,
          lastToPayPollAt: hace(1),
          lastCardAlertPollAt: new Date(Date.now() - MIN),
        }),
      )
      const out = await updateSettings('v1', { requiresAcceptance: false }, 's1')
      const escrito = (tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update
      expect(escrito).not.toHaveProperty('cardOnlineNadie')
      expect(out).toMatchObject({ requiresAcceptance: false, acceptsCardOnline: true, cardOnlineNadie: false })
      // La preferencia de «Mi equipo» no se hereda: con lo que quedó guardado, «Nadie» NO ofrece tarjeta.
      const db = {
        ecommerceMerchant: {
          findMany: jest.fn(async () => [
            { id: 'm1', chargesEnabled: true, providerCredentials: { connectAccountId: 'acct_1' }, provider: { code: 'STRIPE_CONNECT' } },
          ]),
        },
        onlineOrderingSettings: { findUnique: jest.fn(async () => ({ lastCardAlertPollAt: new Date(Date.now() - MIN) })) },
      } as any
      await expect(cardOnlineAvailable(out, db, 'v1')).resolves.toBe(false)
    })
  })
})

describe('D662 parte 2 · autoPauseResumedAt: los ajustes nunca la mueven (sólo «Reanudar»; Codex p2-r1 #7)', () => {
  beforeEach(() => conRequisitos())
  const conTx = (existing: unknown) => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      onlineOrderingSettings: {
        findUnique: jest.fn().mockResolvedValue(existing),
        upsert: jest.fn().mockImplementation(async (a: any) => row({ ...(existing as any), ...a.update })),
      },
      reservationSettings: { findUnique: jest.fn().mockResolvedValue(null) },
      venue: { findUnique: jest.fn().mockResolvedValue(VENUE_COMPLETO) },
      privacyNoticeVersion: { findFirst: jest.fn().mockResolvedValue({ id: 'pnv1' }) },
      activityLog: { create: jest.fn() },
    }
    ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (fn: any) => fn(tx))
    return tx
  }

  it.each([
    ['encender', { enabled: true }, { enabled: false }],
    ['apagar', { enabled: false }, { enabled: true }],
    ['repetir «Mi equipo»', { requiresAcceptance: true }, { enabled: true, requiresAcceptance: true }],
    [
      'volver de «Nadie» a «Mi equipo»',
      { requiresAcceptance: true },
      { enabled: false, requiresAcceptance: false, acceptsPayAtPickup: true },
    ],
    ['pasar a «Nadie»', { requiresAcceptance: false }, { enabled: false, requiresAcceptance: true, acceptsPayAtPickup: true }],
    ['la pausa del gerente', { manualPause: true }, { enabled: true }],
  ])('%s NO toca autoPauseResumedAt', async (_t, patch, fila) => {
    const tx = conTx(row(fila))
    await updateSettings('v1', patch as any, 's1')
    expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).not.toHaveProperty('autoPauseResumedAt')
  })
})

describe('pedir sin caja prendida: ajuste prepareOnArrival, constantes y «guardado vivo»', () => {
  it('sin fila, el ajuste viene apagado (DEFAULT_CONFIG)', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    expect(DEFAULT_CONFIG.prepareOnArrival).toBe(false)
    await expect(getSettings('v1')).resolves.toMatchObject({ prepareOnArrival: false })
  })

  it('una fila anterior a la columna (sin prepareOnArrival) se lee como false', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row() as any)
    await expect(getSettings('v1')).resolves.toMatchObject({ prepareOnArrival: false })
  })

  it('una fila con la columna prendida se lee como true', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ prepareOnArrival: true }) as any)
    await expect(getSettings('v1')).resolves.toMatchObject({ prepareOnArrival: true })
  })

  /**
   * La transacción del guardado, con la respuesta del candado de prender (Task 6a). Codex C6: «¿hay caja capaz?» es un EXISTS en SQL
   * (sus reglas se prueban contra Postgres en `alLlegar.cajas.integration.test.ts`); aquí sólo su respuesta.
   */
  const conCajas = (existing: object, cajas: { hayCapaz?: boolean } = {}) => {
    const tx: any = {
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn().mockResolvedValue([{ hay: cajas.hayCapaz === true }]),
      onlineOrderingSettings: {
        findUnique: jest.fn().mockResolvedValue(existing),
        upsert: jest.fn().mockImplementation(async (a: any) => row({ ...(existing as any), ...a.update })),
      },
      reservationSettings: { findUnique: jest.fn().mockResolvedValue(null) },
      venue: { findUnique: jest.fn().mockResolvedValue(VENUE_COMPLETO) },
      privacyNoticeVersion: { findFirst: jest.fn().mockResolvedValue({ id: 'pnv1' }) },
      activityLog: { create: jest.fn() },
    }
    ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (fn: any) => fn(tx))
    return tx
  }

  it('updateSettings copia prepareOnArrival al guardar (con una caja capaz)', async () => {
    const tx = conCajas(row({ prepareOnArrival: false }), { hayCapaz: true })
    const out = await updateSettings('v1', { prepareOnArrival: true }, 's1')
    expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ prepareOnArrival: true })
    expect(out.prepareOnArrival).toBe(true)
    // Codex M3: la bitácora del ajuste trae su «de → a», como la tarjeta de «Nadie».
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data.prepareOnArrival).toEqual({ de: false, a: true })
  })

  it('Codex M3: apagarlo también deja { de, a }; repetir el mismo valor no lo anota', async () => {
    conCajas(row({ prepareOnArrival: true }))
    await updateSettings('v1', { prepareOnArrival: false }, 's1')
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data.prepareOnArrival).toEqual({ de: true, a: false })
    conCajas(row({ prepareOnArrival: true }))
    await updateSettings('v1', { prepareOnArrival: true }, 's1')
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data).not.toHaveProperty('prepareOnArrival')
  })

  it('no se prende sin caja capaz: 409 NO_AL_LLEGAR_DEVICE y no escribe nada', async () => {
    const tx = conCajas(row({ prepareOnArrival: false }))
    await expect(updateSettings('v1', { prepareOnArrival: true }, 's1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'NO_AL_LLEGAR_DEVICE',
    })
    expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    // Lee las cajas DENTRO de la transacción del guardado (bajo el candado).
    expect(tx.$queryRaw).toHaveBeenCalledWith(expect.anything(), 'v1', expect.anything())
  })

  it('se prende con una capaz y una vieja en OTRO aparato: las viejas nunca bloquean', async () => {
    const tx = conCajas(row({ prepareOnArrival: false }), { hayCapaz: true })
    await expect(updateSettings('v1', { prepareOnArrival: true }, 's1')).resolves.toMatchObject({ prepareOnArrival: true })
    expect(tx.onlineOrderingSettings.upsert).toHaveBeenCalled()
  })

  it('apagarlo, repetirlo prendido o cambiar otro campo no miran las cajas', async () => {
    for (const [antes, patch] of [
      [true, { prepareOnArrival: false }],
      [true, { prepareOnArrival: true }],
      [false, { minOrderAmount: 10 }],
    ] as const) {
      const tx = conCajas(row({ prepareOnArrival: antes }))
      await updateSettings('v1', patch, 's1')
      expect(tx.$queryRaw).not.toHaveBeenCalled()
      expect(tx.onlineOrderingSettings.upsert).toHaveBeenCalled()
    }
  })

  it('el esquema compartido (panel y MCP) acepta prepareOnArrival booleano y rechaza otra cosa', () => {
    expect(settingsPatchBody.safeParse({ prepareOnArrival: true }).success).toBe(true)
    expect(settingsPatchBody.safeParse({ prepareOnArrival: false }).success).toBe(true)
    expect(settingsPatchBody.safeParse({ prepareOnArrival: 'si' }).success).toBe(false)
  })

  it('constantes de «al llegar» con los valores del plan', () => {
    expect(MAX_AL_LLEGAR_PER_VENUE).toBe(60)
    expect(MAX_AL_LLEGAR_PER_PHONE).toBe(3)
    expect(ONLINE_ORDERS_AL_LLEGAR_HEADER).toBe('x-online-orders-al-llegar')
    expect(AL_LLEGAR_CERRADOS_VISIBLES_MS).toBe(2 * 3_600_000)
    expect(AL_LLEGAR_SENAL_VENTANA_MS).toBe(FOLIO_DEVICE_WINDOW_MS)
    expect(AL_LLEGAR_SENAL_VENTANA_MS).toBe(7 * 24 * 3_600_000)
  })

  it('guardadoVivoWhere exige el negocio, estado GUARDADO y vale todavía (valeHasta > ahora)', () => {
    const now = new Date('2026-12-03T18:00:00.000Z')
    expect(guardadoVivoWhere('v1', now)).toEqual({ venueId: 'v1', status: 'GUARDADO', valeHasta: { gt: now } })
  })

  it('guardadoVivo (en memoria, «Ya llegó») dice lo mismo que guardadoVivoWhere, también en el instante en que vence', () => {
    const now = new Date('2026-12-03T18:00:00.000Z')
    const fila = (status: 'GUARDADO' | 'LLEGO' | 'CANCELADO' | 'CANCELADO_POR_CLIENTA', ms: number) => ({
      venueId: 'v1',
      status,
      valeHasta: new Date(now.getTime() + ms),
    })
    const filas = [fila('GUARDADO', 1), fila('GUARDADO', 0), fila('GUARDADO', -1), fila('LLEGO', 60_000), fila('CANCELADO', 60_000)]
    expect(filas.map(f => guardadoVivo(f, now))).toEqual([true, false, false, false, false])
    expect(filas.map(f => guardadoVivo(f, now))).toEqual(filas.map(f => cumpleWhere(f, guardadoVivoWhere('v1', now))))
  })
})
