import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  Get,
  GatewayTimeoutException,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Post,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ZodValidationPipe } from '../jobs/zod-validation.pipe';
import { AddLiveTagClient, AddLiveTagError, type ProductInfo } from './addlivetag.client';
import {
  lookupBodySchema,
  suggestionsQuerySchema,
  type LookupBody,
  type SuggestionsQuery,
} from './products.schemas';
import { resolveShopeeLink, ShopeeLinkError } from './shopee-link';
import { scoreSuggestions } from './suggestions';

export const ADDLIVETAG_CLIENT = 'ADDLIVETAG_CLIENT';
/** Products asked of `market.php` before filtering; the page shows the best of them. */
export const MARKET_FETCH_LIMIT = 100;

/** addlivetag's own words, under the status that says who should act: quota, missing, upstream. */
export function addLiveTagHttpError(err: unknown): unknown {
  if (!(err instanceof AddLiveTagError)) return err;
  const message = `addlivetag: ${err.message}`;
  if (err.status === 503) return new ServiceUnavailableException(err.message);
  if (err.status === 429) return new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
  if (err.status === 404) return new NotFoundException(message);
  if (err.status === 504) return new GatewayTimeoutException(message);
  return new BadGatewayException(message);
}

function productView(info: ProductInfo, fallbackItemId: string, fallbackShopId: string | null) {
  const path = Array.isArray(info.catPath) ? info.catPath.filter((p) => typeof p === 'string') : [];
  return {
    item_id: info.itemId !== undefined && info.itemId !== null ? String(info.itemId) : fallbackItemId,
    shop_id: info.shopId !== undefined && info.shopId !== null ? String(info.shopId) : fallbackShopId,
    name: info.productName,
    category: path.length > 0 ? path.join(' > ') : (info.catName ?? null),
    price: typeof info.price === 'number' ? info.price : null,
    image_url: info.imageUrl ?? null,
    link: info.productLink ?? null,
    sales: typeof info.sales === 'number' ? info.sales : null,
    rating: info.rating === null || info.rating === undefined ? null : Number(info.rating),
    commission: typeof info.commission === 'number' ? info.commission : null,
    commission_rate: typeof info.totalRatePercent === 'number' ? info.totalRatePercent / 100 : null,
  };
}

/**
 * Product suggestions and lookup, from addlivetag's Shopee data. The key stays on this
 * server; the browser only ever sees the scored result.
 */
@Controller('api/products')
export class ProductsController {
  constructor(@Inject(ADDLIVETAG_CLIENT) private readonly addLiveTag: AddLiveTagClient) {}

  /** `market.php` sorted by 30-day sales, filtered and scored by `scoreSuggestions`. */
  @Get('suggestions')
  async suggestions(@Query(new ZodValidationPipe(suggestionsQuerySchema)) query: SuggestionsQuery) {
    try {
      const market = await this.addLiveTag.market({ q: query.q, sort: 'sold_30d', limit: MARKET_FETCH_LIMIT });
      return scoreSuggestions(market, {
        q: query.q,
        priceMin: query.price_min,
        priceMax: query.price_max,
        limit: query.limit,
      });
    } catch (err) {
      throw addLiveTagHttpError(err);
    }
  }

  /** One product by Shopee link (short links followed first) or item id. */
  @Post('lookup')
  @HttpCode(HttpStatus.OK)
  async lookup(@Body(new ZodValidationPipe(lookupBodySchema)) body: LookupBody) {
    let itemId: string;
    let shopId: string | null = null;
    if (body.item_id !== undefined) {
      itemId = body.item_id;
    } else {
      try {
        const item = await resolveShopeeLink(body.url as string);
        itemId = item.itemId;
        shopId = item.shopId;
      } catch (err) {
        if (err instanceof ShopeeLinkError) throw new BadRequestException([`url: ${err.message}`]);
        throw err;
      }
    }
    try {
      return productView(await this.addLiveTag.productData(itemId), itemId, shopId);
    } catch (err) {
      throw addLiveTagHttpError(err);
    }
  }
}
