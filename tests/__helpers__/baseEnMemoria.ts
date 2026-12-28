import { Prisma } from '@prisma/client'

/**
 * D661: un `where` de Prisma evaluado sobre filas en memoria, para que las pruebas de topes cuenten FILAS (lo que el filtro de verdad
 * selecciona) y no la forma del filtro. Sólo lo que usan los ayudantes de `online-ordering/constants.ts`: igualdad, `not`, `in`,
 * `notIn`, `gt` de fechas, `startsWith`, una ruta JSON (`path` + `equals`, o `path` + `not: Prisma.AnyNull` = «trae algo ahí»; otro `not`
 * truena), `AND`, `OR`, `NOT` sobre campos escalares y una relación anidada (`order: { … }`). Como en Postgres, un `not` sobre un valor
 * ausente no empata, `campo: null` empata con un campo ausente (es NULL) y un `NOT` sobre un campo NULL tampoco empata
 * (`NOT (NULL LIKE 'x%')` es NULL).
 */
export function cumpleWhere(fila: any, where: Record<string, any>): boolean {
  return Object.entries(where).every(([campo, condicion]) => {
    if (campo === 'AND') return (condicion as Record<string, any>[]).every(w => cumpleWhere(fila, w))
    if (campo === 'OR') return (condicion as Record<string, any>[]).some(w => cumpleWhere(fila, w))
    if (campo === 'NOT') {
      const w = condicion as Record<string, any>
      return Object.keys(w).every(c => fila?.[c] !== null && fila?.[c] !== undefined) && !cumpleWhere(fila, w)
    }
    const valor = fila?.[campo]
    if (condicion === null) return valor === null || valor === undefined
    if (typeof condicion !== 'object' || condicion instanceof Date) return valor === condicion
    if ('path' in condicion) {
      const enLaRuta = (condicion.path as string[]).reduce((o, k) => o?.[k], valor)
      if (!('not' in condicion)) return enLaRuta === condicion.equals
      if (condicion.not !== Prisma.AnyNull) throw new Error('cumpleWhere: en una ruta JSON sólo sabe `not: Prisma.AnyNull`')
      return enLaRuta !== undefined && enLaRuta !== null
    }
    if ('gt' in condicion) return valor instanceof Date && valor.getTime() > condicion.gt.getTime()
    if ('not' in condicion) return valor !== undefined && valor !== null && valor !== condicion.not
    if ('in' in condicion) return condicion.in.includes(valor)
    if ('notIn' in condicion) return !condicion.notIn.includes(valor)
    if ('startsWith' in condicion) return typeof valor === 'string' && valor.startsWith(condicion.startsWith)
    return cumpleWhere(valor, condicion)
  })
}

/** Cuenta como `count({ where })` sobre la lista. */
export const contar =
  (filas: any[]) =>
  async ({ where }: { where: Record<string, any> }) =>
    filas.filter(f => cumpleWhere(f, where)).length
