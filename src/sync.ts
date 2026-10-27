import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { allCloseouts, allEvents, allExpenses, allMovements, allOrders, allProducts, saveCloseout, saveEvent, saveExpense, saveMovement, saveOrder, saveProduct } from './db'
import type { CurrencyCode, EventCloseout, EventExpense, EventRecord, Order, OrderStatus, Product, StockMovement, StockMovementReason } from './types'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined
export const supabase: SupabaseClient | null = url && key ? createClient(url, key) : null

const PHOTO_BUCKET = 'product-photos'

async function uploadProductPhoto(productId: string, dataUrl: string): Promise<string> {
  if (!supabase) throw new Error('尚未設定 Supabase')
  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/)
  if (!match) throw new Error('商品照片格式不支援，請重新選擇 JPEG、PNG 或 WebP 圖片。')
  const mimeType = match[1]
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/png' ? 'png' : 'webp'
  const binary = atob(match[2])
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  if (bytes.byteLength > 5 * 1024 * 1024) throw new Error('雲端商品照片上限為 5 MB，請縮小圖片後再同步。')
  const path = `${productId}/product-image.${extension}`
  const { error } = await supabase.storage.from(PHOTO_BUCKET).upload(path, new Blob([bytes], { type: mimeType }), {
    upsert: true, contentType: mimeType, cacheControl: '3600'
  })
  if (error) throw error
  return path
}

async function downloadProductPhoto(path: string): Promise<string | undefined> {
  if (!supabase) return undefined
  const { data, error } = await supabase.storage.from(PHOTO_BUCKET).download(path)
  if (error) {
    console.warn('商品照片下載失敗', path, error.message)
    return undefined
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('商品照片轉換失敗'))
    reader.readAsDataURL(data)
  })
}

async function ensureSession() {
  if (!supabase) throw new Error('尚未設定 Supabase')
  const { data, error: sessionError } = await supabase.auth.getSession()
  if (sessionError) throw sessionError
  if (!data.session?.user || data.session.user.is_anonymous) {
    throw new Error('請先使用已授權的 Email／密碼帳號登入，再進行雲端同步。')
  }
}

function mapCloudProduct(row: any, local?: Product): Product {
  const priceTwd = row.price_twd !== undefined ? row.price_twd : (row.price ?? null)
  const priceJpy = row.price_jpy ?? null
  return {
    id: row.id,
    name: row.name,
    variant: row.variant ?? '',
    category: row.category ?? '未分類',
    description: row.description ?? '',
    price: row.price ?? priceTwd ?? priceJpy ?? 0,
    priceTwd,
    priceJpy,
    stock: row.stock,
    lowStockThreshold: Number.isInteger(row.low_stock_threshold) ? row.low_stock_threshold : (local?.lowStockThreshold ?? 3),
    photo: local?.photo,
    isActive: row.is_active !== false,
    updatedAt: row.updated_at || new Date(0).toISOString()
  }
}

function mapCloudEvent(row: any, local?: EventRecord): EventRecord {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
    active: local?.active ?? false,
    eventDate: row.event_date || '',
    location: row.location || '',
    fee: row.fee === null || row.fee === undefined ? null : Number(row.fee),
    feeCurrency: row.fee_currency === 'JPY' ? 'JPY' : 'TWD',
    productIds: Array.isArray(row.product_ids) ? row.product_ids : []
  }
}

