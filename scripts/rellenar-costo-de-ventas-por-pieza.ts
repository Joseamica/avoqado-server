/**
 * Rellenar el costo de lo vendido por pieza ANTES de hz:7dc9092c:D1 (corrección de datos, hz:7dc9092c:D21).
 *
 * 🔴 Escribir en producción sólo con el «sí, en prod» del founder, y lo corre él o una conversación que él autorizó.
 *
 *   npx tsx scripts/rellenar-costo-de-ventas-por-pieza.ts                                   # simulación, todos los negocios, base local
 *   npx tsx scripts/rellenar-costo-de-ventas-por-pieza.ts --base render                     # simulación contra RENDER_DATABASE_URL
 *   npx tsx scripts/rellenar-costo-de-ventas-por-pieza.ts --base render --venue <id> --desde 2026-11 --hasta 2026-12
 *   npx tsx scripts/rellenar-costo-de-ventas-por-pieza.ts --base render --venue <id> --apply --confirm-host <host>
 *   npx tsx scripts/rellenar-costo-de-ventas-por-pieza.ts --base render --all --apply --confirm-host <host>
 *
 * Opcionales: `--desde AAAA-MM` / `--hasta AAAA-MM` (meses del negocio; la opción «c» es el mes en curso y el pasado),
 * `--lote N` (default 200, tope 1000).
 *
 * Qué corrige: desde D1, `deductSimpleStock` guarda en el `InventoryMovement` SALE el `Product.cost` vigente al vender. Lo vendido
 * antes quedó con `unitCost` vacío y suma $0 en «Costo de ventas», el Estado de resultados y el ISR estimado. Esto escribe lo mismo
 * que D1 habría escrito (misma columna, el `Product.cost` tal cual, sin redondeo ni signo extra), pero con el costo de HOY.
 *
 * Garantías:
 *  · Simulación por defecto: sin `--apply` no se construye ninguna escritura. Escribir pide `--apply`, `--venue <id>` o `--all`, y
 *    repetir el host de la base en `--confirm-host` (la URL destino, sin contraseña, se imprime ANTES de todo).
 *  · Idempotente: sólo toca movimientos con `unitCost` vacío, y la escritura lo vuelve a exigir (`unitCost: null` en el `where`).
 *    La segunda corrida no cambia nada. Nunca pisa el costo que D1 congeló.
 *  · Nunca toca un mes cerrado (`isPeriodLocked`, el mismo candado de las pólizas), y lo vuelve a mirar DENTRO de la transacción
 *    de cada lote: si alguien cierra el mes a media corrida, ese mes ya no se escribe.
 *  · Producto sin costo (vacío o $0): no se toca; escribir $0 no suma nada y taparía un relleno futuro.
 *  · Por lotes (keyset por id, `--lote`), una transacción por lote; bitácora `INVENTORY_SALE_COST_BACKFILLED` por lote y mes con los
 *    ids escritos (con eso se puede deshacer exacto), después del commit (`logAction` nunca lanza).
 *  · Al aplicar imprime el costo de ventas de cada mes tocado antes y después (`computePeriodCogsCents`, la misma lectura del
 *    Estado de resultados). Las pólizas NO se tocan: si el mes ya tenía póliza de costo, al regenerarla (hz:7dc9092c:D5) sube sola.
 *
 * A propósito NO importa `scripts/_solo-base-local.ts`: el trabajo de este script incluye producción.
 */
import 'dotenv/config'
import { Prisma } from '@prisma/client'

import {
  centavosDelMovimiento,
  decidir,
  leerOpciones,
  mesDelMovimiento,
  planDelLote,
  resumenVacio,
  urlSinContrasena,
  ventanaUtc,
  type Fila,
  type Resumen,
} from './lib/rellenoCostoPorPieza'

const DEFAULT_TZ = 'America/Mexico_City'
const ACCION = 'INVENTORY_SALE_COST_BACKFILLED'

class Rechazo extends Error {
  constructor(readonly codigo: number) {
    super(`rechazo (${codigo})`)
    this.name = 'Rechazo'
  }
}

const pesos = (centavos: number): string => `$${new Prisma.Decimal(centavos).div(100).toFixed(2)}`

