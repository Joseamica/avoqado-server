/**
 * «El mismo nombre, sin distinguir mayúsculas», para un filtro de Prisma. Prisma lo traduce a `ILIKE` sin escapar el valor,
 * así que «%», «_» y «\» actuaban como comodines: «Café 100%» chocaba con «Café 100 Distribuciones» (hz:77bc0e80:D56).
 */
export const mismoNombre = (name: string) => ({ equals: name.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const })
