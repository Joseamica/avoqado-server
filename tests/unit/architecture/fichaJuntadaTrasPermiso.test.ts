/**
 * hz:95925cb6:D13 (Codex r6 #4): toda ruta que CAMBIA una ficha por su id (`:customerId` con POST/PUT/PATCH/DELETE) en un router
 * que lleva a la ficha que quedó lleva `fichaJuntadaTrasPermiso` DESPUÉS de su `checkPermission`: el 409 «se juntó con otra»
 * sólo lo oye quien ya pudo cambiarla. Sin él, la ruta cambiaría la ficha vieja sin avisar.
 */
import { readFileSync } from 'fs'
import { join } from 'path'

const RUTAS = [
  'src/routes/dashboard.routes.ts',
  'src/routes/mobile.routes.ts',
  'src/routes/public.routes.ts',
  'src/routes/dashboard/creditPack.routes.ts',
  'src/routes/dashboard/referrals.routes.ts',
]

function cambiosPorFicha(archivo: string) {
  const texto = readFileSync(join(__dirname, '../../..', archivo), 'utf8')
  expect(texto).toContain("router.param('customerId', fichaJuntadaEnRuta)")
  const bloques = texto.split(/\n(?=router\.)/).filter(b => /^router\.(post|put|patch|delete)\(\s*'[^']*:customerId/.test(b))
  return bloques.map(b => b.slice(0, b.search(/\n\)|\)\n/) + 1))
}

describe('hz:95925cb6:D13 · cambiar una ficha por su id pasa por fichaJuntadaTrasPermiso después del permiso', () => {
  it.each(RUTAS)('%s', archivo => {
    for (const ruta of cambiosPorFicha(archivo)) {
      const permiso = ruta.indexOf('checkPermission(')
      const filtro = ruta.indexOf('fichaJuntadaTrasPermiso')
      expect({ ruta: ruta.split('\n').slice(0, 2).join(' '), permiso: permiso >= 0, despues: filtro > permiso }).toEqual(
        expect.objectContaining({ permiso: true, despues: true }),
      )
    }
  })

  it('encuentra las 11 rutas de hoy (si cambia, revisa que la nueva lleve el filtro)', () => {
    expect(RUTAS.flatMap(cambiosPorFicha)).toHaveLength(11)
  })
})
