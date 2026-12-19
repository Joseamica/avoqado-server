// tests/unit/schemas/geofenceAction.schema.test.ts
// hz:134370aa:D2 · «ALERT» no es una orden de la terminal (TpvCommandType): la geovalla se guardaba en onEnter/onExit y
// tronaba con 500. Ahora se rechaza al validar, con 400 y en español; las tres acciones que sí son órdenes siguen pasando.
import { createGeofenceRuleSchema, updateGeofenceRuleSchema } from '../../../src/schemas/dashboard/tpv-command.schema'

const base = { name: 'Bodega', latitude: 19.4, longitude: -99.1, radiusMeters: 100, triggerType: 'EXIT' }
const crear = (action: string) => createGeofenceRuleSchema.safeParse({ body: { ...base, action } })
const editar = (action: string) => updateGeofenceRuleSchema.safeParse({ body: { action } })

describe('acción de la geovalla', () => {
  it('🔴 «ALERT» se rechaza al crear y al editar, con mensaje en español', () => {
    for (const r of [crear('ALERT'), editar('ALERT')]) {
      expect(r.success).toBe(false)
      if (!r.success) expect(r.error.issues[0].message).toMatch(/^La acción debe ser/)
    }
  })

  it('control — LOCK, UNLOCK y MAINTENANCE_MODE siguen pasando', () => {
    for (const a of ['LOCK', 'UNLOCK', 'MAINTENANCE_MODE']) {
      expect(crear(a).success).toBe(true)
      expect(editar(a).success).toBe(true)
    }
  })
})

// hz:1d254750:D1 · lo que la regla no guarda se rechaza en vez de tirarse en silencio.
describe('lo que la geovalla todavía no guarda', () => {
  it('🔴 horario, «DWELL» y varias terminales se rechazan al crear y al editar, en español', () => {
    const casos = [
      { activeFrom: '09:00', activeUntil: '18:00' },
      { activeDaysOfWeek: [1] },
      { triggerType: 'DWELL' },
      { terminalIds: ['a', 'b'] },
    ]
    for (const extra of casos) {
      for (const r of [
        createGeofenceRuleSchema.safeParse({ body: { ...base, action: 'LOCK', ...extra } }),
        updateGeofenceRuleSchema.safeParse({ body: extra }),
      ]) {
        expect(r.success).toBe(false)
        if (!r.success) expect(r.error.issues[0].message).toMatch(/^(La geovalla|El disparador|Una geovalla)/)
      }
    }
  })

  it('control — una terminal o ninguna sigue pasando', () => {
    expect(crear('LOCK').success).toBe(true)
    expect(createGeofenceRuleSchema.safeParse({ body: { ...base, action: 'LOCK', terminalIds: ['t1'] } }).success).toBe(true)
    expect(updateGeofenceRuleSchema.safeParse({ body: { terminalIds: [] } }).success).toBe(true)
  })
})
