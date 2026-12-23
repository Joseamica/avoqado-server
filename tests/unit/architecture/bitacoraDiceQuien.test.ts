/**
 * hz:00e03653:D9 — la Bitácora decía «Sistema» cuando una PERSONA borraba un cobro, cambiaba permisos, el menú o un descuento: el
 * asiento se escribía sin `staffId` y nadie se enteraba.
 *
 * Toda escritura de `ActivityLog` dice quién. Si el servicio no recibe al actor, el del contexto de la petición basta:
 *     logAction({ staffId: getContext()?.userId, … })      // import { getContext } from '@/observability/executionContext'
 * Si de verdad la hace el sistema (un job, un webhook, el público), escribe `staffId: null` y ya. La lista de
 * `bitacoraDiceQuien.reviewed.json` son las del sistema que ya existían, revisadas una por una: no crece.
 */
import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import revisadas from './bitacoraDiceQuien.reviewed.json'

const RAIZ = path.resolve(__dirname, '../../..')

type Escritura = { donde: string; clave: string; quien: string | null }

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const ruta = path.join(dir, e.name)
    return e.isDirectory() ? archivos(ruta) : e.name.endsWith('.ts') ? [ruta] : []
  })
}

const llave = (p: ts.ObjectLiteralElementLike, sf: ts.SourceFile) => (p.name ? p.name.getText(sf) : null)

/** Los asientos escritos con un objeto literal. `quien` es el texto de `staffId`, o `null` si no lo trae (ni un `...spread` que pudiera). */
export function escriturasDeBitacora(archivo: string, codigo: string): Escritura[] {
  if (!/logAction|activityLog/.test(codigo)) return []
  const sf = ts.createSourceFile(archivo, codigo, ts.ScriptTarget.Latest, true)
  const salida: Escritura[] = []
  const visita = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const funcion = n.expression.getText(sf)
      let asiento: ts.Expression | undefined
      if (/(^|\.)logAction$/.test(funcion)) asiento = n.arguments[0]
      else if (/activityLog\.create$/.test(funcion) && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
        const data = n.arguments[0].properties.find(p => llave(p, sf) === 'data')
        asiento = data && ts.isPropertyAssignment(data) ? data.initializer : undefined
      }
      if (asiento && ts.isObjectLiteralExpression(asiento)) {
        const valor = (nombre: string) => {
          const p = (asiento as ts.ObjectLiteralExpression).properties.find(x => llave(x, sf) === nombre)
          return !p ? null : ts.isPropertyAssignment(p) ? p.initializer.getText(sf).replace(/\s+/g, ' ') : nombre
        }
        const conSpread = asiento.properties.some(ts.isSpreadAssignment)
        salida.push({
          donde: `${archivo}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`,
          clave: `${archivo}#${(valor('action') ?? '?').slice(0, 80)}`,
          quien: valor('staffId') ?? (conSpread ? '...' : null),
        })
      }
    }
    ts.forEachChild(n, visita)
  }
  visita(sf)
  return salida
}

const escrituras = archivos(path.join(RAIZ, 'src')).flatMap(a =>
  escriturasDeBitacora(path.relative(RAIZ, a).split(path.sep).join('/'), fs.readFileSync(a, 'utf8')),
)

describe('la Bitácora dice quién (hz:00e03653:D9)', () => {
  it('el lector ve el asiento sin quién, con quién y con spread', () => {
    const leidas = escriturasDeBitacora(
      'x.ts',
      `logAction({ action: 'A' }); void logAction({ staffId, action: 'B' }); logAction({ ...quien, action: 'C' })
       tx.activityLog.create({ data: { action: 'D' } }); prisma.activityLog.create({ data: { staffId: null, action: 'E' } })`,
    )
    expect(leidas.map(e => [e.clave, e.quien])).toEqual([
      [`x.ts#'A'`, null],
      [`x.ts#'B'`, 'staffId'],
      [`x.ts#'C'`, '...'],
      [`x.ts#'D'`, null],
      [`x.ts#'E'`, 'null'],
    ])
    expect(escrituras.length).toBeGreaterThan(900)
  })

  it('ninguna escritura nueva sale sin decir quién', () => {
    const permitidas = Object.values(revisadas as Record<string, string[]>).flat()
    const sinQuien = escrituras.filter(e => e.quien === null)
    const restantes = [...permitidas]
    const nuevas = sinQuien.filter(e => {
      const i = restantes.indexOf(e.clave)
      if (i >= 0) restantes.splice(i, 1)
      return i < 0
    })
    expect(nuevas.map(e => `${e.donde}  ${e.clave.split('#')[1]}`)).toEqual([])
    // Ya dicen quién o ya no existen: bórralas de la lista, que sólo encoge.
    expect(restantes).toEqual([])
  })

  it('nadie lee a la persona de `req.user`, que no existe (es `req.authContext.userId`)', () => {
    expect(escrituras.filter(e => /\buser\b\s*(as any\))?\)?\??\.(uid|id|sub|staffId)\b/.test(e.quien ?? '')).map(e => e.donde)).toEqual([])
  })
})
