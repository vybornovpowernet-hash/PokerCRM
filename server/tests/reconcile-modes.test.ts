import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getDb, initDb, resetDbForTests, setDbForTests } from '../src/db.js'
import { createRoom } from '../src/services/rooms.js'
import { getBalance, recomputeRoomBalances, upsertBalance } from '../src/services/balances.js'
import { createTransaction } from '../src/services/funds.js'
import { setRateOverride } from '../src/services/rates/overrides.js'
import { upsertRate } from '../src/services/rates/storage.js'
import {
  previewDayReconcile,
  reconcileDay,
  replaceDayTournaments,
  saveDayBatch,
  writeoffRemainder
} from '../src/services/tournaments.js'
import { reconcileSpan, sessionsInRange } from '../src/services/sessions.js'

const D0 = '2026-10-31'
const D1 = '2026-11-01'
const D2 = '2026-11-02'
const D3 = '2026-11-03'

beforeEach(() => {
  setDbForTests(initDb(':memory:'))
})

afterEach(() => resetDbForTests())

const usdRoom = (name = 'Room') =>
  createRoom({ name, cashCurrency: 'USD', tournamentCurrency: 'USD' }).id

describe('оконная модель: активация и границы', () => {
  it('не включает окно без промежуточных турниров (Bybit/CoinPoker-подобный auto-день)', () => {
    const room = usdRoom('Bybit')
    const wallet = usdRoom('Wallet')
    createTransaction({ roomId: room, type: 'deposit', amount: 100_00, fee: 0, currency: 'USD', direction: 'in', date: D1 })
    createTransaction({ roomId: room, type: 'transfer', amount: 40_00, fee: 1_00, currency: 'USD', destinationRoomId: wallet, date: D1 })
    recomputeRoomBalances(room)
    expect(getBalance(room, D1)).toMatchObject({ source: 'auto', amount: 59_00 })

    upsertBalance(room, D2, 59_00, 'USD')
    recomputeRoomBalances(room)

    expect(reconcileSpan(room, D2).active).toBe(false)
    const rec = reconcileDay(room, D2)
    expect(rec.multiDay).toBe(false)
    expect(rec.remainderUsd).toBe(0)
    expect(rec.flagged).toBe(false)
  })

  it('при anchor === null берёт потоки от начала истории и сходится с турниром на auto-дне', () => {
    const room = usdRoom('CoinPoker')
    createTransaction({ roomId: room, type: 'deposit', amount: 100_00, fee: 0, currency: 'USD', direction: 'in', date: D1 })
    replaceDayTournaments(room, D2, [{ buyin: 10_00, result: 30_00, currency: 'USD' }])
    recomputeRoomBalances(room)
    expect(getBalance(room, D1)).toMatchObject({ source: 'auto', amount: 100_00 })

    upsertBalance(room, D3, 120_00, 'USD')
    recomputeRoomBalances(room)

    expect(reconcileSpan(room, D3)).toEqual({ active: true, from: null, to: D3 })
    const rec = reconcileDay(room, D3)
    expect(rec.multiDay).toBe(true)
    expect(rec.spanFrom).toBeNull()
    expect(rec.tournamentProfitUsd).toBe(20_00)
    expect(rec.sessionProfitUsd).toBe(20_00)
    expect(rec.remainderUsd).toBe(0)
    expect(rec.flagged).toBe(false)
  })

  it('даёт 0-центовый паритет с recomputeRoomBalances на transfer/fee/dest_amount и смене валюты', () => {
    const room = createRoom({ name: 'Multi', cashCurrency: 'RUB', tournamentCurrency: 'RUB' }).id
    const eurSender = createRoom({ name: 'EUR sender', cashCurrency: 'EUR', tournamentCurrency: 'EUR' }).id
    const usdSender = createRoom({ name: 'USD sender', cashCurrency: 'USD', tournamentCurrency: 'USD' }).id
    upsertRate(D1, 'EUR', 'USD', 10_800, 'er-api')
    upsertRate(D1, 'USD', 'RUB', 900_000, 'pokerdom')
    // Ручной баланс ведётся в USD, а касса рума — RUB: старая промежуточная
    // конвертация через cash_currency расходилась с цепочкой auto-записей.
    setRateOverride(room, 'USD', 'RUB', 800_000)

    upsertBalance(room, D0, 0, 'USD')
    createTransaction({
      roomId: eurSender,
      type: 'transfer',
      amount: 100_00,
      fee: 0,
      currency: 'EUR',
      destinationRoomId: room,
      date: D1
    })
    createTransaction({
      roomId: room,
      type: 'transfer',
      amount: 20_00,
      fee: 1_00,
      currency: 'USD',
      destinationRoomId: usdSender,
      date: D1
    })
    createTransaction({
      roomId: room,
      type: 'deposit',
      amount: 800_00,
      fee: 0,
      currency: 'RUB',
      direction: 'in',
      date: D1
    })
    createTransaction({
      roomId: usdSender,
      type: 'transfer',
      amount: 100_00,
      fee: 0,
      currency: 'USD',
      destinationRoomId: room,
      destAmount: 850_00,
      date: D1
    })
    replaceDayTournaments(room, D1, [{ buyin: 5_00, result: 15_00, currency: 'USD' }])
    recomputeRoomBalances(room)
    const autoD1 = getBalance(room, D1)
    expect(autoD1).toMatchObject({ source: 'auto', amount: 107_63 })

    upsertBalance(room, D2, autoD1!.amount + 10_00, 'USD')
    recomputeRoomBalances(room)

    const rec = reconcileDay(room, D2)
    expect(rec.multiDay).toBe(true)
    expect(rec.sessionProfitUsd).toBe(10_00)
    expect(rec.tournamentProfitUsd).toBe(10_00)
    expect(rec.remainderUsd).toBe(0)
    expect(rec.flagged).toBe(false)
  })
})

