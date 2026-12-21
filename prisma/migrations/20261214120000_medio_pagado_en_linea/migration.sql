-- hz:fa9494ad:D14 · El anticipo que la clienta pagó en línea al reservar entra a la cuenta de la llegada como un pago ya hecho.
-- Medio de SISTEMA nuevo «Pagado en línea»: no es dinero de la caja ni lo liquida Avoqado, y no se escoge a mano.
-- Va solo en su archivo: un valor nuevo de enum no se puede usar en la misma transacción que lo crea.

-- AlterEnum
ALTER TYPE "TenderSystemKind" ADD VALUE 'RESERVATION_PREPAYMENT';
