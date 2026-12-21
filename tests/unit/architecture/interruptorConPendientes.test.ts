/**
 * Planes libres (Astra 19-dic, `direccion-astra-coherencia-b1.md` del workspace): el interruptor no se prende mientras falte algo de
 * `PENDIENTES_PARA_PRENDER`, y esa lista sólo puede encoger (ninguna clave nueva fuera de P1–P7).
 */
import { PENDIENTES_PARA_PRENDER, PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'

const CONOCIDAS = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7']

describe('el interruptor de planes libres y sus pendientes', () => {
  it('no se prende con pendientes', () => {
    // Prendido, lo que falta debe ser nada (el error lista lo que falta); apagado, no se exige nada.
    expect(PLANES_LIBRES_LISTOS ? [...PENDIENTES_PARA_PRENDER] : []).toEqual([])
  })

  it('la lista sólo encoge: ninguna clave fuera de P1–P7, ni repetida', () => {
    expect(PENDIENTES_PARA_PRENDER.filter(clave => !CONOCIDAS.includes(clave))).toEqual([])
    expect(new Set(PENDIENTES_PARA_PRENDER).size).toBe(PENDIENTES_PARA_PRENDER.length)
  })
})
