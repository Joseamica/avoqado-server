import { Prisma } from '@prisma/client'
import { enParaleloAcotado } from '@/utils/concurrencyLimiter'
import { conPlazo } from '@/utils/conPlazo'
import prisma from '@/utils/prismaClient'

const CUENTAS_POR_PAGINA = 200
const CUENTAS_A_LA_VEZ = 3
const PLAZO_POR_CUENTA_MS = 60_000

export const CUENTA = {
  id: true,
  venueId: true,
  providerCredentials: true,
  sandboxMode: true,
  provider: true,
} satisfies Prisma.EcommerceMerchantSelect
export type CuentaDeStripe = Prisma.EcommerceMerchantGetPayload<{ select: typeof CUENTA }>

/**
 * hz:0e9fdf20:D7: pasa por las cuentas conectadas de Stripe que escoja `where` y llama `porCuenta` con cada una. También las apagadas:
 * un negocio que dejó de cobrar en línea sigue recibiendo reclamos de lo que ya cobró. Lo usan los reclamos al banco y lo que cada quien
 * necesite leer de Stripe por cuenta, cada uno con su propio recorrido.
 *
 * Una cuenta que truena o no contesta en 60 s sale en `fallidas` y las demás siguen. Un error al leer las cuentas de la base sí se propaga.
 */
export async function recorrerCuentasDeStripe(a: {
  where: Prisma.EcommerceMerchantWhereInput
  porCuenta: (cuenta: CuentaDeStripe) => Promise<unknown>
}): Promise<{ leidas: string[]; fallidas: Array<{ comercio: CuentaDeStripe; error: unknown }> }> {
  const leidas: string[] = []
  const fallidas: Array<{ comercio: CuentaDeStripe; error: unknown }> = []
  let ultima = ''
  for (;;) {
    const cuentas = await prisma.ecommerceMerchant.findMany({
      where: { AND: [a.where, { provider: { code: 'STRIPE_CONNECT' }, providerMerchantId: { not: null }, id: { gt: ultima } }] },
      select: CUENTA,
      orderBy: { id: 'asc' },
      take: CUENTAS_POR_PAGINA,
    })
    await enParaleloAcotado(cuentas, CUENTAS_A_LA_VEZ, async comercio => {
      try {
        await conPlazo(a.porCuenta(comercio), PLAZO_POR_CUENTA_MS)
        leidas.push(comercio.id)
      } catch (error) {
        fallidas.push({ comercio, error })
      }
    })
    if (cuentas.length < CUENTAS_POR_PAGINA) return { leidas, fallidas }
    ultima = cuentas[cuentas.length - 1].id
  }
}
