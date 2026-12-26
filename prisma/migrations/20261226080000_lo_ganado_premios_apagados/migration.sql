-- hz:39ee10e9:D2 · sin el plan de lealtad, el dueño ya no acepta los premios de sellos ganados. Columna con valor constante por omisión: no
-- reescribe la tabla y nadie empieza con los premios apagados.
ALTER TABLE "LoyaltyConfig" ADD COLUMN "earnedRewardsOff" BOOLEAN NOT NULL DEFAULT false;
