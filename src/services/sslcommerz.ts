import { createRequire } from 'node:module';
import type { Env } from '../config/env.js';
import { AppError } from '../errors/app-error.js';

const require = createRequire(import.meta.url);

export interface SslcommerzGatewayConfig {
  storeId?: string;
  storePass?: string;
  isLive: boolean;
  successUrl?: string;
  failUrl?: string;
  cancelUrl?: string;
  ipnUrl?: string;
}

export interface ValidatedSslcommerzSessionConfig {
  storeId: string;
  storePass: string;
  isLive: boolean;
  successUrl: string;
  failUrl: string;
  cancelUrl: string;
  ipnUrl: string;
}

export interface ValidatedSslcommerzCredentials {
  storeId: string;
  storePass: string;
  isLive: boolean;
}

export interface SslcommerzInitResponse {
  status?: string;
  failedreason?: string;
  sessionkey?: string;
  GatewayPageURL?: string;
  [key: string]: unknown;
}

export interface SslcommerzValidationResponse {
  status?: string;
  tran_id?: string;
  val_id?: string;
  amount?: string | number;
  store_amount?: string | number;
  currency?: string;
  currency_type?: string;
  currency_amount?: string | number;
  bank_tran_id?: string;
  card_type?: string;
  card_issuer?: string;
  store_id?: string;
  value_a?: string;
  value_b?: string;
  value_c?: string;
  tran_date?: string;
  [key: string]: unknown;
}

export interface SslcommerzClient {
  init(data: Record<string, unknown>): Promise<SslcommerzInitResponse>;
  validate(data: { val_id: string }): Promise<SslcommerzValidationResponse>;
}

export interface SslcommerzIntegration {
  config: SslcommerzGatewayConfig;
  client?: SslcommerzClient;
}

type SslcommerzConstructor = new (
  storeId: string,
  storePass: string,
  isLive?: boolean,
) => SslcommerzClient;

export function sslcommerzConfigFromEnv(env: Env): SslcommerzGatewayConfig {
  return {
    ...(env.SSLCOMMERZ_STORE_ID !== undefined ? { storeId: env.SSLCOMMERZ_STORE_ID } : {}),
    ...(env.SSLCOMMERZ_STORE_PASS !== undefined ? { storePass: env.SSLCOMMERZ_STORE_PASS } : {}),
    isLive: env.SSLCOMMERZ_STORE_IS_LIVE,
    ...(env.SSLCOMMERZ_SUCCESS_URL !== undefined ? { successUrl: env.SSLCOMMERZ_SUCCESS_URL } : {}),
    ...(env.SSLCOMMERZ_FAIL_URL !== undefined ? { failUrl: env.SSLCOMMERZ_FAIL_URL } : {}),
    ...(env.SSLCOMMERZ_CANCEL_URL !== undefined ? { cancelUrl: env.SSLCOMMERZ_CANCEL_URL } : {}),
    ...(env.SSLCOMMERZ_IPN_URL !== undefined ? { ipnUrl: env.SSLCOMMERZ_IPN_URL } : {}),
  };
}

export function requireSslcommerzCredentials(
  config: SslcommerzGatewayConfig,
): ValidatedSslcommerzCredentials {
  const missing: string[] = [];
  if (!config.storeId) missing.push('SSLCOMMERZ_STORE_ID');
  if (!config.storePass) missing.push('SSLCOMMERZ_STORE_PASS');

  if (missing.length > 0) {
    throw new AppError(
      `SSLCommerz gateway is not configured (missing ${missing.join(', ')})`,
      {
        statusCode: 503,
        code: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        details: { missing },
      },
    );
  }

  return {
    storeId: config.storeId!,
    storePass: config.storePass!,
    isLive: config.isLive,
  };
}

export function requireSslcommerzSessionConfig(
  config: SslcommerzGatewayConfig,
): ValidatedSslcommerzSessionConfig {
  const credentials = requireSslcommerzCredentials(config);
  const missing: string[] = [];
  if (!config.successUrl) missing.push('SSLCOMMERZ_SUCCESS_URL');
  if (!config.failUrl) missing.push('SSLCOMMERZ_FAIL_URL');
  if (!config.cancelUrl) missing.push('SSLCOMMERZ_CANCEL_URL');
  if (!config.ipnUrl) missing.push('SSLCOMMERZ_IPN_URL');

  if (missing.length > 0) {
    throw new AppError(
      `SSLCommerz callback URLs are not configured (missing ${missing.join(', ')})`,
      {
        statusCode: 503,
        code: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        details: { missing },
      },
    );
  }

  return {
    ...credentials,
    successUrl: config.successUrl!,
    failUrl: config.failUrl!,
    cancelUrl: config.cancelUrl!,
    ipnUrl: config.ipnUrl!,
  };
}

export function createSslcommerzClient(
  credentials: ValidatedSslcommerzCredentials,
): SslcommerzClient {
  const SSLCommerzPayment = require('sslcommerz-lts') as SslcommerzConstructor;
  return new SSLCommerzPayment(credentials.storeId, credentials.storePass, credentials.isLive);
}

export function resolveSslcommerzClient(
  integration: SslcommerzIntegration | undefined,
  credentials: ValidatedSslcommerzCredentials,
): SslcommerzClient {
  if (integration?.client) {
    return integration.client;
  }
  return createSslcommerzClient(credentials);
}
