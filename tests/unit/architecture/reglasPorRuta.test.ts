// Las rutas (`paths:`) de una regla de `.claude/rules/` se miden desde la raíz de la carpeta que la contiene. Un worktree
// dentro del repo (`.worktrees/<tema>/`) sólo carga las reglas de la carpeta principal (el workspace excluye las del worktree
// con `claudeMdExcludes`), así que una ruta sin `**/` al inicio no casa con `.worktrees/<tema>/src/…` y la regla no se activa
// justo donde se edita el código.
import fs from 'fs'
import path from 'path'

const REGLAS = path.join(__dirname, '../../../.claude/rules')

it('toda ruta de `paths:` en las reglas empieza con `**/`', () => {
  const sinPrefijo = fs
    .readdirSync(REGLAS)
    .filter(f => f.endsWith('.md'))
    .flatMap(f => {
      const cabecera = fs.readFileSync(path.join(REGLAS, f), 'utf8').match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''
      const rutas = cabecera.includes('paths:') ? [...cabecera.matchAll(/^\s*-\s*['"]([^'"]+)['"]/gm)].map(m => m[1]) : []
      return rutas.filter(r => !r.startsWith('**/')).map(r => `${f}: ${r}`)
    })
  expect(sinPrefijo).toEqual([])
})
