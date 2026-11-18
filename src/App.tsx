import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { allCloseouts, allEvents, allExpenses, allMovements, allOrders, allProducts, commitInventoryAdjustment, commitOrderReversal, commitSale, mergeBackupRecords, saveCloseout, saveEvent, saveExpense, saveProduct, type PosBackupBundle } from './db'
import { pullCloudData, syncPendingOrders, supabase } from './sync'
import type { CurrencyCode, EventCloseout, EventExpense, EventRecord, Order, OrderItem, OrderStatus, PaymentMethod, Product, StockMovement, StockMovementReason, UiLanguage } from './types'

const money = (n: number, currency: CurrencyCode = 'TWD', language: UiLanguage = 'zh-TW') => new Intl.NumberFormat(language === 'ja-JP' ? 'ja-JP' : 'zh-TW', { style: 'currency', currency, maximumFractionDigits: 0 }).format(n)
const translate = (language: UiLanguage, zh: string, ja: string) => language === 'ja-JP' ? ja : zh

const orderStatusLabel = (status: OrderStatus, language: UiLanguage) => {
  const labels: Record<OrderStatus, [string, string]> = {
    completed: ['已完成', '完了'],
    cancelled: ['已取消', '取消済み'],
    refunded: ['已退款', '返金済み']
  }
  return labels[status][language === 'ja-JP' ? 1 : 0]
}

const movementReasonLabel = (reason: StockMovementReason, language: UiLanguage) => {
  const labels: Record<StockMovementReason, [string, string]> = {
    sale: ['銷售扣庫存', '販売による在庫減'],
    adjustment: ['人工庫存調整', '手動在庫調整'],
    refund: ['退款退貨入庫', '返金・返品による入庫'],
    cancellation: ['取消訂單回庫', '注文取消による在庫戻し']
  }
  return labels[reason][language === 'ja-JP' ? 1 : 0]
}

