import { openDB, type DBSchema } from 'idb'
import type { EventCloseout, EventExpense, EventRecord, Order, Product, StockMovement } from './types'

interface PosDB extends DBSchema {
  products: { key: string; value: Product }
  events: { key: string; value: EventRecord }
  orders: { key: string; value: Order; indexes: { 'by-event': string; 'by-created': string } }
  movements: { key: string; value: StockMovement; indexes: { 'by-order': string } }
  expenses: { key: string; value: EventExpense; indexes: { 'by-event': string; 'by-created': string } }
  closeouts: { key: string; value: EventCloseout; indexes: { 'by-updated': string } }
}

// Upgrade earlier installations without clearing existing stores or records.
const dbPromise = openDB<PosDB>('sofubi-pos-db', 3, {
  upgrade(db) {
    if (!db.objectStoreNames.contains('products')) db.createObjectStore('products', { keyPath: 'id' })
    if (!db.objectStoreNames.contains('events')) db.createObjectStore('events', { keyPath: 'id' })
    if (!db.objectStoreNames.contains('orders')) {
      const orders = db.createObjectStore('orders', { keyPath: 'id' })
      orders.createIndex('by-event', 'eventId')
      orders.createIndex('by-created', 'createdAt')
    }
    if (!db.objectStoreNames.contains('movements')) {
      const movements = db.createObjectStore('movements', { keyPath: 'id' })
      movements.createIndex('by-order', 'orderId')
    }
    if (!db.objectStoreNames.contains('expenses')) {
      const expenses = db.createObjectStore('expenses', { keyPath: 'id' })
      expenses.createIndex('by-event', 'eventId')
      expenses.createIndex('by-created', 'createdAt')
    }
    if (!db.objectStoreNames.contains('closeouts')) {
      const closeouts = db.createObjectStore('closeouts', { keyPath: 'eventId' })
      closeouts.createIndex('by-updated', 'updatedAt')
    }
  }
})

export async function allProducts() { return (await dbPromise).getAll('products') }
export async function saveProduct(p: Product) { return (await dbPromise).put('products', p) }
export async function allEvents() { return (await dbPromise).getAll('events') }
export async function saveEvent(e: EventRecord) { return (await dbPromise).put('events', e) }
export async function allOrders() { return (await dbPromise).getAllFromIndex('orders', 'by-created') }
export async function saveOrder(o: Order) { return (await dbPromise).put('orders', o) }
export async function allMovements() { return (await dbPromise).getAll('movements') }
export async function saveMovement(m: StockMovement) { return (await dbPromise).put('movements', m) }
export async function allExpenses() { return (await dbPromise).getAllFromIndex('expenses', 'by-created') }
export async function saveExpense(e: EventExpense) { return (await dbPromise).put('expenses', e) }
export async function allCloseouts() { return (await dbPromise).getAll('closeouts') }
export async function saveCloseout(c: EventCloseout) { return (await dbPromise).put('closeouts', c) }

// Local-only mode: write stock, order and movements in one IndexedDB transaction.
export async function commitSale(order: Order, updatedProducts: Product[], movements: StockMovement[]) {
  const db = await dbPromise
  const tx = db.transaction(['orders', 'products', 'movements'], 'readwrite')
  await tx.objectStore('orders').put(order)
  for (const product of updatedProducts) await tx.objectStore('products').put(product)
  for (const movement of movements) await tx.objectStore('movements').put(movement)
  await tx.done
}

export async function commitInventoryAdjustment(product: Product, movement: StockMovement) {
  const db = await dbPromise
  const tx = db.transaction(['products', 'movements'], 'readwrite')
  await tx.objectStore('products').put(product)
  await tx.objectStore('movements').put(movement)
  await tx.done
}

export async function commitOrderReversal(order: Order, updatedProducts: Product[], movements: StockMovement[]) {
  const db = await dbPromise
  const tx = db.transaction(['orders', 'products', 'movements'], 'readwrite')
  await tx.objectStore('orders').put(order)
  for (const product of updatedProducts) await tx.objectStore('products').put(product)
  for (const movement of movements) await tx.objectStore('movements').put(movement)
  await tx.done
}


export interface PosBackupBundle {
  format: 'sofubi-pos-backup'
  version: 1
  exportedAt: string
  source: 'cloud+local' | 'local-only'
  products: Product[]
  events: EventRecord[]
  orders: Order[]
  movements: StockMovement[]
  expenses: EventExpense[]
  closeouts: EventCloseout[]
}

/**
 * Safe merge restore: never overwrites existing records or removes anything.
 * Missing records are restored, and local-only product photos are filled only when no photo exists.
 */
export async function mergeBackupRecords(bundle: PosBackupBundle) {
  const db = await dbPromise
  const tx = db.transaction(['products', 'events', 'orders', 'movements', 'expenses', 'closeouts'], 'readwrite')
  const counts = { products: 0, events: 0, orders: 0, movements: 0, expenses: 0, closeouts: 0, photosRestored: 0 }

  for (const item of bundle.products) {
    const store = tx.objectStore('products')
    const existing = await store.get(item.id)
    if (!existing) { await store.put(item); counts.products++ }
    else if (!existing.photo && item.photo) { await store.put({ ...existing, photo: item.photo }); counts.photosRestored++ }
  }
  for (const item of bundle.events) { const store=tx.objectStore('events'); if (!(await store.get(item.id))) { await store.put(item); counts.events++ } }
  for (const item of bundle.orders) { const store=tx.objectStore('orders'); if (!(await store.get(item.id))) { await store.put(item); counts.orders++ } }
  for (const item of bundle.movements) { const store=tx.objectStore('movements'); if (!(await store.get(item.id))) { await store.put(item); counts.movements++ } }
  for (const item of bundle.expenses) { const store=tx.objectStore('expenses'); if (!(await store.get(item.id))) { await store.put(item); counts.expenses++ } }
  for (const item of bundle.closeouts) { const store=tx.objectStore('closeouts'); if (!(await store.get(item.eventId))) { await store.put(item); counts.closeouts++ } }
  await tx.done
  return counts
}
