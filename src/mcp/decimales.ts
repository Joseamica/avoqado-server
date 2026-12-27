import { Prisma } from '@prisma/client'

/**
 * Lo que se redondea es lo que se enseña, se confirma y se guarda (hz:39ee10e9:D4). El asistente manda el resultado de sus cuentas:
 * 11999999.999998912 gramos o $199.989999. No se intenta adivinar si eso es ruido o de verdad (Codex r12 a r15 tumbó cuatro márgenes): si
 * al redondear cambia menos de 1 en 1,000, da igual y queda redondeado; si cambia más (0.0015 a 0.002, 0.005 a 0.01), se deja como llegó y
 * `hastaDecimales` lo rechaza para que la persona elija.
 */
export const sinRuido =
  (n: number) =>
  (v: number): number => {
    const cerca = new Prisma.Decimal(v).toDecimalPlaces(n).toNumber() // como la base: la mitad sube (toFixed deja 49.995 en 49.99)
    return Math.abs(v - cerca) <= Math.abs(v) / 1000 ? cerca : v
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
