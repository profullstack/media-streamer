/**
 * CoinPayPortal Types
 * 
 * Type definitions for CoinPayPortal API integration
 */

export type CryptoBlockchain = 'BTC' | 'ETH' | 'POL' | 'SOL' | 'USDC_ETH' | 'USDC_POL' | 'USDC_SOL' | 'NANO';

export interface CoinPayPortalConfig {
  apiKey: string;
  businessId: string;
  webhookSecret: string;
  baseUrl?: string;
}

export interface CreatePaymentRequest {
  amount: number;
  currency?: string;
  blockchain: CryptoBlockchain;
  business_id: string;
  description?: string;
  metadata?: Record<string, string>;
  webhook_url?: string;
  redirect_url?: string;
}

export interface PaymentResponse {
  success: boolean;
  payment: {
    id: string;
    business_id: string;
    payment_address: string;
    amount: number;
    currency: string;
    crypto_amount: string;
    blockchain: CryptoBlockchain;
    status: 'pending' | 'detected' | 'confirmed' | 'forwarding' | 'forwarded' | 'failed' | 'expired';
    expires_at: string;
    created_at: string;
    metadata?: Record<string, unknown>;
    qr_code?: string;
  };
  usage?: {
    current: number;
    limit: number;
    remaining: number;
  };
}

export interface PaymentStatusResponse {
  success: boolean;
  payment: {
    id: string;
    status: 'pending' | 'detected' | 'confirmed' | 'forwarding' | 'forwarded' | 'failed' | 'expired';
    tx_hash?: string | null;
    forward_tx_hash?: string | null;
    confirmed_at?: string | null;
    blockchain?: string;
    crypto_amount?: string;
    payment_address?: string;
  };
}

export interface WebhookPayload {
  id: string;
  type: 'payment.detected' | 'payment.confirmed' | 'payment.forwarded' | 'payment.failed' | 'payment.expired' | 'test.webhook';
  data: {
    payment_id: string;
    amount_crypto: string;
    amount_usd: string;
    currency: string;
    status: string;
    payment_address?: string;
    confirmations?: number;
    tx_hash?: string;
    merchant_tx_hash?: string;
    platform_tx_hash?: string;
    message?: string;
    metadata?: Record<string, string>;
    /** Set when the payment was made inside a hosted checkout session (cs_...). */
    checkout_session_id?: string;
    customer_email?: string;
    account_id?: string;
    property?: string;
  };
  created_at: string;
  business_id: string;
}

/** POST /api/checkout/sessions input (CoinPay hosted checkout: any coin or PayPal). */
export interface CheckoutSessionParams {
  amount: number;
  description: string;
  customerEmail: string;
  accountId: string;
  metadata: Record<string, string>;
  successUrl: string;
  cancelUrl: string;
}

export interface CheckoutSession {
  id: string;
  url: string;
}

export interface SupportedCoin {
  symbol: string;
  name: string;
  is_active: boolean;
  has_wallet: boolean;
}

export interface SupportedCoinsResponse {
  success: boolean;
  coins: SupportedCoin[];
  business_id: string;
  total: number;
}
