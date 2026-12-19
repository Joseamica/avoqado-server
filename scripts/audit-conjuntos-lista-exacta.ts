/**
 * hz:58b9ff48:D2 — auditoría de SOLO LECTURA para publicar «conjuntos de permisos como lista exacta».
 *
 * Con el SERVIDOR anterior, un Conjunto de Permisos se evaluaba sumándole dependencias (`resolvePermissions`). Con el nuevo concede sólo
 * lo marcado. Un conjunto guardado ANTES del cambio pierde, al publicar, lo que esas dependencias le daban. Este script lista cada conjunto
 * guardado y lo que perdería. Medido el 18-dic-2026 en producción: 0 conjuntos.
 *
 *   1. ANTES de publicar el SERVIDOR (producción, sólo lectura) debe salir 0. «Si aparece uno, no se estrena»: se avisa al founder y,
 *      con su «sí, en prod», se le guarda a ese conjunto su lista con dependencias antes de publicar.
 *   2. Publicar el SERVIDOR antes que el DASHBOARD, como siempre. Con el SERVIDOR nuevo, un panel viejo ya no guarda conjuntos ni
 *      puestos (409 «recarga la página», `EDITOR_DE_PERMISOS` 3) hasta que sale el DASHBOARD nuevo: todo lo guardado antes de que el
 *      SERVIDOR nuevo quedara vivo lo escribió el editor viejo.
 *   3. DESPUÉS, ya sin el SERVIDOR anterior: `--hasta=<hora en que quedó vivo, ISO>` lista sólo lo guardado antes de esa hora. Debe
 *      salir 0; si no, mismo arreglo que en 1 (esos minutos, la persona tuvo sólo lo marcado: menos, nunca más).
 *
 *   npx tsx scripts/audit-conjuntos-lista-exacta.ts [--hasta=2026-12-20T03:00:00Z]
 *   (contra prod: exportar DATABASE_URL de sólo lectura; el script NO escribe nada.)
 *   Salida: exit 0 si ningún conjunto pierde nada · exit 2 con los casos listados · exit 1 error.
 */
import prisma from '../src/utils/prismaClient'
import { resolvePermissions } from '../src/lib/permissions'

const TOPE = 1000

async function main() {
  const hasta = process.argv.find(a => a.startsWith('--hasta='))?.slice('--hasta='.length)
  const corte = hasta ? new Date(hasta) : undefined
  if (corte && Number.isNaN(corte.getTime())) throw new Error(`--hasta no es una fecha ISO: ${hasta}`)

  const conjuntos = await prisma.permissionSet.findMany({
    where: corte ? { updatedAt: { lt: corte } } : {},
    select: { id: true, venueId: true, name: true, permissions: true, updatedAt: true },
    orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    take: TOPE + 1,
  })
  if (conjuntos.length > TOPE) throw new Error(`Hay más de ${TOPE} conjuntos: revisa por negocio antes de publicar.`)

  const afectados = conjuntos
    .map(c => ({ ...c, pierde: [...resolvePermissions(c.permissions)].filter(p => !c.permissions.includes(p)).sort() }))
    .filter(c => c.pierde.length > 0)

  console.log(`${conjuntos.length} conjunto(s)${corte ? ` guardados antes de ${corte.toISOString()}` : ''}.`)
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
