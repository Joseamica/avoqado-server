/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 3: `paraStaffVenueId` y `huellaRevision` (cuid, opcionales, `null` = ausentes)
 * en el cuerpo de las tres rutas con Zod: cambiar de usuario, destapar el candado y la autorización de gerente. Sólo la forma:
 * la regla (esa persona, su huella vigente) vive en el servicio. La revisión es obligatoria junto con la persona.
 */
import '@/utils/zodEnEspanol'
import { createPermissionOverrideSchema } from '@/schemas/mobile/permissionOverride.mobile.schema'
import { screenUnlockSchema, switchUserSchema } from '@/schemas/mobile/switchUser.mobile.schema'

const ANA_SV = 'csvana0000000000000000000'
const REV = 'crevision000000000000000a'

const RUTAS = [
  ['switch-user', switchUserSchema, { pin: '1234' }],
  ['screen-unlock', screenUnlockSchema, { pin: '1234', puedeRelevo: true }],
  ['permission-overrides', createPermissionOverrideSchema, { pin: '1234', permission: 'orders:merge' }],
] as const

describe.each(RUTAS)('%s', (_nombre, schema, base) => {
  const parsear = (extra: Record<string, unknown>) => schema.safeParse({ params: { venueId: 'v1' }, body: { ...base, ...extra } })

  it('🔴 sin los campos (apps viejas) el cuerpo queda EXACTAMENTE como hoy: no gana llaves', () => {
    const r = parsear({})
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body).toEqual(base)
  })

  it('con `null` en los dos campos (el POS serializa los opcionales con encodeDefaults) también pasa', () => {
    expect(parsear({ paraStaffVenueId: null, huellaRevision: null }).success).toBe(true)
    expect(parsear({ paraStaffVenueId: null }).success).toBe(true)
  })

  it('con la persona y su revisión pasa y los conserva', () => {
    const r = parsear({ paraStaffVenueId: ANA_SV, huellaRevision: REV })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body).toMatchObject({ paraStaffVenueId: ANA_SV, huellaRevision: REV })
  })

  it('una revisión suelta, sin persona, pasa (el servicio la ignora: idéntico a hoy)', () => {
    expect(parsear({ huellaRevision: REV }).success).toBe(true)
    expect(parsear({ paraStaffVenueId: null, huellaRevision: REV }).success).toBe(true)
  })

  it.each([
    ['la persona sin revisión', { paraStaffVenueId: ANA_SV }, /revisi[oó]n/i],
    ['la persona con la revisión en null', { paraStaffVenueId: ANA_SV, huellaRevision: null }, /revisi[oó]n/i],
    ['una persona que no es un cuid', { paraStaffVenueId: 'hola', huellaRevision: REV }, /persona/i],
    ['una persona que no es texto', { paraStaffVenueId: 7, huellaRevision: REV }, undefined],
    ['una revisión que no es un cuid', { paraStaffVenueId: ANA_SV, huellaRevision: 'viejo' }, /revisi[oó]n/i],
    ['una revisión suelta que no es un cuid', { huellaRevision: 7 }, undefined],
  ])('🔴 %s ⇒ no pasa, con un mensaje en español', (_caso, extra, mensaje) => {
    const r = parsear(extra)
    expect(r.success).toBe(false)
    if (!r.success) {
      const textos = r.error.issues.map(i => i.message)
      if (mensaje) expect(textos.join(' | ')).toMatch(mensaje)
      expect(textos.join(' ')).not.toMatch(/\b(Invalid|Expected|Required|String must)\b/)
    }
  })
})
