/**
 * Lógica PURA del relleno del costo de lo vendido por pieza (hz:7dc9092c:D21). Sin base: la prueba la corre sola.
 *
 * Desde hz:7dc9092c:D1 cada venta por pieza guarda en su `InventoryMovement` SALE el `Product.cost` vigente al vender
 * (`deductSimpleStock`, `unitCost: product.cost`: misma columna Decimal(10,2), sin redondeo ni signo extra). Lo vendido antes
 * quedó con `unitCost` vacío y suma $0 al costo de ventas. El relleno escribe lo mismo que D1 habría escrito, con el costo de
 * HOY del producto (opción «b» del founder), y nunca en un mes contable cerrado.
 */
import { Prisma } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'

const RE_MES = /^\d{4}-(0[1-9]|1[0-2])$/
export const LOTE_POR_DEFECTO = 200
export const LOTE_MAXIMO = 1000

export interface Opciones {
  aplicar: boolean
  venueId: string | null
  todos: boolean
  desde: string | null // AAAA-MM, mes del negocio
  hasta: string | null
  lote: number
  base: 'local' | 'render'
  confirmHost: string | null
}

const CON_VALOR = new Set(['--venue', '--desde', '--hasta', '--lote', '--base', '--confirm-host'])
const SIN_VALOR = new Set(['--apply', '--all', '--dry-run'])

/** Lee la línea de comandos. Simulación por defecto; escribir pide `--apply` y decir a quién (`--venue <id>` o `--all`). */
export function leerOpciones(argv: string[]): Opciones | { error: string } {
  const valores = new Map<string, string>()
  const banderas = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (SIN_VALOR.has(a)) banderas.add(a)
    else if (CON_VALOR.has(a)) {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) return { error: `${a} necesita un valor.` }
      valores.set(a, v)
      i++
    } else return { error: `No conozco «${a}».` }
  }

  const aplicar = banderas.has('--apply')
  if (aplicar && banderas.has('--dry-run')) return { error: '--apply y --dry-run se contradicen.' }
  const venueId = valores.get('--venue') ?? null
  const todos = banderas.has('--all')
  if (venueId && todos) return { error: 'Usa --venue <id> o --all, no los dos.' }
  if (aplicar && !venueId && !todos) return { error: '--apply necesita --venue <id> o --all.' }

  const desde = valores.get('--desde') ?? null
  const hasta = valores.get('--hasta') ?? null
  for (const [bandera, mes] of [
    ['--desde', desde],
    ['--hasta', hasta],
  ] as const) {
    if (mes !== null && !RE_MES.test(mes)) return { error: `${bandera} espera AAAA-MM (recibí «${mes}»).` }
  }
  if (desde && hasta && desde > hasta) return { error: '--desde va después de --hasta.' }

  const loteCrudo = valores.get('--lote')
  const lote = loteCrudo === undefined ? LOTE_POR_DEFECTO : Number(loteCrudo)
  if (!Number.isInteger(lote) || lote < 1 || lote > LOTE_MAXIMO) return { error: `--lote espera un entero de 1 a ${LOTE_MAXIMO}.` }

  const base = valores.get('--base') ?? 'local'
  if (base !== 'local' && base !== 'render') return { error: '--base sólo acepta «local» o «render».' }

  return { aplicar, venueId, todos, desde, hasta, lote, base, confirmHost: valores.get('--confirm-host') ?? null }
}

/** Mes contable (AAAA-MM) de un movimiento: el del NEGOCIO, como lo cortan el costo de ventas y el candado de periodo. */
export function mesDelMovimiento(createdAt: Date, tz: string): string {
  return formatInTimeZone(createdAt, tz, 'yyyy-MM')
}

/** Ventana UTC [desde, hasta) que cubre los meses pedidos en la zona del negocio; sólo acota la lectura (el mes decide). */
export function ventanaUtc(desde: string | null, hasta: string | null, tz: string): { gte?: Date; lt?: Date } {
  const ventana: { gte?: Date; lt?: Date } = {}
  if (desde) ventana.gte = fromZonedTime(`${desde}-01T00:00:00.000`, tz)
  if (hasta) {
    const [y, m] = hasta.split('-').map(Number)
    const siguiente = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
    ventana.lt = fromZonedTime(`${siguiente}-01T00:00:00.000`, tz)
  }
  return ventana
}

export type Decision = 'RELLENAR' | 'YA_TIENE_COSTO' | 'FUERA_DE_RANGO' | 'MES_CERRADO' | 'PRODUCTO_SIN_COSTO' | 'COSTO_MAYOR_AL_PRECIO'

