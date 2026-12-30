/** hz:e255fb63:D1 · Un archivo no pasa por `res.json`: sus columnas de costo se quitan aquí. */
import { columnasQueVe } from '@/services/dashboard/export.helpers'
import { HISTORIAL_INVENTARIO_COLUMNAS } from '@/services/exports/exportadores/historialInventario.exportador'
import { marcaDeCostos, PERMISO_VER_COSTOS } from '@/lib/costosOcultos'

it('el historial sale sin costo unitario ni total, y con todo lo demás', () => {
  const ids = (ve: boolean) => columnasQueVe(HISTORIAL_INVENTARIO_COLUMNAS, ve).map(c => c.id)
  expect(ids(true)).toHaveLength(HISTORIAL_INVENTARIO_COLUMNAS.length)
  expect(ids(true).filter(c => !ids(false).includes(c))).toEqual(['cost', 'totalCost'])
})

describe('lo que la sesión le dice a la app', () => {
  const antes = process.env.COSTOS_SE_PUEDEN_OCULTAR
  afterAll(() => {
    if (antes === undefined) delete process.env.COSTOS_SE_PUEDEN_OCULTAR
    else process.env.COSTOS_SE_PUEDEN_OCULTAR = antes
  })

  it('🔴 apagado no viaja nada; prendido dice sí o no, y los comodines la cubren', () => {
    delete process.env.COSTOS_SE_PUEDEN_OCULTAR
    expect(marcaDeCostos(['inventory:read'])).toEqual({})
    process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
    expect(marcaDeCostos(['inventory:read'])).toEqual({ costosOcultos: true })
    for (const p of [PERMISO_VER_COSTOS, 'inventory:*', '*:*']) expect(marcaDeCostos([p])).toEqual({ costosOcultos: false })
  })
})
