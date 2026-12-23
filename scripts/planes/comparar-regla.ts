/**
 * Planes editables fase 2, bloque 1: ¿la regla única del plan contesta igual que la de antes con los negocios de VERDAD?
 *
 *   USE_RENDER_DB=false npx tsx scripts/planes/comparar-regla.ts
 *   (desde un worktree, que no tiene `.env`: DOTENV_CONFIG_PATH=<árbol principal>/avoqado-server/.env delante)
 *
 * Corre, negocio por negocio, la regla nueva y la copia congelada de la de antes (tests/__helpers__/reglaDeAccesoAnterior.ts)
 * en las ocho salidas (acceso, lote, organización, grantedFeatureCodes, payload de funciones, panel, «ya lo incluye tu plan»
 * y cuadrícula) y escribe cada diferencia por negocio y código, separada en «gana» (la nueva concede y la vieja no),
 * «pierde» (al revés), «distinto» (mismo sí/no, resultado distinto) e «inconcluso» (alguna no contestó: un 500 o una
 * excepción del portero; dos errores nunca cuentan como iguales). Sale con 1 si hay alguna.
 *
 * 🔴 SÓLO LECTURA, por construcción: cada conexión abre con `default_transaction_read_only=on` y el script lo comprueba
 * con el servidor antes de empezar; cualquier escritura la rechaza Postgres. Y sólo contra la base LOCAL: aborta con
 * `USE_RENDER_DB=true`, si el host no es localhost/127.0.0.1 o si el CLÚSTER no es uno autorizado en `AVQ_LOCAL_DB_ID` (un
 * túnel SSH hace que una base remota se vea idéntica a localhost; su identificador de clúster no se falsifica, ver
 * `scripts/_solo-base-local.ts`). Lo primero que imprime es el host y la base, preguntados al servidor. El panel de un
 * negocio con tarjeta guardada consulta Stripe: ése no se compara y se cuenta aparte.
 */
import 'dotenv/config'
import { esBaseLocal, esClusterAutorizado } from '../_solo-base-local'

const PAGINA = 200

async function main() {
  if (process.env.USE_RENDER_DB === 'true') throw new Error('USE_RENDER_DB=true: este script sólo corre contra la base local. ABORTA.')
  const corte = esBaseLocal(process.env.DATABASE_URL)
  if (!corte.ok || !['localhost', '127.0.0.1'].includes(corte.host ?? '')) {
    throw new Error(`la base no es local (${corte.motivo ?? `host ${corte.host}`}). ABORTA.`)
  }
  console.log(`[comparar-regla] DATABASE_URL → host ${corte.host} · base ${corte.base}`)

  // Antes de cargar prisma: cada conexión del pool abre en sólo lectura.
  const url = new URL(process.env.DATABASE_URL!)
  url.searchParams.set('options', '-c default_transaction_read_only=on')
  process.env.DATABASE_URL = url.toString()
  // Las ofertas de la cuadrícula no son de la regla: sin ellas, menos lecturas.
  process.env.HYBRID_BILLING_ENABLED = 'false'

  const { default: prisma } = await import('@/utils/prismaClient')
  // Antes de leer un solo negocio: ¿el clúster es el local autorizado? Host, puerto y nombre los escribe quien abre el túnel.
  const cluster = await esClusterAutorizado(prisma)
  if (!cluster.ok) throw new Error(`no puedo probar que la base sea la local: ${cluster.motivo}. ABORTA.`)
  if (cluster.base !== corte.base) throw new Error(`el clúster contestó desde «${cluster.base}», no «${corte.base}». ABORTA.`)
  console.log(`[comparar-regla] clúster autorizado en AVQ_LOCAL_DB_ID · base ${cluster.base}`)
  const comparar = await import('@tests/__helpers__/compararReglaDeAcceso')

  const [servidor] = await prisma.$queryRawUnsafe<{ host: string | null; base: string; solo_lectura: string }[]>(
    `SELECT inet_server_addr()::text AS host, current_database() AS base, current_setting('default_transaction_read_only') AS solo_lectura`,
  )
  console.log(`[comparar-regla] el servidor dice → host ${servidor.host ?? '(socket local)'} · base ${servidor.base}`)
  if (servidor.solo_lectura !== 'on') throw new Error('la conexión no quedó en sólo lectura. ABORTA.')
  if (servidor.base !== corte.base) throw new Error(`el servidor contestó desde «${servidor.base}», no «${corte.base}». ABORTA.`)
  console.log(`[comparar-regla] conexión en sólo lectura · ${comparar.CODIGOS_A_COMPARAR.length} códigos por negocio`)

  const diferencias: import('@tests/__helpers__/compararReglaDeAcceso').Diferencia[] = []
  const organizaciones = new Set<string>()
  let negocios = 0
  let panelesOmitidos = 0
  let cursor: string | undefined
  for (;;) {
    const pagina = await prisma.venue.findMany({
      select: { id: true, organizationId: true },
      orderBy: { id: 'asc' },
      take: PAGINA,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (pagina.length === 0) break
    cursor = pagina[pagina.length - 1].id

    for (const { id } of pagina) {
      try {
        const r = await comparar.diferenciasDelNegocio(id)
        diferencias.push(...r.diferencias)
        if (r.panelOmitido) panelesOmitidos++
      } catch (e) {
        // Un negocio que no se pudo comparar no es «igual»: cuenta como diferencia y se ve en el reporte.
        diferencias.push({ salida: `error: ${(e as Error).message}`, negocio: id, codigo: '—', tipo: 'distinto' })
      }
    }
    diferencias.push(...(await comparar.diferenciasDelLote(pagina.map(v => v.id))))
    for (const { organizationId } of pagina) {
      if (organizaciones.has(organizationId)) continue
      organizaciones.add(organizationId)
      diferencias.push(...(await comparar.diferenciasDeLaOrganizacion(organizationId)))
    }
    negocios += pagina.length
    console.log(`[comparar-regla] ${negocios} negocios revisados · ${diferencias.length} diferencias hasta ahora`)
  }

  const porNegocio = new Map<string, typeof diferencias>()
  for (const d of diferencias) porNegocio.set(d.negocio, [...(porNegocio.get(d.negocio) ?? []), d])
  for (const [negocio, lista] of [...porNegocio].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`\n${negocio}`)
    for (const tipo of ['gana', 'pierde', 'distinto', 'inconcluso'] as const) {
      const delTipo = lista
        .filter(d => d.tipo === tipo)
        .sort((a, b) => a.codigo.localeCompare(b.codigo) || a.salida.localeCompare(b.salida))
      if (delTipo.length > 0) console.log(`  ${tipo}: ${delTipo.map(d => `${d.codigo} (${d.salida})`).join(', ')}`)
    }
  }

  console.log(
    `\n[comparar-regla] ${negocios} negocios · ${organizaciones.size} organizaciones · panel omitido en ${panelesOmitidos} ` +
      `(tarjeta guardada: consultaría Stripe) · ${diferencias.length} diferencias ` +
      `(gana ${diferencias.filter(d => d.tipo === 'gana').length}, pierde ${diferencias.filter(d => d.tipo === 'pierde').length}, ` +
      `distinto ${diferencias.filter(d => d.tipo === 'distinto').length}, ` +
      `inconcluso ${diferencias.filter(d => d.tipo === 'inconcluso').length})`,
  )
  await prisma.$disconnect()
  return diferencias.length === 0 ? 0 : 1
}

main().then(
  code => process.exit(code),
  e => {
    console.error(`[comparar-regla] ${(e as Error).message}`)
    process.exit(2)
  },
)
