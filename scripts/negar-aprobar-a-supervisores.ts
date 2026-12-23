/**
 * Quitarle a los supervisores (MANAGER) de PlayTelecom el aprobar ventas (spec 2026-10-30 §5.8, plan A10). En seco por defecto.
 *
 *   npx tsx scripts/negar-aprobar-a-supervisores.ts --org-id=<id>                    # simulación, base local
 *   npx tsx scripts/negar-aprobar-a-supervisores.ts --org-id=<id> --base render      # simulación contra RENDER_DATABASE_URL
 *   npx tsx scripts/negar-aprobar-a-supervisores.ts --org-id=<id> --base render --apply --confirm-host=<host> --modified-by=<staffId>
 *
 * Agrega `sale-verifications:approve` a `VenueRolePermission.deniedPermissions` de MANAGER en CADA tienda de la organización
 * (el permiso se revisa contra la tienda de la venta, y cualquiera puede serlo), sin borrar lo que ya tenía negado; la tienda
 * sin fila de MANAGER la recibe nueva. `review` sigue: el supervisor ve las ventas. Es configuración, no código (verticales a
 * la medida). Se puede repetir.
 *
 * Un MANAGER con `PermissionSet` propio no usa los permisos del rol: si su conjunto concede `approve` o `review`, la negación no
 * lo alcanza. El script lo REPORTA y no lo toca (decide el negocio).
 *
 * También REPORTA, sin tocar, al MANAGER que tenga `manual-sales:create` (en la fila de su rol o en su `PermissionSet`): Ventas
 * externas crea ventas ya aprobadas, así que por ahí sigue aprobando aunque `approve` esté negado.
 *
 * `--modified-by` es quien firma el cambio (`VenueRolePermission.modifiedBy` es obligatorio). Escribir en producción pide el
 * «sí, en prod» del founder (Parte D del plan).
 */
import 'dotenv/config'

import { correr, elegirBase, exigirHostConfirmado, hostDeLaBase, leerValor, Rechazo } from './lib/linkingNumbers/baseCli'
import type { Prisma } from '@prisma/client'
import type { FilaDeRol } from '../src/lib/permisosDelRol'

export const APPROVE = 'sale-verifications:approve'
const REVIEW = 'sale-verifications:review'
const TOPE_TIENDAS = 1_000
const TOPE_CONJUNTOS = 5_000

/**
 * Por tienda: crear la fila de MANAGER, agregarle `approve` a lo que ya niega, o nada (ya lo niega). Una fila que el dueño ya
 * guardó con el editor nuevo (LISTA EXACTA, «Permisos como Square», hz:e255fb63:D3) NO se toca: se reporta en `exactas` (sus
 * negaciones no se leen; se quita «Aprobar» desde «Roles y permisos»).
 */
export function planDenyApprove(
  venueIds: string[],
  rows: { venueId: string; role: string; deniedPermissions: string[]; exactSince?: Date | null }[],
): { toCreate: string[]; toUpdate: { venueId: string; deniedPermissions: string[] }[]; alreadyDenied: string[]; exactas: string[] } {
  const filaDeManager = new Map(rows.filter(r => r.role === 'MANAGER').map(r => [r.venueId, r]))
  const plan: ReturnType<typeof planDenyApprove> = { toCreate: [], toUpdate: [], alreadyDenied: [], exactas: [] }
  for (const venueId of venueIds) {
    const fila = filaDeManager.get(venueId)
    if (!fila) plan.toCreate.push(venueId)
    else if (fila.exactSince != null) plan.exactas.push(venueId)
    else if (fila.deniedPermissions.includes(APPROVE)) plan.alreadyDenied.push(venueId)
    else plan.toUpdate.push({ venueId, deniedPermissions: [...fila.deniedPermissions, APPROVE] })
  }
  return plan
}

/**
 * La escritura, dentro de UNA transacción (hz:e255fb63:D3, Codex v6-r2 #11 y f1-r3 #1): toma los candados de las tiendas del plan,
 * RELEE sus filas y vuelve a decidir ahí (lo que alguien guardó entre la simulación y aquí cuenta), y devuelve sólo las tiendas que
 * la base de verdad escribió (una tienda borrada a la mitad no se cuenta ni se registra).
 */
