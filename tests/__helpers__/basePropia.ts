/**
 * ¿La base es sólo de este proceso (`CI_DB_POR_PROCESO=1`, como el CI y la nube, o `PERMISOS_F3_BASE_PROPIA=1`)? Una prueba que quita
 * un candado o una marca de la base sólo corre así: si no, le cambia el piso a otro archivo que corra a la vez.
 */
export const BASE_PROPIA = process.env.CI_DB_POR_PROCESO === '1' || process.env.PERMISOS_F3_BASE_PROPIA === '1'
