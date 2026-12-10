-- hz:d8f737a3:D4: el nombre de un premio de referidos llevaba nombre y apellido de la clienta, y ese nombre viaja a las bitácoras
-- (que leen puestos sin acceso a clientas) y al ticket. De quién es pasa a la descripción, junto a la que ya hubiera. Sólo los que
-- conservan el texto que escribió el sistema; idempotente. No toca las cuentas ni la bitácora ya escrita.
UPDATE "Discount"
SET "name" = CASE WHEN "name" ~ '^Referral TIER_[0-9]+ permanent discount — ' THEN 'Descuento permanente por referidos' ELSE 'Premio de referidos' END
             || CASE WHEN "type" = 'PERCENTAGE' THEN ' ' || trim_scale("value")::text || ' %' ELSE '' END,
    "description" = NULLIF(concat_ws(' · ',
      'De ' || NULLIF(substring("name" from ' — (.*)$'), 'customer') || ' · premio de nivel ' || substring("name" from '^Referral TIER_([0-9]+)'),
      NULLIF("description", '')), '')
WHERE "source" = 'REFERRAL_TIER'
  AND "name" ~ '^Referral TIER_[0-9]+ (reward|permanent discount) — ';
