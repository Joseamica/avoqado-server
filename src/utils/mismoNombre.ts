/** «%», «_» y «\» como letras, para `equals` insensible o `contains` (Prisma 6 no los escapa en ninguno de los dos; medido 13-dic). */
export const sinComodines = (texto: string) => texto.replace(/[\\%_]/g, '\\$&')

/**
 * «El mismo nombre, sin distinguir mayúsculas», para un filtro de Prisma. Prisma lo traduce a `ILIKE` sin escapar el valor,
 * así que «%», «_» y «\» actuaban como comodines: «Café 100%» chocaba con «Café 100 Distribuciones» (hz:77bc0e80:D56).
 */
export const mismoNombre = (name: string) => ({ equals: sinComodines(name), mode: 'insensitive' as const })

/** Lo mismo para un correo: «j_doe@empresa.com» ya no encuentra a «jxdoe@empresa.com» (hz:4f44541a:D14). */
export const mismoCorreo = mismoNombre
