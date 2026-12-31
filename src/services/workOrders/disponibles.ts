// Encargos está escondido y lo decide sólo el SERVIDOR: en producción nunca se ofrece, aunque alguien ponga la variable.
// Prenderlo pide cambiar esta función, junto con el candado de plan.
export const seOfrecenEncargos = (): boolean => process.env.NODE_ENV !== 'production' && process.env.WORK_ORDERS_AVAILABLE === 'true'
