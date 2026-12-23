/**
 * Planes editables: los requisitos de código para prender el interruptor `PLANES_EDITABLES`.
 *
 * `SERVIDOR_LISTO_PARA_PLANES_EDITABLES` es `true` desde B5 (29-nov-2026): la LANDING ya lee la oferta en producción (§4.8).
 * No prende nada solo: prender sigue siendo un toque del founder en el SUPERADMIN, y `requisitosFaltantes` todavía exige la
 * versión 1 sembrada y ninguna campaña de lanzamiento activa de Pro o Premium.
 */
export const SERVIDOR_LISTO_PARA_PLANES_EDITABLES = true

/**
 * El cupón `INTRO_PRO_3M` queda fuera de toda compra con una versión del editor (≥ 2): B2 §12.2 lo excluye en
 * `planActivation.service.ts` y ninguna pantalla del alta lo ofrece. Borrar su código es limpieza aparte (founder, 27-nov).
 * Lo prueba `planActivation.service.test.ts` («guarda del supuesto del cupón»).
 */
export const cuponDeIntroduccionExcluidoConVersion = (): true => true
