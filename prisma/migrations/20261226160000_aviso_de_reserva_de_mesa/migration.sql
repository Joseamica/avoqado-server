-- hz:dfe25992:D34: el aviso al negocio de una reserva de mesa hecha, cambiada o cancelada en línea. Aditiva.
-- Postgres >= 12 admite ADD VALUE dentro de la transacción de la migración; el valor no se usa aquí.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'RESERVATION_ONLINE_TABLE';