export async function negarBajoCandado(
  tx: Prisma.TransactionClient,
  plan: { toCreate: string[]; toUpdate: { venueId: string }[] },
  firmanteId: string,
): Promise<{ creadas: string[]; agregadas: string[]; exactas: string[]; sinEscribir: string[] }> {
  const { SELECT_FILA_DE_ROL, candadosDePuestos, escrituraAbierta } = await import('../src/lib/permisosDelRol')
  await candadosDePuestos(tx, [...new Set([...plan.toCreate, ...plan.toUpdate.map(u => u.venueId)])], 'MANAGER')
  // Después del script de la lista exacta (hz:e255fb63:D3) ya no existe la fila heredada: este script sólo escribe heredadas, así
  // que no escribe nada y reporta. Se lee bajo el candado: si el script corre a la vez, aquí ya se ve su marca.
  const abierta = await escrituraAbierta(tx)
  // Sólo las tiendas que SIGUEN existiendo, y bloqueadas contra un borrado hasta que termine (Codex f1-r4 #1): una tienda borrada a
  // la mitad no tumba el lote de las demás ni se cuenta.
  const vivas: { id: string }[] = await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ANY(${[
    ...new Set([...plan.toCreate, ...plan.toUpdate.map(u => u.venueId)]),
  ]}::text[]) FOR SHARE`
  const delPlan = vivas.map(v => v.id)
  const bajoCandado = planDenyApprove(
    delPlan,
    await tx.venueRolePermission.findMany({
      where: { venueId: { in: delPlan }, role: 'MANAGER' },
      select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
      take: delPlan.length,
    }),
  )
  if (abierta)
    return {
      creadas: [],
      agregadas: [],
      exactas: bajoCandado.exactas,
      sinEscribir: [...bajoCandado.toCreate, ...bajoCandado.toUpdate.map(u => u.venueId)],
    }
  const creadas = bajoCandado.toCreate.length
    ? await tx.venueRolePermission.createManyAndReturn({
        data: bajoCandado.toCreate.map(venueId => ({
          venueId,
          role: 'MANAGER' as const,
          permissions: [],
          deniedPermissions: [APPROVE],
          modifiedBy: firmanteId,
        })),
        select: { venueId: true },
      })
    : []
  // Una sola escritura (no una por tienda): con hasta mil tiendas, la transacción no debe vencer (Codex v6-r1 C3).
  const agregadas = bajoCandado.toUpdate.length
    ? await tx.venueRolePermission.updateManyAndReturn({
        where: { venueId: { in: bajoCandado.toUpdate.map(u => u.venueId) }, role: 'MANAGER', exactSince: null },
        data: { deniedPermissions: { push: APPROVE }, modifiedBy: firmanteId },
        select: { venueId: true },
      })
    : []
  return {
    creadas: creadas.map(f => f.venueId),
    agregadas: agregadas.map(f => f.venueId),
    exactas: bajoCandado.exactas,
    sinEscribir: [],
  }
}

/** Los MANAGER cuyo `PermissionSet` concede `approve` o `review`. `grants` = `evaluatePermissionList` (la regla de comodines). */
export function managersWithApproveSet<T extends { role: string; permissionSet: { permissions: string[] } | null }>(
  rows: T[],
  grants: (permissions: string[], required: string) => boolean,
): T[] {
  return rows.filter(r => r.role === 'MANAGER' && !!r.permissionSet && [APPROVE, REVIEW].some(p => grants(r.permissionSet!.permissions, p)))
}

export const MANUAL_SALES = 'manual-sales:create'

/**
 * Por dónde un MANAGER aún crea ventas ya aprobadas (Ventas externas): las tiendas cuya fila de MANAGER concede
 * `manual-sales:create` (`concede` = `filaConcede` del lector único, heredada o lista exacta) y los MANAGER cuyo conjunto
 * propio lo concede (`grants` = `evaluatePermissionList`). Sólo se reporta.
 */
export function managersWithManualSales<
  F extends FilaDeRol & { venueId: string; role: string },
  C extends { role: string; permissionSet: { permissions: string[] } | null },
>(
  roleRows: F[],
  setRows: C[],
  concede: (role: 'MANAGER', fila: FilaDeRol, required: string) => boolean,
  grants: (permissions: string[], required: string) => boolean,
): { venueIds: string[]; withSet: C[] } {
  return {
    venueIds: roleRows.filter(r => r.role === 'MANAGER' && concede('MANAGER', r, MANUAL_SALES)).map(r => r.venueId),
    withSet: setRows.filter(r => r.role === 'MANAGER' && !!r.permissionSet && grants(r.permissionSet.permissions, MANUAL_SALES)),
  }
}

async function main(): Promise<void> {
  const orgId = leerValor('--org-id')
  if (!orgId) {
    console.error('Uso: --org-id=<id> [--apply --confirm-host=<host> --modified-by=<staffId>] [--base render]')
    throw new Rechazo(2)
  }
  elegirBase()
  const host = hostDeLaBase()
  const aplicar = process.argv.includes('--apply')
  const modifiedBy = leerValor('--modified-by')
  console.log(`Base: ${host}  modo: ${aplicar ? 'APLICAR' : 'SIMULACIÓN'}  organización: ${orgId}`)
  if (aplicar) {
    exigirHostConfirmado(host)
    if (!modifiedBy) {
      console.error('🔴 No se escribió NADA. Falta --modified-by=<staffId> de quien firma el cambio.')
      throw new Rechazo(2)
    }
  }

  // Imports dinámicos: el cliente de Prisma lee DATABASE_URL al cargarse, y `elegirBase` ya la eligió.
  const { default: prisma } = await import('../src/utils/prismaClient')
  const { evaluatePermissionList } = await import('../src/lib/permissions')
  const { SELECT_FILA_DE_ROL, esListaExacta, escrituraAbierta, filaConcede } = await import('../src/lib/permisosDelRol')
  const { logAction } = await import('../src/services/dashboard/activity-log.service')
  try {
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true } })
    if (!org) {
      console.error(`No existe la organización «${orgId}».`)
      throw new Rechazo(2)
    }
    const tiendas = await prisma.venue.findMany({
      where: { organizationId: org.id },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
      take: TOPE_TIENDAS,
    })
    if (tiendas.length === TOPE_TIENDAS) {
      console.error(`🔴 La organización llegó al tope de ${TOPE_TIENDAS} tiendas: no se hizo nada.`)
      throw new Rechazo(2)
    }
    const ids = tiendas.map(t => t.id)
    const leerFilas = () =>
      prisma.venueRolePermission.findMany({
        where: { venueId: { in: ids }, role: 'MANAGER' },
        select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
        take: ids.length,
      })
    const filas = await leerFilas()
    const plan = planDenyApprove(ids, filas)
    console.log(
      `Organización: ${org.name} · tiendas ${ids.length} · fila nueva ${plan.toCreate.length} · se agrega a la fila ${plan.toUpdate.length} · ya negado ${plan.alreadyDenied.length}`,
    )

    if (await escrituraAbierta(prisma))
      console.log(
        '🔴 «Roles y permisos» ya pasó a la versión nueva (lista exacta): este script ya no escribe; quítale «Aprobar» al rol MANAGER desde Roles y permisos en cada tienda de abajo.',
      )
    if (plan.exactas.length)
      console.log(
        `🔴 ${plan.exactas.length} tienda(s) ya guardaron el rol MANAGER con el editor nuevo (lista exacta): NO se tocan; quítale «Aprobar» desde Roles y permisos: ${plan.exactas.join(', ')}`,
      )

    // ¿Con la negación, MANAGER sigue aprobando en alguna tienda? (lector único, con lo que la tienda le agrega al rol)
    const sigueAprobando = (rows: typeof filas, negadosPlaneados?: Map<string, string[]>) => {
      const porTienda = new Map(rows.map(r => [r.venueId, r]))
      return ids.filter(id => {
        const fila = porTienda.get(id)
        const planeado = negadosPlaneados?.get(id)
        const conElPlan: FilaDeRol | undefined =
          planeado && !esListaExacta(fila)
            ? { permissions: fila?.permissions ?? [], deniedPermissions: planeado, exactPermissions: [], exactSince: null }
            : fila
        return filaConcede('MANAGER', conElPlan, APPROVE)
      })
    }
    const planeados = new Map(plan.toUpdate.map(u => [u.venueId, u.deniedPermissions]))
    for (const id of plan.toCreate) planeados.set(id, [APPROVE])
    const noMuerde = sigueAprobando(filas, planeados)
    if (noMuerde.length) console.log(`🔴 En ${noMuerde.length} tienda(s) MANAGER seguiría aprobando aun negado: ${noMuerde.join(', ')}`)

    const conConjunto = await prisma.staffVenue.findMany({
      where: { venue: { organizationId: org.id }, role: 'MANAGER', permissionSetId: { not: null } },
      select: {
        role: true,
        active: true,
        venue: { select: { name: true } },
        staff: { select: { id: true, firstName: true, lastName: true } },
        permissionSet: { select: { name: true, permissions: true } },
      },
      take: TOPE_CONJUNTOS,
    })
    const reportados = managersWithApproveSet(conConjunto, evaluatePermissionList)
    console.log(`MANAGER con PermissionSet que concede approve o review (la negación no los alcanza): ${reportados.length}`)
    for (const r of reportados)
      console.log(
        `  ${r.staff.firstName} ${r.staff.lastName} (${r.staff.id}) · ${r.venue.name} · conjunto «${r.permissionSet!.name}»${r.active ? '' : ' · inactivo'}`,
      )

    // Ventas externas crea ventas ya aprobadas: un MANAGER que la usa sigue aprobando por ahí. Sólo se reporta.
    const nombreDe = new Map(tiendas.map(t => [t.id, t.name]))
    const ventasExternas = managersWithManualSales(filas, conConjunto, filaConcede, evaluatePermissionList)
    console.log(
      `MANAGER que puede crear Ventas externas (ya aprobadas; no se toca): ${ventasExternas.venueIds.length} tienda(s) por su rol · ${ventasExternas.withSet.length} con PermissionSet`,
    )
    for (const id of ventasExternas.venueIds) console.log(`  rol MANAGER · ${nombreDe.get(id) ?? id}`)
    for (const r of ventasExternas.withSet)
      console.log(
        `  ${r.staff.firstName} ${r.staff.lastName} (${r.staff.id}) · ${r.venue.name} · conjunto «${r.permissionSet!.name}»${r.active ? '' : ' · inactivo'}`,
      )

    if (!aplicar) {
      console.log('Simulación: no se escribió nada.')
      console.log(
        `Para aplicar:  npx tsx scripts/negar-aprobar-a-supervisores.ts --org-id=${orgId}` +
          `${leerValor('--base') ? ` --base ${leerValor('--base')}` : ''} --apply --confirm-host=${host} --modified-by=<staffId>`,
      )
      return
    }
    const firmante = await prisma.staff.findUnique({ where: { id: modifiedBy! }, select: { id: true } })
    if (!firmante) {
      console.error(`🔴 No se escribió NADA. No existe el staff «${modifiedBy}» de --modified-by.`)
      throw new Rechazo(2)
    }

    // Sin carreras (hz:e255fb63:D3, Codex v6-r2 #11): bajo los candados de las tiendas del plan se RELEE su fila y se vuelve a
    // decidir ahí (crear, agregar, lista exacta o ya negado): lo que alguien guardó entre la simulación y aquí cuenta. Se
    // escribe y se registra SÓLO lo que de verdad se escribió.
    const escritas = await prisma.$transaction(tx => negarBajoCandado(tx, plan, firmante.id), { timeout: 30_000 })
    console.log(`✅ Filas nuevas ${escritas.creadas.length} · approve agregado a ${escritas.agregadas.length} fila(s).`)
    if (escritas.exactas.length) console.log(`🔴 ${escritas.exactas.length} tienda(s) pasaron a lista exacta mientras tanto: no se tocan.`)
    if (escritas.sinEscribir.length)
      console.log(
        `🔴 «Roles y permisos» ya es lista exacta: NO se escribió en ${escritas.sinEscribir.length} tienda(s); quítale «Aprobar» desde Roles y permisos: ${escritas.sinEscribir.join(', ')}`,
      )

    // Bitácora DESPUÉS del commit, sólo de lo escrito: `logAction` usa el cliente global y nunca lanza.
    for (const venueId of [...escritas.creadas, ...escritas.agregadas])
      await logAction({
        staffId: firmante.id,
        venueId,
        organizationId: org.id,
        action: 'ROLE_PERMISSIONS_UPDATED',
        entity: 'VenueRolePermission',
        data: { role: 'MANAGER', denied: APPROVE, script: 'scripts/negar-aprobar-a-supervisores.ts' },
      })

    // Una sola FOTO de la base para la comprobación final (Codex f1-r5, f1-r6 y f1-r7): las tiendas que existen y sus permisos se
    // leen en la misma transacción REPEATABLE READ, así un borrado o un «Restablecer» a la mitad no mezcla dos momentos.
    const [filasFinales, tiendasVivas] = await prisma.$transaction(
      [leerFilas(), prisma.venue.findMany({ where: { id: { in: ids } }, select: { id: true }, take: ids.length })],
      { isolationLevel: 'RepeatableRead' },
    )
    const existen = new Set(tiendasVivas.map(v => v.id))
    const despues = sigueAprobando(filasFinales).filter(id => existen.has(id))
    console.log(
      despues.length
        ? `🔴 MANAGER sigue aprobando en ${despues.length} tienda(s): ${despues.join(', ')}`
        : 'MANAGER ya no aprueba en ninguna tienda.',
    )
  } finally {
    await prisma.$disconnect().catch(() => undefined)
  }
}

if (require.main === module) correr(main)
