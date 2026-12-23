/**
 * Planes editables F2 (Task 9): repara `VenueFeature.planOfferVersionNumber` de las filas de plan ligadas a Stripe, desde la
 * metadata `planFeaturesVersion` de su suscripción.
 *
 *   USE_RENDER_DB=false npx tsx scripts/planes/rellenar-version-de-entrada.ts           # sólo dice qué cambiaría
 *   USE_RENDER_DB=false npx tsx scripts/planes/rellenar-version-de-entrada.ts --apply   # escribe
 *   (desde un worktree, que no tiene `.env`: DOTENV_CONFIG_PATH=<árbol principal>/avoqado-server/.env delante)
 *
 * Toca una fila sólo si la metadata es de SU tier (`planFeaturesTier`) y trae una versión válida distinta de la guardada (o la
 * columna está en null). Nunca una fila cuya metadata es de otro tier (Codex r3 #5, r5 A) y nunca escribe null. A Stripe sólo lo
 * lee; cada escritura es condicional a que la fila siga como se leyó.
 *
 * 🔴 Lo primero que imprime es la base, preguntada al servidor. Sin más, sólo corre contra la base LOCAL autorizada (host, puerto y
 * nombre, y el clúster en `AVQ_LOCAL_DB_ID`: ver `scripts/_solo-base-local.ts`). Otra base sólo con `--base=<nombre>` igual al que
 * contesta el servidor: quien la corre escribe a mano a cuál apunta.
 */
import 'dotenv/config'
import Stripe from 'stripe'
import { esBaseLocal, esClusterAutorizado } from '../_solo-base-local'

const PAGINA = 200

async function main(): Promise<number> {
  const aplicar = process.argv.includes('--apply')
  const autorizada = process.argv.find(a => a.startsWith('--base='))?.slice('--base='.length)
  if (process.env.USE_RENDER_DB === 'true' && !autorizada) throw new Error('USE_RENDER_DB=true sin --base=<nombre>. ABORTA.')
  if (!autorizada) {
    const corte = esBaseLocal(process.env.DATABASE_URL)
    if (!corte.ok) throw new Error(`la base no es local (${corte.motivo}). Para otra base, --base=<nombre>. ABORTA.`)
  }

  const { default: prisma } = await import('@/utils/prismaClient')
  const [servidor] = await prisma.$queryRawUnsafe<{ host: string | null; base: string }[]>(
    'SELECT inet_server_addr()::text AS host, current_database() AS base',
  )
  console.log(
    `[rellenar] base → ${servidor.base} · host ${servidor.host ?? '(socket local)'} · ${aplicar ? 'ESCRIBE (--apply)' : 'sólo revisa (sin --apply)'}`,
  )
  if (autorizada) {
    if (autorizada !== servidor.base) throw new Error(`--base=${autorizada}, pero el servidor contesta desde «${servidor.base}». ABORTA.`)
  } else {
    const cluster = await esClusterAutorizado(prisma)
    if (!cluster.ok) throw new Error(`no puedo probar que la base sea la local: ${cluster.motivo}. ABORTA.`)
  }
  if (!process.env.STRIPE_SECRET_KEY) throw new Error('falta STRIPE_SECRET_KEY. ABORTA.')
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
  const { cambioDeEntradaSinTraslado } = await import('@/services/access/versionDeEntrada')

  let cursor: string | undefined
  let revisadas = 0
  let porReparar = 0
  let escritas = 0
  let sinLeer = 0
  for (;;) {
    const filas = await prisma.venueFeature.findMany({
      where: { stripeSubscriptionId: { not: null }, feature: { code: { in: ['PLAN_PRO', 'PLAN_PREMIUM'] } } },
      select: { id: true, stripeSubscriptionId: true, planOfferVersionNumber: true, feature: { select: { code: true } } },
      orderBy: { id: 'asc' },
      take: PAGINA,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (filas.length === 0) break
    cursor = filas[filas.length - 1].id

    for (const f of filas) {
      revisadas++
      const tier = f.feature.code === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO'
      let metadata: Stripe.Metadata
      try {
        metadata = (await stripe.subscriptions.retrieve(f.stripeSubscriptionId!)).metadata ?? {}
      } catch (e) {
        sinLeer++
        console.log(`  ${f.id}: no se pudo leer su suscripción (${(e as Error).message}); no se toca`)
        continue
      }
      const nueva = cambioDeEntradaSinTraslado(tier, f.planOfferVersionNumber, metadata).planOfferVersionNumber
      if (nueva == null) continue
      porReparar++
      console.log(`  ${f.id} (${tier}): ${f.planOfferVersionNumber ?? 'null'} → ${nueva}`)
      if (!aplicar) continue
      const { count } = await prisma.venueFeature.updateMany({
        where: { id: f.id, stripeSubscriptionId: f.stripeSubscriptionId, planOfferVersionNumber: f.planOfferVersionNumber },
        data: { planOfferVersionNumber: nueva },
      })
      if (count === 1) escritas++
      else console.log(`    ${f.id} cambió mientras se revisaba; no se toca`)
    }
  }

  console.log(
    `[rellenar] ${revisadas} filas de plan ligadas · ${porReparar} por reparar · ${escritas} escritas · ${sinLeer} sin poder leer Stripe`,
  )
  await prisma.$disconnect()
  return sinLeer === 0 ? 0 : 1
}

main().then(
  code => process.exit(code),
  e => {
    console.error(`[rellenar] ${(e as Error).message}`)
    process.exit(2)
  },
)
