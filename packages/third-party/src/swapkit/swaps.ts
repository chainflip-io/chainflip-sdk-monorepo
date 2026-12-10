import { assetConstants, chainflipAssets } from '@chainflip/utils/chainflip';
import { ThirdPartySwapStatus } from '@prisma/third-party';
import { z } from 'zod';
import { getSwapkitProviders } from './assets.js';
import logger, { inspectError } from '../logger.js';
import prisma, {
  type Chain,
  type Prisma,
  type ThirdPartySwap,
  type ThirdPartySwapRequest,
} from '../prisma.js';
import ServiceError from '../utils/ServiceError.js';

// a swap is finished on the write that stops the tracker polling it (see `isComplete` in
// tracker.ts), and nothing updates it after that. so for a finished swap, `updatedAt` is the time
// it was seen finishing and only moves forward, unlike `completedAt`, which can be backdated to
// the provider's own finalisation time
const isFinished: Prisma.ThirdPartySwapWhereInput = {
  OR: [
    { status: { in: ['COMPLETED', 'FAILED'] } },
    // the overall status settles before the refund leg is paid
    { status: { in: ['REFUNDED', 'PARTIALLY_REFUNDED'] }, refundAmount: { not: null } },
  ],
};

const MAX_BIGINT = 2n ** 63n - 1n;

// `<unix ms>-<swap id>`: the start time a page ends at, and the id that breaks ties at that time
const cursorSchema = z
  .string()
  .regex(/^\d{1,16}-\d{1,19}$/, 'invalid cursor')
  .transform((cursor, ctx) => {
    const [time, id] = cursor.split('-');
    const cursorTime = new Date(Number(time));
    const cursorId = BigInt(id);
    // out of range values would reach postgres and fail there rather than as a bad request
    if (Number.isNaN(cursorTime.getTime()) || cursorId > MAX_BIGINT) {
      ctx.addIssue({ code: 'custom', message: 'invalid cursor' });
      return z.NEVER;
    }
    return { time: cursorTime, id: cursorId };
  });

// each value becomes a clause of the query, so repeats are dropped rather than queried
const csv = <T extends z.ZodType<string, string>>(item: T) =>
  z
    .string()
    .transform((value) => [...new Set(value.split(',').filter(Boolean))])
    .pipe(z.array(item).min(1))
    .optional();

const timestamp = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .optional();

const usd = z.coerce.number().nonnegative().optional();

const querySchema = z.object({
  // pages back in time from the most recently started swap
  cursor: cursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  // bounds on `startedAt`: `from` inclusive, `to` exclusive
  from: timestamp,
  to: timestamp,
  // bounds on the last time the swap changed: `updatedFrom` inclusive, `updatedTo` exclusive.
  // with `finished=true`, the time the swap finished
  updatedFrom: timestamp,
  updatedTo: timestamp,
  finished: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  status: csv(z.enum(ThirdPartySwapStatus)),
  // chainflip asset ids, e.g. `Btc,ArbUsdc`
  srcAsset: csv(z.enum(chainflipAssets)),
  destAsset: csv(z.enum(chainflipAssets)),
  // any of the swap's addresses
  address: z.string().trim().min(1).optional(),
  minInputUsd: usd,
  maxInputUsd: usd,
});

type Query = z.output<typeof querySchema>;

// names are cosmetic, so a failed lookup falls back to the provider ids
const loadProviderNames = async () => {
  try {
    return await getSwapkitProviders();
  } catch (error) {
    logger.warn('failed to load swapkit providers', { error: inspectError(error) });
    return new Map<string, { name: string }>();
  }
};

const range = (gte: Date | undefined, lt: Date | undefined) =>
  gte || lt ? { ...(gte && { gte }), ...(lt && { lt }) } : undefined;

const assetFilter = (
  assets: Query['srcAsset'],
  toFilter: (chain: Chain, symbol: string) => Prisma.ThirdPartySwapRequestWhereInput,
) =>
  assets && {
    OR: assets.map((asset) => ({
      swapRequest: toFilter(assetConstants[asset].chain, assetConstants[asset].symbol),
    })),
  };

// the input is only priced once a swap finishes, so a swap in flight is judged by its quote
const inputUsdFilter = (filter: { gte: number } | { lte: number }) => ({
  OR: [
    { swapInputAmountUsd: filter },
    { swapInputAmountUsd: null, swapRequest: { expectedSwapInputAmountUsd: filter } },
  ],
});