// Safari／以區域網路 HTTP 開啟的環境可能沒有 crypto.randomUUID()。
// 使用 getRandomValues 產生 UUID v4；僅在極舊環境才退回 Math.random。
const uid = () => {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID()

  const bytes = new Uint8Array(16)
  if (typeof cryptoApi?.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40 // UUID version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // RFC 4122 variant
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0'))
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`
}

export default function App() {
  const [language, setLanguage] = useState<UiLanguage>(() => {
    try { return localStorage.getItem('sofubi-pos-language') === 'ja-JP' ? 'ja-JP' : 'zh-TW' } catch { return 'zh-TW' }
  })
  const currentCurrency: CurrencyCode = language === 'ja-JP' ? 'JPY' : 'TWD'
  const t = (zh: string, ja: string) => translate(language, zh, ja)
  const getCurrentPrice = (product: Product): number | null => language === 'ja-JP'
    ? (product.priceJpy ?? null)
    : (product.priceTwd !== undefined ? product.priceTwd : product.price)
  const missingPriceLabel = currentCurrency === 'JPY' ? t('未設定日幣價格', '日本円価格未設定') : t('未設定台幣價格', '台湾ドル価格未設定')
  const [products, setProducts] = useState<Product[]>([])
  const [events, setEvents] = useState<EventRecord[]>([])
  const [orders, setOrders] = useState<Order[]>([])
  const [movements, setMovements] = useState<StockMovement[]>([])
  const [expenses, setExpenses] = useState<EventExpense[]>([])
  const [closeouts, setCloseouts] = useState<EventCloseout[]>([])
  const [eventId, setEventId] = useState('')
  // 活動報表使用獨立篩選器；空字串代表全部活動，不影響目前結帳活動。
  const [reportEventId, setReportEventId] = useState('')
  const [reportCategory, setReportCategory] = useState('')
  const [tab, setTab] = useState<'sale'|'orders'|'products'|'events'|'report'|'closeout'|'backup'>('sale')
  const [cart, setCart] = useState<Record<string, number>>({})
  // cart stores total stock quantity; PR quantities are tracked separately.
  const [cartPr, setCartPr] = useState<Record<string, number>>({})
  const checkoutLock = useRef(false)
  // 同一裝置若遇到網路逾時，重試時重用相同 order ID，讓資料庫 RPC 可冪等判斷。
  const pendingCheckoutRef = useRef<{ signature: string; orderId: string; createdAt: string } | null>(null)
  const [checkoutBusy, setCheckoutBusy] = useState(false)
  const [payment, setPayment] = useState<PaymentMethod>('現金')
  // 現金收款輸入只用於本次結帳畫面的找零計算，不改變訂單金額。
  const [cashReceived, setCashReceived] = useState('')
  const [notice, setNotice] = useState('')
  const [online, setOnline] = useState(navigator.onLine)
  const [busy, setBusy] = useState(false)
  const [detail, setDetail] = useState<Order | null>(null)
  const [authLoading, setAuthLoading] = useState(Boolean(supabase))
  const [sessionUser, setSessionUser] = useState<{ id: string; email?: string } | null>(null)
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState('')
  const [cloudReady, setCloudReady] = useState(!supabase)
  const [cloudError, setCloudError] = useState('')

  // 商品新增／編輯表單：頁面內側欄，不再使用連續 prompt 彈跳視窗。
  const [productFormOpen, setProductFormOpen] = useState(false)
  const [editingProductId, setEditingProductId] = useState<string | null>(null)
  const [productForm, setProductForm] = useState({
    name: '', variant: '', category: '軟膠', priceTwd: '', priceJpy: '', stock: '0', lowStockThreshold: '3', description: ''
  })
  const [productPhoto, setProductPhoto] = useState('')
  const [productPhotoName, setProductPhotoName] = useState('')
  const [removeProductPhoto, setRemoveProductPhoto] = useState(false)
  const [productFormError, setProductFormError] = useState('')
  const [categoryInputOpen, setCategoryInputOpen] = useState(false)
  const [newCategoryName, setNewCategoryName] = useState('')
  const [showArchivedProducts, setShowArchivedProducts] = useState(false)
  const [inventoryCategory, setInventoryCategory] = useState('全部')
  const [inventorySort, setInventorySort] = useState('time-newest')
  const [saleCategory, setSaleCategory] = useState('全部')
  const [saleSort, setSaleSort] = useState('time-newest')
  const [productActionId, setProductActionId] = useState<string | null>(null)
  const [savingProduct, setSavingProduct] = useState(false)
  const productPhotoInputRef = useRef<HTMLInputElement>(null)
  const [stockAdjustmentForm, setStockAdjustmentForm] = useState<{ productId: string; newStock: string; note: string } | null>(null)
  const [stockAdjustmentBusy, setStockAdjustmentBusy] = useState(false)

  const [expenseFormOpen, setExpenseFormOpen] = useState(false)
  const [editingExpenseId, setEditingExpenseId] = useState<string | null>(null)
  const [expenseForm, setExpenseForm] = useState({ eventId: '', description: '', category: '其他', amount: '', currency: 'TWD' as CurrencyCode, paidFromCash: false })
  const [expenseFormError, setExpenseFormError] = useState('')
  const [savingExpense, setSavingExpense] = useState(false)
  const [reversalBusy, setReversalBusy] = useState(false)
  const [reversalNote, setReversalNote] = useState('')

  const [eventFormOpen, setEventFormOpen] = useState(false)
  const [editingEventId, setEditingEventId] = useState<string | null>(null)
  const [eventForm, setEventForm] = useState({ name: '', eventDate: '', location: '', fee: '', feeCurrency: 'TWD' as CurrencyCode, productIds: [] as string[] })
  const [eventFormError, setEventFormError] = useState('')
  const [savingEvent, setSavingEvent] = useState(false)

  // 活動場次收攤：一場活動一份對帳，不按日曆日切分。
  const [closeoutEventId, setCloseoutEventId] = useState('')
  const [closeoutForm, setCloseoutForm] = useState({ openingCashTwd: '0', countedCashTwd: '', openingCashJpy: '0', countedCashJpy: '', note: '' })
  const [closeoutBusy, setCloseoutBusy] = useState(false)
  const [backupBusy, setBackupBusy] = useState(false)
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [backupStatus, setBackupStatus] = useState('')
  const backupFileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => { try { localStorage.setItem('sofubi-pos-language', language) } catch { /* localStorage may be unavailable */ } }, [language])

  const activeEvent = events.find(e => e.id === eventId)
  useEffect(() => {
    if (!closeoutEventId && (eventId || events[0]?.id)) setCloseoutEventId(eventId || events[0]?.id || '')
  }, [closeoutEventId, eventId, events])
  useEffect(() => {
    if (!closeoutEventId) return
    const saved = closeouts.find(item => item.eventId === closeoutEventId)
    setCloseoutForm(saved ? {
      openingCashTwd: String(saved.openingCashTwd), countedCashTwd: String(saved.countedCashTwd),
      openingCashJpy: String(saved.openingCashJpy), countedCashJpy: String(saved.countedCashJpy), note: saved.note || ''
    } : { openingCashTwd: '0', countedCashTwd: '', openingCashJpy: '0', countedCashJpy: '', note: '' })
  }, [closeoutEventId, closeouts])

  const refresh = useCallback(async () => {
    const [p, e, o, m, ex, co] = await Promise.all([allProducts(), allEvents(), allOrders(), allMovements(), allExpenses(), allCloseouts()])
    setProducts(p); setEvents(e); setOrders(o); setMovements(m); setExpenses(ex); setCloseouts(co)
    setEventId(current => current || e.find(x => x.active)?.id || e[0]?.id || '')
  }, [])

  useEffect(() => {
    if (!supabase) {
      setAuthLoading(false)
      setCloudReady(true)
      void refresh()
      return
    }

    let alive = true
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      // 不接受舊版本留下的匿名工作階段；新版本必須使用密碼帳號登入。
      if (session?.user?.is_anonymous) {
        setSessionUser(null)
        setAuthLoading(false)
        return
      }
      setSessionUser(session?.user ? { id: session.user.id, email: session.user.email } : null)
      setAuthLoading(false)
    })

    void supabase.auth.getSession().then(async ({ data, error }) => {
      if (!alive) return
      if (error) setAuthError(error.message)
      const session = data.session
      if (session?.user?.is_anonymous) {
        await supabase?.auth.signOut()
        if (!alive) return
        setSessionUser(null)
      } else {
        setSessionUser(session?.user ? { id: session.user.id, email: session.user.email } : null)
      }
      setAuthLoading(false)
    }).catch((error: unknown) => {
      if (!alive) return
      setAuthError(error instanceof Error ? error.message : '無法讀取登入狀態')
      setAuthLoading(false)
    })

    return () => { alive = false; subscription.unsubscribe() }
  }, [refresh])

  useEffect(() => {
    if (!supabase || authLoading || !sessionUser) return
    let cancelled = false
    setCloudReady(false)
    setCloudError('')
    void (async () => {
      const result = await pullCloudData()
      if (cancelled) return
      if (result.error) {
        setCloudError(result.error)
        setCloudReady(false)
        return
      }
      await refresh()
      if (cancelled) return
      setCloudReady(true)
      setNotice('已登入並下載雲端資料')
    })().catch((error: unknown) => {
      if (cancelled) return
      setCloudError(error instanceof Error ? error.message : '讀取雲端資料失敗')
      setCloudReady(false)
    })
    return () => { cancelled = true }
  }, [authLoading, sessionUser?.id, refresh])

  useEffect(() => {
    const onOn = () => {
      setOnline(true)
      if (!supabase || (sessionUser && cloudReady)) void runSync()
    }
    const onOff = () => setOnline(false)
    window.addEventListener('online', onOn); window.addEventListener('offline', onOff)
    return () => { window.removeEventListener('online', onOn); window.removeEventListener('offline', onOff) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionUser?.id, cloudReady])

  async function handleSignIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!supabase) return
    setAuthBusy(true)
    setAuthError('')
    const { error } = await supabase.auth.signInWithPassword({ email: authEmail.trim(), password: authPassword })
    setAuthBusy(false)
    if (error) setAuthError(error.message)
  }

  async function handleSignOut() {
    if (!supabase) return
    const { error } = await supabase.auth.signOut()
    if (error) setAuthError(error.message)
    setSessionUser(null)
    setCloudReady(false)
    setCloudError('')
  }

  async function retryCloudLoad() {
    if (!supabase || !sessionUser) return
    setCloudError('')
    setAuthBusy(true)
    const result = await pullCloudData()
    setAuthBusy(false)
    if (result.error) { setCloudError(result.error); return }
    await refresh()
    setCloudReady(true)
    setNotice(t('已成功下載雲端資料', 'クラウドデータを取得しました'))
  }

  async function runSync() {
    if (!navigator.onLine || (supabase && (!sessionUser || !cloudReady))) return
    setBusy(true)
    const result = await syncPendingOrders()
    setBusy(false)
    if (result.error) {
      setNotice(t(`同步尚未完成：${result.error}`, `同期できませんでした：${result.error}`))
      return
    }
    await refresh()
    setNotice(t(`同步完成：${result.synced} 筆訂單`, `同期完了：注文 ${result.synced} 件`))
  }

  const activeProducts = products.filter(p => p.isActive !== false)
  const archivedProducts = products.filter(p => p.isActive === false)
  const lowStockProducts = activeProducts.filter(p => p.stock <= (p.lowStockThreshold ?? 3))
  const visibleInventoryProducts = showArchivedProducts ? archivedProducts : activeProducts
  const categoryOptions = Array.from(new Set([
    '未分類', '軟膠', '3D列印轉蛋', '吊飾／貼紙', '合作塗裝', '其他',
    ...products.map(p => (p.category || '').trim()), productForm.category.trim()
  ].filter(Boolean)))
  const sortProducts = (items: Product[], sort: string) => [...items].sort((a, b) => {
    if (sort === 'time-newest' || sort === 'time-oldest') {
      // 目前 Product 型別沒有 createdAt；以既有 updatedAt 作為時間排序依據，不新增資料欄位。
      const difference = Date.parse(a.updatedAt || '') - Date.parse(b.updatedAt || '')
      return sort === 'time-newest' ? -difference : difference
    }
    if (sort === 'name-asc' || sort === 'name-desc') {
      const difference = a.name.localeCompare(b.name, language, { numeric: true, sensitivity: 'base' })
      return sort === 'name-asc' ? difference : -difference
    }
    const aPrice = getCurrentPrice(a)
    const bPrice = getCurrentPrice(b)
    if (aPrice === null && bPrice === null) return a.name.localeCompare(b.name, language)
    if (aPrice === null) return 1
    if (bPrice === null) return -1
    return sort === 'price-high' ? bPrice - aPrice : aPrice - bPrice
  })
  const filterByCategory = (items: Product[], category: string) => category === '全部'
    ? items
    : items.filter(p => category === '未分類' ? !p.category?.trim() : p.category?.trim() === category)
  const inventoryProductsToShow = sortProducts(filterByCategory(visibleInventoryProducts, inventoryCategory), inventorySort)
  const saleProducts = activeEvent?.productIds === undefined
    ? activeProducts
    : activeProducts.filter(p => activeEvent.productIds?.includes(p.id))
  const saleProductsToShow = sortProducts(filterByCategory(saleProducts, saleCategory), saleSort)
  const cartItems = useMemo(() => products.filter(p => p.isActive !== false && (!activeEvent || activeEvent.productIds === undefined || activeEvent.productIds.includes(p.id)) && getCurrentPrice(p) !== null && (cart[p.id] || 0) > 0), [products, cart, activeEvent, language])
  const paidQuantityFor = (productId: string) => Math.max(0, (cart[productId] || 0) - (cartPr[productId] || 0))
  // PR quantity is excluded from the amount due.
  const total = cartItems.reduce((sum, p) => sum + (getCurrentPrice(p) ?? 0) * paidQuantityFor(p.id), 0)
  const cashReceivedNumber = cashReceived.trim() === '' ? null : Number(cashReceived)
  const cashReceivedIsValid = total === 0
    ? cashReceived.trim() === '' || (cashReceivedNumber !== null && Number.isSafeInteger(cashReceivedNumber) && cashReceivedNumber === 0)
    : cashReceivedNumber !== null && Number.isSafeInteger(cashReceivedNumber) && cashReceivedNumber >= total

  if (supabase && authLoading) {
    return <main className="auth-shell"><section className="auth-card"><div className="auth-language language-switch"><button className={language === 'zh-TW' ? 'selected' : ''} onClick={() => setLanguage('zh-TW')}>繁中</button><button className={language === 'ja-JP' ? 'selected' : ''} onClick={() => setLanguage('ja-JP')}>日本語</button></div><div className="eyebrow">{t('展場銷售管理','イベント販売管理')}</div><h1>SOFUBI POS</h1><p className="muted">{t('正在確認登入狀態…','ログイン状態を確認しています…')}</p></section></main>
  }

  if (supabase && !sessionUser) {
    return <main className="auth-shell"><section className="auth-card">
      <div className="auth-language language-switch"><button className={language === 'zh-TW' ? 'selected' : ''} onClick={() => setLanguage('zh-TW')}>繁中</button><button className={language === 'ja-JP' ? 'selected' : ''} onClick={() => setLanguage('ja-JP')}>日本語</button></div><div className="eyebrow">{t('展場銷售管理','イベント販売管理')}</div><h1>SOFUBI POS</h1>
      <form className="auth-form" onSubmit={handleSignIn}>
        <label htmlFor="auth-email">Email</label>
        <input id="auth-email" type="email" autoComplete="username" required value={authEmail} onChange={e => setAuthEmail(e.target.value)} />
        <label htmlFor="auth-password">{t('密碼', 'パスワード')}</label>
        <input id="auth-password" type="password" autoComplete="current-password" required value={authPassword} onChange={e => setAuthPassword(e.target.value)} />
        {authError && <p className="auth-error">{authError}</p>}
        <button className="primary auth-submit" type="submit" disabled={authBusy}>{authBusy ? t('登入中…','ログイン中…') : t('登入雲端 POS','クラウドPOSにログイン')}</button>
      </form>
      {!navigator.onLine && <p className="auth-error">{t('目前離線，需連線才能登入。', 'オフラインです。ログインにはネット接続が必要です。')}</p>}
    </section></main>
  }

  if (supabase && sessionUser && !cloudReady) {
    return <main className="auth-shell"><section className="auth-card">
      <div className="auth-language language-switch"><button className={language === 'zh-TW' ? 'selected' : ''} onClick={() => setLanguage('zh-TW')}>繁中</button><button className={language === 'ja-JP' ? 'selected' : ''} onClick={() => setLanguage('ja-JP')}>日本語</button></div><div className="eyebrow">{t('已登入：','ログイン中：')}{sessionUser.email || sessionUser.id}</div><h1>{t('雲端權限尚未完成','クラウド権限が未設定です')}</h1>
      <p className="auth-intro">{t('登入已成功，但 POS 無法讀取雲端資料。請確認已在 Supabase SQL Editor 執行 secure_single_owner.sql，且其中的帳號 UUID 是這個使用者的 UUID。','ログインは成功しましたが、POSがクラウドデータを読み込めません。Supabase SQL Editorで secure_single_owner.sql を実行し、対象ユーザーのUUIDを設定したか確認してください。')}</p>
      {cloudError && <pre className="auth-error auth-error-detail">{cloudError}</pre>}
      {authError && <pre className="auth-error auth-error-detail">{authError}</pre>}
      <div className="auth-actions"><button className="primary" onClick={() => void retryCloudLoad()} disabled={authBusy}>{authBusy ? t('檢查中…','確認中…') : t('重新檢查雲端','クラウドを再確認')}</button><button className="secondary" onClick={() => void handleSignOut()}>{t('登出','ログアウト')}</button></div>
      <p className="auth-footnote">{t('本機資料沒有被清除。完成權限設定前，POS 操作頁會保持鎖定，避免未授權資料寫入雲端。','端末のローカルデータは削除されていません。権限設定が完了するまで、未承認のデータがクラウドに書き込まれないようPOS操作をロックします。')}</p>
    </section></main>
  }

  function addToCart(p: Product) {
    if (getCurrentPrice(p) === null) { setNotice(t('此商品尚未設定台幣價格，請先到商品庫存補上台幣價格。', 'この商品には日本円価格が未設定です。商品管理で円価格を設定してください。')); return }
    if (p.isActive === false) { setNotice('這項商品已下架，不能加入訂單'); return }
    if ((cart[p.id] || 0) >= p.stock) { setNotice('數量已達本機可用庫存'); return }
    setCart(c => ({ ...c, [p.id]: (c[p.id] || 0) + 1 }))
    setCashReceived('')
  }
  function changeQty(id: string, delta: number) {
    const product = products.find(p => p.id === id)
    const next = Math.max(0, Math.min(product?.stock ?? 0, (cart[id] || 0) + delta))
    setCart(c => ({ ...c, [id]: next }))
    if ((cartPr[id] || 0) > next) setCartPr(pr => ({ ...pr, [id]: next }))
    setCashReceived('')
  }
  function changePrQty(id: string, value: number) {
    const next = Math.max(0, Math.min(cart[id] || 0, Math.floor(Number.isFinite(value) ? value : 0)))
    setCartPr(pr => ({ ...pr, [id]: next }))
    setCashReceived('')
  }

  async function checkout() {
    // 這個 lock 只能防止同一個裝置連點；跨裝置庫存競爭由 Supabase RPC 原子處理。
    if (checkoutLock.current) {
      setNotice('結帳正在處理，請勿重複按；請先查看訂單紀錄。')
      return
    }
    checkoutLock.current = true
    setCheckoutBusy(true)

    try {
      if (!activeEvent) { setNotice(t('請先建立或選擇活動','先にイベントを作成または選択してください')); return }
      if (!cartItems.length) { setNotice(t('請先選擇商品','先に商品を選択してください')); return }
      const actualCashReceived = total === 0 && cashReceivedNumber === null ? 0 : cashReceivedNumber
      if (payment === '現金') {
        if (actualCashReceived === null || (cashReceived.trim() === '' && total > 0)) {
          setNotice(t('請先輸入收款金額，再確認找零。', 'お預かり金額を入力して、お釣りを確認してください。'))
          return
        }
        if (!Number.isSafeInteger(actualCashReceived)) {
          setNotice(t('收款金額請輸入整數。', 'お預かり金額は整数で入力してください。'))
          return
        }
        if (actualCashReceived < total) {
          setNotice(t(`收款不足，還差 ${money(total - actualCashReceived, currentCurrency, language)}。`, `お預かり金額が不足しています。不足額：${money(total - actualCashReceived, currentCurrency, language)}。`))
          return
        }
      }

      // 已設定雲端的多裝置 POS 必須在線結帳，否則無法安全鎖定共用庫存。
      if (supabase && (!navigator.onLine || !sessionUser || !cloudReady)) {
        setNotice(t('雲端目前未連線或尚未就緒。為避免 Mac 與手機超賣，請恢復網路並同步後再結帳。','クラウドがオフライン、または準備できていません。Macとスマートフォンでの過剰販売を防ぐため、接続と同期を確認してから会計してください。'))
        return
      }

      const cartSnapshot = { ...cart }
      const cartPrSnapshot = { ...cartPr }
      const itemsToSell = cartItems
        .map(p => ({
          ...p,
          quantity: cartSnapshot[p.id] || 0,
          paidQuantity: Math.max(0, (cartSnapshot[p.id] || 0) - (cartPrSnapshot[p.id] || 0)),
          prQuantity: Math.max(0, Math.min(cartSnapshot[p.id] || 0, cartPrSnapshot[p.id] || 0))
        }))
        .filter(p => p.quantity > 0)
      if (!itemsToSell.length) { setNotice(t('請先選擇商品','先に商品を選択してください')); return }

      // 價格與數量包含在簽章內；相同購物車遇到網路結果不明時會重用 order ID。
      const currency = currentCurrency
      const signature = JSON.stringify({
        eventId: activeEvent.id,
        payment, currency,
        items: itemsToSell
          .map(p => ({ productId: p.id, quantity: p.quantity, paidQuantity: p.paidQuantity, prQuantity: p.prQuantity, unitPrice: getCurrentPrice(p) }))
          .sort((a, b) => a.productId.localeCompare(b.productId))
      })
      const existingAttempt = pendingCheckoutRef.current?.signature === signature
        ? pendingCheckoutRef.current
        : null
      const attempt = existingAttempt ?? {
        signature,
        orderId: uid(),
        createdAt: new Date().toISOString()
      }
      pendingCheckoutRef.current = attempt
      const orderId = attempt.orderId
      const createdAt = attempt.createdAt

      const items: OrderItem[] = itemsToSell.map(p => ({
        productId: p.id,
        name: p.name,
        variant: p.variant,
        unitPrice: getCurrentPrice(p) ?? 0,
        quantity: p.quantity,
        paidQuantity: p.paidQuantity,
        prQuantity: p.prQuantity,
        lineTotal: (getCurrentPrice(p) ?? 0) * p.paidQuantity
      }))
      const orderTotal = items.reduce((sum, item) => sum + item.lineTotal, 0)
      const order: Order = {
        id: orderId,
        eventId: activeEvent.id,
        eventName: activeEvent.name,
        createdAt,
        payment,
        currency,
        items,
        total: orderTotal,
        cashReceived: payment === '現金' ? (orderTotal === 0 && cashReceivedNumber === null ? 0 : cashReceivedNumber) : null,
        changeDue: payment === '現金' ? ((orderTotal === 0 && cashReceivedNumber === null ? 0 : cashReceivedNumber ?? 0) - orderTotal) : null,
        status: 'completed',
        updatedAt: createdAt,
        synced: false
      }

      if (supabase) {
        // 重要：雲端先在單一 PostgreSQL transaction 裡建立訂單並扣減即時庫存。
        // 不再由各裝置先各自扣本機庫存後才背景上傳。
        const { data: result, error } = await supabase.rpc('checkout_sofubi_order', {
          p_order: {
            id: order.id,
            event_id: order.eventId,
            event_name: order.eventName,
            created_at: order.createdAt,
            payment: order.payment,
            currency: order.currency || 'TWD',
            total: order.total,
            cash_received: order.cashReceived ?? null,
            change_due: order.changeDue ?? null,
            items: order.items.map(item => ({
              ...item,
              paidQuantity: item.paidQuantity ?? item.quantity,
              prQuantity: item.prQuantity ?? 0
            }))
          }
        })

        if (error) {
          // 若回應在網路途中遺失，先查雲端是否其實已完成同一個 order ID。
          const pull = await pullCloudData({ forceStockFromCloud: true })
          await refresh()
          const existing = (await allOrders()).find(o => o.id === orderId)
          if (existing) {
            pendingCheckoutRef.current = null
            setCart({}); setCartPr({})
            setCashReceived('')
            setNotice(t(`訂單 ${orderId.slice(0, 8)} 已在雲端完成；已重新載入資料，請勿再次結帳。`,`注文 ${orderId.slice(0, 8)} はクラウドで確定済みです。データを再読込しました。再会計しないでください。`))
            return
          }
          const syncNote = pull.error ? `；雲端確認也未完成：${pull.error}` : '；已重新載入雲端庫存'
          setNotice(`雲端結帳未確認：${error.message}${syncNote}。請先核對訂單紀錄；若是網路中斷，重試會沿用相同訂單編號。`)
          return
        }

        // RPC 成功時，訂單、庫存和 stock_movements 已在雲端一起提交。
        // 本機以 pull 取得雲端結果，避免拿本機舊庫存覆寫伺服器庫存。
        pendingCheckoutRef.current = null
        setCart({}); setCartPr({})
        setCashReceived('')
        const pull = await pullCloudData({ forceStockFromCloud: true })
        if (pull.error) {
          setNotice(t(`雲端已確認訂單 ${orderId.slice(0, 8)}，但本機更新失敗：${pull.error}。請按「立即同步」，不要重複結帳。`,`注文 ${orderId.slice(0, 8)} はクラウドで確定しましたが、端末の更新に失敗しました：${pull.error}。「今すぐ同期」を押し、再会計しないでください。`))
          return
        }
        await refresh()
        const status = (result as { status?: string } | null)?.status
        setNotice(status === 'already_processed'
          ? t(`訂單 ${orderId.slice(0, 8)} 先前已完成；已重新同步，沒有再次扣庫存。`,`注文 ${orderId.slice(0, 8)} は処理済みです。再同期し、在庫の重複減算はありません。`)
          : t(`雲端結帳成功，訂單 ${orderId.slice(0, 8)}`, `クラウド会計が完了しました。注文 ${orderId.slice(0, 8)}`))
        return
      }

      // 沒有設定 Supabase 的單機模式，仍使用本機 IndexedDB 原子交易。
      const latest = await allProducts()
      const latestById = new Map<string, Product>(latest.map(p => [p.id, p] as const))
      for (const item of itemsToSell) {
        const now = latestById.get(item.id)
        if (!now || now.stock < item.quantity) {
          setNotice(`庫存不足：${item.name} ${item.variant}`)
          await refresh()
          return
        }
      }
      const updated = itemsToSell.map(p => {
        const now = latestById.get(p.id)!
        return { ...now, stock: now.stock - p.quantity, updatedAt: createdAt }
      })
      const movements: StockMovement[] = itemsToSell.map(p => ({
        id: uid(), productId: p.id, orderId, eventId: activeEvent.id,
        quantityDelta: -p.quantity, reason: 'sale', note: '', createdAt
      }))

      await commitSale(order, updated, movements)
      pendingCheckoutRef.current = null
      setCart({}); setCartPr({})
      setCashReceived('')
      setNotice(t(`結帳成功，訂單 ${orderId.slice(0, 8)}`, `会計が完了しました。注文 ${orderId.slice(0, 8)}`))
      await refresh()
    } catch (error) {
      setNotice(error instanceof Error
        ? `結帳結果不確定：${error.message}。請先同步並查看訂單紀錄，不要立刻重新建立另一筆訂單。`
        : '結帳結果不確定。請先同步並查看訂單紀錄，不要立刻重新建立另一筆訂單。')
    } finally {
      checkoutLock.current = false
      setCheckoutBusy(false)
    }
  }

  function openNewProductForm() {
    setEditingProductId(null)
    setProductForm({ name: '', variant: '', category: '軟膠', priceTwd: '', priceJpy: '', stock: '0', lowStockThreshold: '3', description: '' })
    setProductPhoto('')
    setProductPhotoName('')
    setRemoveProductPhoto(false)
    setProductFormError('')
    setCategoryInputOpen(false)
    setNewCategoryName('')
    if (productPhotoInputRef.current) productPhotoInputRef.current.value = ''
    setProductFormOpen(true)
  }

  function openEditProductForm(product: Product) {
    setEditingProductId(product.id)
    setProductForm({
      name: product.name,
      variant: product.variant || '',
      category: product.category || '未分類',
      priceTwd: product.priceTwd === undefined ? String(product.price ?? '') : (product.priceTwd === null ? '' : String(product.priceTwd)),
      priceJpy: product.priceJpy === null || product.priceJpy === undefined ? '' : String(product.priceJpy),
      stock: String(product.stock),
      lowStockThreshold: String(product.lowStockThreshold ?? 3),
      description: product.description || ''
    })
    setProductPhoto(product.photo || '')
    setProductPhotoName(product.photo ? '已選擇商品照片' : '')
    setRemoveProductPhoto(false)
    setProductFormError('')
    setCategoryInputOpen(false)
    setNewCategoryName('')
    if (productPhotoInputRef.current) productPhotoInputRef.current.value = ''
    setProductFormOpen(true)
  }

  function addProductCategory() {
    const category = newCategoryName.trim()
    if (!category) { setProductFormError(t('請輸入分類名稱。','カテゴリー名を入力してください。')); return }
    if (category.length > 40) { setProductFormError(t('分類名稱請控制在 40 個字以內。','カテゴリー名は40文字以内にしてください。')); return }
    const duplicate = categoryOptions.find(item => item.toLocaleLowerCase() === category.toLocaleLowerCase())
    if (duplicate) {
      setProductForm(old => ({ ...old, category: duplicate }))
      setCategoryInputOpen(false)
      setNewCategoryName('')
      setProductFormError('')
      return
    }
    setProductForm(old => ({ ...old, category }))
    setCategoryInputOpen(false)
    setNewCategoryName('')
    setProductFormError('')
    setNotice(t(`已新增分類「${category}」，儲存商品後此分類就會保留並同步。`,`カテゴリー「${category}」を追加しました。商品を保存すると同期されます。`))
  }

  async function handleProductPhotoFile(file?: File) {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setProductFormError(t('請選擇圖片檔案。','画像ファイルを選択してください。'))
      return
    }
    if (file.size > 8 * 1024 * 1024) {
      setProductFormError(t('照片請小於 8 MB，避免占用過多裝置儲存空間。','端末の容量を使いすぎないよう、画像は8MB未満にしてください。'))
      return
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error('照片讀取失敗'))
        reader.readAsDataURL(file)
      })
      setProductPhoto(dataUrl)
      setProductPhotoName(file.name)
      setRemoveProductPhoto(false)
      setProductFormError('')
    } catch {
      setProductFormError(t('照片讀取失敗，請重新選擇或直接不附照片新增。','画像を読み込めませんでした。再選択するか、画像なしで保存してください。'))
    }
  }

  async function submitProductForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (savingProduct) return

    const name = productForm.name.trim()
    const variant = productForm.variant.trim()
    const stock = Number(productForm.stock)
    const lowStockThreshold = Number(productForm.lowStockThreshold)
    const twdRaw = productForm.priceTwd.trim()
    const jpyRaw = productForm.priceJpy.trim()
    const priceTwd = twdRaw === '' ? null : Number(twdRaw)
    const priceJpy = jpyRaw === '' ? null : Number(jpyRaw)

    if (!name || !variant) {
      setProductFormError(t('請填寫商品名稱與款式／配色。', '商品名とバリエーションを入力してください。'))
      return
    }
    if (priceTwd === null && priceJpy === null) {
      setProductFormError(t('台幣或日幣價格至少要填寫一種。', '台湾ドル価格または日本円価格を少なくとも一つ入力してください。'))
      return
    }
    if ((priceTwd !== null && (!Number.isFinite(priceTwd) || priceTwd < 0 || !Number.isInteger(priceTwd))) ||
        (priceJpy !== null && (!Number.isFinite(priceJpy) || priceJpy < 0 || !Number.isInteger(priceJpy)))) {
      setProductFormError(t('價格必須是 0 或以上的整數。', '価格は0以上の整数で入力してください。'))
      return
    }
    if (productForm.stock.trim() === '' || !Number.isInteger(stock) || stock < 0) {
      setProductFormError(t('庫存數量必須是 0 或以上的整數。', '在庫数は0以上の整数で入力してください。'))
      return
    }
    if (productForm.lowStockThreshold.trim() === '' || !Number.isInteger(lowStockThreshold) || lowStockThreshold < 0) {
      setProductFormError(t('低庫存警戒值必須是 0 或以上的整數。', '低在庫アラートの基準は0以上の整数で入力してください。'))
      return
    }

    setSavingProduct(true)
    setProductFormError('')
    try {
      const existing = editingProductId ? products.find(p => p.id === editingProductId) : undefined
      const legacyPrice = priceTwd ?? priceJpy ?? existing?.price ?? 0
      const nextProduct: Product = {
        id: existing?.id || uid(),
        name,
        variant,
        category: productForm.category || '未分類',
        description: productForm.description.trim(),
        price: legacyPrice,
        priceTwd,
        priceJpy,
        stock,
        lowStockThreshold,
        isActive: existing?.isActive !== false,
        updatedAt: new Date().toISOString(),
        ...(productPhoto ? { photo: productPhoto } : (!removeProductPhoto && existing?.photo ? { photo: existing.photo } : {}))
      }
      await saveProduct(nextProduct)
      await refresh()
      setProductFormOpen(false)
      setEditingProductId(null)
      setProductForm({ name: '', variant: '', category: '軟膠', priceTwd: '', priceJpy: '', stock: '0', lowStockThreshold: '3', description: '' })
      setProductPhoto('')
      setProductPhotoName('')
      setRemoveProductPhoto(false)
      setProductFormError('')
      if (productPhotoInputRef.current) productPhotoInputRef.current.value = ''
      setNotice(existing ? t(`商品「${name}」已更新`, `商品「${name}」を更新しました`) : t(`商品「${name}」已新增`, `商品「${name}」を追加しました`))
      if (supabase && sessionUser && cloudReady && navigator.onLine) void runSync()
      else if (supabase) setNotice(t(`商品「${name}」已儲存在本機；恢復連線後請按「立即同步」。`, `商品「${name}」を端末に保存しました。接続後に同期してください。`))
    } catch (error) {
      setProductFormError(error instanceof Error ? error.message : t('商品保存失敗，請再試一次。', '商品の保存に失敗しました。もう一度お試しください。'))
    } finally {
      setSavingProduct(false)
    }
  }

  async function deleteProduct(p: Product) {
    if (p.isActive === false || productActionId) return
    const confirmed = window.confirm(
      t(`確定刪除「${p.name}／${p.variant}」？\n\n為了保留過往訂單和庫存異動，系統會將商品移至「已刪除商品」，並從快速結帳與一般庫存列表隱藏；不會抹除歷史紀錄。之後仍可還原。`, `「${p.name}／${p.variant}」を削除しますか？\n\n過去の注文・在庫履歴を残すため、商品を削除済み一覧へ移動し、会計と通常の在庫一覧から非表示にします。履歴は消去されず、後で復元できます。`)
    )
    if (!confirmed) return
    setProductActionId(p.id)
    try {
      await saveProduct({ ...p, isActive: false, updatedAt: new Date().toISOString() })
      setCart(current => {
        const next = { ...current }
        delete next[p.id]
        return next
      })
      setCashReceived('')
      await refresh()
      setNotice(t(`商品「${p.name}／${p.variant}」已移至已刪除商品；歷史訂單與庫存異動已保留。`,`商品「${p.name}／${p.variant}」を削除済みに移動しました。過去の注文と在庫履歴は保持されています。`))
      if (supabase && sessionUser && cloudReady && navigator.onLine) void runSync()
      else if (supabase) setNotice(t(`商品「${p.name}／${p.variant}」已在本機標記刪除；連線後請按「立即同步」。`,`商品「${p.name}／${p.variant}」を端末で削除済みにしました。接続後に同期してください。`))
    } catch (error) {
      setNotice(error instanceof Error ? `刪除商品失敗：${error.message}` : '刪除商品失敗。')
    } finally {
      setProductActionId(null)
    }
  }

  async function restoreProduct(p: Product) {
    if (p.isActive !== false || productActionId) return
    setProductActionId(p.id)
    try {
      await saveProduct({ ...p, isActive: true, updatedAt: new Date().toISOString() })
      await refresh()
      setShowArchivedProducts(false)
      setNotice(`商品「${p.name}／${p.variant}」已還原。`)
      if (supabase && sessionUser && cloudReady && navigator.onLine) void runSync()
      else if (supabase) setNotice(`商品「${p.name}／${p.variant}」已在本機還原；連線後請按「立即同步」。`)
    } catch (error) {
      setNotice(error instanceof Error ? `還原商品失敗：${error.message}` : '還原商品失敗。')
    } finally {
      setProductActionId(null)
    }
  }

  async function editStock(p: Product) {
    setStockAdjustmentForm({ productId: p.id, newStock: String(p.stock), note: '' })
  }

  async function submitStockAdjustment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!stockAdjustmentForm || stockAdjustmentBusy) return
    const current = products.find(p => p.id === stockAdjustmentForm.productId)
    const newStock = Number(stockAdjustmentForm.newStock)
    const note = stockAdjustmentForm.note.trim()
    if (!current) { setNotice(t('找不到商品，請重新整理。','商品が見つかりません。再読み込みしてください。')); return }
    if (!Number.isInteger(newStock) || newStock < 0) { setNotice(t('庫存必須是 0 或以上的整數。','在庫数は0以上の整数で入力してください。')); return }
    if (!note) { setNotice(t('請填寫調整原因，方便日後核對。','後で確認できるよう、調整理由を入力してください。')); return }
    if (newStock === current.stock) { setStockAdjustmentForm(null); return }
    const targetEventId = eventId || events[0]?.id || ''
    if (!targetEventId) { setNotice(t('請先建立活動，再記錄庫存異動。','在庫履歴を記録するにはイベントを作成してください。')); return }

    setStockAdjustmentBusy(true)
    try {
      const now = new Date().toISOString()
      const movementId = uid()
      if (supabase) {
        if (!navigator.onLine || !sessionUser || !cloudReady) throw new Error(t('雲端未連線，為避免庫存被其他裝置覆蓋，請連線後再調整。','クラウドに接続されていません。在庫競合を防ぐため、接続後に調整してください。'))
        const { error } = await supabase.rpc('adjust_sofubi_stock', {
          p_product_id: current.id,
          p_new_stock: newStock,
          p_movement_id: movementId,
          p_event_id: targetEventId,
          p_note: note
        })
        if (error) throw error
        const pulled = await pullCloudData({ forceStockFromCloud: true })
        if (pulled.error) throw new Error(pulled.error)
      } else {
        const latest = (await allProducts()).find(p => p.id === current.id) || current
        const updated: Product = { ...latest, stock: newStock, updatedAt: now }
        const movement: StockMovement = {
          id: movementId, productId: current.id, orderId: null, eventId: targetEventId,
          quantityDelta: newStock - latest.stock, reason: 'adjustment', note, createdAt: now
        }
        await commitInventoryAdjustment(updated, movement)
      }
      setStockAdjustmentForm(null)
      await refresh()
      setNotice(t(`庫存已調整為 ${newStock}，異動原因已記錄。`,`在庫数を ${newStock} に変更し、理由を記録しました。`))
    } catch (error) {
      setNotice(error instanceof Error ? `${t('庫存調整失敗：','在庫調整に失敗しました：')}${error.message}` : t('庫存調整失敗。','在庫調整に失敗しました。'))
    } finally {
      setStockAdjustmentBusy(false)
    }
  }

  function openNewExpenseForm() {
    setEditingExpenseId(null)
    setExpenseForm({ eventId: reportEventId || eventId || events[0]?.id || '', description: '', category: '其他', amount: '', currency: currentCurrency, paidFromCash: false })
    setExpenseFormError('')
    setExpenseFormOpen(true)
  }

  function openEditExpenseForm(expense: EventExpense) {
    setEditingExpenseId(expense.id)
    setExpenseForm({ eventId: expense.eventId, description: expense.description, category: expense.category || '其他', amount: String(expense.amount), currency: expense.currency, paidFromCash: expense.paidFromCash === true })
    setExpenseFormError('')
    setExpenseFormOpen(true)
  }

  async function submitExpenseForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (savingExpense) return
    const description = expenseForm.description.trim()
    const amount = Number(expenseForm.amount)
    if (!expenseForm.eventId || !events.some(e => e.id === expenseForm.eventId)) { setExpenseFormError(t('請選擇支出所屬活動。','支出対象のイベントを選択してください。')); return }
    if (!description) { setExpenseFormError(t('請輸入支出項目。','支出項目を入力してください。')); return }
    if (!Number.isSafeInteger(amount) || amount < 0 || expenseForm.amount.trim() === '') { setExpenseFormError(t('金額必須是 0 或以上的整數。','金額は0以上の整数で入力してください。')); return }
    setSavingExpense(true)
    setExpenseFormError('')
    try {
      const existing = editingExpenseId ? expenses.find(x => x.id === editingExpenseId) : undefined
      const now = new Date().toISOString()
      const expense: EventExpense = {
        id: existing?.id || uid(), eventId: expenseForm.eventId, description,
        category: expenseForm.category.trim() || '其他', amount, currency: expenseForm.currency,
        createdAt: existing?.createdAt || now, updatedAt: now, isActive: true, synced: false, paidFromCash: expenseForm.paidFromCash
      }
      await saveExpense(expense)
      setExpenseFormOpen(false)
      setEditingExpenseId(null)
      await refresh()
      setNotice(existing ? t('支出已更新。','支出を更新しました。') : t('支出已新增。','支出を追加しました。'))
      if (supabase && sessionUser && cloudReady && navigator.onLine) void runSync()
      else if (supabase) setNotice(t('支出已儲存在本機；連線後請按「立即同步」。','支出を端末に保存しました。接続後に同期してください。'))
    } catch (error) {
      setExpenseFormError(error instanceof Error ? error.message : t('支出保存失敗。','支出の保存に失敗しました。'))
    } finally {
      setSavingExpense(false)
    }
  }

  async function deleteExpense(expense: EventExpense) {
    if (!window.confirm(t(`確定移除支出「${expense.description}」？歷史資料會保留，但不再計入報表。`, `支出「${expense.description}」を削除済みにしますか？履歴は保持されますが、レポートには含まれません。`))) return
    const updated = { ...expense, isActive: false, updatedAt: new Date().toISOString(), synced: false }
    await saveExpense(updated)
    await refresh()
    if (supabase && sessionUser && cloudReady && navigator.onLine) void runSync()
    setNotice(t('支出已移除；歷史紀錄仍保留。','支出を削除済みにしました。履歴は保持されます。'))
  }

  async function reverseOrder(kind: Extract<OrderStatus, 'cancelled' | 'refunded'>) {
    if (!detail || reversalBusy) return
    const order = detail
    if ((order.status || 'completed') !== 'completed') {
      setNotice(t('這筆訂單已取消或退款，不能重複處理。','この注文はすでに取消・返金済みで、再処理できません。'))
      return
    }
    const actionText = kind === 'refunded' ? t('全額退款','全額返金') : t('取消訂單','注文を取消')
    if (!window.confirm(t(`確定對訂單 ${order.id.slice(0, 8)} 執行「${actionText}」？系統會保留訂單歷史並將所有商品數量加回庫存。實際退現金或刷退仍需自行操作。`, `注文 ${order.id.slice(0, 8)} を「${actionText}」しますか？注文履歴を保持し、商品を在庫へ戻します。現金返金・カード取消は別途実施してください。`))) return
    setReversalBusy(true)
    try {
      const now = new Date().toISOString()
      if (supabase) {
        if (!navigator.onLine || !sessionUser || !cloudReady) throw new Error(t('雲端未連線，請連線後再處理取消／退款。','クラウド未接続です。接続後に取消・返金してください。'))
        const { error } = await supabase.rpc('reverse_sofubi_order', {
          p_order_id: order.id, p_kind: kind, p_note: reversalNote.trim()
        })
        if (error) throw error
        const pulled = await pullCloudData({ forceStockFromCloud: true })
        if (pulled.error) throw new Error(pulled.error)
      } else {
        const localOrders = await allOrders()
        const latestOrder = localOrders.find(o => o.id === order.id)
        if (!latestOrder || (latestOrder.status || 'completed') !== 'completed') throw new Error(t('訂單已處理或不存在。','注文は処理済み、または存在しません。'))
        const allP = await allProducts()
        const productMap = new Map<string, Product>(allP.map(p => [p.id, p] as const))
        const updatedProducts: Product[] = []
        const movementsToSave: StockMovement[] = []
        for (const item of latestOrder.items) {
          const product = productMap.get(item.productId)
          if (!product) throw new Error(`找不到商品 ID：${item.productId}`)
          updatedProducts.push({ ...product, stock: product.stock + item.quantity, updatedAt: now })
          movementsToSave.push({
            id: uid(), productId: item.productId, orderId: latestOrder.id, eventId: latestOrder.eventId,
            quantityDelta: item.quantity, reason: kind === 'refunded' ? 'refund' : 'cancellation',
            note: reversalNote.trim(), createdAt: now
          })
        }
        const updatedOrder: Order = { ...latestOrder, status: kind, reversedAt: now, reversalNote: reversalNote.trim(), updatedAt: now }
        await commitOrderReversal(updatedOrder, updatedProducts, movementsToSave)
      }
      await refresh()
      const refreshedOrder = (await allOrders()).find(o => o.id === order.id)
      setDetail(refreshedOrder || { ...order, status: kind, reversedAt: now, reversalNote: reversalNote.trim() })
      setNotice(kind === 'refunded' ? t('已記錄退款並恢復庫存。請自行完成實際退款。','返金を記録し、在庫を戻しました。実際の返金手続きは別途行ってください。') : t('已取消訂單並恢復庫存。','注文を取消し、在庫を戻しました。'))
    } catch (error) {
      setNotice(error instanceof Error ? `${t('訂單處理失敗：','注文処理に失敗しました：')}${error.message}` : t('訂單處理失敗。','注文処理に失敗しました。'))
    } finally {
      setReversalBusy(false)
    }
  }

  function openNewEventForm() {
    setEditingEventId(null)
    setEventForm({ name: '', eventDate: new Date().toISOString().slice(0, 10), location: '', fee: '', feeCurrency: currentCurrency, productIds: [] })
    setEventFormError('')
    setEventFormOpen(true)
    setTab('events')
  }

  function openEditEventForm(event: EventRecord) {
    setEditingEventId(event.id)
    setEventForm({
      name: event.name,
      eventDate: event.eventDate || '',
      location: event.location || '',
      fee: event.fee === null || event.fee === undefined ? '' : String(event.fee),
      feeCurrency: event.feeCurrency || 'TWD',
      productIds: event.productIds === undefined ? activeProducts.map(p => p.id) : [...event.productIds]
    })
    setEventFormError('')
    setEventFormOpen(true)
  }

  function toggleEventProduct(productId: string, checked: boolean) {
    setEventForm(old => ({
      ...old,
      productIds: checked
        ? Array.from(new Set([...old.productIds, productId]))
        : old.productIds.filter(id => id !== productId)
    }))
  }

  async function submitEventForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (savingEvent) return
    const name = eventForm.name.trim()
    const feeRaw = eventForm.fee.trim()
    const fee = feeRaw === '' ? null : Number(feeRaw)
    if (!name) { setEventFormError(t('請輸入活動名稱。', 'イベント名を入力してください。')); return }
    if (fee !== null && (!Number.isInteger(fee) || fee < 0 || !Number.isFinite(fee))) {
      setEventFormError(t('活動費用必須是 0 或以上的整數；也可以留空。', '参加費は0以上の整数で入力してください。未入力でも構いません。'))
      return
    }
    if (eventForm.productIds.length === 0) {
      setEventFormError(t('請至少選擇一項活動商品。', 'イベント商品を1つ以上選択してください。'))
      return
    }
    setSavingEvent(true)
    setEventFormError('')
    try {
      const existing = editingEventId ? events.find(e => e.id === editingEventId) : undefined
      const now = new Date().toISOString()
      const next: EventRecord = {
        id: existing?.id || uid(),
        name,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
        active: true,
        eventDate: eventForm.eventDate,
        location: eventForm.location.trim(),
        fee,
        feeCurrency: eventForm.feeCurrency,
        productIds: [...eventForm.productIds]
      }
      await saveEvent(next)
      await refresh()
      setEventId(next.id)
      setCart({}); setCartPr({})
      setCashReceived('')
      setEventFormOpen(false)
      setEditingEventId(null)
      setNotice(existing ? t(`活動「${name}」已更新`, `イベント「${name}」を更新しました`) : t(`活動「${name}」已新增`, `イベント「${name}」を追加しました`))
      if (supabase && sessionUser && cloudReady && navigator.onLine) void runSync()
      else if (supabase) setNotice(t('活動已儲存在本機；恢復連線後請按「立即同步」。', 'イベントを端末に保存しました。接続後に同期してください。'))
    } catch (error) {
      setEventFormError(error instanceof Error ? error.message : t('活動保存失敗。', 'イベントの保存に失敗しました。'))
    } finally {
      setSavingEvent(false)
    }
  }

  function exportCsv(scope: 'current' | 'report' = 'current') {
    // 使用 BOM，讓 Excel 開啟繁體中文 CSV 時較不容易亂碼。
    const rows = [['訂單ID','活動','時間','幣別','付款方式','商品','款式','單價','一般購買數量','公關品數量','總扣庫存數量','小計（不含公關品）','訂單總額','實收','找零','訂單狀態','取消／退款備註','同步狀態']]
    // 訂單頁匯出目前活動；報表頁匯出報表篩選結果（可為全部活動）。
    const list = orders.filter(o => scope === 'report' ? (!reportEventId || o.eventId === reportEventId) : (!eventId || o.eventId === eventId))
    for (const o of list) {
      const exportItems = scope === 'report' && reportCategory
        ? o.items.filter(item => (products.find(p => p.id === item.productId)?.category?.trim() || '未分類') === reportCategory)
        : o.items
      for (const item of exportItems) rows.push([
        o.id, o.eventName, new Date(o.createdAt).toLocaleString(language), o.currency || 'TWD', o.payment,
        item.name, item.variant, String(item.unitPrice), String(item.paidQuantity ?? item.quantity),
        String(item.prQuantity ?? 0), String(item.quantity), String(item.lineTotal), String(o.total), o.cashReceived == null ? '' : String(o.cashReceived), o.changeDue == null ? '' : String(o.changeDue), o.status || 'completed', o.reversalNote || '', o.synced ? '已同步' : '待同步'
      ])
    }
    const csv = '\uFEFF' + rows.map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\r\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }))
    const a = document.createElement('a'); a.href = url; a.download = `sofubi-pos-${Date.now()}.csv`; a.click()
    URL.revokeObjectURL(url)
  }

  function getEventCashBreakdown(targetEventId: string, currency: CurrencyCode) {
    const matchesCurrency = (order: Order) => (order.currency || 'TWD') === currency
    const cashOrders = orders.filter(order => order.eventId === targetEventId && order.payment === '現金' && matchesCurrency(order))
    const sales = cashOrders.filter(order => (order.status || 'completed') === 'completed').reduce((sum, order) => sum + order.total, 0)
    const refunds = cashOrders.filter(order => order.status === 'refunded').reduce((sum, order) => sum + order.total, 0)
    const cashExpenses = expenses
      .filter(expense => expense.eventId === targetEventId && expense.isActive !== false && expense.paidFromCash === true && expense.currency === currency)
      .reduce((sum, expense) => sum + expense.amount, 0)
    const nonCashSales = orders
      .filter(order => order.eventId === targetEventId && order.payment !== '現金' && matchesCurrency(order) && (order.status || 'completed') === 'completed')
      .reduce((sum, order) => sum + order.total, 0)
    return { sales, refunds, cashExpenses, nonCashSales }
  }

  const selectedCloseoutEvent = events.find(event => event.id === closeoutEventId)
  const closeoutTwd = getEventCashBreakdown(closeoutEventId, 'TWD')
  const closeoutJpy = getEventCashBreakdown(closeoutEventId, 'JPY')
  const openingCashTwdValue = Number(closeoutForm.openingCashTwd)
  const openingCashJpyValue = Number(closeoutForm.openingCashJpy)
  const countedCashTwdValue = closeoutForm.countedCashTwd.trim() === '' ? null : Number(closeoutForm.countedCashTwd)
  const countedCashJpyValue = closeoutForm.countedCashJpy.trim() === '' ? null : Number(closeoutForm.countedCashJpy)
  const expectedCashTwdValue = openingCashTwdValue + closeoutTwd.sales - closeoutTwd.refunds - closeoutTwd.cashExpenses
  const expectedCashJpyValue = openingCashJpyValue + closeoutJpy.sales - closeoutJpy.refunds - closeoutJpy.cashExpenses
  const varianceCashTwdValue = countedCashTwdValue === null ? null : countedCashTwdValue - expectedCashTwdValue
  const varianceCashJpyValue = countedCashJpyValue === null ? null : countedCashJpyValue - expectedCashJpyValue
  const existingCloseout = closeouts.find(item => item.eventId === closeoutEventId)

  async function saveEventCloseoutRecord(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (closeoutBusy) return
    if (!selectedCloseoutEvent) { setNotice(t('請先建立或選擇活動。', '先にイベントを作成・選択してください。')); return }
    const integerFields = [openingCashTwdValue, openingCashJpyValue, countedCashTwdValue, countedCashJpyValue]
    if (integerFields.some(value => value === null || !Number.isSafeInteger(value) || (value as number) < 0)) {
      setNotice(t('請輸入台幣與日幣的開場備用金、實際清點金額，且必須是 0 或以上的整數。', '台湾ドル・日本円それぞれの開場準備金と実際の現金を、0以上の整数で入力してください。'))
      return
    }
    setCloseoutBusy(true)
    try {
      const now = new Date().toISOString()
      const record: EventCloseout = {
        eventId: selectedCloseoutEvent.id,
        eventName: selectedCloseoutEvent.name,
        eventDate: selectedCloseoutEvent.eventDate || '',
        location: selectedCloseoutEvent.location || '',
        openingCashTwd: openingCashTwdValue,
        countedCashTwd: countedCashTwdValue as number,
        cashSalesTwd: closeoutTwd.sales,
        cashRefundsTwd: closeoutTwd.refunds,
        cashExpensesTwd: closeoutTwd.cashExpenses,
        expectedCashTwd: expectedCashTwdValue,
        varianceTwd: (countedCashTwdValue as number) - expectedCashTwdValue,
        openingCashJpy: openingCashJpyValue,
        countedCashJpy: countedCashJpyValue as number,
        cashSalesJpy: closeoutJpy.sales,
        cashRefundsJpy: closeoutJpy.refunds,
        cashExpensesJpy: closeoutJpy.cashExpenses,
        expectedCashJpy: expectedCashJpyValue,
        varianceJpy: (countedCashJpyValue as number) - expectedCashJpyValue,
        note: closeoutForm.note.trim(),
        closedAt: now,
        updatedAt: now,
        synced: !supabase
      }
      await saveCloseout(record)
      await refresh()
      if (supabase) {
        if (!navigator.onLine || !sessionUser || !cloudReady) {
          setNotice(t('本場收攤對帳已存在本機，但尚未同步雲端；請恢復連線後按「立即同步」。', '今回のイベント精算は端末に保存されましたが、クラウド未同期です。接続後に同期してください。'))
        } else {
          const { data: remote, error: readError } = await supabase.from('event_closeouts').select('event_id,updated_at').eq('event_id', record.eventId).maybeSingle()
          if (readError) throw readError
          if (remote && Date.parse(remote.updated_at || '') > Date.parse(record.updatedAt)) {
            const pulled = await pullCloudData()
            if (pulled.error) throw new Error(pulled.error)
            await refresh()
            throw new Error(t('另一台裝置已有更新的收攤紀錄，已下載雲端版本，請確認後再儲存。', '別の端末に新しい精算記録があります。クラウド版を取得したので確認してから保存してください。'))
          }
          const { error } = await supabase.from('event_closeouts').upsert({
            event_id: record.eventId, event_name: record.eventName, event_date: record.eventDate || null, location: record.location || '',
            opening_cash_twd: record.openingCashTwd, counted_cash_twd: record.countedCashTwd,
            cash_sales_twd: record.cashSalesTwd, cash_refunds_twd: record.cashRefundsTwd, cash_expenses_twd: record.cashExpensesTwd,
            expected_cash_twd: record.expectedCashTwd, variance_twd: record.varianceTwd,
            opening_cash_jpy: record.openingCashJpy, counted_cash_jpy: record.countedCashJpy,
            cash_sales_jpy: record.cashSalesJpy, cash_refunds_jpy: record.cashRefundsJpy, cash_expenses_jpy: record.cashExpensesJpy,
            expected_cash_jpy: record.expectedCashJpy, variance_jpy: record.varianceJpy,
            note: record.note, closed_at: record.closedAt, updated_at: record.updatedAt
          }, { onConflict: 'event_id' })
          if (error) throw error
          await saveCloseout({ ...record, synced: true })
          await refresh()
          setNotice(t(`「${record.eventName}」本場收攤對帳已保存並同步。`, `「${record.eventName}」のイベント精算を保存・同期しました。`))
        }
      } else {
        setNotice(t(`「${record.eventName}」本場收攤對帳已保存。`, `「${record.eventName}」のイベント精算を保存しました。`))
      }
    } catch (error) {
      setNotice(error instanceof Error ? `${t('收攤對帳保存失敗：', '精算の保存に失敗しました：')}${error.message}` : t('收攤對帳保存失敗。', '精算の保存に失敗しました。'))
    } finally {
      setCloseoutBusy(false)
    }
  }

  async function exportBackupFile() {
    if (backupBusy) return
    setBackupBusy(true)
    setBackupStatus('')
    try {
      let source: PosBackupBundle['source'] = 'local-only'
      if (supabase && sessionUser && navigator.onLine && cloudReady) {
        const pulled = await pullCloudData()
        if (pulled.error) throw new Error(pulled.error)
        source = 'cloud+local'
      }
      const [backupProducts, backupEvents, backupOrders, backupMovements, backupExpenses, backupCloseouts] = await Promise.all([
        allProducts(), allEvents(), allOrders(), allMovements(), allExpenses(), allCloseouts()
      ])
      const bundle: PosBackupBundle = {
        format: 'sofubi-pos-backup', version: 1, exportedAt: new Date().toISOString(), source,
        products: backupProducts, events: backupEvents, orders: backupOrders,
        movements: backupMovements, expenses: backupExpenses, closeouts: backupCloseouts
      }
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json;charset=utf-8' })
      const objectUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = `sofubi-pos-backup-${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500)
      const note = source === 'cloud+local'
        ? t('已下載雲端同步後的完整備份。商品照片若只存在本機，也會包含在此檔案中。', 'クラウド同期後のバックアップをダウンロードしました。端末内の商品画像も含まれます。')
        : t('已下載本機快照。當時尚未同步到雲端的資料只存在此裝置備份中。', '端末のバックアップをダウンロードしました。未同期データはこの端末のスナップショットにのみ含まれます。')
      setBackupStatus(note)
    } catch (error) {
      setBackupStatus(error instanceof Error ? `${t('備份失敗：', 'バックアップ失敗：')}${error.message}` : t('備份失敗。', 'バックアップに失敗しました。'))
    } finally {
      setBackupBusy(false)
    }
  }

  async function restoreBackupFile(file: File) {
    if (restoreBusy) return
    setRestoreBusy(true)
    setBackupStatus('')
    try {
      if (file.size > 200 * 1024 * 1024) throw new Error(t('備份檔超過 200 MB，請先確認是否選錯檔案。', 'バックアップファイルが200MBを超えています。ファイルを確認してください。'))
      const parsed: unknown = JSON.parse(await file.text())
      if (!parsed || typeof parsed !== 'object') throw new Error(t('檔案格式不正確。', 'ファイル形式が正しくありません。'))
      const data = parsed as Partial<PosBackupBundle>
      if (data.format !== 'sofubi-pos-backup' || data.version !== 1) throw new Error(t('這不是支援的 SOFUBI POS 備份檔。', '対応していないSOFUBI POSバックアップです。'))
      const keys: Array<keyof Pick<PosBackupBundle, 'products'|'events'|'orders'|'movements'|'expenses'|'closeouts'>> = ['products','events','orders','movements','expenses','closeouts']
      if (keys.some(key => !Array.isArray(data[key]))) throw new Error(t('備份缺少必要資料清單，未進行還原。', 'バックアップに必要なデータ一覧がありません。復元しませんでした。'))
      const bundle = data as PosBackupBundle
      if (!window.confirm(t(`將從「${file.name}」安全合併備份：只補入缺少的資料，不會刪除或覆寫現有商品、訂單或庫存。繼續嗎？`, `「${file.name}」のバックアップを安全に統合します。不足データだけを追加し、既存の商品・注文・在庫は削除・上書きしません。続行しますか？`))) return

      let cloudRestoreSummary = ''
      let counts: Awaited<ReturnType<typeof mergeBackupRecords>>
      if (supabase) {
        if (!navigator.onLine || !sessionUser || !cloudReady) throw new Error(t('雲端模式必須先登入並連線，才能安全合併備份。', 'クラウドモードでは、安全に統合するためログインとネット接続が必要です。'))
        const cloudBundle = {
          ...bundle,
          // Product images stay in the local backup; do not upload large data URLs to the database.
          products: bundle.products.map(({ photo: _photo, ...product }) => product)
        }
        const { data: result, error } = await supabase.rpc('restore_sofubi_pos_backup', { p_backup: cloudBundle })
        if (error) throw new Error(`${t('雲端還原函式失敗，請確認已執行 session_closeout_backup_migration.sql：', 'クラウド復元関数に失敗しました。session_closeout_backup_migration.sqlを実行したか確認してください：')}${error.message}`)
        cloudRestoreSummary = result ? JSON.stringify(result) : t('雲端資料已合併。', 'クラウドデータを統合しました。')
        // Merge locally first so local-only fields such as event.active and product photos survive the cloud refresh.
        counts = await mergeBackupRecords(bundle)
        const pulled = await pullCloudData({ forceStockFromCloud: true })
        if (pulled.error) throw new Error(pulled.error)
      } else {
        counts = await mergeBackupRecords(bundle)
      }
      await refresh()
      setBackupStatus(t(
        `備份安全合併完成。本機新增：商品 ${counts.products}、活動 ${counts.events}、訂單 ${counts.orders}、庫存異動 ${counts.movements}、支出 ${counts.expenses}、收攤對帳 ${counts.closeouts}；補回本機照片 ${counts.photosRestored}。${cloudRestoreSummary ? `雲端結果：${cloudRestoreSummary}` : '目前為本機合併，尚未同步至雲端。'}`,
        `バックアップの安全な統合が完了しました。端末に追加：商品${counts.products}、イベント${counts.events}、注文${counts.orders}、在庫履歴${counts.movements}、経費${counts.expenses}、精算${counts.closeouts}。端末画像復元${counts.photosRestored}。${cloudRestoreSummary ? ` クラウド結果：${cloudRestoreSummary}` : 'ローカル統合のみです。'}`
      ))
    } catch (error) {
      setBackupStatus(error instanceof Error ? `${t('還原失敗：', '復元失敗：')}${error.message}` : t('還原失敗。', '復元に失敗しました。'))
    } finally {
      setRestoreBusy(false)
      if (backupFileInputRef.current) backupFileInputRef.current.value = ''
    }
  }

  const eventOrders = orders.filter(o => o.eventId === eventId)
  const reportHistoryOrders = orders.filter(o => !reportEventId || o.eventId === reportEventId)
  const reportOrders = reportHistoryOrders.filter(o => (o.status || 'completed') === 'completed')
  const reportReversedCount = reportHistoryOrders.filter(o => (o.status || 'completed') !== 'completed').length
  const reportScopedEvents = events.filter(e => !reportEventId || e.id === reportEventId)
  const reportExpenses = expenses.filter(e => e.isActive !== false && (!reportEventId || e.eventId === reportEventId))
  const reportRevenueTwd = reportOrders.filter(o => (o.currency || 'TWD') === 'TWD').reduce((sum, o) => sum + o.total, 0)
  const reportRevenueJpy = reportOrders.filter(o => o.currency === 'JPY').reduce((sum, o) => sum + o.total, 0)
  const reportUnits = reportOrders.reduce((sum, o) => sum + o.items.reduce((s, i) => s + (i.paidQuantity ?? i.quantity), 0), 0)
  const reportPrUnits = reportOrders.reduce((sum, o) => sum + o.items.reduce((s, i) => s + (i.prQuantity ?? 0), 0), 0)
  const eventFeeTwd = reportScopedEvents.filter(e => e.fee != null && (e.feeCurrency || 'TWD') === 'TWD').reduce((sum, e) => sum + Number(e.fee || 0), 0)
  const eventFeeJpy = reportScopedEvents.filter(e => e.fee != null && e.feeCurrency === 'JPY').reduce((sum, e) => sum + Number(e.fee || 0), 0)
  const expenseAmountTwd = reportExpenses.filter(e => e.currency === 'TWD').reduce((sum, e) => sum + e.amount, 0)
  const expenseAmountJpy = reportExpenses.filter(e => e.currency === 'JPY').reduce((sum, e) => sum + e.amount, 0)
  const reportCostsTwd = eventFeeTwd + expenseAmountTwd
  const reportCostsJpy = eventFeeJpy + expenseAmountJpy
  const reportNetTwd = reportRevenueTwd - reportCostsTwd
  const reportNetJpy = reportRevenueJpy - reportCostsJpy
  // 商品分類跟隨商品目前設定；調整商品分類即可重新整理歷史報表。
  const reportCategories = Array.from(new Set(products.map(p => p.category?.trim() || '未分類'))).sort((a, b) => a.localeCompare(b))
  const reportProductSales = (() => {
    const map = new Map<string, { key: string; name: string; variant: string; category: string; quantity: number; prQuantity: number; stockQuantity: number; revenueTwd: number; revenueJpy: number }>()
    for (const order of reportOrders) {
      for (const item of order.items) {
        const currentProduct = products.find(p => p.id === item.productId)
        const category = currentProduct?.category?.trim() || '未分類'
        const key = `${item.productId}::${item.name}::${item.variant}`
        const row = map.get(key) || { key, name: item.name, variant: item.variant, category, quantity: 0, prQuantity: 0, stockQuantity: 0, revenueTwd: 0, revenueJpy: 0 }
        row.quantity += item.paidQuantity ?? item.quantity
        row.prQuantity += item.prQuantity ?? 0
        row.stockQuantity += item.quantity
        if ((order.currency || 'TWD') === 'JPY') row.revenueJpy += item.lineTotal
        else row.revenueTwd += item.lineTotal
        map.set(key, row)
      }
    }
    return Array.from(map.values()).sort((a, b) => b.quantity - a.quantity || b.prQuantity - a.prQuantity || a.name.localeCompare(b.name))
  })()
  const filteredReportProductSales = reportProductSales.filter(row => !reportCategory || row.category === reportCategory)

  if (!supabase) {
    return <main className="app" style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: '24px' }}>
      <section className="panel" style={{ width: '100%', maxWidth: '520px', padding: '28px' }}>
        <div className="eyebrow">{t('系統設定', 'システム設定')}</div>
        <h1 style={{ marginTop: '8px' }}>SOFUBI POS</h1>
        <h2>{t('雲端登入尚未設定', 'クラウドログインが未設定です')}</h2>
        <p>{t('此版本未取得 Supabase 環境設定，因此已暫停 POS 操作，避免未登入時直接進入主畫面。請在 Vercel 專案設定的 Environment Variables 中確認 VITE_SUPABASE_URL 與 VITE_SUPABASE_ANON_KEY 已設定並包含 Preview 環境，然後重新部署。', 'このデプロイにはSupabase環境設定がありません。未ログインでPOSを操作できないよう停止しました。VercelのEnvironment VariablesでVITE_SUPABASE_URLとVITE_SUPABASE_ANON_KEYがPreview環境に設定されているか確認し、再デプロイしてください。')}</p>
      </section>
    </main>
  }

  if (authLoading || !sessionUser) {
    return <main className="app" style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: '24px' }}>
      <section className="panel" style={{ width: '100%', maxWidth: '420px', padding: '28px' }}>
        <div className="eyebrow">{t('展場銷售管理', 'イベント販売管理')}</div>
        <h1 style={{ marginTop: '8px' }}>SOFUBI POS</h1>
        {authLoading ? <p>{t('正在確認登入狀態…', 'ログイン状態を確認しています…')}</p> : <>
          <h2>{t('請先登入', 'ログインしてください')}</h2>
          <p className="muted">{t('登入授權帳號後，才能查看及操作 POS 雲端資料。', '許可されたアカウントでログインすると、POSのクラウドデータを表示・操作できます。')}</p>
          <form onSubmit={handleSignIn} style={{ display: 'grid', gap: '12px', marginTop: '20px' }}>
            <label htmlFor="auth-email">{t('Email', 'メールアドレス')}</label>
            <input id="auth-email" type="email" autoComplete="username" required value={authEmail} onChange={e => setAuthEmail(e.target.value)} />
            <label htmlFor="auth-password">{t('密碼', 'パスワード')}</label>
            <input id="auth-password" type="password" autoComplete="current-password" required value={authPassword} onChange={e => setAuthPassword(e.target.value)} />
            {authError && <p role="alert" style={{ color: '#b42318', overflowWrap: 'anywhere' }}>{authError}</p>}
            <button className="primary" type="submit" disabled={authBusy}>{authBusy ? t('登入中…', 'ログイン中…') : t('登入', 'ログイン')}</button>
          </form>
        </>}
      </section>
    </main>
  }

  return <main className="app">
    <header className="topbar">
      <div><div className="eyebrow">{t('展場銷售管理', 'イベント販売管理')}</div><h1>SOFUBI POS</h1></div>
      <div className="topbar-actions"><div className="language-switch" aria-label="Language"><button className={language === 'zh-TW' ? 'selected' : ''} onClick={() => { setLanguage('zh-TW'); setCart({}); setCartPr({}); setCashReceived('') }}>繁中</button><button className={language === 'ja-JP' ? 'selected' : ''} onClick={() => { setLanguage('ja-JP'); setCart({}); setCartPr({}); setCashReceived('') }}>日本語</button></div>{sessionUser && (
  <span
    className="signed-in-account"
    title={sessionUser.email || sessionUser.id}
  >
    {t('登入帳號：', 'ログイン中：')}
    {sessionUser.email || sessionUser.id}
  </span>
)}{sessionUser && <button className="secondary signout-button" onClick={() => void handleSignOut()}>{t('登出', 'ログアウト')}</button>}<div className={`connection ${online ? 'online' : 'offline'}`}><span />{online ? t('線上', 'オンライン') : t('離線', 'オフライン')}</div></div>
    </header>
    <section className="eventbar">
      <label htmlFor="event-select">{t('目前活動', '現在のイベント')}</label>
      <select id="event-select" value={eventId} onChange={e => { setEventId(e.target.value); setCart({}); setCartPr({}); setCashReceived('') }}>
        {events.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
      </select>
      <button className="secondary" onClick={openNewEventForm}>{t('＋ 新活動', '＋ 新規イベント')}</button>
    </section>
    {notice && <button className="notice" onClick={() => setNotice('')}>{notice}　×</button>}
    <nav className="tabs">
      {([['sale',t('快速結帳','レジ')],['orders',t('訂單紀錄','注文履歴')],['products',t('商品庫存','商品・在庫')],['events',t('活動管理','イベント管理')],['report',t('活動報表','売上レポート')],['closeout',t('活動收攤','イベント精算')],['backup',t('備份與還原','バックアップ')]] as const).map(([key,label]) =>
        <button key={key} className={tab === key ? 'selected' : ''} onClick={() => setTab(key)}>{label}</button>)}
    </nav>

    {tab === 'sale' && <div className="sale-layout">
      <section><div className="section-heading"><h2>{t('選擇商品','商品を選択')}</h2><span>{saleProducts.length} {t('項活動商品','件のイベント商品')}</span></div>
        <div className="product-browser-controls">
          <label>{t('商品分類', 'カテゴリー')}
            <select value={saleCategory} onChange={e => setSaleCategory(e.target.value)}>
              <option value="全部">{t('全部分類', 'すべて')}</option>
              {categoryOptions.map(category => <option key={category} value={category}>{category}</option>)}
            </select>
          </label>
          <label>{t('排序', '並び替え')}
            <select value={saleSort} onChange={e => setSaleSort(e.target.value)}>
              <option value="time-newest">{t('最近更新', '更新が新しい順')}</option>
              <option value="time-oldest">{t('較早更新', '更新が古い順')}</option>
              <option value="name-asc">{t('名稱 A–Z', '名前 A–Z')}</option>
              <option value="name-desc">{t('名稱 Z–A', '名前 Z–A')}</option>
              <option value="price-high">{t('價格由高至低', '価格が高い順')}</option>
              <option value="price-low">{t('價格由低至高', '価格が安い順')}</option>
            </select>
          </label>
        </div>
        <div className="product-grid">
          {saleProductsToShow.map(p => <button className="product-card" key={p.id} onClick={() => addToCart(p)} disabled={p.stock <= 0 || getCurrentPrice(p) === null}>
            {p.photo ? <img src={p.photo} alt="" /> : <div className="photo-placeholder">SOFUBI</div>}
            <strong>{p.name}</strong><span className="variant">{p.variant}</span><b>{getCurrentPrice(p) === null ? missingPriceLabel : money(getCurrentPrice(p) ?? 0, currentCurrency, language)}</b><small>{t('庫存','在庫')} {p.stock}</small>
          </button>)}
          {saleProducts.length === 0 && <p className="muted">{t('此活動尚未選擇商品，請到活動管理編輯活動商品。','このイベントに商品が設定されていません。イベント管理で商品を選択してください。')}</p>}
          {saleProducts.length > 0 && saleProductsToShow.length === 0 && <p className="muted">{t('此分類目前沒有商品。','このカテゴリーの商品はありません。')}</p>}
        </div>
      </section>
      <aside className="cart">
        <h2>{t('本筆訂單','今回の注文')}</h2>
        {cartItems.length === 0 && <p className="muted">{t('點選左側商品加入訂單','商品を選択して注文に追加')}</p>}
        {cartItems.map(p => <div className="cart-item" key={p.id}>
          <div className="cart-item-name"><strong>{p.name}</strong><small>{p.variant}</small><span>{t('一般購買','通常販売')} {paidQuantityFor(p.id)} · {t('公關品','PR')} {cartPr[p.id] || 0} · {t('總數','合計')} {cart[p.id]}</span><label className="cart-pr-qty">{t('公關品數量','PR数量')}<input type="number" min="0" max={cart[p.id]} step="1" value={cartPr[p.id] || 0} onChange={e => changePrQty(p.id, Number(e.target.value))} /></label></div>
          <div className="qty"><button onClick={() => changeQty(p.id,-1)}>−</button><b>{cart[p.id]}</b><button onClick={() => changeQty(p.id,1)}>＋</button></div>
        </div>)}
        <div className="total"><span>{t('合計','合計')}</span><strong>{money(total, currentCurrency, language)}</strong></div>
        {payment === '現金' && <div className="cash-payment">
          <label htmlFor="cash-received">{t('收了多少錢','お預かり金額')}</label>
          <input
            id="cash-received"
            type="number"
            inputMode="numeric"
            min="0"
            step="1"
            value={cashReceived}
            onChange={e => setCashReceived(e.target.value)}
            placeholder={t('輸入收到的金額', 'お預かり金額を入力')}
            aria-describedby="cash-change-help"
          />
          <div className={`cash-change-row${cashReceivedNumber !== null && cashReceivedNumber < total ? ' short' : ''}`}>
            <span>{cashReceivedNumber === null ? t('需要找零','お釣り') : cashReceivedNumber < total ? t('還差','不足額') : t('需要找零','お釣り')}</span>
            <strong>{cashReceivedNumber === null || !Number.isFinite(cashReceivedNumber)
              ? '—'
              : money(Math.abs(cashReceivedNumber - total), currentCurrency, language)}</strong>
          </div>
          <small id="cash-change-help" className={cashReceivedNumber !== null && cashReceivedNumber < total ? 'cash-payment-hint short' : 'cash-payment-hint'}>
            {total === 0
              ? t('這筆訂單只有公關品，不需收款；系統會以 0 元完成結帳。', 'PR商品のみの注文です。お支払いは不要で、0円として会計します。')
              : cashReceivedNumber === null
                ? t('請輸入實際收到的金額，系統會自動計算找零。', '実際に受け取った金額を入力すると、お釣りを自動計算します。')
              : !Number.isSafeInteger(cashReceivedNumber)
                ? t('請輸入整數金額。', '整数の金額を入力してください。')
                : cashReceivedNumber < total
                  ? t('收款不足，完成結帳前請確認金額。', 'お預かり金額が不足しています。会計前に金額を確認してください。')
                  : t('找零金額已依目前幣別計算。', '現在の通貨でお釣りを計算しました。')}
          </small>
        </div>}
        <label htmlFor="payment">{t('付款方式','支払方法')}</label>
        <select id="payment" value={payment} onChange={e => { const next = e.target.value as PaymentMethod; setPayment(next); setCashReceived('') }}>
          <option value="現金">{t('現金','現金')}</option><option value="信用卡">{t('信用卡','クレジットカード')}</option><option value="電子支付">{t('電子支付','電子決済')}</option>
        </select>
        <button className="checkout" onClick={() => void checkout()} disabled={checkoutBusy || cartItems.length === 0 || (payment === '現金' && !cashReceivedIsValid)}>{checkoutBusy ? t('結帳處理中…','会計処理中…') : t('完成結帳','会計する')}</button>
        <button className="secondary full" onClick={() => { setCart({}); setCartPr({}); setCashReceived('') }}>{t('清空購物車','カートを空にする')}</button>
      </aside>
    </div>}

    {tab === 'orders' && <section className="panel">
      <div className="section-heading"><h2>{t('訂單紀錄','注文履歴')}</h2><button className="secondary" onClick={() => exportCsv('current')}>{t('匯出 CSV','CSVを書き出す')}</button></div>
      {eventOrders.slice().reverse().map(o => <button className="order-row" key={o.id} onClick={() => { setDetail(o); setReversalNote(o.reversalNote || '') }}>
        <span><strong>{new Date(o.createdAt).toLocaleString(language)}</strong><small>{o.items.map(i => `${i.name} ×${i.quantity}`).join('、')}</small></span>
        <span className="order-amount">{money(o.total, o.currency || 'TWD', language)}<small>{o.synced ? t('已同步','同期済み') : t('待同步','未同期')} · {t(o.payment, o.payment === '信用卡' ? 'クレジットカード' : o.payment === '電子支付' ? '電子決済' : '現金')} · {orderStatusLabel(o.status || 'completed', language)}</small></span>
      </button>)}
      {eventOrders.length === 0 && <p className="muted">{t('這個活動目前沒有訂單。','このイベントの注文はまだありません。')}</p>}
    </section>}

    {tab === 'products' && <div className={`product-workspace ${productFormOpen ? 'form-open' : ''}`}>
      <section className="panel product-list-panel">
        <div className="section-heading product-list-heading">
          <div><h2>{showArchivedProducts ? t('已刪除商品','削除済み商品') : t('商品與庫存','商品・在庫')}</h2><p className="panel-subtitle">{showArchivedProducts ? t(`共 ${archivedProducts.length} 項已刪除商品`, `削除済み商品 ${archivedProducts.length} 件`) : t(`共 ${activeProducts.length} 項在售商品`, `販売中の商品 ${activeProducts.length} 件`)}</p></div>
          <div className="inventory-heading-actions">
            <button className="text-button archived-toggle" onClick={() => setShowArchivedProducts(value => !value)}>{showArchivedProducts ? t('返回在售商品','販売中に戻る') : t(`已刪除 (${archivedProducts.length})`,`削除済み (${archivedProducts.length})`)}</button>
            {!showArchivedProducts && <button className="primary" onClick={openNewProductForm}>{t('＋ 新增商品','＋ 商品を追加')}</button>}
          </div>
        </div>
        {!showArchivedProducts && lowStockProducts.length > 0 && <div className="low-stock-alert" role="status"><div><strong>{t(`低庫存提醒：${lowStockProducts.length} 項商品`, `低在庫アラート：${lowStockProducts.length} 商品`)}</strong><small>{lowStockProducts.map(p => `${p.name}／${p.variant}（${p.stock}/${p.lowStockThreshold ?? 3}）`).join('、')}</small></div></div>}
        {!showArchivedProducts && <div className="product-browser-controls inventory-browser-controls">
          <label>{t('商品分類', 'カテゴリー')}
            <select value={inventoryCategory} onChange={e => setInventoryCategory(e.target.value)}>
              <option value="全部">{t('全部分類', 'すべて')}</option>
              {categoryOptions.map(category => <option key={category} value={category}>{category}</option>)}
            </select>
          </label>
          <label>{t('排序', '並び替え')}
            <select value={inventorySort} onChange={e => setInventorySort(e.target.value)}>
              <option value="time-newest">{t('最近更新', '更新が新しい順')}</option>
              <option value="time-oldest">{t('較早更新', '更新が古い順')}</option>
              <option value="name-asc">{t('名稱 A–Z', '名前 A–Z')}</option>
              <option value="name-desc">{t('名稱 Z–A', '名前 Z–A')}</option>
              <option value="price-high">{t('價格由高至低', '価格が高い順')}</option>
              <option value="price-low">{t('價格由低至高', '価格が安い順')}</option>
            </select>
          </label>
        </div>}
        <div className="inventory-table-head" aria-hidden="true">
          <span></span><span>{t('商品','商品')}</span><span>{t('款式／配色','バリエーション')}</span><span>{t('售價','価格')}</span><span>{t('庫存','在庫')}</span><span>{t('操作','操作')}</span>
        </div>
        <div className="inventory-list">
          {inventoryProductsToShow.map(p => <div className={`inventory-row ${p.isActive === false ? 'archived-product-row' : ''}`} key={p.id}>
            {p.photo ? <img src={p.photo} alt={`${p.name}商品照片`} /> : <div className="mini-placeholder">圖</div>}
            <span className="inventory-product-main">
              <strong>{p.name}</strong>
              <small>{p.category || t('未分類','未分類')}{p.description ? ` · ${p.description}` : ''}</small>
            </span>
            <span className="inventory-variant">{p.variant || '標準款'}</span>
            <strong className="inventory-price">{getCurrentPrice(p) === null ? missingPriceLabel : money(getCurrentPrice(p) ?? 0, currentCurrency, language)}</strong>
            <strong className={`inventory-stock ${p.stock <= 0 ? 'out-of-stock' : p.stock <= (p.lowStockThreshold ?? 3) ? 'low-stock' : ''}`}>{p.stock}</strong>
            <div className="inventory-actions">
              {p.isActive === false ? <button className="secondary restore-action" disabled={productActionId !== null} onClick={() => void restoreProduct(p)}>{productActionId === p.id ? t('處理中…','処理中…') : t('還原','復元')}</button> : <>
                <button className="secondary" onClick={() => openEditProductForm(p)}>{t('編輯','編集')}</button>
                <button className="secondary stock-action" onClick={() => editStock(p)}>{t('調整庫存','在庫調整')}</button>
                <button className="danger-button" disabled={productActionId !== null} onClick={() => void deleteProduct(p)}>{t('刪除','削除')}</button>
              </>}
            </div>
          </div>)}
          {inventoryProductsToShow.length === 0 && <p className="muted empty-products">{showArchivedProducts ? t('目前沒有已刪除商品。','削除済み商品はありません。') : activeProducts.length === 0 ? t('目前還沒有在售商品，點選「新增商品」建立第一個商品。','販売中の商品はありません。「商品を追加」から登録してください。') : t('此分類目前沒有商品。','このカテゴリーの商品はありません。')}</p>}
        </div>
        <p className="hint">{t('商品照片可上傳，也可以不附照片。照片目前只保存在選擇照片的裝置，不會同步到其他裝置；商品名稱、款式、分類、描述、雙幣售價與庫存會透過雲端同步。','商品画像は任意です。画像は選択した端末に保存されます。商品名、バリエーション、分類、説明、台湾ドル・日本円価格、在庫はクラウド同期されます。')}</p>
        <div className="stock-history-section">
          <div className="section-heading"><div><h3>{t('最近庫存異動','最近の在庫変動')}</h3><p className="panel-subtitle">{t('顯示最近 50 筆補貨、盤點、銷售、取消與退款紀錄。','直近50件の補充、棚卸し、販売、取消、返金の履歴。')}</p></div></div>
          {movements.slice().sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)).slice(0,50).map(m => {
            const product = products.find(p => p.id === m.productId)
            const reason = m.reason || (m.quantityDelta < 0 ? 'sale' : 'adjustment')
            return <div className="stock-history-row" key={m.id}><div><strong>{product ? `${product.name}／${product.variant}` : m.productId}</strong><small>{new Date(m.createdAt).toLocaleString(language)} · {movementReasonLabel(reason, language)}{m.note ? ` · ${m.note}` : ''}</small></div><b className={m.quantityDelta > 0 ? 'delta-positive' : m.quantityDelta < 0 ? 'delta-negative' : ''}>{m.quantityDelta > 0 ? '+' : ''}{m.quantityDelta}</b></div>
          })}
          {movements.length === 0 && <p className="muted">{t('還沒有庫存異動紀錄。','在庫変動履歴はまだありません。')}</p>}
        </div>
      </section>

      {productFormOpen && <aside className="panel product-form-panel" aria-label={editingProductId ? '編輯商品' : '新增商品'}>
        <div className="product-form-heading">
          <div><h2>{editingProductId ? t('編輯商品','商品を編集') : t('新增商品','商品を追加')}</h2><p className="panel-subtitle">{t('填寫商品資料，紅色星號為必填欄位','商品情報を入力してください。')}</p></div>
          <button type="button" className="close-form-button" aria-label="關閉表單" onClick={() => { setProductFormOpen(false); setProductFormError('') }}>×</button>
        </div>
        <form className="product-form" onSubmit={submitProductForm}>
          <div className="form-section-title">{t('基本資訊','基本情報')}</div>
          <label className="form-field" htmlFor="product-name">{t('商品名稱','商品名')} <span className="required-mark">*</span>
            <input id="product-name" autoComplete="off" required maxLength={100} placeholder={t('例如：熊鼠', '例：熊鼠')} value={productForm.name} onChange={e => setProductForm(old => ({ ...old, name: e.target.value }))} />
          </label>
          <label className="form-field" htmlFor="product-variant">{t('款式／配色','バリエーション')} <span className="required-mark">*</span>
            <input id="product-variant" autoComplete="off" required maxLength={100} placeholder={t('例如：一期色、合作塗裝', '例：一期色、コラボ塗装')} value={productForm.variant} onChange={e => setProductForm(old => ({ ...old, variant: e.target.value }))} />
          </label>
          <div className="form-field category-field">
            <label htmlFor="product-category">{t('分類', 'カテゴリー')}</label>
            <div className="category-select-row">
              <select id="product-category" value={productForm.category} onChange={e => setProductForm(old => ({ ...old, category: e.target.value }))}>
                {categoryOptions.map(category => <option key={category} value={category}>{category}</option>)}
              </select>
              <button type="button" className="secondary category-add-button" aria-label={t('新增商品分類', 'カテゴリーを追加')} title={t('新增商品分類', 'カテゴリーを追加')} onClick={() => { setCategoryInputOpen(value => !value); setNewCategoryName(''); setProductFormError('') }}>＋</button>
            </div>
            {categoryInputOpen && <div className="category-add-inline">
              <input aria-label="新分類名稱" autoFocus maxLength={40} placeholder={t('輸入新分類名稱', '新しいカテゴリー名')} value={newCategoryName} onChange={e => setNewCategoryName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addProductCategory() } }} />
              <button type="button" className="primary" onClick={addProductCategory}>{t('新增','追加')}</button>
            </div>}
          </div>
          <div className="form-field-row price-fields-row">
            <label className="form-field" htmlFor="product-price-twd">{t('台幣價格（NT$）','台湾ドル価格（NT$）')}
              <input id="product-price-twd" type="number" min="0" step="1" inputMode="numeric" value={productForm.priceTwd} placeholder={t('選填','任意')} onChange={e => setProductForm(old => ({ ...old, priceTwd: e.target.value }))} />
            </label>
            <label className="form-field" htmlFor="product-price-jpy">{t('日幣價格（¥）','日本円価格（¥）')}
              <input id="product-price-jpy" type="number" min="0" step="1" inputMode="numeric" value={productForm.priceJpy} placeholder={t('選填','任意')} onChange={e => setProductForm(old => ({ ...old, priceJpy: e.target.value }))} />
            </label>
          </div>
          <p className="hint price-hint">{t('台幣或日幣價格至少填一種。系統不會自動換算匯率；日文模式只使用日幣價格。','台湾ドル・日本円のどちらかは必須です。為替換算は行いません。日本語モードでは日本円価格を使用します。')}</p>
          <label className="form-field" htmlFor="product-stock">{t('庫存數量','在庫数')} <span className="required-mark">*</span>
            <input id="product-stock" type="number" min="0" step="1" inputMode="numeric" required readOnly={Boolean(editingProductId)} value={productForm.stock} onChange={e => setProductForm(old => ({ ...old, stock: e.target.value }))} />
            {editingProductId && <small className="field-hint">{t('編輯商品時不直接修改庫存，請使用商品列表的「調整庫存」並填寫原因，避免覆蓋另一台裝置的銷售。','商品編集では在庫を直接変更できません。在庫一覧の「在庫調整」で理由とともに変更してください。')}</small>}
          </label>
          <label className="form-field" htmlFor="product-low-stock-threshold">{t('低庫存警戒值','低在庫アラートの基準')}
            <input id="product-low-stock-threshold" type="number" min="0" step="1" inputMode="numeric" required value={productForm.lowStockThreshold} onChange={e => setProductForm(old => ({ ...old, lowStockThreshold: e.target.value }))} />
            <small className="field-hint">{t('庫存小於或等於此數字時，會出現提醒。','在庫がこの数以下になるとアラートを表示します。')}</small>
          </label>
          <label className="form-field" htmlFor="product-description">{t('商品描述（選填）', '商品説明（任意）')}
            <textarea id="product-description" rows={3} maxLength={1000} placeholder={t('輸入商品特色、尺寸、材質或備註……', '特徴、サイズ、素材などを入力……')} value={productForm.description} onChange={e => setProductForm(old => ({ ...old, description: e.target.value }))} />
          </label>

          <div className="form-field photo-field">
            <span>{t('商品照片（選填）', '商品画像（任意）')}</span>
            <input ref={productPhotoInputRef} className="photo-file-input" type="file" accept="image/*" onChange={e => void handleProductPhotoFile(e.currentTarget.files?.[0])} />
            {productPhoto ? <div className="photo-preview-wrap">
              <img className="product-photo-preview" src={productPhoto} alt="商品照片預覽" />
              <div className="photo-preview-info"><strong>{productPhotoName || '已選擇照片'}</strong><small>{t('照片儲存在目前裝置','画像はこの端末に保存されます')}</small><div className="photo-actions"><button type="button" className="secondary" onClick={() => productPhotoInputRef.current?.click()}>{t('更換照片','画像を変更')}</button><button type="button" className="text-button" onClick={() => { setProductPhoto(''); setProductPhotoName(''); setRemoveProductPhoto(true); if (productPhotoInputRef.current) productPhotoInputRef.current.value = '' }}>{t('移除','削除')}</button></div></div>
            </div> : <button type="button" className="photo-dropzone" onClick={() => productPhotoInputRef.current?.click()}>
              <span className="upload-symbol">＋</span><strong>{t('點擊上傳照片', '画像をアップロード')}</strong><small>{t('或使用裝置選擇圖片', '端末から画像を選択')}</small><small>JPG、PNG、WebP（8 MB 以下）</small>
            </button>}
          </div>

          {productFormError && <p className="form-error" role="alert">{productFormError}</p>}
          <div className="product-form-actions">
            <button type="button" className="secondary" onClick={() => { setProductFormOpen(false); setProductFormError('') }} disabled={savingProduct}>{t('取消','キャンセル')}</button>
            <button type="submit" className="primary" disabled={savingProduct}>{savingProduct ? t('保存中…','保存中…') : (editingProductId ? t('儲存修改','変更を保存') : t('儲存商品','商品を保存'))}</button>
          </div>
        </form>
      </aside>}
    </div>}
    {tab === 'events' && <section className="panel event-management-panel">
      <div className="section-heading"><div><h2>{t('活動管理', 'イベント管理')}</h2><p className="panel-subtitle">{t('設定日期、地點、費用與本活動販售商品', '日付、場所、参加費、販売商品を設定')}</p></div><button className="primary" onClick={openNewEventForm}>＋ {t('新增活動', 'イベントを追加')}</button></div>
      {events.map(e => <div className="event-list-row" key={e.id}>
        <button className="event-row" onClick={() => { setEventId(e.id); setCart({}); setCartPr({}); setCashReceived('') }}>
          <span><strong>{e.name}</strong><small>{[e.eventDate, e.location, e.fee == null ? '' : `${money(e.fee, e.feeCurrency || 'TWD', language)} ${t('活動費','参加費')}`, `${orders.filter(o => o.eventId === e.id).length} ${t('筆訂單','件の注文')}`].filter(Boolean).join(' · ')}</small><small>{t('商品數','商品数')}: {(e.productIds === undefined ? activeProducts.map(p=>p.id) : e.productIds).length}</small></span>
          <span>{e.id === eventId ? t('目前選取 ✓', '選択中 ✓') : t('切換活動', '切り替え')}</span>
        </button>
        <button className="secondary event-edit-button" onClick={() => openEditEventForm(e)}>{t('編輯', '編集')}</button>
      </div>)}
      {eventFormOpen && <form className="event-form" onSubmit={submitEventForm}>
        <div className="product-form-heading"><div><h3>{editingEventId ? t('編輯活動','イベントを編集') : t('新增活動','イベントを追加')}</h3><p className="panel-subtitle">{t('結帳時只會顯示此活動勾選的商品。','会計画面には、このイベントで選択した商品だけが表示されます。')}</p></div><button type="button" className="close-form-button" onClick={() => {setEventFormOpen(false);setEventFormError('')}}>×</button></div>
        <label className="form-field">{t('活動名稱','イベント名')} <span className="required-mark">*</span><input required maxLength={120} value={eventForm.name} onChange={e=>setEventForm(old=>({...old,name:e.target.value}))} placeholder={t('例如：Adventure Festa 2027','例：Adventure Festa 2027')} /></label>
        <div className="form-field-row">
          <label className="form-field">{t('活動日期','開催日')}<input type="date" value={eventForm.eventDate} onChange={e=>setEventForm(old=>({...old,eventDate:e.target.value}))} /></label>
          <label className="form-field">{t('活動費用（選填）','参加費（任意）')}<input type="number" min="0" step="1" value={eventForm.fee} onChange={e=>setEventForm(old=>({...old,fee:e.target.value}))} placeholder={t('不填代表未設定','未設定の場合は空欄')} /><select aria-label={t('活動費用幣別','参加費の通貨')} value={eventForm.feeCurrency} onChange={e=>setEventForm(old=>({...old,feeCurrency:e.target.value as CurrencyCode}))}><option value="TWD">TWD</option><option value="JPY">JPY</option></select></label>
        </div>
        <label className="form-field">{t('活動地點','開催場所')}<input maxLength={240} value={eventForm.location} onChange={e=>setEventForm(old=>({...old,location:e.target.value}))} placeholder={t('場館、攤位或地址','会場、ブース、住所')} /></label>
        <div className="event-product-picker"><div className="form-section-title">{t('選擇本活動販售商品','このイベントで販売する商品を選択')} <span className="required-mark">*</span></div>
          <div className="event-product-list">{activeProducts.map(p=><label className="event-product-option" key={p.id}><input type="checkbox" checked={eventForm.productIds.includes(p.id)} onChange={e=>toggleEventProduct(p.id,e.target.checked)} /><span><strong>{p.name}</strong><small>{p.variant} · {t('庫存','在庫')} {p.stock}</small></span><b>{getCurrentPrice(p)===null?missingPriceLabel:money(getCurrentPrice(p)??0,currentCurrency,language)}</b></label>)}
          {activeProducts.length===0 && <p className="muted">{t('請先建立商品，再設定活動商品。','先に商品を登録してください。')}</p>}</div>
        </div>
        {eventFormError && <p className="form-error" role="alert">{eventFormError}</p>}
        <div className="product-form-actions"><button type="button" className="secondary" disabled={savingEvent} onClick={()=>{setEventFormOpen(false);setEventFormError('')}}>{t('取消','キャンセル')}</button><button type="submit" className="primary" disabled={savingEvent}>{savingEvent?t('保存中…','保存中…'):t('儲存活動','イベントを保存')}</button></div>
      </form>}
    </section>}
    {tab === 'report' && <section className="panel">
      <div className="section-heading"><div><h2>{t('活動報表','売上レポート')}</h2><p className="panel-subtitle">{t('可檢視單場活動，或彙總全部活動；台幣與日幣分開統計。','イベント別または全イベントの集計を表示します。台湾ドルと日本円は別々に集計します。')}</p></div><button className="secondary" onClick={() => exportCsv('report')}>{t('匯出目前報表 CSV','表示中のレポートをCSV出力')}</button></div>
      <div className="report-toolbar"><label htmlFor="report-event-select">{t('報表活動','レポート対象イベント')}<select id="report-event-select" value={reportEventId} onChange={e => setReportEventId(e.target.value)}><option value="">{t('全部活動','すべてのイベント')}</option>{events.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select></label><label htmlFor="report-category-select">{t('商品分類','商品カテゴリ')}<select id="report-category-select" value={reportCategory} onChange={e => setReportCategory(e.target.value)}><option value="">{t('全部分類','すべてのカテゴリ')}</option>{reportCategories.map(category => <option key={category} value={category}>{category}</option>)}</select></label><p>{t('目前範圍：','表示範囲：')}<strong>{reportEventId ? (events.find(e => e.id === reportEventId)?.name || t('未知活動','不明なイベント')) : t('全部活動','すべてのイベント')}</strong></p></div>
      <div className="stats stats-four"><div><small>{t('台幣營業額','台湾ドル売上')}</small><strong>{money(reportRevenueTwd,'TWD',language)}</strong></div><div><small>{t('日幣營業額','日本円売上')}</small><strong>{money(reportRevenueJpy,'JPY',language)}</strong></div><div><small>{t('有效訂單數','有効注文数')}</small><strong>{reportOrders.length}</strong></div><div><small>{t('一般購買件數','通常販売数')}</small><strong>{reportUnits}</strong></div><div><small>{t('公關品件數','PR数量')}</small><strong>{reportPrUnits}</strong></div></div>
      {reportReversedCount > 0 && <p className="report-warning">{t(`此範圍另有 ${reportReversedCount} 筆已取消／退款訂單，不計入營業額。`,`この範囲には取消・返金済み注文が ${reportReversedCount} 件あり、売上には含まれません。`)}</p>}
      <h3>{t('活動支出與淨收益','イベント経費と純利益')}</h3>
      <div className="stats stats-four net-profit-stats"><div><small>{t('活動費／支出（TWD）','イベント費用（TWD）')}</small><strong>{money(reportCostsTwd,'TWD',language)}</strong><small>{t(`活動報名費 ${money(eventFeeTwd,'TWD',language)} + 其他支出 ${money(expenseAmountTwd,'TWD',language)}`,`参加費 ${money(eventFeeTwd,'TWD',language)} + その他 ${money(expenseAmountTwd,'TWD',language)}`)}</small></div><div><small>{t('活動費／支出（JPY）','イベント費用（JPY）')}</small><strong>{money(reportCostsJpy,'JPY',language)}</strong><small>{t(`活動報名費 ${money(eventFeeJpy,'JPY',language)} + 其他支出 ${money(expenseAmountJpy,'JPY',language)}`,`参加費 ${money(eventFeeJpy,'JPY',language)} + その他 ${money(expenseAmountJpy,'JPY',language)}`)}</small></div><div><small>{t('淨收益（TWD）','純利益（TWD）')}</small><strong className={reportNetTwd < 0 ? 'negative-total' : ''}>{money(reportNetTwd,'TWD',language)}</strong></div><div><small>{t('淨收益（JPY）','純利益（JPY）')}</small><strong className={reportNetJpy < 0 ? 'negative-total' : ''}>{money(reportNetJpy,'JPY',language)}</strong></div></div>
      <div className="expense-section">
        <div className="section-heading"><div><h3>{t('活動支出紀錄','イベント経費')}</h3><p className="panel-subtitle">{t('場地、交通、住宿、運費、材料等；台幣與日幣分開統計。','会場、交通、宿泊、送料、材料など。TWDとJPYを分けて集計します。')}</p></div><button className="primary" onClick={openNewExpenseForm}>{t('＋ 新增支出','＋ 経費を追加')}</button></div>
        {expenseFormOpen && <form className="expense-form" onSubmit={submitExpenseForm}>
          <div className="form-field-row"><label className="form-field">{t('所屬活動','対象イベント')}<select value={expenseForm.eventId} onChange={e=>setExpenseForm(old=>({...old,eventId:e.target.value}))} required><option value="">{t('選擇活動','イベントを選択')}</option>{events.map(e=><option value={e.id} key={e.id}>{e.name}</option>)}</select></label><label className="form-field">{t('支出類別','カテゴリ')}<select value={expenseForm.category} onChange={e=>setExpenseForm(old=>({...old,category:e.target.value}))}>{['場地費','交通','住宿','運費','材料','餐費','其他'].map(x=><option key={x} value={x}>{x}</option>)}</select></label></div>
          <label className="form-field">{t('支出項目／備註','項目・メモ')}<input value={expenseForm.description} onChange={e=>setExpenseForm(old=>({...old,description:e.target.value}))} maxLength={180} required placeholder={t('例如：攤位費、飯店、運送費','例：ブース代、ホテル、送料')} /></label>
          <div className="form-field-row"><label className="form-field">{t('金額','金額')}<input type="number" min="0" step="1" value={expenseForm.amount} onChange={e=>setExpenseForm(old=>({...old,amount:e.target.value}))} required /></label><label className="form-field">{t('幣別','通貨')}<select value={expenseForm.currency} onChange={e=>setExpenseForm(old=>({...old,currency:e.target.value as CurrencyCode}))}><option value="TWD">TWD</option><option value="JPY">JPY</option></select></label></div>
          <label className="cash-expense-toggle"><input type="checkbox" checked={expenseForm.paidFromCash} onChange={e=>setExpenseForm(old=>({...old,paidFromCash:e.target.checked}))} /> <span>{t('這筆支出由本場收銀現金支付（收攤時扣除）','この経費はイベントの現金から支払い（精算時に差し引く）')}</span></label>
          {expenseFormError && <p className="form-error">{expenseFormError}</p>}
          <div className="product-form-actions"><button type="button" className="secondary" disabled={savingExpense} onClick={()=>{setExpenseFormOpen(false);setEditingExpenseId(null);setExpenseFormError('')}}>{t('取消','キャンセル')}</button><button type="submit" className="primary" disabled={savingExpense}>{savingExpense?t('保存中…','保存中…'):editingExpenseId?t('儲存修改','変更を保存'):t('新增支出','経費を追加')}</button></div>
        </form>}
        {reportExpenses.slice().sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)).map(ex=><div className="expense-row" key={ex.id}><div><strong>{ex.description}</strong><small>{events.find(e=>e.id===ex.eventId)?.name || t('未知活動','不明なイベント')} · {ex.category} · {new Date(ex.createdAt).toLocaleDateString(language)}</small></div><b>{money(ex.amount,ex.currency,language)}</b><div className="expense-actions"><button className="secondary" onClick={()=>openEditExpenseForm(ex)}>{t('編輯','編集')}</button><button className="danger-button" onClick={()=>void deleteExpense(ex)}>{t('移除','削除')}</button></div></div>)}
        {reportExpenses.length===0 && <p className="muted">{t('目前範圍尚無其他支出紀錄。','選択範囲にその他の経費はありません。')}</p>}
      </div>
      <h3>{t('商品銷售明細','商品別売上')}</h3>
      <p className="panel-subtitle">{t('分類依商品目前設定顯示；修改商品分類後，過去訂單也會跟著重新分類。','カテゴリは現在の商品設定に従います。商品カテゴリを変更すると過去の注文表示も更新されます。')}</p>
      {filteredReportProductSales.length > 0 ? <div className="report-table-wrap"><table className="report-table"><thead><tr><th>{t('商品分類','カテゴリ')}</th><th>{t('商品','商品')}</th><th>{t('款式','バリエーション')}</th><th>{t('一般購買','通常販売')}</th><th>{t('公關品','PR')}</th><th>{t('總扣庫存','在庫減算')}</th><th>{t('台幣銷售','台湾ドル売上')}</th><th>{t('日幣銷售','日本円売上')}</th></tr></thead><tbody>{filteredReportProductSales.map(row => <tr key={row.key}><td>{row.category}</td><td>{row.name}</td><td>{row.variant}</td><td>{row.quantity}</td><td>{row.prQuantity}</td><td>{row.stockQuantity}</td><td>{money(row.revenueTwd,'TWD',language)}</td><td>{money(row.revenueJpy,'JPY',language)}</td></tr>)}</tbody></table></div> : <p className="muted">{t('目前範圍沒有符合分類的銷售紀錄。','選択範囲に該当するカテゴリの売上記録はありません。')}</p>}
      <h3>{t('目前剩餘庫存（所有在售商品）','現在の在庫（販売中の商品）')}</h3>
      {activeProducts.map(p => <div className="stock-row" key={p.id}><span>{p.name}／{p.variant}</span><strong>{p.stock}</strong></div>)}
      <p className="hint">{t('營業額按訂單實際幣別分開計算，不會將台幣與日幣直接相加。選擇「全部活動」時會合併所有活動訂單；CSV 也會依此範圍匯出。','売上は注文の通貨ごとに集計し、台湾ドルと日本円を合算しません。「すべてのイベント」を選ぶと全イベントの注文を集計し、CSVも同じ範囲で出力します。')}</p>
    </section>}

    {tab === 'closeout' && <section className="panel closeout-panel">
      <div className="section-heading"><div><h2>{t('活動收攤對帳','イベント精算')}</h2><p className="panel-subtitle">{t('一場活動一份對帳，不按每天切分。請在該場活動結束後清點現金。', 'イベントごとに1回精算します。日付ごとには分けず、イベント終了後に現金を数えてください。')}</p></div></div>
      <label className="form-field closeout-event-select">{t('選擇要結算的活動場次','精算するイベント')}<select value={closeoutEventId} onChange={e=>setCloseoutEventId(e.target.value)} required><option value="">{t('請選擇活動','イベントを選択')}</option>{events.map(event=><option key={event.id} value={event.id}>{event.name}{event.eventDate ? ` · ${event.eventDate}` : ''}</option>)}</select></label>
      {selectedCloseoutEvent && <>
        <div className="closeout-event-meta"><strong>{selectedCloseoutEvent.name}</strong><span>{[selectedCloseoutEvent.eventDate, selectedCloseoutEvent.location].filter(Boolean).join(' · ') || t('尚未設定活動日期／地點','イベント日時・場所は未設定')}</span></div>
        <div className="section-heading"><div><h3>{t('現金流量摘要','現金内訳')}</h3><p className="panel-subtitle">{t('只統計此活動的訂單；非現金付款不計入現金抽屜。','このイベントの注文のみを集計します。現金以外の支払いは現金残高に含めません。')}</p></div></div>
        <div className="stats stats-four closeout-summary-stats">
          <div><small>{t('台幣現金銷售','台湾ドル現金売上')}</small><strong>{money(closeoutTwd.sales,'TWD',language)}</strong></div>
          <div><small>{t('台幣現金退款','台湾ドル現金返金')}</small><strong>{money(closeoutTwd.refunds,'TWD',language)}</strong></div>
          <div><small>{t('日幣現金銷售','日本円現金売上')}</small><strong>{money(closeoutJpy.sales,'JPY',language)}</strong></div>
          <div><small>{t('日幣現金退款','日本円現金返金')}</small><strong>{money(closeoutJpy.refunds,'JPY',language)}</strong></div>
          <div><small>{t('台幣收銀現金支出','TWD現金支出')}</small><strong>{money(closeoutTwd.cashExpenses,'TWD',language)}</strong></div>
          <div><small>{t('日幣收銀現金支出','JPY現金支出')}</small><strong>{money(closeoutJpy.cashExpenses,'JPY',language)}</strong></div>
          <div><small>{t('台幣非現金銷售（參考）','TWD非現金売上（参考）')}</small><strong>{money(closeoutTwd.nonCashSales,'TWD',language)}</strong></div>
          <div><small>{t('日幣非現金銷售（參考）','JPY非現金売上（参考）')}</small><strong>{money(closeoutJpy.nonCashSales,'JPY',language)}</strong></div>
        </div>
        <form className="closeout-form" onSubmit={saveEventCloseoutRecord}>
          <h3>{t('清點與找差額','現金の実査と差額')}</h3>
          <div className="closeout-currency-block">
            <div className="closeout-currency-heading"><strong>NTD · 台幣</strong><span>{t('只填實際留在收銀抽屜的現金','現金ドロワーに実際に残っている金額')}</span></div>
            <div className="form-field-row">
              <label className="form-field">{t('開場備用金','開始時の釣銭準備金')}<input type="number" inputMode="numeric" min="0" step="1" required value={closeoutForm.openingCashTwd} onChange={e=>setCloseoutForm(old=>({...old,openingCashTwd:e.target.value}))} /></label>
              <label className="form-field">{t('實際清點現金','実際に数えた現金')}<input type="number" inputMode="numeric" min="0" step="1" required value={closeoutForm.countedCashTwd} onChange={e=>setCloseoutForm(old=>({...old,countedCashTwd:e.target.value}))} placeholder="0" /></label>
            </div>
            <div className="closeout-calc-row"><span>{t('預估應有現金','計算上の現金残高')}</span><strong>{money(expectedCashTwdValue,'TWD',language)}</strong></div>
            <div className={`closeout-calc-row ${varianceCashTwdValue !== null && varianceCashTwdValue !== 0 ? 'closeout-variance-different' : ''}`}><span>{t('差額（實際－預估）','差額（実際－予測）')}</span><strong>{varianceCashTwdValue === null ? '—' : `${varianceCashTwdValue > 0 ? '+' : ''}${money(varianceCashTwdValue,'TWD',language)}`}</strong></div>
            <small className="field-hint">{t(`開場金 ${money(openingCashTwdValue,'TWD',language)} + 現金銷售 ${money(closeoutTwd.sales,'TWD',language)} − 現金退款 ${money(closeoutTwd.refunds,'TWD',language)} − 由收銀現金支付的支出 ${money(closeoutTwd.cashExpenses,'TWD',language)}`, `開始残高 ${money(openingCashTwdValue,'TWD',language)} + 現金売上 ${money(closeoutTwd.sales,'TWD',language)} − 現金返金 ${money(closeoutTwd.refunds,'TWD',language)} − 現金支出 ${money(closeoutTwd.cashExpenses,'TWD',language)}`)}</small>
          </div>
          <div className="closeout-currency-block">
            <div className="closeout-currency-heading"><strong>JPY · 日幣</strong><span>{t('台幣與日幣分開清點，不換算混加','台湾ドルと日本円は別々に数え、換算して合算しません')}</span></div>
            <div className="form-field-row">
              <label className="form-field">{t('開場備用金','開始時の釣銭準備金')}<input type="number" inputMode="numeric" min="0" step="1" required value={closeoutForm.openingCashJpy} onChange={e=>setCloseoutForm(old=>({...old,openingCashJpy:e.target.value}))} /></label>
              <label className="form-field">{t('實際清點現金','実際に数えた現金')}<input type="number" inputMode="numeric" min="0" step="1" required value={closeoutForm.countedCashJpy} onChange={e=>setCloseoutForm(old=>({...old,countedCashJpy:e.target.value}))} placeholder="0" /></label>
            </div>
            <div className="closeout-calc-row"><span>{t('預估應有現金','計算上の現金残高')}</span><strong>{money(expectedCashJpyValue,'JPY',language)}</strong></div>
            <div className={`closeout-calc-row ${varianceCashJpyValue !== null && varianceCashJpyValue !== 0 ? 'closeout-variance-different' : ''}`}><span>{t('差額（實際－預估）','差額（実際－予測）')}</span><strong>{varianceCashJpyValue === null ? '—' : `${varianceCashJpyValue > 0 ? '+' : ''}${money(varianceCashJpyValue,'JPY',language)}`}</strong></div>
            <small className="field-hint">{t(`開場金 ${money(openingCashJpyValue,'JPY',language)} + 現金銷售 ${money(closeoutJpy.sales,'JPY',language)} − 現金退款 ${money(closeoutJpy.refunds,'JPY',language)} − 由收銀現金支付的支出 ${money(closeoutJpy.cashExpenses,'JPY',language)}`, `開始残高 ${money(openingCashJpyValue,'JPY',language)} + 現金売上 ${money(closeoutJpy.sales,'JPY',language)} − 現金返金 ${money(closeoutJpy.refunds,'JPY',language)} − 現金支出 ${money(closeoutJpy.cashExpenses,'JPY',language)}`)}</small>
          </div>
          <label className="form-field">{t('收攤備註（選填）','精算メモ（任意）')}<textarea rows={3} maxLength={500} value={closeoutForm.note} onChange={e=>setCloseoutForm(old=>({...old,note:e.target.value}))} placeholder={t('例如：現金差額原因、交接事項','例：現金差額の理由、引き継ぎ事項')} /></label>
          {existingCloseout && <p className="report-warning">{t(`上次記錄：${new Date(existingCloseout.closedAt).toLocaleString(language)}；目前${existingCloseout.synced === false ? '尚未同步雲端' : '已保存'}。再次儲存會以目前清點結果更新本場紀錄。`, `前回記録：${new Date(existingCloseout.closedAt).toLocaleString(language)}。再保存すると今回の内容で更新します。`)}</p>}
          <button type="submit" className="primary" disabled={closeoutBusy}>{closeoutBusy ? t('保存中…','保存中…') : existingCloseout ? t('更新本場收攤對帳','このイベントの精算を更新') : t('完成本場收攤對帳','このイベントの精算を保存')}</button>
        </form>
        <p className="hint">{t('只有在支出表勾選「由本場收銀現金支付」的項目才會從預估現金扣除。活動報名費與一般非現金支出不會自動從抽屜扣除。此對帳是每場活動一份，不是每日報表。', '経費で「イベントの現金から支払い」を選択したものだけ、予測現金から差し引きます。参加費や通常の非現金経費は自動では差し引きません。日次ではなくイベントごとの精算です。')}</p>
      </>}
      {!selectedCloseoutEvent && <p className="muted">{t('目前沒有活動，請先到活動管理新增場次。','イベントがありません。イベント管理で作成してください。')}</p>}
    </section>}

    {tab === 'backup' && <section className="panel backup-panel">
      <div className="section-heading"><div><h2>{t('資料備份與還原','データのバックアップと復元')}</h2><p className="panel-subtitle">{t('包含商品、活動、訂單、庫存異動、支出、活動收攤對帳與本機商品照片。','商品、イベント、注文、在庫履歴、経費、イベント精算、端末内の商品画像を含みます。')}</p></div></div>
      <div className="backup-cards">
        <section className="backup-card"><div className="backup-card-icon"><span>↓</span></div><h3>{t('下載完整備份','完全バックアップをダウンロード')}</h3><p>{t('線上且已登入時，先下載最新雲端資料再打包成 JSON。若離線，則會建立本機快照。請定期將備份檔存到電腦或外接硬碟。','オンラインでログイン済みの場合、最新のクラウドデータを取得してJSONに保存します。オフライン時は端末のスナップショットです。定期的にPCや外付けドライブへ保存してください。')}</p><button className="primary" onClick={() => void exportBackupFile()} disabled={backupBusy}>{backupBusy ? t('準備備份中…','バックアップ作成中…') : t('下載備份 JSON','バックアップJSONをダウンロード')}</button></section>
        <section className="backup-card"><div className="backup-card-icon"><span>↑</span></div><h3>{t('從備份還原','バックアップから復元')}</h3><p>{t('以安全合併方式還原：只補回缺少的 ID，不會刪除或覆寫現有紀錄。雲端模式會先透過安全資料庫函式合併雲端缺少的資料。','安全な統合方式で復元します。不足しているIDのみを追加し、既存データは削除・上書きしません。クラウドでは安全なDB関数で不足データを追加します。')}</p><input ref={backupFileInputRef} className="backup-file-input" type="file" accept=".json,application/json" aria-label={t('選擇 SOFUBI POS JSON 備份','SOFUBI POS JSONバックアップを選択')} onChange={e=>{ const file=e.target.files?.[0]; if(file) void restoreBackupFile(file) }} /><button className="secondary" onClick={() => backupFileInputRef.current?.click()} disabled={restoreBusy}>{restoreBusy ? t('檢查備份中…','バックアップ確認中…') : t('選擇備份檔 JSON','バックアップJSONを選択')}</button></section>
      </div>
      {backupStatus && <div className="backup-status" role="status">{backupStatus}</div>}
      <div className="backup-safety-notes"><h3>{t('重要提醒','重要な注意')}</h3><ul><li>{t('備份檔可能包含本機商品照片，請像保存銷售資料一樣妥善保管。', 'バックアップには商品画像が含まれる場合があります。売上データと同様に安全に保管してください。')}</li><li>{t('還原採取安全合併：既有同 ID 記錄不覆寫、任何資料不會自動刪除。需要覆蓋或清空資料時，請先手動備份並另行處理。', '復元は安全な統合です。同じIDの既存データは上書きせず、データも自動削除しません。上書きや全消去が必要な場合は、先に別途バックアップしてください。')}</li><li>{t('雲端還原需先執行本更新包的資料庫 migration，並使用已授權的 POS 帳號且保持連線。', 'クラウド復元には、この更新のDBマイグレーションを先に実行し、承認済みPOSアカウントでオンラインにしてください。')}</li><li>{t('備份檔不包含登入密碼、Supabase Secret Key 或 .env。部署固定 HTTPS 網址請依 ZIP 中的部署說明進行。', 'バックアップにはパスワード、Supabase Secret Key、.envは含まれません。固定HTTPS URLの設定はZIP内の導入ガイドを参照してください。')}</li></ul></div>
    </section>}

    <footer><span>{busy ? t('同步中…','同期中…') : supabase ? t('雲端同步已設定','クラウド同期設定済み') : t('本機模式：尚未設定雲端','ローカルモード：クラウド未設定')}</span><button className="text-button" onClick={() => void runSync()} disabled={busy || !online}>{t('立即同步','今すぐ同期')}</button></footer>

    {stockAdjustmentForm && (() => {
      const product = products.find(p => p.id === stockAdjustmentForm.productId)
      if (!product) return null
      return <div className="modal-backdrop" onClick={() => !stockAdjustmentBusy && setStockAdjustmentForm(null)}><section className="modal" onClick={e => e.stopPropagation()}>
        <div className="section-heading"><div><h2>{t('調整庫存','在庫調整')}</h2><p className="panel-subtitle">{product.name}／{product.variant}</p></div><button className="secondary" disabled={stockAdjustmentBusy} onClick={()=>setStockAdjustmentForm(null)}>{t('關閉','閉じる')}</button></div>
        <p className="muted">{t(`目前庫存：${product.stock} 件`,`現在の在庫：${product.stock} 個`)}</p>
        <form className="stock-adjustment-form" onSubmit={submitStockAdjustment}>
          <label className="form-field">{t('調整後庫存數量','調整後の在庫数')}<input type="number" min="0" step="1" required value={stockAdjustmentForm.newStock} onChange={e=>setStockAdjustmentForm(old=>old?({...old,newStock:e.target.value}):old)} /></label>
          <label className="form-field">{t('調整原因／備註','調整理由・メモ')}<textarea rows={3} required maxLength={300} value={stockAdjustmentForm.note} onChange={e=>setStockAdjustmentForm(old=>old?({...old,note:e.target.value}):old)} placeholder={t('例如：補貨 5 件、盤點少 1 件、瑕疵報廢','例：5個補充、棚卸差異、破損廃棄')} /></label>
          <p className="hint">{t('系統會保存調整前後的數量差與原因，並同步到其他裝置。','変更差分と理由を履歴に保存し、他の端末へ同期します。')}</p>
          <div className="product-form-actions"><button type="button" className="secondary" disabled={stockAdjustmentBusy} onClick={()=>setStockAdjustmentForm(null)}>{t('取消','キャンセル')}</button><button type="submit" className="primary" disabled={stockAdjustmentBusy}>{stockAdjustmentBusy?t('保存中…','保存中…'):t('確認調整','調整を保存')}</button></div>
        </form>
      </section></div>
    })()}

    {detail && <div className="modal-backdrop" onClick={() => setDetail(null)}><section className="modal" onClick={e => e.stopPropagation()}>
      <div className="section-heading"><h2>{t('訂單明細','注文詳細')}</h2><button className="secondary" onClick={() => setDetail(null)}>{t('關閉','閉じる')}</button></div>
      <p className="muted">{detail.eventName} · {new Date(detail.createdAt).toLocaleString(language)}</p>
      <p className="muted">訂單 ID：{detail.id}</p>
      <p className={`order-status status-${detail.status || 'completed'}`}>{t('訂單狀態：','注文状態：')}{orderStatusLabel(detail.status || 'completed', language)}</p>
      {detail.items.map((item, i) => <div className="stock-row" key={`${item.productId}-${i}`}><span>{item.name}／{item.variant}<small className="order-item-qty-detail">{t('一般購買','通常販売')} {item.paidQuantity ?? item.quantity} · {t('公關品','PR')} {item.prQuantity ?? 0} · {t('扣庫存','在庫減算')} {item.quantity}</small></span><strong>{money(item.lineTotal, detail.currency || 'TWD', language)}</strong></div>)}
      <div className="total"><span>{t(detail.payment, detail.payment === '信用卡' ? 'クレジットカード' : detail.payment === '電子支付' ? '電子決済' : '現金')}</span><strong>{money(detail.total, detail.currency || 'TWD', language)}</strong></div>
      {detail.cashReceived != null && <div className="receipt-detail-row"><span>{t('實收金額','お預かり金額')}</span><strong>{money(detail.cashReceived, detail.currency || 'TWD', language)}</strong></div>}
      {detail.changeDue != null && <div className="receipt-detail-row"><span>{t('找零','お釣り')}</span><strong>{money(detail.changeDue, detail.currency || 'TWD', language)}</strong></div>}
      {detail.reversedAt && <div className="reversal-note"><strong>{t('取消／退款時間','取消・返金日時')}：</strong>{new Date(detail.reversedAt).toLocaleString(language)}{detail.reversalNote ? <p>{detail.reversalNote}</p> : null}</div>}
      <p className="muted">{t('同步狀態：','同期状態：')}{detail.synced ? t('已同步','同期済み') : t('待同步','未同期')}</p>
      {(detail.status || 'completed') === 'completed' && <div className="order-reversal-controls"><label className="form-field">{t('取消／退款備註（選填）','取消・返金メモ（任意）')}<textarea rows={2} value={reversalNote} onChange={e=>setReversalNote(e.target.value)} maxLength={300} placeholder={t('例如：重複結帳、客人退貨','例：二重会計、返品')} /></label><p className="hint">{t('取消或全額退款都會將整筆訂單商品數量加回庫存；刷卡取消或實際退款仍需自行操作。','取消・全額返金では注文全商品の在庫を戻します。カード取消や実際の返金は別途行ってください。')}</p><div className="reversal-actions"><button className="secondary" disabled={reversalBusy} onClick={()=>void reverseOrder('cancelled')}>{reversalBusy?t('處理中…','処理中…'):t('取消訂單並恢復庫存','注文取消・在庫を戻す')}</button><button className="danger-button" disabled={reversalBusy} onClick={()=>void reverseOrder('refunded')}>{reversalBusy?t('處理中…','処理中…'):t('記錄全額退款','全額返金を記録')}</button></div></div>}
    </section></div>}
  </main>
}
