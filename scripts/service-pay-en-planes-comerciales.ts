/**
 * Pago al personal entra a PRO y PREMIUM (fase 3, decisión D3). Se corre una vez DESPUÉS de desplegar el Bloque C, y otra
 * vez después de republicar cada oferta de plan que este script liste (las listas L_PLAN_* con
 * `scripts/seed-plan-list-prices.ts --apply`; las promociones en superadmin) y cuando terminen de pagarse las
 * compras que reporta en curso: los contratos comerciales vivos conservan SERVICE_PAY en su periodo pagado y en sus
 * renovaciones. Idempotente.
 *
 *   npx ts-node -r tsconfig-paths/register scripts/service-pay-en-planes-comerciales.ts           # sólo dice a qué base
 *   npx ts-node -r tsconfig-paths/register scripts/service-pay-en-planes-comerciales.ts --apply --confirm-host <host> --confirm-db <base>
 *
 * Para escribir hay que repetir el host y la base que imprime (Task 12c, como `seed-device-menus-feature.ts`): sin eso, ni la base
 * local se toca. 🔴 Desde que la oferta de los planes publica una versión CON funciones, la puesta al día se niega sin escribir nada.
 *
 * Salida: 0 = todo al día · 1 = hay contratos que no se pudieron poner al día (revisar su motivo), o se negó · 2 = falta volver a
 * correrlo (ofertas por republicar o compras en curso), o no se escribió nada por no confirmar la base.
 */
import prisma from '../src/utils/prismaClient'
import { addServicePayToLivePlanContracts } from '../src/services/launchCampaigns/hybridPlanCatchUp'

const bandera = (nombre: string) => {
  const i = process.argv.indexOf(nombre)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? '')
  const base = url.pathname.replace(/^\//, '')
  console.log(`Base: ${url.host}${url.pathname}`)
  if (!process.argv.includes('--apply')) return console.log('Sin --apply no se escribe nada.')
  if (bandera('--confirm-host') !== url.hostname || bandera('--confirm-db') !== base) {
    console.log(
      `🔴 No se escribió NADA. Para escribir en esta base repite su host y su nombre exactos:  --confirm-host ${url.hostname} --confirm-db ${base}`,
    )
    process.exitCode = 2
    return
  }
  const r = await addServicePayToLivePlanContracts()
  console.log(JSON.stringify(r, null, 2))
  const enCurso = r.inFlightPurchases.reduce((sum, row) => sum + row.purchases, 0)
  if (enCurso) {
    const porEstado = r.inFlightPurchases.map(row => `${row.status}: ${row.purchases}`).join(', ')
    console.log(`${enCurso} compra(s) de plan en curso no se tocaron (${porEstado}). Vuelve a correrlo cuando se completen.`)
  }
  if (r.staleCampaigns.length)
    // Las listas de los planes (L_PLAN_*, purpose LIST) no tienen «Publicar»: `publishWithin` las rechaza (12-oct-2026).
    console.log(
      'Republica estas ofertas de plan y vuelve a correr este script: las listas L_PLAN_* con ' +
        'scripts/seed-plan-list-prices.ts --apply; una promoción, en superadmin («Publicar» y luego «Activar»).',
    )
  if (enCurso || r.staleCampaigns.length) process.exitCode = 2
  if (r.skippedContracts.length) {
    console.log(`${r.skippedContracts.length} contrato(s) no se pudieron poner al día; revisa su motivo en skippedContracts.`)
    process.exitCode = 1
  }
}

main()
  .catch(e => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