// 先下載雲端資料。雲端資料帶有多幣別價格與活動專屬商品清單；本機照片仍保留在原裝置。
export async function pullCloudData(options: { forceStockFromCloud?: boolean } = {}): Promise<{ error?: string }> {
  if (!supabase) return { error: '尚未設定 Supabase' }
  try {
    await ensureSession()
    const { data: isOwner, error: ownerError } = await supabase.rpc('is_sofubi_pos_owner')
    if (ownerError) {
      throw new Error(`尚未完成單一帳號的雲端權限設定。請在 Supabase SQL Editor 執行 secure_single_owner.sql。(${ownerError.message})`)
    }
    if (isOwner !== true) {
      throw new Error('目前登入帳號尚未獲得 SOFUBI POS 權限。請確認 secure_single_owner.sql 中的使用者 UUID 與登入帳號一致。')
    }
    const [cloudProducts, cloudEvents, cloudOrders, cloudMovements, cloudExpenses, cloudCloseouts] = await Promise.all([
      supabase.from('products').select('id,name,variant,category,description,price,price_twd,price_jpy,stock,low_stock_threshold,photo_url,is_active,updated_at'),
      supabase.from('events').select('id,name,created_at,updated_at,event_date,location,fee,fee_currency,product_ids'),
      supabase.from('orders').select('id,event_id,event_name,created_at,payment,total,items,currency,cash_received,change_due,status,reversed_at,reversal_note,updated_at'),
      supabase.from('stock_movements').select('id,product_id,order_id,event_id,quantity_delta,created_at,reason,note'),
      supabase.from('event_expenses').select('id,event_id,description,category,amount,currency,created_at,updated_at,is_active,paid_from_cash'),
      supabase.from('event_closeouts').select('event_id,event_name,event_date,location,opening_cash_twd,counted_cash_twd,cash_sales_twd,cash_refunds_twd,cash_expenses_twd,expected_cash_twd,variance_twd,opening_cash_jpy,counted_cash_jpy,cash_sales_jpy,cash_refunds_jpy,cash_expenses_jpy,expected_cash_jpy,variance_jpy,note,closed_at,updated_at')
    ])
    for (const result of [cloudProducts, cloudEvents, cloudOrders, cloudMovements, cloudExpenses, cloudCloseouts]) if (result.error) throw result.error

    const localProducts = await allProducts()
    const productMap = new Map<string, Product>(localProducts.map(p => [p.id, p] as const))
    for (const row of cloudProducts.data ?? []) {
      const local = productMap.get(row.id)
      const remoteUpdated = row.updated_at ?? ''
      const remoteMs = Date.parse(remoteUpdated)
      const localMs = local ? Date.parse(local.updatedAt) : Number.NEGATIVE_INFINITY
      if (!local || (Number.isFinite(remoteMs) && (!Number.isFinite(localMs) || remoteMs > localMs))) {
        const cloudPhoto = row.photo_url ? await downloadProductPhoto(row.photo_url) : undefined
        await saveProduct({ ...mapCloudProduct(row, local), photo: cloudPhoto ?? local?.photo })
      } else if (local) {
        // 本機缺少照片時，仍嘗試從私人 Storage 補回照片，不影響商品其他欄位的衝突判斷。
        if (!local.photo && row.photo_url) {
          const cloudPhoto = await downloadProductPhoto(row.photo_url)
          if (cloudPhoto) await saveProduct({ ...local, photo: cloudPhoto })
        }
        // 僅補上舊版本機資料尚未具有的新欄位；已明確輸入 null 的價格不會被舊雲端值覆蓋。
        let merged: Product = { ...local }
        if (local.priceTwd === undefined) merged.priceTwd = row.price_twd ?? row.price ?? null
        if (local.priceJpy === undefined) merged.priceJpy = row.price_jpy ?? null
        if (options.forceStockFromCloud && local.stock !== row.stock) merged.stock = row.stock
        if (merged.priceTwd !== local.priceTwd || merged.priceJpy !== local.priceJpy || merged.stock !== local.stock) {
          await saveProduct(merged)
        }
      }
    }

    const localEvents = await allEvents()
    const eventMap = new Map<string, EventRecord>(localEvents.map(e => [e.id, e] as const))
    for (const row of cloudEvents.data ?? []) {
      const local = eventMap.get(row.id)
      const remoteMs = Date.parse(row.updated_at || row.created_at)
      const localMs = Date.parse(local?.updatedAt || local?.createdAt || '')
      if (!local || (Number.isFinite(remoteMs) && (!Number.isFinite(localMs) || remoteMs > localMs))) {
        await saveEvent(mapCloudEvent(row, local))
      } else if (local && (local.productIds === undefined || local.feeCurrency === undefined)) {
        // Upgrade legacy local event metadata from cloud once, without changing local selection state.
        const mapped = mapCloudEvent(row, local)
        await saveEvent({ ...local, eventDate: mapped.eventDate, location: mapped.location, fee: mapped.fee, feeCurrency: mapped.feeCurrency, productIds: mapped.productIds, updatedAt: mapped.updatedAt })
      }
    }

    const localOrders = await allOrders()
    const orderMap = new Map<string, Order>(localOrders.map(o => [o.id, o] as const))
    for (const row of cloudOrders.data ?? []) {
      const existing = orderMap.get(row.id)
      // Supabase is authoritative for order state, cash count, and reversal/refund state.
      const mapped: Order = {
        id: row.id, eventId: row.event_id, eventName: row.event_name, createdAt: row.created_at,
        payment: row.payment, currency: (row.currency === 'JPY' ? 'JPY' : 'TWD') as CurrencyCode,
        items: row.items ?? [], total: row.total,
        cashReceived: row.cash_received === null || row.cash_received === undefined ? null : Number(row.cash_received),
        changeDue: row.change_due === null || row.change_due === undefined ? null : Number(row.change_due),
        status: (['completed', 'cancelled', 'refunded'].includes(row.status) ? row.status : 'completed') as OrderStatus,
        reversedAt: row.reversed_at || null,
        reversalNote: row.reversal_note || '',
        updatedAt: row.updated_at || row.created_at,
        synced: true
      }
      if (!existing || JSON.stringify({ ...existing, synced: true }) !== JSON.stringify(mapped)) {
        await saveOrder(mapped)
      }
    }

    const localMovements = await allMovements()
    const movementIds = new Set(localMovements.map(m => m.id))
    for (const row of cloudMovements.data ?? []) {
      if (!movementIds.has(row.id)) {
        const m: StockMovement = {
          id: row.id, productId: row.product_id, orderId: row.order_id || null,
          eventId: row.event_id, quantityDelta: row.quantity_delta,
          reason: row.reason || (row.quantity_delta > 0 ? 'adjustment' : 'sale') as StockMovementReason,
          note: row.note || '', createdAt: row.created_at
        }
        await saveMovement(m)
      }
    }

    const localExpenses = await allExpenses()
    const expenseMap = new Map<string, EventExpense>(localExpenses.map(expense => [expense.id, expense] as const))
    for (const row of cloudExpenses.data ?? []) {
      const local = expenseMap.get(row.id)
      const remoteMs = Date.parse(row.updated_at || row.created_at)
      const localMs = Date.parse(local?.updatedAt || local?.createdAt || '')
      if (!local || (Number.isFinite(remoteMs) && (!Number.isFinite(localMs) || remoteMs > localMs))) {
        const expense: EventExpense = {
          id: row.id, eventId: row.event_id, description: row.description,
          category: row.category || '其他', amount: Number(row.amount),
          currency: row.currency === 'JPY' ? 'JPY' : 'TWD',
          createdAt: row.created_at, updatedAt: row.updated_at || row.created_at,
          isActive: row.is_active !== false, paidFromCash: row.paid_from_cash === true, synced: true
        }
        await saveExpense(expense)
      }
    }

    const localCloseouts = await allCloseouts()
    const closeoutMap = new Map<string, EventCloseout>(localCloseouts.map(c => [c.eventId, c] as const))
    for (const row of cloudCloseouts.data ?? []) {
      const local = closeoutMap.get(row.event_id)
      const remoteMs = Date.parse(row.updated_at || row.closed_at || '')
      const localMs = Date.parse(local?.updatedAt || local?.closedAt || '')
      if (!local || (Number.isFinite(remoteMs) && (!Number.isFinite(localMs) || remoteMs > localMs))) {
        const closeout: EventCloseout = {
          eventId: row.event_id, eventName: row.event_name || '', eventDate: row.event_date || '', location: row.location || '',
          openingCashTwd: Number(row.opening_cash_twd || 0), countedCashTwd: Number(row.counted_cash_twd || 0),
          cashSalesTwd: Number(row.cash_sales_twd || 0), cashRefundsTwd: Number(row.cash_refunds_twd || 0),
          cashExpensesTwd: Number(row.cash_expenses_twd || 0), expectedCashTwd: Number(row.expected_cash_twd || 0), varianceTwd: Number(row.variance_twd || 0),
          openingCashJpy: Number(row.opening_cash_jpy || 0), countedCashJpy: Number(row.counted_cash_jpy || 0),
          cashSalesJpy: Number(row.cash_sales_jpy || 0), cashRefundsJpy: Number(row.cash_refunds_jpy || 0),
          cashExpensesJpy: Number(row.cash_expenses_jpy || 0), expectedCashJpy: Number(row.expected_cash_jpy || 0), varianceJpy: Number(row.variance_jpy || 0),
          note: row.note || '', closedAt: row.closed_at || row.updated_at || new Date(0).toISOString(), updatedAt: row.updated_at || row.closed_at || new Date(0).toISOString(), synced: true
        }
        await saveCloseout(closeout)
      }
    }
    return {}
  } catch (err) {
    return { error: err instanceof Error ? err.message : '未知下載同步錯誤' }
  }
}

