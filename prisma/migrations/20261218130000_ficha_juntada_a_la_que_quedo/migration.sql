-- D13 (hz:95925cb6:D13), opción 1 del founder (18-dic-2026): lo que se guarda con el id de una ficha que se JUNTÓ con otra
-- (una venta sin red que llega después, un pago en línea que termina tarde, una devolución) se guarda en la ficha que quedó.
--
-- Un solo disparador para toda tabla que guarda el id de una ficha de cliente: lee `juntadaConId` de esa ficha y, si apunta a
-- otra, escribe el de la que quedó. `FOR KEY SHARE` espera al `FOR UPDATE` con que la junta toma sus fichas: lo que se guarda en ese
-- segundo, en READ COMMITTED, lee la ficha ya juntada (en REPEATABLE READ o SERIALIZABLE recibe 40001 y su transacción se repite).
-- Una ficha eliminada (dada de baja sin apuntador) no se toca. Una tabla nueva con id de cliente necesita su disparador: lo vigila
-- tests/integration/customers/fichaJuntadaDisparador.integration.test.ts.
CREATE OR REPLACE FUNCTION ficha_juntada_a_la_que_quedo() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  columna text;
  ficha text;
  queda text;
BEGIN
  FOREACH columna IN ARRAY TG_ARGV LOOP
    ficha := to_jsonb(NEW) ->> columna;
    CONTINUE WHEN ficha IS NULL;
    SELECT "juntadaConId" INTO queda FROM "Customer" WHERE id = ficha FOR KEY SHARE;
    IF queda IS NOT NULL THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object(columna, queda));
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;

CREATE TRIGGER "ficha_juntada_BillingObligationConflict" BEFORE INSERT OR UPDATE OF "customerId" ON "BillingObligationConflict"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CheckoutSession" BEFORE INSERT OR UPDATE OF "attributedCustomerId" ON "CheckoutSession"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('attributedCustomerId');
CREATE TRIGGER "ficha_juntada_ConsentEvent" BEFORE INSERT OR UPDATE OF "customerId" ON "ConsentEvent"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CouponRedemption" BEFORE INSERT OR UPDATE OF "customerId" ON "CouponRedemption"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CreditPackLineTitular" BEFORE INSERT OR UPDATE OF "customerId" ON "CreditPackLineTitular"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CreditPackPurchase" BEFORE INSERT OR UPDATE OF "customerId" ON "CreditPackPurchase"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CreditTransaction" BEFORE INSERT OR UPDATE OF "customerId" ON "CreditTransaction"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CustomerApprovalOutbox" BEFORE INSERT OR UPDATE OF "customerId" ON "CustomerApprovalOutbox"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CustomerCampaignDelivery" BEFORE INSERT OR UPDATE OF "customerId" ON "CustomerCampaignDelivery"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CustomerCaptureToken" BEFORE INSERT OR UPDATE OF "customerId" ON "CustomerCaptureToken"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CustomerDiscount" BEFORE INSERT OR UPDATE OF "customerId" ON "CustomerDiscount"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CustomerExternalIdentity" BEFORE INSERT OR UPDATE OF "customerId" ON "CustomerExternalIdentity"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CustomerOrderMetric" BEFORE INSERT OR UPDATE OF "customerId" ON "CustomerOrderMetric"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_CustomerTaxProfile" BEFORE INSERT OR UPDATE OF "customerId" ON "CustomerTaxProfile"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_Estimate" BEFORE INSERT OR UPDATE OF "customerId" ON "Estimate"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_GiftCard" BEFORE INSERT OR UPDATE OF "customerId" ON "GiftCard"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_KioskCheckInChallenge" BEFORE INSERT OR UPDATE OF "customerId" ON "KioskCheckInChallenge"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_KioskOutreachOutbox" BEFORE INSERT OR UPDATE OF "customerId" ON "KioskOutreachOutbox"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_LoyaltyPromotionUse" BEFORE INSERT OR UPDATE OF "customerId" ON "LoyaltyPromotionUse"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_LoyaltyTransaction" BEFORE INSERT OR UPDATE OF "customerId" ON "LoyaltyTransaction"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_OnlineOrderGuardado" BEFORE INSERT OR UPDATE OF "customerId" ON "OnlineOrderGuardado"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_Order" BEFORE INSERT OR UPDATE OF "customerId" ON "Order"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_OrderCustomer" BEFORE INSERT OR UPDATE OF "customerId" ON "OrderCustomer"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_PaymentLink" BEFORE INSERT OR UPDATE OF "customerId" ON "PaymentLink"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_Referral" BEFORE INSERT OR UPDATE OF "referredCustomerId", "referrerCustomerId" ON "Referral"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('referredCustomerId', 'referrerCustomerId');
CREATE TRIGGER "ficha_juntada_ReferralRewardGrant" BEFORE INSERT OR UPDATE OF "customerId" ON "ReferralRewardGrant"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_ReferralTierUnlock" BEFORE INSERT OR UPDATE OF "customerId" ON "ReferralTierUnlock"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_Reservation" BEFORE INSERT OR UPDATE OF "customerId" ON "Reservation"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_ReservationWaitlistEntry" BEFORE INSERT OR UPDATE OF "customerId" ON "ReservationWaitlistEntry"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_StampCard" BEFORE INSERT OR UPDATE OF "customerId" ON "StampCard"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_StampReward" BEFORE INSERT OR UPDATE OF "customerId" ON "StampReward"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_TerminalPaymentRequest" BEFORE INSERT OR UPDATE OF "customerId" ON "TerminalPaymentRequest"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_WalletPass" BEFORE INSERT OR UPDATE OF "customerId" ON "WalletPass"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
CREATE TRIGGER "ficha_juntada_WalletPassOutbox" BEFORE INSERT OR UPDATE OF "customerId" ON "WalletPassOutbox"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('customerId');
-- En la propia ficha, sólo quién la refirió (`juntadaConId` es el apuntador de la junta y no se redirige).
CREATE TRIGGER "ficha_juntada_Customer" BEFORE INSERT OR UPDATE OF "referredByCustomerId" ON "Customer"
  FOR EACH ROW EXECUTE FUNCTION ficha_juntada_a_la_que_quedo('referredByCustomerId');