export interface Fila {
  id: string
  quantity: Prisma.Decimal
  unitCost: Prisma.Decimal | null
  costoDelProducto: Prisma.Decimal | null
  precioDelProducto: Prisma.Decimal | null
  mes: string
}

/**
 * Qué se hace con UN movimiento. El orden importa:
 *  1. ya tiene costo → no se toca (idempotente: la segunda corrida no cambia nada, y nunca se pisa lo que D1 congeló);
 *  2. fuera de --desde/--hasta → no se toca;
 *  3. mes cerrado → no se toca (lo declarado no se mueve);
 *  4. el producto no tiene costo (vacío o $0) → no se toca: escribir $0 no suma nada y tapaba un relleno futuro;
 *  5. el costo de hoy es mayor que el precio (con precio > $0) → no se toca y se reporta: casi siempre es un costo mal capturado
 *     (medido el 4-dic: un producto de $650 con costo $20,300 era el 92 % del relleno de su negocio). Corregido el costo, una
 *     segunda corrida lo llena.
 */
export function decidir(f: Fila, cerrados: ReadonlySet<string>, desde: string | null, hasta: string | null): Decision {
  if (f.unitCost !== null) return 'YA_TIENE_COSTO'
  if ((desde && f.mes < desde) || (hasta && f.mes > hasta)) return 'FUERA_DE_RANGO'
  if (cerrados.has(f.mes)) return 'MES_CERRADO'
  if (f.costoDelProducto === null || f.costoDelProducto.lte(0)) return 'PRODUCTO_SIN_COSTO'
  if (f.precioDelProducto?.gt(0) && f.costoDelProducto.gt(f.precioDelProducto)) return 'COSTO_MAYOR_AL_PRECIO'
  return 'RELLENAR'
}

/** |cantidad| × costo en centavos, medio centavo hacia arriba y por movimiento: la misma cuenta que `enCentavos` de cogs.service. */
export function centavosDelMovimiento(quantity: Prisma.Decimal, costo: Prisma.Decimal): number {
  return new Prisma.Decimal(quantity).abs().mul(costo).mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber()
}

export interface Resumen {
  rellenar: number
  centavos: number
  yaTiene: number
  fueraDeRango: number
  mesCerrado: number
  sinCosto: number
  costoMayorAlPrecio: number
}

export const resumenVacio = (): Resumen => ({
  rellenar: 0,
  centavos: 0,
  yaTiene: 0,
  fueraDeRango: 0,
  mesCerrado: 0,
  sinCosto: 0,
  costoMayorAlPrecio: 0,
})

export interface Grupo {
  mes: string
  costo: Prisma.Decimal
  ids: string[]
  centavos: number
}

/**
 * Plan de un lote: los ids a escribir agrupados por (mes, costo) — una escritura por grupo, y el mes a la mano para volver a mirar
 * su candado dentro de la transacción — y el resumen por mes. El valor escrito es `costoDelProducto` tal cual, como D1.
 */
export function planDelLote(
  filas: Fila[],
  cerrados: ReadonlySet<string>,
  desde: string | null,
  hasta: string | null,
): { grupos: Map<string, Grupo>; porMes: Map<string, Resumen> } {
  const grupos = new Map<string, Grupo>()
  const porMes = new Map<string, Resumen>()
  for (const f of filas) {
    const r = porMes.get(f.mes) ?? resumenVacio()
    porMes.set(f.mes, r)
    const d = decidir(f, cerrados, desde, hasta)
    if (d === 'YA_TIENE_COSTO') r.yaTiene++
    else if (d === 'FUERA_DE_RANGO') r.fueraDeRango++
    else if (d === 'MES_CERRADO') r.mesCerrado++
    else if (d === 'PRODUCTO_SIN_COSTO') r.sinCosto++
    else if (d === 'COSTO_MAYOR_AL_PRECIO') r.costoMayorAlPrecio++
    else {
      const costo = f.costoDelProducto as Prisma.Decimal
      const centavos = centavosDelMovimiento(f.quantity, costo)
      r.rellenar++
      r.centavos += centavos
      const llave = `${f.mes}|${costo.toFixed(2)}`
      const g = grupos.get(llave) ?? { mes: f.mes, costo, ids: [], centavos: 0 }
      g.ids.push(f.id)
      g.centavos += centavos
      grupos.set(llave, g)
    }
  }
  return { grupos, porMes }
}

/** La URL de la base sin contraseña, para imprimirla antes de hacer nada. */
export function urlSinContrasena(url: string): string {
  const u = new URL(url)
  if (u.password) u.password = '***'
  return u.toString()
}
