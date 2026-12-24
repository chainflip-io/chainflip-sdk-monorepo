import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noop } from '../../utils/function.js';

describe('env', () => {
  beforeEach(() => {
    process.env = {
      CHAINFLIP_NETWORK: 'mainnet',
      RPC_NODE_HTTP_URL: 'https://chainflip.rpc',
      RPC_NODE_WSS_URL: 'wss://chainflip.rpc',
      RPC_BROKER_HTTPS_URL: 'https://broker.rpc',
      INDEXER_DATABASE_URL: 'postgresql://user:pass@indexer.db:5432/squid_archive',
    };
  });

  afterEach(() => {
    vi.resetModules();
  });

  it('parses the env variables correctly for mainnet', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(noop);
    process.env.FULLY_DISABLED_INTERNAL_ASSETS = 'Ton,HubDot';
    process.env.DCA_100K_USD_PRICE_IMPACT_PERCENT = JSON.stringify({
      Flip: 0.1,
    });

    const { default: env } = await vi.importActual('../env.js');
    expect(env).toMatchInlineSnapshot(`
      {
        "BROKER_COMMISSION_BPS": 0,
        "CHAINFLIP_NETWORK": "mainnet",
        "CHECK_ALL_LPS_FOR_LIQUIDITY": false,
        "DCA_100K_USD_PRICE_IMPACT_PERCENT": {
          "Flip": 0.1,
        },
        "DCA_BUY_CHUNK_SIZE_USD": {},
        "DCA_CHUNK_INTERVAL_BLOCKS": 2,
        "DCA_DEFAULT_SELL_CHUNK_SIZE_USD": 10000,
        "DCA_DISABLED_INTERNAL_ASSETS": Set {},
        "DCA_SELL_CHUNK_SIZE_USD": {},
        "DEFAULT_TIGHT_LPP_SLIPPAGE_BPS": 50,
        "DISABLED_DEPOSIT_INTERNAL_ASSETS": Set {},
        "DISABLED_DESTINATION_INTERNAL_ASSETS": Set {},
        "DISABLE_ACCOUNT_CREATION_CHANNELS": false,
        "DISABLE_BOOST_QUOTING": false,
        "DISABLE_DCA_QUOTING": false,
        "DISABLE_QUOTING": false,
        "DISABLE_RECOMMENDED_LIVE_PRICE_SLIPPAGE": false,
        "ENABLE_NOT_FOUND_RATE_LIMIT": true,
        "ENABLE_POOL_CACHE_WARMING": false,
        "ENABLE_QUOTE_MESSAGE_QUEUE": false,
        "ENABLE_QUOTE_RATE_LIMIT": false,
        "ENABLE_QUOTE_TIMING_LOGS": false,
        "FULLY_DISABLED_INTERNAL_ASSETS": Set {
          "HubDot",
        },
        "GET_ENVIRONMENT_CACHE_TTL": 6000,
        "INDEXER_DATABASE_URL": "postgresql://user:pass@indexer.db:5432/squid_archive",
        "INDEXER_QUERY_TIMEOUT": 10000,
        "LIQUIDITY_WARNING_THRESHOLD": -5,
        "MAINTENANCE_MODE": false,
        "MAX_CHANNELS_OPEN_PER_ADDRESS": 25,
        "MESSAGE_QUEUE_DELAY_MS": 0,
        "NODE_ENV": "production",
        "NON_BTC_RECOMMENDED_RETRY_DURATION_MINUTES": 5,
        "NOT_FOUND_MAX_REQUESTS_LIMIT": 10,
        "NOT_FOUND_RATE_LIMIT_BLOCK_DURATION_MS": 600000,
        "NOT_FOUND_RATE_LIMIT_WINDOW_MS": 60000,
        "PROCESSOR_BATCH_SIZE": 50,
        "PROCESSOR_TRANSACTION_TIMEOUT": 10000,
        "QUOTER_BALANCE_TOLERANCE_PERCENT": 10,
        "QUOTER_BALANCE_TRACKER_ACTIVE": true,
        "QUOTER_DCA_V2_DEPOSIT_ASSETS": Set {},
        "QUOTER_DCA_V2_DESTINATION_ASSETS": Set {},
        "QUOTER_USE_MEV_FACTOR": false,
        "QUOTE_RATE_LIMIT_BLOCK_DURATION_MS": 300000,
        "QUOTE_RATE_LIMIT_MAX_REQUESTS": 100,
        "QUOTE_RATE_LIMIT_WINDOW_MS": 60000,
        "QUOTE_TIMEOUT": 1000,
        "QUOTING_ALLOWED_ORIGINS": Set {},
        "QUOTING_BASE_SLIPPAGE": {},
        "RESERVED_BROKER_ACCOUNTS": Set {
          "cFLRQDfEdmnv6d2XfHJNRBQHi4fruPMReLSfvB8WWD2ENbqj7",
        },
        "RPC_BROKER_HTTPS_URL": "https://broker.rpc",
        "RPC_NODE_HTTP_URL": "https://chainflip.rpc",
        "RPC_NODE_WSS_URL": "wss://chainflip.rpc",
        "SOLANA_TX_REF_QUEUE_BATCH_SIZE": 10,
        "SOLANA_TX_REF_QUEUE_INTERVAL": 1000,
        "STABLE_COIN_SLIPPAGE_MIN_PRICE": 0.995,
        "START_HTTP_SERVICE": false,
        "START_PROCESSOR": false,
        "SWAPPING_APP_PORT": 8080,
      }
    `);
    expect(warnSpy.mock.calls).toMatchInlineSnapshot(
      `
      [
        [
          {
            "asset": "Ton",
            "message": "incorrect asset in internal asset csv",
            "name": "FULLY_DISABLED_INTERNAL_ASSETS",
          },
        ],
      ]
    `,
    );
  });

  it('parses the env variables correctly for testnet', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(noop);
    process.env.CHAINFLIP_NETWORK = 'perseverance';
    process.env.FULLY_DISABLED_INTERNAL_ASSETS = 'Ton,HubDot';
    process.env.DCA_100K_USD_PRICE_IMPACT_PERCENT = JSON.stringify({
      Flip: 0.1,
    });

    const { default: env } = await vi.importActual('../env.js');

    expect(env).toMatchInlineSnapshot(`
      {
        "BROKER_COMMISSION_BPS": 0,
        "CHAINFLIP_NETWORK": "perseverance",
        "CHECK_ALL_LPS_FOR_LIQUIDITY": false,
        "DCA_100K_USD_PRICE_IMPACT_PERCENT": {
          "Flip": 0.1,
        },
        "DCA_BUY_CHUNK_SIZE_USD": {},
        "DCA_CHUNK_INTERVAL_BLOCKS": 2,
        "DCA_DEFAULT_SELL_CHUNK_SIZE_USD": 10000,
        "DCA_DISABLED_INTERNAL_ASSETS": Set {},
        "DCA_SELL_CHUNK_SIZE_USD": {},
        "DEFAULT_TIGHT_LPP_SLIPPAGE_BPS": 50,
        "DISABLED_DEPOSIT_INTERNAL_ASSETS": Set {},
        "DISABLED_DESTINATION_INTERNAL_ASSETS": Set {},
        "DISABLE_ACCOUNT_CREATION_CHANNELS": false,
        "DISABLE_BOOST_QUOTING": false,
        "DISABLE_DCA_QUOTING": false,
        "DISABLE_QUOTING": false,
        "DISABLE_RECOMMENDED_LIVE_PRICE_SLIPPAGE": false,
        "ENABLE_NOT_FOUND_RATE_LIMIT": true,
        "ENABLE_POOL_CACHE_WARMING": false,
        "ENABLE_QUOTE_MESSAGE_QUEUE": false,
        "ENABLE_QUOTE_RATE_LIMIT": false,
        "ENABLE_QUOTE_TIMING_LOGS": false,
        "FULLY_DISABLED_INTERNAL_ASSETS": Set {
          "HubDot",
        },
        "GET_ENVIRONMENT_CACHE_TTL": 6000,
        "INDEXER_DATABASE_URL": "postgresql://user:pass@indexer.db:5432/squid_archive",
        "INDEXER_QUERY_TIMEOUT": 10000,
        "LIQUIDITY_WARNING_THRESHOLD": -5,
        "MAINTENANCE_MODE": false,
        "MAX_CHANNELS_OPEN_PER_ADDRESS": 25,
        "MESSAGE_QUEUE_DELAY_MS": 0,
        "NODE_ENV": "production",
        "NON_BTC_RECOMMENDED_RETRY_DURATION_MINUTES": 5,
        "NOT_FOUND_MAX_REQUESTS_LIMIT": 10,
        "NOT_FOUND_RATE_LIMIT_BLOCK_DURATION_MS": 600000,
        "NOT_FOUND_RATE_LIMIT_WINDOW_MS": 60000,
        "PROCESSOR_BATCH_SIZE": 50,
        "PROCESSOR_TRANSACTION_TIMEOUT": 10000,
        "QUOTER_BALANCE_TOLERANCE_PERCENT": 10,
        "QUOTER_BALANCE_TRACKER_ACTIVE": true,
        "QUOTER_DCA_V2_DEPOSIT_ASSETS": Set {},
        "QUOTER_DCA_V2_DESTINATION_ASSETS": Set {},
        "QUOTER_USE_MEV_FACTOR": false,
        "QUOTE_RATE_LIMIT_BLOCK_DURATION_MS": 300000,
        "QUOTE_RATE_LIMIT_MAX_REQUESTS": 100,
        "QUOTE_RATE_LIMIT_WINDOW_MS": 60000,
        "QUOTE_TIMEOUT": 1000,
        "QUOTING_ALLOWED_ORIGINS": Set {},
        "QUOTING_BASE_SLIPPAGE": {},
        "RESERVED_BROKER_ACCOUNTS": Set {
          "cFLRQDfEdmnv6d2XfHJNRBQHi4fruPMReLSfvB8WWD2ENbqj7",
        },
        "RPC_BROKER_HTTPS_URL": "https://broker.rpc",
        "RPC_NODE_HTTP_URL": "https://chainflip.rpc",
        "RPC_NODE_WSS_URL": "wss://chainflip.rpc",
        "SOLANA_TX_REF_QUEUE_BATCH_SIZE": 10,
        "SOLANA_TX_REF_QUEUE_INTERVAL": 1000,
        "STABLE_COIN_SLIPPAGE_MIN_PRICE": 0.995,
        "START_HTTP_SERVICE": false,
        "START_PROCESSOR": false,
        "SWAPPING_APP_PORT": 8080,
      }
    `);
    expect(warnSpy.mock.calls).toMatchInlineSnapshot(
      `
      [
        [
          {
            "asset": "Ton",
            "message": "incorrect asset in internal asset csv",
            "name": "FULLY_DISABLED_INTERNAL_ASSETS",
          },
        ],
      ]
    `,
    );
  });
});
