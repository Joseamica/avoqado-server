/**
 * hz:58b9ff48:D2 — auditoría de SOLO LECTURA para publicar «conjuntos de permisos como lista exacta».
 *
 * Con el SERVIDOR anterior, un Conjunto de Permisos se evaluaba sumándole dependencias (`resolvePermissions`). Con el nuevo concede sólo
 * lo marcado. Un conjunto guardado ANTES del cambio pierde, al publicar, lo que esas dependencias le daban. Este script lista cada conjunto
 * guardado y lo que perdería. Medido el 18-dic-2026 en producción: 0 conjuntos.
 *
 *   1. ANTES de publicar el SERVIDOR (producción, sólo lectura) debe salir 0. «Si aparece uno, no se estrena»: se avisa al founder y,
 *      con su «sí, en prod», se le guarda a ese conjunto su lista con dependencias antes de publicar.
 *   2. Publicar el SERVIDOR antes que el DASHBOARD, como siempre. Con el SERVIDOR nuevo, un panel viejo ya no guarda casillas de
 *      conjuntos ni de puestos (409 «recarga la página», `EDITOR_DE_PERMISOS` 3); duplicar o renombrar sólo copia listas que ya existen.
 *   3. Ya sin el SERVIDOR anterior y ANTES de publicar el DASHBOARD: correrlo otra vez, sobre TODOS los conjuntos (no por fecha: un
 *      conjunto duplicado o renombrado tiene fecha nueva y lista vieja; Codex código r2 #1). Debe salir 0; si no, el mismo arreglo que
 *      en 1. En esos minutos la persona tuvo sólo lo marcado: menos, nunca más.
 *
 *   npx tsx scripts/audit-conjuntos-lista-exacta.ts
 *   (contra prod: exportar DATABASE_URL de sólo lectura; el script NO escribe nada.)
 *   Salida: exit 0 si ningún conjunto pierde nada · exit 2 con los casos listados · exit 1 error.
 */
import prisma from '../src/utils/prismaClient'
import { permissionListGrants, resolvePermissions } from '../src/lib/permissions'

const TOPE = 1000

async function main() {
  const conjuntos = await prisma.permissionSet.findMany({
    select: { id: true, venueId: true, name: true, permissions: true, updatedAt: true },
    orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    take: TOPE + 1,
  })
  if (conjuntos.length > TOPE) throw new Error(`Hay más de ${TOPE} conjuntos: revisa por negocio antes de publicar.`)

  const afectados = conjuntos
    // Con el evaluador del SERVIDOR: lo que un comodín de la lista ya concede no se pierde (Codex código r2 #2).
    .map(c => ({ ...c, pierde: [...resolvePermissions(c.permissions)].filter(p => !permissionListGrants(c.permissions, p)).sort() }))
    .filter(c => c.pierde.length > 0)

  console.log(`${conjuntos.length} conjunto(s).`)
  if (afectados.length === 0) return console.log('✅ Ninguno pierde permisos al pasar a lista exacta.')
  console.log(`⚠️  ${afectados.length} conjunto(s) perderían permisos que hoy tienen sin verlos marcados:`)
  for (const c of afectados)
    console.log(`  ${c.id} «${c.name}» · negocio ${c.venueId} · guardado ${c.updatedAt.toISOString()} · pierde: ${c.pierde.join(', ')}`)
  process.exitCode = 2
}

main()
  .catch(e => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
