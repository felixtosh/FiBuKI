import type { TradeType, AssetType } from "@/functions/src/types/investment-trade";

/** The investment trade types: one copy, in the backend module (#690). */
export type {
  TradeType,
  AssetType,
  FifoLotAssignment,
  InvestmentTrade,
} from "@/functions/src/types/investment-trade";

/**
 * Filters for querying investment trades
 */
export interface InvestmentTradeFilters {
  sourceId?: string;
  tradeType?: TradeType;
  assetType?: AssetType;
  ticker?: string;
  dateFrom?: Date;
  dateTo?: Date;
}
