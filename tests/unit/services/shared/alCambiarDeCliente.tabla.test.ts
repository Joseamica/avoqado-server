// hz:2eb4740a:D14 — la misma tabla corre en los tres repos: al elegir, cambiar o quitar al cliente, a cada producto le queda lo mismo.
import tabla from '../../../fixtures/descuentoAlCambiarDeCliente.json'
import type { Cantidad, Rebaja } from '@/services/shared/descuentoSoloEnLaCaja'
import { alCambiarDeCliente, type ReglaConAlcance } from '@/services/shared/reglasDeCaja'

type Caso = {
  nombre: string
  hora: string
  renglon: { baseCents: number } & Cantidad
  trae: ({ id: string; grupoId: string | null } & Rebaja) | null
  quitadas: string[]
  grupo: string | null
  queda: string | null
}
const reglas = tabla.reglas as unknown as ReglaConAlcance[]

it('la tabla trae sus 21 casos', () => expect(tabla.casos).toHaveLength(21))

it.each((tabla.casos as unknown as Caso[]).map(c => [c.nombre, c] as const))('%s', (_nombre, c) => {
  // En los dos órdenes: lo que queda no depende de cómo llegaron las reglas.
  for (const orden of [reglas, [...reglas].reverse()]) {
    const { id = null, grupoId = null, ...rebaja } = c.trae ?? {}
    const r = alCambiarDeCliente({
      reglas: orden,
      producto: tabla.producto,
      hora: new Date(c.hora),
      zona: tabla.zona,
      renglon: c.renglon,
      trae: id ? { id, grupoId, rebaja: rebaja as Rebaja } : null,
      quitadas: c.quitadas,
      grupoId: c.grupo,
    })
    expect(r.cambia ? (r.regla?.id ?? null) : id).toBe(c.queda)
    // «Igual» no es volver a poner la misma: sin cambio no se toca el renglón.
    expect(r.cambia).toBe(c.queda !== id)
  }
})
