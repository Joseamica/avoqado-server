import { Prisma } from '@prisma/client'

/** 1.2 - 0.9 llega como 0.29999999999999993, y es 0.3: 15 cifras son las que un número de JS guarda exactas (igual que `precisionDelInventario`). */
export const sinRuido = (n: number): number => Number(n.toPrecision(15))

/**
 * Lo que la vista previa enseña debe caber en su columna: la base redondea callada y se guardaría otro número (hz:39ee10e9:D4, Codex r11:
 * 0.005 puntos por peso quedaba en 0.01, el doble). Se rechaza con su motivo, no se redondea: el número lo elige la persona.
 * `z.number().transform(sinRuido).refine(...hastaDecimales(2))`: primero se le quita el ruido, para enseñar, firmar y guardar el mismo número.
 */
export const hastaDecimales = (n: number): [(v: number) => boolean, string] => [
  v => Number.isFinite(v) && new Prisma.Decimal(v).decimalPlaces() <= n,
  `Lleva hasta ${n} decimales: con más se guardaría otro número. Dile al usuario cuál quedaría y pregúntale.`,
]
