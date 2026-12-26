/**
 * hz:828283a6:D6 · El panel y la tablet dicen «Ticket enviado» cuando `sendReceiptByEmail` termina bien. Si el proveedor no acepta el
 * correo, `sendReceiptEmail` contesta `false` sin lanzar: aquí tiene que volverse un error, o las dos pantallas mienten.
 */
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import { sendReceiptByEmail } from '@/services/dashboard/receipt.dashboard.service'

const prismaMock = prisma as any

it('🔴 si el proveedor no acepta el correo, lanza y el ticket queda en ERROR, no en SENT', async () => {
  jest.spyOn(emailService, 'sendReceiptEmail').mockResolvedValue(false)
  prismaMock.digitalReceipt.findUnique.mockResolvedValue({
    id: 'r1',
    accessKey: 'llave-1234',
    recipientEmail: 'cliente@correo.mx',
    dataSnapshot: {},
    payment: {},
  })
  prismaMock.digitalReceipt.update.mockResolvedValue({ id: 'r1' })

  await expect(sendReceiptByEmail('r1')).rejects.toThrow('Failed to send receipt email')
  expect(prismaMock.digitalReceipt.update.mock.calls).toEqual([[{ where: { id: 'r1' }, data: { status: 'ERROR' } }]])
})
