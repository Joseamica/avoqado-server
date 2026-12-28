/**
 * hz:1ec664cb:D1 — `req.user` no existe: la autenticación llena `req.authContext`. Quien lo lee recibe `undefined` sin error, y así los
 * mensajes a las terminales decían «De: Admin» y varios registros quedaban sin la persona. Usa `(req as any).authContext?.userId`.
 */
import { execFileSync } from 'child_process'
import * as path from 'path'

const RAIZ = path.resolve(__dirname, '../../..')
/** Contesta 401 siempre y nadie la llama. Encenderla daría los datos del alta a cualquier empleado: antes necesita su permiso. */
const APAGADA_A_PROPOSITO = 'src/controllers/onboarding.controller.ts'

const LEE_REQ_USER = String.raw`req(uest)?( as [A-Za-z]+\))?\??\.user([^A-Za-z]|$)`

it('el lector lo ve también a fin de línea', () => {
  const lee = new RegExp(LEE_REQ_USER)
  for (const mal of ['const { uid } = (req as any).user', 'req.user?.uid', 'request?.user.id']) expect(mal).toMatch(lee)
  for (const bien of ['(req as any).authContext?.userId', 'req.userAgent']) expect(bien).not.toMatch(lee)
})

it('nadie lee a la persona de `req.user`', () => {
  const salida = execFileSync('grep', ['-rnE', '--include=*.ts', LEE_REQ_USER, 'src'], {
    cwd: RAIZ,
    encoding: 'utf8',
  })
  const lineas = salida.split('\n').filter(l => l && !/^[^:]+:\d+:\s*(\*|\/\/)/.test(l))
  expect(lineas.filter(l => !l.startsWith(`${APAGADA_A_PROPOSITO}:`))).toEqual([])
})
