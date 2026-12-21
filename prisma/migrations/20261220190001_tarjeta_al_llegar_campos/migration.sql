-- hz:be9ff982:D1: campos aditivos y opcionales; la casilla del dueño nace apagada.
ALTER TABLE "public"."OnlineOrder" ADD COLUMN "pickupDeadlineAt" TIMESTAMP(3),
ADD COLUMN "arrivedAt" TIMESTAMP(3),
ADD COLUMN "noArrivalAt" TIMESTAMP(3);

ALTER TABLE "public"."OnlineOrderingSettings" ADD COLUMN "cardAlLlegar" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "lastPaidArrivalPollAt" TIMESTAMP(3);

ALTER TABLE "public"."OnlineOrderingCajaSignal" ADD COLUMN "ultimaCapazPagadosAt" TIMESTAMP(3);
