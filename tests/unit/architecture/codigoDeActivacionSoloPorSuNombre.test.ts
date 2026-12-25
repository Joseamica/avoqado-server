/**
 * 🔴 El código de activación de una terminal y el resumen de su llave de órdenes sólo salen de la base si se piden por su nombre
 * (hz:7d798c6d:D1). Con serie + código cualquiera activa la terminal, y toda respuesta que llevaba la fila entera (Dispositivos, el
 * detalle de una venta, la ficha del negocio) se los daba a quien sólo puede ver.
 *
 * El omit global de `src/utils/prismaClient.ts` los esconde. ¿Truena por un lector nuevo? Antes de agregarlo: ¿a quién le llega?
 * También cuenta las veces: si alguien quita uno, TypeScript no avisa y ese lector vería una terminal «sin código».
 * La prueba con base real es `tests/integration/devices/prismaClient.terminalOmit.integration.test.ts`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const RAIZ = join(__dirname, '../../..')
const texto = (ruta: string) => readFileSync(join(RAIZ, ruta), 'utf8')

const PIDEN: Record<string, Record<string, [veces: number, para: string]>> = {
  activationCode: {
    'src/services/dashboard/terminal-activation.service.ts': [2, 'dar el código vigente y activar con él'],
    'src/services/dashboard/terminal-fleet.service.ts': [1, 'flotilla del SUPERADMIN'],
    'src/services/dashboard/terminals.superadmin.service.ts': [2, 'lista y ficha del SUPERADMIN'],
    'src/services/dashboard/terminalOrder/terminalOrder.service.ts': [1, 'el correo con los códigos al comprador'],
    'src/controllers/dashboard/terminalOrder.controller.ts': [1, 'el pedido, sólo a quien tiene `tpv:update`'],
    'src/controllers/superadmin/terminalOrder.superadmin.controller.ts': [1, 'el pedido en el SUPERADMIN'],
  },
  commandTokenHash: {
    'src/services/tpv/command-credential.service.ts': [1, 'comprobar la llave del aparato'],
    'src/controllers/tpv/terminal.tpv.controller.ts': [1, 'medir si la terminal trae su llave'],
  },
}

describe('el código de activación y el resumen de la llave sólo salen si se piden por su nombre', () => {
  const omitGlobal = /const serverOnlyOmit = (\{[\s\S]*?\n\}) as const/.exec(texto('src/utils/prismaClient.ts'))?.[1] ?? ''
  const deTerminal = /\n {2}terminal:\s*\{([^}]*)\}/.exec(omitGlobal)?.[1] ?? ''

  it.each(Object.keys(PIDEN))('%s: el omit global lo esconde y sólo lo piden estos archivos, las veces que dicen', campo => {
    expect(deTerminal).toMatch(new RegExp(`\\b${campo}:\\s*true\\b`))

    const piden: Record<string, number> = {}
    for (const carpeta of ['src', 'scripts'])
      for (const suelto of readdirSync(join(RAIZ, carpeta), { recursive: true, encoding: 'utf8' })) {
        const archivo = `${carpeta}/${suelto}`
        if (!archivo.endsWith('.ts') || archivo === 'src/utils/prismaClient.ts') continue
        const veces = texto(archivo)
          .replace(/^\s*(\/\/|\/?\*).*$/gm, '') // un comentario no pide nada
          .match(new RegExp(`\\b${campo}:\\s*(true|false)\\b`, 'g'))?.length
        if (veces) piden[archivo] = veces
      }
    expect(piden).toEqual(Object.fromEntries(Object.entries(PIDEN[campo]).map(([archivo, [veces]]) => [archivo, veces])))
  })
})