// 下載雲端資料後同步較新的主檔；訂單只允許由原子結帳 RPC 建立。
export async function syncPendingOrders(): Promise<{ synced: number; error?: string }> {
  if (!supabase) return { synced: 0, error: '尚未設定 Supabase' }
  try {
    await ensureSession()
    const legacyPending = (await allOrders()).filter(order => !order.synced)
    if (legacyPending.length > 0) {
      throw new Error(`發現 ${legacyPending.length} 筆本機待同步訂單。為避免訂單上傳但雲端庫存未扣，已暫停自動上傳；請先核對這些舊訂單，再繼續同步。`)
    }

    const pulled = await pullCloudData()
    if (pulled.error) throw new Error(pulled.error)

    const products = await allProducts()
    const allProductIds = products.filter(p => p.isActive !== false).map(p => p.id)
    const events = await allEvents()
    for (const e of events) {
      const { data: remote, error: readError } = await supabase.from('events').select('id,created_at,updated_at').eq('id', e.id).maybeSingle()
      if (readError) throw readError
      const localUpdated = e.updatedAt || e.createdAt
      if (!remote || Date.parse(localUpdated) > Date.parse(remote.updated_at || remote.created_at)) {
        const { error } = await supabase.from('events').upsert({
          id: e.id,
          name: e.name,
          created_at: e.createdAt,
          updated_at: localUpdated,
          event_date: e.eventDate || null,
          location: e.location || '',
          fee: e.fee ?? null,
          fee_currency: e.feeCurrency || 'TWD',
          product_ids: e.productIds === undefined ? allProductIds : e.productIds
        }, { onConflict: 'id' })
        if (error) throw error
      }
    }

    for (const p of products) {
      const { data: remote, error: readError } = await supabase.from('products').select('id,updated_at,stock,photo_url').eq('id', p.id).maybeSingle()
      if (readError) throw readError
      if (!remote || Date.parse(p.updatedAt) > Date.parse(remote.updated_at) || (Boolean(p.photo?.startsWith('data:image/')) && !remote.photo_url)) {
        const twd = p.priceTwd === undefined ? p.price : p.priceTwd
        const jpy = p.priceJpy ?? null
        const legacyPrice = twd ?? jpy ?? p.price ?? 0
        let photoUrl: string | null = remote?.photo_url ?? null
        if (p.photo?.startsWith('data:image/')) photoUrl = await uploadProductPhoto(p.id, p.photo)
        const { error } = await supabase.from('products').upsert({
          id: p.id, name: p.name, variant: p.variant, category: p.category ?? '未分類',
          description: p.description ?? '', price: legacyPrice,
          price_twd: twd ?? null, price_jpy: jpy,
          // Existing stock is server-owned; product metadata edits must never overwrite concurrent sales.
          stock: remote ? remote.stock : p.stock, low_stock_threshold: p.lowStockThreshold ?? 3, photo_url: photoUrl,
          is_active: p.isActive !== false, updated_at: p.updatedAt
        }, { onConflict: 'id' })
        if (error) throw error
      }
    }

    const movements = await allMovements()
    for (const m of movements) {
      const { error } = await supabase.from('stock_movements').upsert({
        id: m.id, product_id: m.productId, order_id: m.orderId,
        event_id: m.eventId, quantity_delta: m.quantityDelta,
        reason: m.reason || (m.quantityDelta > 0 ? 'adjustment' : 'sale'), note: m.note || '', created_at: m.createdAt
      }, { onConflict: 'id' })
      if (error) throw error
    }

    const expenses = await allExpenses()
    for (const expense of expenses) {
      const { data: remote, error: readError } = await supabase.from('event_expenses').select('id,updated_at').eq('id', expense.id).maybeSingle()
      if (readError) throw readError
      if (!remote || Date.parse(expense.updatedAt) > Date.parse(remote.updated_at)) {
        const { error } = await supabase.from('event_expenses').upsert({
          id: expense.id, event_id: expense.eventId, description: expense.description,
          category: expense.category, amount: expense.amount, currency: expense.currency,
          created_at: expense.createdAt, updated_at: expense.updatedAt, is_active: expense.isActive !== false, paid_from_cash: expense.paidFromCash === true
        }, { onConflict: 'id' })
        if (error) throw error
      }
      await saveExpense({ ...expense, synced: true })
    }

    const closeouts = await allCloseouts()
    for (const closeout of closeouts) {
      const { data: remote, error: readError } = await supabase.from('event_closeouts').select('event_id,updated_at').eq('event_id', closeout.eventId).maybeSingle()
      if (readError) throw readError
      if (!remote || Date.parse(closeout.updatedAt) > Date.parse(remote.updated_at || '')) {
        const { error } = await supabase.from('event_closeouts').upsert({
          event_id: closeout.eventId, event_name: closeout.eventName, event_date: closeout.eventDate || null,
          location: closeout.location || '', opening_cash_twd: closeout.openingCashTwd, counted_cash_twd: closeout.countedCashTwd,
          cash_sales_twd: closeout.cashSalesTwd, cash_refunds_twd: closeout.cashRefundsTwd, cash_expenses_twd: closeout.cashExpensesTwd,
          expected_cash_twd: closeout.expectedCashTwd, variance_twd: closeout.varianceTwd,
          opening_cash_jpy: closeout.openingCashJpy, counted_cash_jpy: closeout.countedCashJpy,
          cash_sales_jpy: closeout.cashSalesJpy, cash_refunds_jpy: closeout.cashRefundsJpy, cash_expenses_jpy: closeout.cashExpensesJpy,
          expected_cash_jpy: closeout.expectedCashJpy, variance_jpy: closeout.varianceJpy,
          note: closeout.note, closed_at: closeout.closedAt, updated_at: closeout.updatedAt
        }, { onConflict: 'event_id' })
        if (error) throw error
      }
      await saveCloseout({ ...closeout, synced: true })
    }
    return { synced: 0 }
  } catch (err) {
    return { synced: 0, error: err instanceof Error ? err.message : '未知同步錯誤' }
  }
}
