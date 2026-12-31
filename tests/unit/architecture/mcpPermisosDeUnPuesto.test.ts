/**
 * hz:20bf198f:D13 · Una herramienta del asistente que exige un permiso que ningún puesto trae de fábrica le contesta «Missing permission» hasta a la
 * dueña. Pasó con `mcp:write`: es de la CONEXIÓN (lo revisa `enforceWriteScope` en cada escritura), no de un puesto.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { StaffRole } from '@prisma/client'
import { fabricaConcede } from '@/lib/permissions'

const DIR = join(process.cwd(), 'src/mcp')
const exigidos = readdirSync(DIR, { recursive: true })
  .map(String)
  .filter(f => f.endsWith('.ts'))
  .flatMap(f =>
    [...readFileSync(join(DIR, f), 'utf8').matchAll(/requirePermission\(\s*'([^']+)'/g)].map(m => ({ archivo: f, permiso: m[1] })),
  )

it('🔴 todo permiso que exige una herramienta lo trae algún puesto de fábrica', () => {
  expect(exigidos.length).toBeGreaterThan(200)
  const puestos = Object.values(StaffRole).filter(r => r !== 'SUPERADMIN')
  expect(exigidos.filter(({ permiso }) => !puestos.some(r => fabricaConcede(r, permiso)))).toEqual([])
})