async function main(): Promise<void> {
  const o = leerOpciones(process.argv.slice(2))
  if ('error' in o) {
    console.error(`${o.error} No se leyó nada.`)
    throw new Rechazo(2)
  }

  // La base se elige ANTES de que exista el cliente de Prisma.
  if (o.base === 'render') {
    if (!process.env.RENDER_DATABASE_URL) {
      console.error('--base render: falta RENDER_DATABASE_URL en el entorno.')
      throw new Rechazo(2)
    }
    process.env.DATABASE_URL = process.env.RENDER_DATABASE_URL
  }
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('Falta DATABASE_URL: no hay base a la que conectarse.')
    throw new Rechazo(2)
  }
  let host: string
  try {
    host = new URL(url).hostname
    console.log(`Base destino: ${urlSinContrasena(url)}`)
  } catch {
    console.error('DATABASE_URL no es una URL válida (su valor no se imprime).')
    throw new Rechazo(2)
  }
  console.log(
    `Modo: ${o.aplicar ? 'APLICAR' : 'SIMULACIÓN (no escribe nada)'} · negocios: ${o.venueId ?? 'todos'} · meses: ${o.desde ?? 'inicio'} → ${o.hasta ?? 'hoy'} · lote: ${o.lote}`,
  )
  if (o.aplicar && o.confirmHost !== host) {
    console.error('🔴 No se escribió NADA.')
    console.error(`Para escribir en esta base hay que repetir su host exacto:  --confirm-host ${host}`)
    throw new Rechazo(2)
  }

  // Imports dinámicos: el cliente de Prisma lee DATABASE_URL al cargarse.
  const { default: prisma } = await import('../src/utils/prismaClient')
  const { isPeriodLocked } = await import('../src/services/fiscal/accountingPeriodLock.service')
  const { resolveScopeOrNull } = await import('../src/services/fiscal/chartOfAccounts.service')
  const { computePeriodCogsCents } = await import('../src/services/fiscal/cogs.service')
  const { logAction } = await import('../src/services/dashboard/activity-log.service')
  const { fijarModoDesdeLaBase } = await import('../src/services/inventory/cargaDelEncendido')
  // «Lotes con importe» (T11b, R32): este proceso no es el servidor; fija el modo con la base ANTES de leer el costo de ventas (nunca carga; también en simulación).
  await fijarModoDesdeLaBase(prisma)

  try {
    let venueIds: string[]
    if (o.venueId) {
      if (!(await prisma.venue.findUnique({ where: { id: o.venueId }, select: { id: true } }))) {
        console.error(`No existe un negocio con id «${o.venueId}».`)
        throw new Rechazo(2)
      }
      venueIds = [o.venueId]
    } else {
      const grupos = await prisma.inventory.groupBy({
        by: ['venueId'],
        where: { movements: { some: { type: 'SALE', unitCost: null } } },
        orderBy: { venueId: 'asc' },
      })
      venueIds = grupos.map(g => g.venueId)
    }

    const total = resumenVacio()
    console.log(
      `\n${'negocio'.padEnd(26)} ${'mes'.padEnd(8)} ${'rellenar'.padStart(9)} ${'monto'.padStart(14)} ${'sin costo'.padStart(10)} cerrado`,
    )

    for (const venueId of venueIds) {
      const venue = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue.timezone || DEFAULT_TZ
      const scope = await resolveScopeOrNull(venueId)
      const cerrado = (mes: string, db?: Prisma.TransactionClient) =>
        scope ? isPeriodLocked(scope.organizationId, scope.rfc, mes, db) : Promise.resolve(false)
      const cerrados = new Set<string>()
      const vistos = new Set<string>()
      const porMes = new Map<string, Resumen>()
      const cogsAntes = new Map<string, number>()
      const rango = (mes: string) => {
        const v = ventanaUtc(mes, mes, tz)
        return { from: v.gte as Date, to: new Date((v.lt as Date).getTime() - 1) }
      }
      const ventana = ventanaUtc(o.desde, o.hasta, tz)
      let cursor: string | undefined
      let saltadosPorCierre = 0
      const sospechosos = new Map<string, { nombre: string; precio: string; costo: string; n: number }>()
      // Simulación: qué productos suben el costo, para revisar costos absurdos antes de escribir (sólo lee).
      const porProducto = new Map<
        string,
        { nombre: string; precio: string; costo: string; peso: boolean; n: number; piezas: Prisma.Decimal; centavos: number }
      >()

      for (;;) {
        const crudas = await prisma.inventoryMovement.findMany({
          where: {
            type: 'SALE',
            unitCost: null,
            inventory: { venueId },
            ...(ventana.gte || ventana.lt ? { createdAt: ventana } : {}),
            ...(cursor ? { id: { gt: cursor } } : {}),
          },
          select: {
            id: true,
            quantity: true,
            unitCost: true,
            createdAt: true,
            inventory: { select: { product: { select: { id: true, name: true, price: true, cost: true, soldByWeight: true } } } },
          },
          orderBy: { id: 'asc' },
          take: o.lote,
        })
        if (crudas.length === 0) break
        cursor = crudas[crudas.length - 1].id

        const filas: Fila[] = crudas.map(m => ({
          id: m.id,
          quantity: m.quantity,
          unitCost: m.unitCost,
          costoDelProducto: m.inventory.product.cost,
          precioDelProducto: m.inventory.product.price,
          mes: mesDelMovimiento(m.createdAt, tz),
        }))
        for (const mes of new Set(filas.map(f => f.mes))) {
          if (vistos.has(mes)) continue
          vistos.add(mes)
          if (await cerrado(mes)) cerrados.add(mes)
        }
        const plan = planDelLote(filas, cerrados, o.desde, o.hasta)
        filas.forEach((f, i) => {
          if (decidir(f, cerrados, o.desde, o.hasta) !== 'COSTO_MAYOR_AL_PRECIO') return
          const p = crudas[i].inventory.product
          const s = sospechosos.get(p.id) ?? { nombre: p.name, precio: String(p.price), costo: String(p.cost), n: 0 }
          s.n++
          sospechosos.set(p.id, s)
        })
        for (const [mes, r] of plan.porMes) {
          const acc = porMes.get(mes) ?? resumenVacio()
          for (const k of Object.keys(r) as Array<keyof Resumen>) acc[k] += r[k]
          porMes.set(mes, acc)
        }
        if (!o.aplicar) {
          const porId = new Map(crudas.map(m => [m.id, m]))
          for (const g of plan.grupos.values())
            for (const id of g.ids) {
              const m = porId.get(id)!
              const p = m.inventory.product
              const d = porProducto.get(p.id) ?? {
                nombre: p.name,
                precio: String(p.price),
                costo: String(p.cost),
                peso: p.soldByWeight,
                n: 0,
                piezas: new Prisma.Decimal(0),
                centavos: 0,
              }
              d.n++
              d.piezas = d.piezas.add(m.quantity.abs())
              d.centavos += centavosDelMovimiento(m.quantity, p.cost!)
              porProducto.set(p.id, d)
            }
          continue
        }
        if (plan.grupos.size === 0) continue

        for (const g of plan.grupos.values()) {
          if (!cogsAntes.has(g.mes)) {
            const { from, to } = rango(g.mes)
            cogsAntes.set(g.mes, await computePeriodCogsCents(venueId, from, to))
          }
        }
        const escritosPorMes = await prisma.$transaction(
          async tx => {
            const porMesTx = new Map<string, Record<string, string[]>>()
            const cerradoAhora = new Map<string, boolean>()
            for (const g of plan.grupos.values()) {
              if (!cerradoAhora.has(g.mes)) cerradoAhora.set(g.mes, await cerrado(g.mes, tx))
              if (cerradoAhora.get(g.mes)) {
                // Se cerró a media corrida: no se escribe y el resumen lo cuenta como cerrado.
                const r = porMes.get(g.mes) as Resumen
                r.rellenar -= g.ids.length
                r.centavos -= g.centavos
                r.mesCerrado += g.ids.length
                saltadosPorCierre += g.ids.length
                cerrados.add(g.mes)
                continue
              }
              const r = await tx.inventoryMovement.updateMany({
                where: { id: { in: g.ids }, type: 'SALE', unitCost: null },
                data: { unitCost: g.costo },
              })
              if (r.count !== g.ids.length)
                console.log(`⚠️  ${g.mes}: ${g.ids.length - r.count} movimiento(s) ya tenían costo al escribir.`)
              const acc = porMesTx.get(g.mes) ?? {}
              acc[g.costo.toFixed(2)] = g.ids
              porMesTx.set(g.mes, acc)
            }
            return porMesTx
          },
          { timeout: 60_000, maxWait: 10_000 },
        )
        for (const [mes, porCosto] of escritosPorMes) {
          await logAction({
            action: ACCION,
            entity: 'InventoryMovement',
            entityId: `${venueId}:${mes}`,
            venueId,
            data: { tarea: 'hz:7dc9092c:D21', script: 'scripts/rellenar-costo-de-ventas-por-pieza.ts', mes, porCosto },
          })
        }
      }

      for (const [mes, r] of [...porMes].sort(([a], [b]) => a.localeCompare(b))) {
        for (const k of Object.keys(r) as Array<keyof Resumen>) total[k] += r[k]
        console.log(
          `${venueId.padEnd(26)} ${mes.padEnd(8)} ${String(r.rellenar).padStart(9)} ${pesos(r.centavos).padStart(14)} ${String(r.sinCosto).padStart(10)} ${r.mesCerrado > 0 ? `sí (${r.mesCerrado} sin tocar)` : 'no'}`,
        )
      }
      if (porProducto.size > 0) {
        console.log(`   ${venueId} · por producto (precio · costo de hoy · ventas · cantidad · monto):`)
        for (const d of [...porProducto.values()].sort((a, b) => b.centavos - a.centavos))
          console.log(
            `     ${d.nombre.slice(0, 40).padEnd(40)} $${d.precio} · $${d.costo}${d.peso ? ' por kilo' : ''} · ${d.n} · ${d.piezas.toString()} · ${pesos(d.centavos)}`,
          )
      }
      for (const [id, s] of sospechosos)
        console.log(
          `   ⚠️  NO se rellena «${s.nombre}» (${id}): su costo $${s.costo} es mayor que su precio $${s.precio}; ${s.n} venta(s). Corrige el costo y vuelve a correr.`,
        )
      if (saltadosPorCierre > 0)
        console.log(`⚠️  ${venueId}: ${saltadosPorCierre} movimiento(s) no se escribieron: su mes se cerró durante la corrida.`)
      for (const [mes, antes] of [...cogsAntes].sort(([a], [b]) => a.localeCompare(b))) {
        const { from, to } = rango(mes)
        const despues = await computePeriodCogsCents(venueId, from, to)
        console.log(`   ${venueId} ${mes}: costo de ventas ${pesos(antes)} → ${pesos(despues)}`)
      }
    }

    console.log(
      `\nTotal: ${total.rellenar} movimiento(s) ${o.aplicar ? 'rellenados' : 'por rellenar'} · ${pesos(total.centavos)} de costo · ${total.sinCosto} sin costo en el producto · ${total.costoMayorAlPrecio} con costo mayor al precio · ${total.mesCerrado} en meses cerrados (no se tocan)`,
    )
    console.log('El monto incluye ventas que después se cancelaron: el costo de ventas no las cuenta (la medición SQL sí las separa).')
    if (!o.aplicar) {
      console.log('Simulación: no se tocó nada.')
      if (total.rellenar > 0) {
        const meses = `${o.desde ? ` --desde ${o.desde}` : ''}${o.hasta ? ` --hasta ${o.hasta}` : ''}`
        console.log(
          `Para escribir:  npx tsx scripts/rellenar-costo-de-ventas-por-pieza.ts --base ${o.base} ${o.venueId ? `--venue ${o.venueId}` : '--all'}${meses} --apply --confirm-host ${host}`,
        )
      }
    } else if (total.rellenar > 0) {
      console.log('Si esos meses ya tenían póliza de costo de ventas, regénérala: el libro sube solo (hz:7dc9092c:D5).')
    }
  } finally {
    await prisma.$disconnect().catch(() => undefined)
  }
}

function drenarFlujo(flujo: NodeJS.WriteStream): Promise<void> {
  if (flujo.writableLength === 0) return Promise.resolve()
  return new Promise(resolve => flujo.write('', () => resolve()))
}

main()
  .then(() => Promise.all([drenarFlujo(process.stdout), drenarFlujo(process.stderr)]))
  .then(() => process.exit(0))
  .catch(async e => {
    const codigo = e instanceof Rechazo ? e.codigo : 1
    if (!(e instanceof Rechazo)) console.error(e)
    await Promise.all([drenarFlujo(process.stdout), drenarFlujo(process.stderr)])
    process.exit(codigo)
  })
