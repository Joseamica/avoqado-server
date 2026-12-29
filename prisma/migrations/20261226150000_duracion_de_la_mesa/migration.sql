-- hz:dfe25992:D22: cuánto se queda cada grupo en su mesa, para las reservas de mesa en línea. NULL = automático, según cuántas personas son.
ALTER TABLE "ReservationSettings" ADD COLUMN "tableDurationMin" INTEGER;
