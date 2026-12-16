/**
 * Permisos 4d-1, opción 3 (founder, 15-dic: «lo que tu consideres bien hecho, la 3»; hz:a3cf9914:D28).
 *
 * Una pestaña del DASHBOARD abierta antes de publicar 4d enseña la cortesía con su nombre viejo y con el significado de antes.
 * Guardar desde ahí cambiaría algo distinto de lo que el dueño ve. Por eso quien guarda casillas (un puesto o un conjunto) dice
 * con qué editor lo hace, y el SERVIDOR sólo acepta el de hoy o uno más nuevo: la pestaña vieja recibe «Recarga la página» y no
 * se escribe nada. El nombre viejo tampoco se acepta nunca: ya no se guarda (se genera sólo hacia la terminal instalada).
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import dashboardRouter from '@/routes/dashboard.routes'
import { ConflictError } from '@/errors/AppError'
import { EDITOR_DE_PERMISOS, exigirEditorDePermisosAlDia } from '@/middlewares/editorDePermisosAlDia.middleware'

const correr = (body: unknown) => {
  const next = jest.fn()
  exigirEditorDePermisosAlDia({ body } as any, {} as any, next)
  expect(next).toHaveBeenCalledTimes(1)
  return next.mock.calls[0][0]
}
const esRecargar = (e: unknown) => {
  expect(e).toBeInstanceOf(ConflictError)
  expect((e as ConflictError).code).toBe('PANEL_DESACTUALIZADO')
  expect((e as ConflictError).message).toBe('Hay una versión nueva del panel: recarga la página del navegador para guardar los permisos.')
}
const cambios = (marcar: string[], desmarcar: string[] = []) => ({ cambios: { marcar, desmarcar }, version: 'v1' })

describe('el editor de permisos que guarda debe estar al día', () => {
  it('puesto: un panel que no dice su editor (de antes de 4d) recibe «Recarga la página»', () => {
    esRecargar(correr(cambios(['orders:read'])))
  })

  it('puesto: un editor más viejo que el de hoy recibe «Recarga la página»', () => {
    esRecargar(correr({ ...cambios(['orders:read']), editorDePermisos: EDITOR_DE_PERMISOS - 1 }))
  })

  it('puesto: un editor que no es número no pasa', () => {
    esRecargar(correr({ ...cambios(['orders:read']), editorDePermisos: String(EDITOR_DE_PERMISOS) }))
  })

  it('puesto: el editor de hoy guarda', () => {
    expect(correr({ ...cambios(['orders:comp'], ['orders:read']), editorDePermisos: EDITOR_DE_PERMISOS })).toBeUndefined()
  })

  it('puesto: un editor más nuevo también guarda (publicar el panel antes que el SERVIDOR no lo traba)', () => {
    expect(correr({ ...cambios(['orders:read']), editorDePermisos: EDITOR_DE_PERMISOS + 1 })).toBeUndefined()
  })

  it.each([
    ['marcar', cambios(['tpv-orders:comp'])],
    ['desmarcar', cambios([], ['tpv-orders:comp'])],
  ])('puesto: el nombre viejo de la cortesía al %s no se acepta, aunque el editor esté al día', (_, cuerpo) => {
    esRecargar(correr({ ...cuerpo, editorDePermisos: EDITOR_DE_PERMISOS }))
  })

  it('puesto con el cuerpo de antes de las listas exactas (`permissions`) también pide el editor', () => {
    esRecargar(correr({ permissions: ['orders:read'] }))
  })

  it('conjunto nuevo sin editor ⇒ «Recarga la página»', () => {
    esRecargar(correr({ name: 'Mesero plus', permissions: ['orders:read'] }))
  })

  it('conjunto nuevo con el nombre viejo ⇒ «Recarga la página»', () => {
    esRecargar(correr({ name: 'Mejorado', permissions: ['orders:read', 'tpv-orders:comp'], editorDePermisos: EDITOR_DE_PERMISOS }))
  })

  it('conjunto: si la lista con que abrió el editor trae el nombre viejo, es una pestaña de antes ⇒ «Recarga la página»', () => {
    esRecargar(
      correr({ permissions: ['orders:read'], basePermissions: ['orders:read', 'tpv-orders:comp'], editorDePermisos: EDITOR_DE_PERMISOS }),
    )
  })

  it('conjunto: el editor de hoy guarda, también «Todos los permisos»', () => {
    expect(correr({ name: 'Todo', permissions: ['*:*'], editorDePermisos: EDITOR_DE_PERMISOS })).toBeUndefined()
    expect(correr({ permissions: ['orders:read'], basePermissions: ['orders:read'], editorDePermisos: EDITOR_DE_PERMISOS })).toBeUndefined()
  })

  it('conjunto: cambiar sólo el nombre o el color no toca casillas y no pide editor', () => {
    expect(correr({ name: 'Cajeras de la tarde', color: '#7C3AED' })).toBeUndefined()
  })
})

describe('las rutas que guardan casillas lo revisan antes de validar el cuerpo (la validación quita los campos que no conoce)', () => {
  const capasDe = (metodo: string, ruta: string): any[] => {
    const capa = (dashboardRouter as any).stack.find((l: any) => l.route?.path === ruta && l.route.methods[metodo])
    if (!capa) throw new Error(`No existe ${metodo.toUpperCase()} ${ruta}`)
    return capa.route.stack.map((c: any) => c.handle)
  }

  it.each([
    ['put', '/venues/:venueId/role-permissions/:role'],
    ['post', '/venues/:venueId/permission-sets'],
    ['put', '/venues/:venueId/permission-sets/:id'],
  ])('%s %s', (metodo, ruta) => {
    const capas = capasDe(metodo, ruta)
    const donde = capas.indexOf(exigirEditorDePermisosAlDia)
    expect(donde).toBeGreaterThan(-1)
    // Después de autenticar y del permiso (quien no puede guardar recibe 403, no «Recarga»), antes de todo lo demás.
    const delPermiso = capas.findIndex(h => typeof h?.requiredPermission === 'string')
    expect(delPermiso).toBeGreaterThan(-1)
    expect(donde).toBe(delPermiso + 1)
  })
})
