import { BadRequestError } from '@/errors/AppError'
import { getBlumonEcommerceService } from '@/services/sdk/blumon-ecommerce.service'
import { ProviderCapabilityError } from './not-implemented.error'
import {
  AccountRefund,
  AuthorizeCardPaymentParams,
  AuthorizationState,
  AuthorizeCardPaymentResult,
  CaptureParams,
  CheckoutSession,
  CreateAuthorizationCheckoutParams,
  CreateCheckoutParams,
  DisputeState,
  EcommerceMerchantWithProvider,
  IEcommerceProvider,
  OnboardingLink,
  OnboardingStatus,
  PaymentStatus,
  RefundParams,
  RefundResult,
  ChargeRefunds,
  RefundState,
  TokenizeCardParams,
  TokenizeCardResult,
  VerifiedWebhookEvent,
  VoidParams,
} from './provider.interface'

const PROVIDER_CODE = 'BLUMON'

function getCredentials(merchant: EcommerceMerchantWithProvider): Record<string, any> {
  return (merchant.providerCredentials ?? {}) as Record<string, any>
}

function getAccessToken(merchant: EcommerceMerchantWithProvider): string {
  const accessToken = getCredentials(merchant).accessToken
  if (!accessToken || typeof accessToken !== 'string') {
    throw new BadRequestError('Configuración de pago incompleta para esta sucursal')
  }

  return accessToken
}

export class BlumonProvider implements IEcommerceProvider {
  async createOnboardingLink(_merchant: EcommerceMerchantWithProvider): Promise<OnboardingLink> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'createOnboardingLink')
  }

  async getOnboardingStatus(_merchant: EcommerceMerchantWithProvider): Promise<OnboardingStatus> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'getOnboardingStatus')
  }

  async createCheckoutSession(_merchant: EcommerceMerchantWithProvider, _params: CreateCheckoutParams): Promise<CheckoutSession> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'createCheckoutSession')
  }

  async getPaymentStatus(_merchant: EcommerceMerchantWithProvider, _sessionId: string): Promise<PaymentStatus> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'getPaymentStatus')
  }

  async refund(_merchant: EcommerceMerchantWithProvider, _params: RefundParams): Promise<RefundResult> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'refund')
  }

  async verifyWebhookSignature(
    _payload: string | Buffer,
    _signature: string,
    _endpoint: 'platform' | 'connect',
  ): Promise<VerifiedWebhookEvent> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'verifyWebhookSignature')
  }

  async tokenizeCard(merchant: EcommerceMerchantWithProvider, params: TokenizeCardParams): Promise<TokenizeCardResult> {
    const service = getBlumonEcommerceService(merchant.sandboxMode)

    return service.tokenizeCard({
      accessToken: getAccessToken(merchant),
      pan: params.pan,
      cvv: params.cvv,
      expMonth: params.expMonth,
      expYear: params.expYear,
      holderName: params.holderName,
      customerEmail: params.customerEmail,
      customerPhone: params.customerPhone,
    })
  }

  async authorizeCardPayment(
    merchant: EcommerceMerchantWithProvider,
    params: AuthorizeCardPaymentParams,
  ): Promise<AuthorizeCardPaymentResult> {
    const service = getBlumonEcommerceService(merchant.sandboxMode)
    const result = await service.authorizePayment({
      accessToken: getAccessToken(merchant),
      amount: params.amount,
      currency: params.currency,
      cardToken: params.cardToken,
      cvv: params.cvv,
      orderId: params.orderId,
      merchantId: params.merchantId,
      reference: params.reference,
    })

    return {
      authorizationId: result.authorizationId,
      transactionId: result.transactionId,
      status: result.status,
      authorizationCode: result.authorizationCode,
    }
  }

  async createAuthorizationCheckout(
    _merchant: EcommerceMerchantWithProvider,
    _params: CreateAuthorizationCheckoutParams,
  ): Promise<CheckoutSession> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'createAuthorizationCheckout')
  }

  async getAuthorization(
    _merchant: EcommerceMerchantWithProvider,
    _ref: { checkoutSessionId: string } | { paymentIntentId: string },
  ): Promise<AuthorizationState> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'getAuthorization')
  }

  async capture(_merchant: EcommerceMerchantWithProvider, _params: CaptureParams): Promise<AuthorizationState> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'capture')
  }

  async voidAuthorization(_merchant: EcommerceMerchantWithProvider, _params: VoidParams): Promise<AuthorizationState> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'voidAuthorization')
  }

  async expireAuthorizationCheckout(_merchant: EcommerceMerchantWithProvider, _checkoutSessionId: string): Promise<void> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'expireAuthorizationCheckout')
  }

  async getRefund(_merchant: EcommerceMerchantWithProvider, _refundId: string): Promise<RefundState> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'getRefund')
  }

  async listRefunds(
    _merchant: EcommerceMerchantWithProvider,
    _paymentIntentId: string,
  ): Promise<Array<RefundState & { metadata: Record<string, string> }>> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'listRefunds')
  }

  async getApplicationFeeRefundedCents(_merchant: EcommerceMerchantWithProvider, _paymentIntentId: string): Promise<number> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'getApplicationFeeRefundedCents')
  }

  async getChargeRefunds(_merchant: EcommerceMerchantWithProvider, _paymentIntentId: string): Promise<ChargeRefunds> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'getChargeRefunds')
  }

  async listAccountRefunds(_merchant: EcommerceMerchantWithProvider, _input: { createdSince: Date }): Promise<AccountRefund[]> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'listAccountRefunds')
  }

  async listDisputes(_merchant: EcommerceMerchantWithProvider, _input: { createdSince: Date }): Promise<DisputeState[]> {
    throw new ProviderCapabilityError(PROVIDER_CODE, 'listDisputes')
  }
}
