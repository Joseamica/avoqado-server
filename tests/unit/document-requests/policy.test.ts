import {
  hashToken,
  assertAccess,
  getRequirements,
  validateFile,
  assertComplete,
  LIMITS,
} from '../../../src/services/document-requests/policy'

describe('document requests security policy', () => {
  const token = 'ab'.repeat(32)
  const request = () => ({ tokenHash: hashToken(token), status: 'OPEN', expiresAt: new Date(Date.now() + 60000) })
  test('only a valid invitation can read; submitted invitations cannot write', () => {
    expect(() => assertAccess(request(), token, false)).not.toThrow()
    expect(() => assertAccess(request(), '00'.repeat(32), false)).toThrow()
    expect(() => assertAccess({ ...request(), status: 'REVOKED' }, token, false)).toThrow()
    expect(() => assertAccess({ ...request(), expiresAt: new Date(0) }, token, false)).toThrow()
    expect(() => assertAccess({ ...request(), status: 'SUBMITTED' }, token, true)).toThrow()
    expect(() => assertAccess({ ...request(), status: 'SUBMITTED' }, token, false)).not.toThrow()
  })
  test.each(['ANGELPAY', 'BLUMON'])('%s has distinct physical/moral requirements', provider => {
    const pf = getRequirements(provider, 'PERSONA_FISICA')
    const pm = getRequirements(provider, 'PERSONA_MORAL')
    expect(pf.some(r => r.key === 'identification')).toBe(true)
    expect(pm.some(r => r.key === 'incorporation')).toBe(true)
    expect(pf.some(r => r.key === 'incorporation')).toBe(false)
  })
  test('validates content, extension, MIME, size and active PDFs', () => {
    const pdf = (content: string, name = 'a.pdf', mime = 'application/pdf') => ({
      originalname: name,
      mimetype: mime,
      buffer: Buffer.from(content),
      size: Buffer.byteLength(content),
    })
    expect(() => validateFile(pdf('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF'))).not.toThrow()
    expect(() => validateFile(pdf('<html>bad</html>'))).toThrow()
    expect(() => validateFile(pdf('%PDF-1.7\n/JavaScript (evil)\n%%EOF'))).toThrow()
    expect(() => validateFile(pdf('%PDF-1.7\n/Jav#61Script (evil)\n%%EOF'))).toThrow()
    expect(() => validateFile(pdf('%PDF-1.7\n%%EOF', 'a.svg'))).toThrow()
    expect(() => validateFile({ ...pdf('%PDF-1.7\n%%EOF'), size: LIMITS.maxFileBytes + 1 })).toThrow()
  })
  describe('PDF escaneado: los nombres activos se buscan fuera del contenido de sus streams', () => {
    const check = (content: string) => () => {
      const buffer = Buffer.from(content, 'latin1')
      return validateFile({ originalname: 'a.pdf', mimetype: 'application/pdf', buffer, size: buffer.length })
    }
    const scan = (dictionary: string, data: string, eol = '\n') =>
      `%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n2 0 obj\n<< ${dictionary} >>${eol}stream${eol}${data}\nendstream\nendobj\n%%EOF\n`
    const image = '/Subtype /Image /Filter /DCTDecode'
    const action = '/OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >>'

    // Los dos primeros son los de la norma; «espacio + salto» y CR solo los escriben algunos escáneres y los lectores los abren.
    test.each(['\n', '\r\n', ' \n', ' \r\n', '\r'])('acepta 4 MB de foto cuyos bytes parecen nombres activos (salto %j)', eol => {
      const data = '\xff\xd8/AA \x00/JS \x01#2FJS \x02(%'.repeat(200_000)
      expect(data.length).toBeGreaterThan(4_000_000)
      expect(check(scan(image, data, eol))).not.toThrow()
    })
    test.each([
      ['fuera del stream', scan(image, 'x').replace('/Type /Catalog', `/Type /Catalog ${action}`)],
      ['fuera del stream, escrito con #xx', scan(image, 'x').replace('/Type /Catalog', '/Type /Catalog /Jav#61Script 3 0 R')],
      ['en el diccionario del stream', scan(`${image} /JavaScript 3 0 R`, 'x')],
      ['en un stream de objetos sin comprimir', scan('/Type /ObjStm /N 1 /First 4', `3 0 << ${action} >>`)],
      ['entre dos streams', scan(image, `x\nendstream\nendobj\n3 0 obj << ${action} >> endobj\n4 0 obj << >>\nstream\nx`)],
      ['tras un stream sin endstream', scan(image, `x\n3 0 obj << ${action} >>`).replace('endstream', '')],
      ['tras «stream» sin >> antes', scan(image, 'x').replace('/Type /Catalog', `/Type /Catalog /X /stream\n${action}`)],
      ['tras «stream» sin salto de línea', scan(image, 'x').replace('/Catalog >>', `/Catalog >> stream ${action}`)],
      ['tras «stream» en un comentario', scan(image, 'x').replace('/Type /Catalog', `/Type /Catalog % >> stream\n${action}`)],
      ['tras «stream» con su >> en un comentario', scan(image, 'x').replace('/Type /Catalog', `/Type /Catalog % >>\nstream\n${action}`)],
      ['tras «stream» escrito con #xx', scan(image, 'x').replace('/Type /Catalog', `/Type /Catalog /X#3E#3E#0Astream#0A ${action}`)],
      ['tras «stream» en un texto', scan(image, 'x').replace('/Type /Catalog', `/Type /Catalog /X (\\)>>\nstream\n) ${action}`)],
    ])('rechaza contenido activo %s', (_, content) => {
      expect(check(content)).toThrow('contenido activo')
    })
    test('8 MB de streams sin cerrar no traban el servidor', () => {
      const unit = '>>\nstream\n'
      const content = `%PDF-1.7\n${unit.repeat(Math.floor((LIMITS.maxFileBytes - 20) / unit.length))}%%EOF`
      const start = performance.now()
      expect(check(content)).not.toThrow()
      expect(performance.now() - start).toBeLessThan(1000)
    })
  })
  describe('foto o captura con datos después de la imagen (Samsung, foto con movimiento)', () => {
    const check = (content: Buffer, name = 'foto.jpg', mime = 'image/jpeg') => {
      return () => validateFile({ originalname: name, mimetype: mime, buffer: content, size: content.length })
    }
    const photo = Buffer.from('ffd8ffe000104a46494600ffd9', 'hex')
    const seft = Buffer.from('\0\0\x01\n\x0e\0\0\0Image_UTC_Data1500000000000SEFHj\0\0\0\x01\0\0\0$\0\0\0SEFT', 'latin1')
    const samsung = Buffer.concat([photo, seft])
    const screenshot = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex')
    test.each([
      ['que termina en su FF D9', photo],
      ['con la cola SEFT de Samsung', samsung],
      ['con ceros al final', Buffer.concat([photo, Buffer.alloc(64)])],
    ])('acepta la foto %s', (_, content) => {
      expect(check(content)).not.toThrow()
    })
    test('acepta la captura PNG con la cola SEFT de Samsung y rechaza la que llega cortada', () => {
      const png = (content: Buffer) => check(content, 'captura.png', 'image/png')
      expect(png(screenshot)).not.toThrow()
      expect(png(Buffer.concat([screenshot, seft]))).not.toThrow()
      expect(png(screenshot.subarray(0, 12))).toThrow('Sólo se aceptan archivos PDF, JPEG y PNG válidos')
    })
    test.each([
      ['HTML con nombre .jpg', check(Buffer.from('<html><script>alert(1)</script></html>'))],
      ['PDF con nombre .jpg', check(Buffer.from('%PDF-1.7\n%%EOF'))],
      ['HTML que sólo termina en FF D9', check(Buffer.concat([Buffer.from('<html></html>'), photo.subarray(-2)]))],
      ['JPG con extensión .png', check(samsung, 'foto.png', 'image/png')],
      ['JPG que dice ser PNG', check(samsung, 'foto.jpg', 'image/png')],
      ['JPG con extensión .html', check(samsung, 'foto.html')],
    ])('rechaza %s', (_, run) => {
      expect(run).toThrow('Sólo se aceptan archivos PDF, JPEG y PNG válidos')
    })
  })
  test('AngelPay INE requires both sides unless a PDF; passport requires one', () => {
    const rows = getRequirements('ANGELPAY', 'PERSONA_FISICA').map(r => ({ key: r.key, mimeType: 'application/pdf' }))
    const images = rows.map(r => (r.key === 'identification' ? { ...r, mimeType: 'image/jpeg' } : r))
    expect(() => assertComplete('ANGELPAY', 'PERSONA_FISICA', 'INE', rows)).not.toThrow()
    expect(() => assertComplete('ANGELPAY', 'PERSONA_FISICA', 'INE', images)).toThrow()
    expect(() =>
      assertComplete('ANGELPAY', 'PERSONA_FISICA', 'INE', [...images, { key: 'identification', mimeType: 'image/jpeg' }]),
    ).not.toThrow()
    expect(() => assertComplete('ANGELPAY', 'PERSONA_FISICA', 'PASSPORT', images)).not.toThrow()
  })
})
