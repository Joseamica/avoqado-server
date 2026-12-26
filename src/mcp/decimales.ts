import { Prisma } from '@prisma/client'

/**
 * El asistente manda el resultado de sus cuentas: 10 - 9.9 llega como 0.09999999999999964, y es 0.1. Si está a menos de una milmillonésima de
 * un número con `n` decimales, es ése; si no (0.0015 con 3), se queda igual y `hastaDecimales` lo rechaza. Nunca vuelve cero lo que no lo es.
 */
export const sinRuido =
  (n: number) =>
  (v: number): number => {
    const cerca = Number(v.toFixed(n))
    return Math.abs(v - cerca) < 1e-9 && cerca !== 0 ? cerca : v
  }

/**
 * Lo que la vista previa enseña debe caber en su columna: la base redondea callada y se guardaría otro número (hz:39ee10e9:D4, Codex r11:
 * 0.005 puntos por peso quedaba en 0.01, el doble). Se rechaza con su motivo, no se redondea: el número lo elige la persona.
 * `z.number().transform(sinRuido(2)).refine(...hastaDecimales(2))`: primero se le quita el ruido, para enseñar, firmar y guardar el mismo número.
 */
export const hastaDecimales = (n: number): [(v: number) => boolean, string] => [
  v => Number.isFinite(v) && new Prisma.Decimal(v).decimalPlaces() <= n,
  `Lleva hasta ${n} decimales: con más se guardaría otro número. Dile al usuario cuál quedaría y pregúntale.`,
]
