/** hz:aadb4841:D3 · Si falla el correo del brief de Labs, el contacto queda en una fila (el registro ya lo tapa) y nunca se dice «quedó» sin que quede. */
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendEmail: jest.fn() } }))

import type { Request, Response } from 'express'
import { prismaMock } from '@tests/__helpers__/setup'
import { submitLabsBrief } from '@/controllers/public/landing.public.controller'
import emailService from '@/services/email.service'

const send = emailService.sendEmail as jest.Mock
const crear = jest.fn()
const BRIEF = {
  sessionId: 'sesion-1',
  fields: {
    projectType: 'web-app',
    businessContext: 'Una estética',
    coreFunctionality: 'Agenda',
    integrations: [],
    designReference: 'limpio',
    urgency: 'asap',
    contact: { name: 'Juana', email: 'juana@example.org', whatsapp: '5512345678' },
  },
  transcript: [],
}

async function enviar() {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
  const next = jest.fn()
  await submitLabsBrief({ body: BRIEF } as Request, res as unknown as Response, next)
  expect(next).not.toHaveBeenCalled()
  return { status: res.status.mock.calls[0][0], message: res.json.mock.calls[0][0].message as string }
}

beforeEach(() => {
  send.mockReset()
  crear.mockReset()
  ;(prismaMock as unknown as Record<string, unknown>).crmInboundEntry = { create: crear }
})

it('sin correo: guarda el brief completo, ya aplicado para que el barrido del CRM no lo toque', async () => {
  send.mockResolvedValue(false)
  crear.mockResolvedValue({ id: 'c1' })
  const { status, message } = await enviar()
  expect(status).toBe(502)
  expect(message).toContain('quedó registrado')
  expect(crear).toHaveBeenCalledWith(
    expect.objectContaining({ data: { source: 'labs', externalKey: 'sesion-1', payload: BRIEF, appliedAt: expect.any(Date) } }),
  )
})

it('sin correo y sin base: no dice que quedó', async () => {
  send.mockResolvedValue(false)
  crear.mockRejectedValue(new Error('sin base'))
  const { status, message } = await enviar()
  expect(status).toBe(502)
  expect(message).toContain('NO se envió')
})

it('con correo: no guarda nada de más', async () => {
  send.mockResolvedValue(true)
  expect((await enviar()).status).toBe(200)
  expect(crear).not.toHaveBeenCalled()
})