// addresses are stored as sent, and the tracker hands the deposit address back to swapkit, so they
// can't be normalised in place. matching on lower() against the `*_lower_idx` expression indexes
// finds an evm or bech32 address however it was capitalised. base58 addresses are case-sensitive,
// but two that differ only in case are not a realistic collision
const findRequestIdsByAddress = async (address: string) => {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "third_party"."ThirdPartySwapRequests"
    WHERE lower("srcAddress") = lower(${address})
      OR lower("destAddress") = lower(${address})
      OR lower("refundAddress") = lower(${address})
      OR lower("depositAddress") = lower(${address})
  `;
  return rows.map((row) => row.id);
};

const buildWhere = (q: Query, requestIds: string[] | null): Prisma.ThirdPartySwapWhereInput => {
  const filters: (Prisma.ThirdPartySwapWhereInput | undefined | false)[] = [
    { swapRequest: { provider: 'SWAPKIT' } },
    q.cursor && {
      OR: [
        { createdAt: { lt: q.cursor.time } },
        { createdAt: q.cursor.time, id: { lt: q.cursor.id } },
      ],
    },
    range(q.from, q.to) && { createdAt: range(q.from, q.to) },
    range(q.updatedFrom, q.updatedTo) && { updatedAt: range(q.updatedFrom, q.updatedTo) },
    q.finished === true && isFinished,
    q.finished === false && { NOT: isFinished },
    q.status && { status: { in: q.status } },
    assetFilter(q.srcAsset, (srcChain, srcAsset) => ({ srcChain, srcAsset })),
    assetFilter(q.destAsset, (destChain, destAsset) => ({ destChain, destAsset })),
    requestIds !== null && { swapRequestId: { in: requestIds } },
    q.minInputUsd !== undefined && inputUsdFilter({ gte: q.minInputUsd }),
    q.maxInputUsd !== undefined && inputUsdFilter({ lte: q.maxInputUsd }),
  ];

  return { AND: filters.filter((filter): filter is Prisma.ThirdPartySwapWhereInput => !!filter) };
};

// matches `isFinished`, for a row already loaded
const isSwapFinished = (swap: Pick<ThirdPartySwap, 'status' | 'refundAmount'>) =>
  swap.status === 'COMPLETED' ||
  swap.status === 'FAILED' ||
  ((swap.status === 'REFUNDED' || swap.status === 'PARTIALLY_REFUNDED') &&
    swap.refundAmount !== null);

const decimalToString = (value: Prisma.Decimal | null) => value?.toFixed() ?? null;
const decimalToNumber = (value: Prisma.Decimal | null) => value?.toNumber() ?? null;

const serializeSwaps = async (
  swaps: (ThirdPartySwap & { swapRequest: ThirdPartySwapRequest })[],
) => {
  const providers = swaps.length ? await loadProviderNames() : new Map<string, { name: string }>();

  return swaps.map(({ swapRequest: request, ...swap }) => ({
    swapRequestId: request.id,
    provider: request.provider,
    status: swap.status,
    isFinished: isSwapFinished(swap),
    routeProviders: request.routeProviders.map((id) => ({
      id,
      name: providers.get(id)?.name ?? id,
    })),
    srcAsset: { chain: request.srcChain, asset: request.srcAsset },
    destAsset: { chain: request.destChain, asset: request.destAsset },
    srcAddress: request.srcAddress,
    destAddress: request.destAddress,
    refundAddress: request.refundAddress,
    depositAddress: request.depositAddress,
    srcTxHash: swap.txRef,
    // base units. the expected amounts are quoted, the others reported by the provider
    expectedSwapInputAmount: request.expectedSwapInputAmount.toFixed(),
    expectedSwapOutputAmount: request.expectedSwapOutputAmount.toFixed(),
    expectedSwapInputAmountUsd: decimalToNumber(request.expectedSwapInputAmountUsd),
    expectedSwapOutputAmountUsd: decimalToNumber(request.expectedSwapOutputAmountUsd),
    swapInputAmount: decimalToString(swap.swapInputAmount),
    swapOutputAmount: decimalToString(swap.swapOutputAmount),
    refundAmount: decimalToString(swap.refundAmount),
    // only priced once the swap finishes
    swapInputAmountUsd: decimalToNumber(swap.swapInputAmountUsd),
    swapOutputAmountUsd: decimalToNumber(swap.swapOutputAmountUsd),
    refundAmountUsd: decimalToNumber(swap.refundAmountUsd),
    dcaTotalChunks: swap.dcaTotalChunks,
    createdAt: request.createdAt.toISOString(),
    // when the provider was first seen holding the funds. orders the list
    startedAt: swap.createdAt.toISOString(),
    updatedAt: swap.updatedAt.toISOString(),
    depositFinalisedAt: swap.depositFinalisedAt?.toISOString() ?? null,
    completedAt: swap.completedAt?.toISOString() ?? null,
  }));
};

export const listSwapkitSwaps = async (query: unknown) => {
  const parsed = querySchema.safeParse(query);
  if (!parsed.success) throw ServiceError.badRequest(z.prettifyError(parsed.error));
  const q = parsed.data;

  const requestIds = q.address === undefined ? null : await findRequestIdsByAddress(q.address);
  if (requestIds?.length === 0) return { swaps: [], nextCursor: null };

  // one extra row says whether there is another page
  const rows = await prisma.thirdPartySwap.findMany({
    where: buildWhere(q, requestIds),
    include: { swapRequest: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: q.limit + 1,
  });
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);

  return {
    swaps: await serializeSwaps(page),
    nextCursor: rows.length > q.limit && last ? `${last.createdAt.getTime()}-${last.id}` : null,
  };
};
