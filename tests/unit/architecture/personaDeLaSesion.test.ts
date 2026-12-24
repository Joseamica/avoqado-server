/**
 * hz:1ec664cb:D1 — `req.user` no existe: la autenticación llena `req.authContext`. Quien lo lee recibe `undefined` sin error, y así los
 * mensajes a las terminales decían «De: Admin» y varios registros quedaban sin la persona. Usa `(req as any).authContext?.userId`.
 */
import { execFileSync } from 'child_process'
import * as path from 'path'

const RAIZ = path.resolve(__dirname, '../../..')
/** Contesta 401 siempre y nadie la llama. Encenderla daría los datos del alta a cualquier empleado: antes necesita su permiso. */
const APAGADA_A_PROPOSITO = 'src/controllers/onboarding.controller.ts'

it('nadie lee a la persona de `req.user`', () => {
  const salida = execFileSync('grep', ['-rnE', '--include=*.ts', String.raw`req(uest)?( as [A-Za-z]+\))?\??\.user[^A-Za-z]`, 'src'], {
    cwd: RAIZ,
    encoding: 'utf8',
  })
  const lineas = salida.split('\n').filter(l => l && !/^[^:]+:\d+:\s*(\*|\/\/)/.test(l))
  expect(lineas.filter(l => !l.startsWith(`${APAGADA_A_PROPOSITO}:`))).toEqual([])
})
