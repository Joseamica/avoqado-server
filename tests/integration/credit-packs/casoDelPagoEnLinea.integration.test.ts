/**
 * hz:e681e423:D1: el caso que abre la compra de un paquete EN LÍNEA cuando un producto ya no se puede entregar no tiene folio.
 * La bandeja de casos de dinero (SUPERADMIN) tiene que poder cerrarlo; los casos del folio (`CASOS_DEL_FOLIO`) no.
 */
import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { CREDIT_PACK_ONLINE_LINE_MISSING } from '@/services/dashboard/creditPack.public.service'
import { closeMoneyCase } from '@/services/superadmin/moneyCases.service'

const LLAVE = `checkout:cs_test_caso_en_linea_${Date.now()}`

afterAll(async () => {
  await prisma.moneyAnomaly.deleteMany({ where: { stripeEventId: LLAVE } })
})

it('la bandeja cierra el caso de un paquete pagado en línea que no se pudo entregar completo', async () => {
  const caso = await prisma.moneyAnomaly.create({
    data: {
      category: CREDIT_PACK_ONLINE_LINE_MISSING,
      stripeEventId: LLAVE,
      amount: new Prisma.Decimal(1200),
      expectedState: { checkoutSessionId: LLAVE },
      observedState: { faltan: [{ productId: 'prod-yoga', quantity: 10 }] },
    },
  })

  const cerrado = await closeMoneyCase({
    id: caso.id,
    tipo: 'DEVUELTO',
    texto: 'Se devolvió la parte que faltó',
    montoVisto: '1200.00',
    staffId: 'staff-prueba',
  })

  expect(cerrado.resolutionKind).toBe('DEVUELTO')
  expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: caso.id } })).resolvedAt).not.toBeNull()
})
