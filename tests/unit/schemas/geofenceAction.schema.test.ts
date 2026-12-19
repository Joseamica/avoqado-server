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
