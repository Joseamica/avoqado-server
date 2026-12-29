/**
 * 🔴 La contraseña cifrada de la cuenta de un cliente sólo sale de la base si se pide por su nombre (hz:60d1595d:D1).
 *
 * `GET customers/:id`, `orders/:id` y `payments/:id` devolvían la ficha completa, con ella adentro, a cualquiera del personal. El omit
 * global de `src/utils/prismaClient.ts` la esconde en toda fila de `Customer`, también anidada. TypeScript no avisa si un lector deja de
 * pedirla (el tipo público del cliente no lleva el omit): ese lector diría «no tiene contraseña» de quien sí tiene.
 *
 * Lee el texto. La prueba con base real es `tests/integration/customers/contrasenaDelCliente.integration.test.ts`.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TableAccessControlService } from '@/services/dashboard/table-access-control.service'

const texto = (ruta: string) => readFileSync(join(__dirname, '../../..', ruta), 'utf8')

describe('la contraseña del cliente sólo sale de la base si se pide por su nombre', () => {
  it('el omit global la esconde en toda fila de Customer', () => {
    const omitGlobal = /const serverOnlyOmit = (\{[\s\S]*?\n\}) as const/.exec(texto('src/utils/prismaClient.ts'))?.[1] ?? ''
    expect(omitGlobal).toMatch(/\bcustomer:\s*\{\s*password:\s*true\s*\}/)
  })

  it.each(['src/services/public/customerPortal.public.service.ts', 'src/services/dashboard/juntarFichas.service.ts'])(
    '%s la sigue pidiendo por su nombre',
    ruta => expect(texto(ruta)).toMatch(/omit:\s*\{\s*password:\s*false\s*\}/),
  )

  it('el chat del panel no la puede consultar con SQL, donde el omit no llega', () => {
    expect(TableAccessControlService.getForbiddenColumns('Customer')).toContain('password')
  })
})
