/**
 * 🔴 El PIN de una persona sólo sale de la base si se pide por su nombre (hz:d4e88578:D2).
 *
 * El omit global de `src/utils/prismaClient.ts` lo esconde en toda fila de `StaffVenue`: una respuesta armada con la fila completa ya
 * no puede llevarlo por descuido. Quien lo necesita lo pide con `select: { pin: true }` u `omit: { pin: false }`, y está en esta lista
 * con su razón. ¿Truena por un lector nuevo? Antes de agregarlo: ¿no basta con saber si hay PIN? ¿A quién le llega?
 * También cuenta cuántas veces: si alguien quita uno, TypeScript no avisa y ese lector diría «no tiene PIN» de quien sí tiene.
 *
 * Lee el texto (importar el cliente lo construiría) y no ve el SQL a mano. La prueba con base real es
 * `tests/integration/dashboard/pinSoloPorSuNombre.integration.test.ts`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const RAIZ = join(__dirname, '../../..')
const texto = (ruta: string) => readFileSync(join(RAIZ, ruta), 'utf8')

const PIDEN_EL_PIN: Record<string, [veces: number, para: string]> = {
  'src/controllers/dashboard/auth.dashboard.controller.ts': [2, 'el propio: verlo en «Mi perfil» y saber si cambia'],
  'src/routes/dashboard/organizationConfig.routes.ts': [3, '«Usuarios»: decir si hay, avisar en qué sucursales falta y «Mostrar»'],
  'src/services/customer-display/posPollFingerprints.ts': [1, 'decirle a la caja si quien la usa tiene PIN'],
  'src/services/dashboard/team.dashboard.service.ts': [4, '«Equipo»: decir si hay y saber si cambia'],
  'src/services/dashboard/venue-access.service.ts': [1, 'dar acceso a otra sucursal conservando el suyo'],
  'src/services/invitation.service.ts': [1, 'aceptar sólo si nadie se lo cambió a la vez'],
  'src/services/mobile/dactilar/plantillaDactilar.service.ts': [1, 'registrar la huella exige el PIN de esa persona'],
  'src/services/mobile/screenUnlock.mobile.service.ts': [1, 'desbloquear la pantalla'],
  'src/services/organization-dashboard/venueDuplication.service.ts': [1, 'duplicar la sucursal lo conserva'],
  'src/services/superadmin/staff.superadmin.service.ts': [2, 'usuarios de la plataforma, sólo superadmin'],
  'src/services/tpv/campo/celular/celularesDeLaOrganizacion.service.ts': [1, 'decir si la persona tiene PIN'],
  'src/services/tpv/campo/celular/personasDeCampo.ts': [1, 'entrar en un celular de campo'],
  'scripts/conciliar-estructura-bait.ts': [1, 'la sucursal nueva hereda el de la persona'],
  'scripts/liberar-pines-retenidos.ts': [1, 'reportar los de quien está dado de baja'],
}
/** El omit mismo, y el PIN de la cuenta de AngelPay (otra tabla). */
const NO_CUENTAN = ['src/utils/prismaClient.ts', 'src/services/superadmin/angelpayUserAccount.service.ts']

describe('el PIN del personal sólo sale de la base si se pide por su nombre', () => {
  it('el omit global lo esconde en toda fila de StaffVenue', () => {
    const omitGlobal = /const serverOnlyOmit = (\{[\s\S]*?\n\}) as const/.exec(texto('src/utils/prismaClient.ts'))?.[1] ?? ''
    expect(omitGlobal).toMatch(/\bstaffVenue:\s*\{\s*pin:\s*true\s*\}/)
  })

  it('sólo lo piden estos archivos, las veces que dicen', () => {
    const piden: Record<string, number> = {}
    for (const carpeta of ['src', 'scripts'])
      for (const suelto of readdirSync(join(RAIZ, carpeta), { recursive: true, encoding: 'utf8' })) {
        const archivo = `${carpeta}/${suelto}`
        if (!archivo.endsWith('.ts') || NO_CUENTAN.includes(archivo)) continue
        const pedidos = texto(archivo)
          .replace(/^\s*(\/\/|\/?\*).*$/gm, '') // un comentario no pide nada
          .replace(/\bomit:\s*\{\s*pin:\s*true\s*\}/g, '')
        const veces = pedidos.match(/\bpin:\s*(true|false)\b/g)?.length
        if (veces) piden[archivo] = veces
      }
    expect(piden).toEqual(Object.fromEntries(Object.entries(PIDEN_EL_PIN).map(([archivo, [veces]]) => [archivo, veces])))
  })
})
