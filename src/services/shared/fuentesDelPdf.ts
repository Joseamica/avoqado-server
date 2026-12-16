import * as fs from 'fs'
import * as path from 'path'
import type PDFDocument from 'pdfkit'

/**
 * Las fuentes de los PDF que lee una persona (orden de compra, remisión de un traslado). Helvetica de PDFKit sólo pinta Windows-1252:
 * «⅓» salía «!S» y «ℓ» «!» (Codex D1 r1), y cambiar el texto inventaba medidas («1⅓ L» → «11/3 L», r2). Inter, la que ya viaja en
 * `src/assets/fonts` (`npm run build` la copia a `dist/src/assets/fonts`, junto al servicio compilado), los pinta tal cual. Se busca
 * como la busca `referralCard.service`; si el archivo no está, el PDF sale con Helvetica en vez de tronar.
 */
export function fuentesDelPdf(doc: InstanceType<typeof PDFDocument>): { normal: string; negrita: string } {
  const ruta = (archivo: string) =>
    [
      path.join(__dirname, '../../assets/fonts', archivo),
      path.join(process.cwd(), 'src/assets/fonts', archivo),
      path.join(process.cwd(), 'dist/src/assets/fonts', archivo),
    ].find(candidato => fs.existsSync(candidato))
  const normal = ruta('Inter-Regular.ttf')
  const negrita = ruta('Inter-Bold.ttf')
  if (!normal || !negrita) return { normal: 'Helvetica', negrita: 'Helvetica-Bold' }
  doc.registerFont('Inter', normal)
  doc.registerFont('Inter-Bold', negrita)
  return { normal: 'Inter', negrita: 'Inter-Bold' }
}
