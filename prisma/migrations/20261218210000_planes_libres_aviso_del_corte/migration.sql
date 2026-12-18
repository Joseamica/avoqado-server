-- Planes libres (Codex b1d r2 #2): el aviso PASO_A_GRATIS guarda el plan que terminó en ESE corte. «Regresa a <plan>» y el de 7 días
-- después lo leen de aquí, no de los contratos (ese mismo día pudo terminarse otro). Aditiva: una columna opcional, sin tocar filas.
ALTER TABLE "AvisoDelPlan" ADD COLUMN "planId" TEXT;
