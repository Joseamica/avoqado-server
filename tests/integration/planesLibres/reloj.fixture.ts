import { diaLocal } from '@/services/planesLibres/avisosDelPlan.service'

/**
 * Pone el reloj de la prueba a las 19:00 de hoy en Ciudad de México, detenido, y sólo `Date` (los temporizadores siguen de verdad). Cada
 * archivo lo suelta en su `afterEach` con `jest.useRealTimers()`; para que pase el tiempo, `jest.setSystemTime`.
 *
 * «Vence hoy» es un día de calendario: con el reloj de verdad, entre las 23:58 y las 24:00 «dentro de 2 minutos» ya es mañana y la prueba
 * comprobaba otro aviso, o ninguno. A las 19:00 en UTC ya es mañana: un aviso que cuente el día en UTC sale rojo a cualquier hora que
 * corra. Y no más tarde: la base pone la hora de verdad en `createdAt`, y un aviso con más de 20 h ya no se manda.
 */
export const alas19 = () =>
  jest.useFakeTimers({
    now: diaLocal(new Date(), 'America/Mexico_City').getTime() + 25 * 60 * 60_000, // 19:00 en UTC−6
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })
