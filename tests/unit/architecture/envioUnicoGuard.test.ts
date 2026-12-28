/**
 * hz:dffff673:D9 — el panel pregunta por un guardado cuya respuesta se perdió y lo manda otra vez si le dicen «no llegó». Eso sólo es cierto en las
 * rutas que pasan por `envioUnico`, que corre al final de `authenticateTokenMiddleware`. Una escritura de `/dashboard` que revise la sesión de otra
 * forma se podría hacer dos veces: aquí falla. Si es a propósito, va en la lista Y en la que el panel excluye (`guardadoSeguro.ts`).
 */
import dashboardRoutes from '@/routes/dashboard.routes'

const SIN_SESION_DEL_PANEL = [/^\/auth\//]

type Capa = {
  name: string
  regexp: RegExp
  handle: { stack?: Capa[] } & ((...args: unknown[]) => unknown)
  route?: { path: string | string[]; methods: Record<string, boolean>; stack: Array<{ name: string }> }
}
const SESION = 'authenticateTokenMiddleware'

/** La dirección donde está montado un router, sacada de su expresión: «/^\/venues(?:\/([^/]+?))\/algo\/?(?=\/|$)/i» es «/venues/x/algo». */
const montadoEn = (capa: Capa) =>
  (capa.regexp as RegExp & { fast_slash?: boolean }).fast_slash
    ? ''
    : capa.regexp.source
        .replace('\\/?(?=\\/|$)', '')
        .replace(/^\^/, '')
        .replace(/\(\?:\\\/\(\[\^\\?\/\]\+\?\)\)/g, '/x')
        .replace(/\\\//g, '/')
        .replace(/\\(.)/g, '$1')

function escrituras(pila: Capa[], base = '', conSesion = false): Array<{ ruta: string; conSesion: boolean }> {
  const antes: Capa[] = []
  return pila.flatMap(capa => {
    if (capa.route) {
      const { path, methods, stack } = capa.route
      if (!['post', 'put', 'patch', 'delete', '_all'].some(m => methods[m])) return []
      return [path].flat().map(p => {
        const concreta = p.replace(/:[A-Za-z0-9_]+(\([^)]*\))?\??/g, 'x')
        const porElRouter = antes.some(a => a.regexp.test(concreta))
        return { ruta: base + p, conSesion: conSesion || porElRouter || stack.some(paso => paso.name === SESION) }
      })
    }
    if (capa.name === SESION) antes.push(capa)
    if (!capa.handle.stack) return []
    const aqui = montadoEn(capa)
    return escrituras(capa.handle.stack, base + aqui, conSesion || antes.some(a => a.regexp.test(aqui || '/')))
  })
}

describe('todo guardado del panel pasa por `envioUnico`', () => {
  const todas = escrituras((dashboardRoutes as unknown as { stack: Capa[] }).stack)

  it('encuentra las rutas (si no, la guardia no estaría mirando nada)', () => {
    expect(todas.length).toBeGreaterThan(600)
    expect(todas.filter(r => /^\/auth\//.test(r.ruta) && !r.conSesion).length).toBeGreaterThan(0)
  })

  // El panel manda sus guardados por `/dashboard/una-vez/…` para que una versión anterior conteste 404 en vez de hacerlos sin mirar su número.
  it('ninguna ruta del panel podría atender `/una-vez/…` por su cuenta', () => {
    const patrones = todas.map(r => new RegExp(`^${r.ruta.replace(/:[A-Za-z0-9_]+(\([^)]*\))?\??/g, '[^/]+')}/?$`, 'i'))
    expect(patrones.some(p => p.test('/cualquiera/account'))).toBe(true) // sí hay una ruta que empieza con lo que sea
    expect(todas.map(r => `/una-vez${r.ruta}`).filter(ruta => patrones.some(p => p.test(ruta)))).toEqual([])
  })

  it('ninguna escritura fuera de la lista se salta la sesión del panel', () => {
    const fuera = todas.filter(r => !r.conSesion && !SIN_SESION_DEL_PANEL.some(p => p.test(r.ruta))).map(r => r.ruta)
    expect(fuera).toEqual([])
  })
})
