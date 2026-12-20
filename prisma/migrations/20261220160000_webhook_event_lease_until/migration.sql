-- hz:e5b93316:D4: «tomado hasta» de cada aviso de Stripe de la plataforma. Columna nueva y opcional: no toca filas ni bloquea.
ALTER TABLE "WebhookEvent" ADD COLUMN "leaseUntil" TIMESTAMP(3);
