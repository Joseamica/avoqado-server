import { Prisma } from '@prisma/client'

/**
 * Lo que la vista previa enseña debe caber en su columna: la base redondea callada y se guardaría otro número (hz:39ee10e9:D4, Codex r11:
 * 0.005 puntos por peso quedaba en 0.01, el doble). Se rechaza con su motivo, no se redondea: el número lo elige la persona.
 * `z.number().refine(...hastaDecimales(2))`
 */
export const hastaDecimales = (n: number): [(v: number) => boolean, string] => [
  v => Number.isFinite(v) && new Prisma.Decimal(v).decimalPlaces() <= n,
  `Lleva hasta ${n} decimales: con más se guardaría otro número. Dile al usuario cuál quedaría y pregúntale.`,
]
