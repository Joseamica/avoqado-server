// «Permisos como Square», fase 2 (hz:e255fb63:D3): el mapa de dependencias del editor.
import { DEPENDENCIAS_DEL_EDITOR, loQueNecesita, losQueLoNecesitan } from '@/lib/dependenciasDelEditor'
import { permisosConocidos } from '@/lib/permisosDelRol'

const relaciones = Object.entries(DEPENDENCIAS_DEL_EDITOR).flatMap(([de, a]) => a.map(necesita => [de, necesita] as const))

describe('mapa de dependencias del editor', () => {
  // Medido el 3-dic-2026 al nacer el mapa: 150 relaciones, 126 de ellas ya estaban en el mapa viejo y 24 son nuevas.
  // 18-dic-2026 (hz:30cef9bc:D1): −2 a propósito, «Programar comandos» y «Gestionar geovallas» dejaron de ser casilla.
  it('trae al menos las 149 relaciones de la auditoría (una dependencia real nueva se agrega; ninguna se pierde sin querer)', () => {
    expect(relaciones.length).toBeGreaterThanOrEqual(149)
  })

  it('ninguna casilla se necesita a sí misma, ni directo ni por cadena (sin ciclos)', () => {
    const enCiclo = Object.keys(DEPENDENCIAS_DEL_EDITOR).filter(p => loQueNecesita(p).includes(p))
    expect(enCiclo).toEqual([])
  })

  it('ninguna relación directa repite lo que ya llega por una cadena', () => {
    const repetidas = relaciones.filter(([de, necesita]) =>
      DEPENDENCIAS_DEL_EDITOR[de].some(otra => otra !== necesita && loQueNecesita(otra).includes(necesita)),
    )
    expect(repetidas).toEqual([])
  })

  it('todos los nombres son permisos conocidos (la terminal compara nombres exactos)', () => {
    const conocidos = new Set(permisosConocidos())
    const desconocidos = [...new Set(relaciones.flat())].filter(p => !conocidos.has(p))
    expect(desconocidos).toEqual([])
  })

  it('🔴 ya no regala lo que la auditoría encontró: pedidos sin cotizaciones, configurar vales sin cobrar, bloquear sin el mando general', () => {
    expect(loQueNecesita('orders:create')).toEqual(['menu:read', 'orders:read'])
    expect(loQueNecesita('area-tickets:configure')).toEqual([])
    expect(loQueNecesita('tpv:command:lock')).toEqual(['tpv:read'])
    expect(loQueNecesita('venues:manage')).toEqual(['venues:read'])
    expect(loQueNecesita('payments:create')).toEqual([])
  })

  // Codex vc-codigo-r1 #8: «Administrar cajas» se usa en la ficha del aparato del DASHBOARD, que abre con `tpv:read`.
  it('«Administrar cajas» necesita «Ver aparatos»: sin él, la ficha donde se elige la caja no abre', () => {
    expect(loQueNecesita('cash-registers:manage')).toEqual(['tpv:read'])
    expect(losQueLoNecesitan('tpv:read')).toContain('cash-registers:manage')
  })

  it('prender arrastra la cadena completa y apagar dice todo lo que deja de servir', () => {
    expect(loQueNecesita('payments:refund-to-cash')).toEqual(['payments:read', 'payments:refund'])
    expect(loQueNecesita('inventory-transfers:approve')).toEqual(['inventory-transfers:read', 'inventory:read'])
    expect(losQueLoNecesitan('payments:refund')).toEqual(['payments:refund-to-cash'])
    expect(losQueLoNecesitan('tables:read')).toEqual([
      'orders:merge',
      'tables:configure',
      'tables:manage-all',
      'tables:pay-any',
      'tables:update',
      'tpv-tables:assign',
    ])
  })
})
