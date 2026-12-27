import { Prisma } from '@prisma/client'

/**
 * El asistente manda el resultado de sus cuentas: 10 - 9.9 llega como 0.09999999999999964 y es 0.1; 5,000 paquetes de 2.4 kg, en gramos,
 * suman 11999999.999998912 y son 12000000. El ruido crece con el tamaño del número, así que el margen también: con uno fijo, o fallaban las
 * sumas largas, o $199.989999 pasaba por $199.99 (Codex r12 a r14). Lo que queda fuera (0.0015 con 3) no se toca y `hastaDecimales` lo
 * rechaza. Nunca vuelve cero lo que no lo es.
 */
export const sinRuido =
  (n: number) =>
  (v: number): number => {
    const cerca = Number(v.toFixed(n))
    const margen = Math.min(1e-9 + Math.abs(v) * 1e-12, 0.5 * 10 ** -(n + 2))
    return Math.abs(v - cerca) < margen && cerca !== 0 ? cerca : v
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
