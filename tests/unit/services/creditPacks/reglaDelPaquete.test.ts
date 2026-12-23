/**
 * hz:433063d4:D18, Task 13: la regla del dinero del paquete (diseño §3.3). Lo que el paquete todavía pide = lo apartado menos lo
 * absorbido; el tope = lo que conserva la cuenta menos eso; la regla se rompe sólo si el paquete pide algo y el tope pasa de la
 * tolerancia de centavo del cierre.
 */
import { reglaDelPaquete } from '@/services/creditPacks/paqueteEnElFolio'

describe('reglaDelPaquete', () => {
  it.each([
    // Folio de $1,100 (paquete $1,000 + shake $100): se pueden devolver $100 sin «Devolver paquete».
    [
      { conservadoVentaCents: 110000, apartadoCents: 100000, absorbidoCents: 0 },
      { pideCents: 100000, topeCents: 10000, rota: false },
    ],
    // Pagado con $999.99: el centavo de tolerancia no rompe la regla.
    [
      { conservadoVentaCents: 99999, apartadoCents: 100000, absorbidoCents: 0 },
      { topeCents: -1, rota: false, faltanteCents: 0 },
    ],
    // Dos centavos ya la rompen.
    [
      { conservadoVentaCents: 99998, apartadoCents: 100000, absorbidoCents: 0 },
      { topeCents: -2, rota: true, faltanteCents: 2 },
    ],
    // La terminal devolvió $1,000 de un folio de $1,100: faltan $900.
    [
      { conservadoVentaCents: 10000, apartadoCents: 100000, absorbidoCents: 0 },
      { topeCents: -90000, rota: true, faltanteCents: 90000 },
    ],
    // El negocio absorbió esos $900: la regla vuelve a estar en orden, sin margen.
    [
      { conservadoVentaCents: 10000, apartadoCents: 100000, absorbidoCents: 90000 },
      { pideCents: 10000, topeCents: 0, rota: false },
    ],
    // Absorbió más de lo apartado (se retiró otro paquete): el paquete no pide nada, nunca negativo.
    [
      { conservadoVentaCents: 0, apartadoCents: 50000, absorbidoCents: 90000 },
      { pideCents: 0, topeCents: 0, rota: false },
    ],
    // Nada apartado (folio sin pagar, o paquete ya devuelto): nunca se rompe, aunque la cuenta no conserve nada.
    [
      { conservadoVentaCents: 0, apartadoCents: 0, absorbidoCents: 0 },
      { pideCents: 0, rota: false, faltanteCents: 0 },
    ],
    [
      { conservadoVentaCents: -5000, apartadoCents: 0, absorbidoCents: 0 },
      { pideCents: 0, topeCents: -5000, rota: false },
    ],
  ])('reglaDelPaquete(%o)', (n, esperado) => expect(reglaDelPaquete(n)).toMatchObject(esperado))
})