describe('reconcile_mode: legacy_day защищает исторические дни', () => {
  it('reconcileDay, sessionsInRange и preview считают legacy_day по старой однодневной формуле', () => {
    const room = usdRoom('LegacyWindowCheck')
    upsertBalance(room, D0, 0, 'USD')
    createTransaction({ roomId: room, type: 'casino', amount: 50_00, fee: 0, currency: 'USD', date: D1 })
    replaceDayTournaments(room, D1, [{ buyin: 10_00, result: 20_00, currency: 'USD' }])
    recomputeRoomBalances(room)
    upsertBalance(room, D2, 50_00, 'USD')
    recomputeRoomBalances(room)
    expect(reconcileDay(room, D2).flagged).toBe(true)

    getDb().prepare("UPDATE balance_entries SET reconcile_mode = 'legacy_day' WHERE room_id = ? AND date = ?").run(room, D2)
    const legacy = reconcileDay(room, D2)
    expect(legacy.multiDay).toBe(false)
    expect(legacy.tournamentProfitUsd).toBe(0)
    expect(legacy.casinoUsd).toBe(0)
    expect(legacy.remainderUsd).toBe(0)
    expect(legacy.flagged).toBe(false)

    const day = sessionsInRange(D0, D2).find((d) => d.date === D2)
    expect(day?.rooms[0]).toMatchObject({ casinoUsd: 0, bonusUsd: 0, pokerProfitUsd: 0 })

    const preview = previewDayReconcile(room, D2, [], [])
    expect(preview.reconcile.tournamentProfitUsd).toBe(0)
    expect(preview.reconcile.remainderUsd).toBe(0)
    expect(preview.reconcile.multiDay).toBe(false)
  })

  it('D3-ревизия не переписывает writeoff=1 на legacy_day дне', () => {
    const room = usdRoom('LegacyWriteoff')
    upsertBalance(room, D0, 0, 'USD')
    upsertBalance(room, D2, 10_00, 'USD')
    getDb().prepare("UPDATE balance_entries SET reconcile_mode = 'legacy_day' WHERE room_id = ? AND date = ?").run(room, D2)
    const closed = writeoffRemainder(room, D2)
    expect(closed.remainderUsd).toBe(0)
    const [original] = getDb()
      .prepare("SELECT id, amount FROM transactions WHERE room_id = ? AND writeoff = 1 ORDER BY id")
      .all(room) as unknown as { id: number; amount: number }[]
    expect(original).toMatchObject({ amount: 10_00 })

    saveDayBatch(room, D1, [], [
      { tournamentId: 990_001, name: 'Retro', date: D1, buyin: 1_00, result: 6_00, rank: 1, entrants: 2, currency: 'USD' }
    ])

    const rows = getDb()
      .prepare("SELECT id, amount FROM transactions WHERE room_id = ? AND writeoff = 1 ORDER BY id")
      .all(room) as unknown as { id: number; amount: number }[]
    expect(rows).toEqual([{ id: original!.id, amount: 10_00 }])
    expect(reconcileDay(room, D2).remainderUsd).toBe(0)
  })
})
