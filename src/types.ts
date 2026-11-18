// 所有資料型別集中管理。
export type PaymentMethod = '現金' | '信用卡' | '電子支付'
export type CurrencyCode = 'TWD' | 'JPY'
export type UiLanguage = 'zh-TW' | 'ja-JP'
export type OrderStatus = 'completed' | 'cancelled' | 'refunded'
export type StockMovementReason = 'sale' | 'adjustment' | 'refund' | 'cancellation'

export interface Product {
  id: string
  name: string
  variant: string
  category?: string
  description?: string
  /** Legacy field kept for compatibility; new UI uses priceTwd / priceJpy. */
  price: number
  priceTwd?: number | null
  priceJpy?: number | null
  stock: number
  lowStockThreshold?: number
  photo?: string
  /** false means soft-deleted/archived; retained to protect order and stock history. */
  isActive?: boolean
  updatedAt: string
}

export interface EventRecord {
  id: string
  name: string
  createdAt: string
  updatedAt?: string
  active: boolean
  eventDate?: string
  location?: string
  fee?: number | null
  feeCurrency?: CurrencyCode
  /** undefined is a legacy activity; [] is an intentionally empty product selection. */
  productIds?: string[]
}

export interface OrderItem {
  productId: string
  name: string
  variant: string
  unitPrice: number
  /** Total quantity removed from stock (paidQuantity + prQuantity). */
  quantity: number
  /** Paid units; absent on legacy orders means quantity. */
  paidQuantity?: number
  /** Promotional / PR units; absent on legacy orders means zero. */
  prQuantity?: number
  lineTotal: number
}

export interface Order {
  id: string
  eventId: string
  eventName: string
  createdAt: string
  payment: PaymentMethod
  currency?: CurrencyCode
  items: OrderItem[]
  total: number
  cashReceived?: number | null
  changeDue?: number | null
  status?: OrderStatus
  reversedAt?: string | null
  reversalNote?: string
  updatedAt?: string
  synced: boolean
}

export interface StockMovement {
  id: string
  productId: string
  orderId: string | null
  eventId: string
  quantityDelta: number
  reason?: StockMovementReason
  note?: string
  createdAt: string
}

export interface EventExpense {
  id: string
  eventId: string
  description: string
  category: string
  amount: number
  currency: CurrencyCode
  createdAt: string
  updatedAt: string
  isActive?: boolean
  synced?: boolean
  /** true when paid directly from the event cash drawer; used for cash reconciliation. */
  paidFromCash?: boolean
}


/** One closeout record per event/session (not per calendar day). Values are immutable snapshots until updated by the user. */
export interface EventCloseout {
  eventId: string
  eventName: string
  eventDate?: string
  location?: string
  openingCashTwd: number
  countedCashTwd: number
  cashSalesTwd: number
  cashRefundsTwd: number
  cashExpensesTwd: number
  expectedCashTwd: number
  varianceTwd: number
  openingCashJpy: number
  countedCashJpy: number
  cashSalesJpy: number
  cashRefundsJpy: number
  cashExpensesJpy: number
  expectedCashJpy: number
  varianceJpy: number
  note: string
  closedAt: string
  updatedAt: string
  synced?: boolean
}
