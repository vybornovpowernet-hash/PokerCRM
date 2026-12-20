import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getDb, initDb, resetDbForTests, setDbForTests } from '../src/db.js'
import { createRoom } from '../src/services/rooms.js'
import { recomputeRoomBalances, upsertBalance } from '../src/services/balances.js'
import { upsertRate } from '../src/services/rates/storage.js'
import { replaceDayTournaments, reconcileDay, saveDayBatch, writeoffRemainder } from '../src/services/tournaments.js'
import { sessionsInRange } from '../src/services/sessions.js'
import type { TournamentImportInput } from '../src/services/tournaments.js'

let room: number

const D1 = '2026-09-10'
const D2 = '2026-09-11'
const D3 = '2026-09-12'

beforeEach(() => {
  setDbForTests(initDb(':memory:'))
  room = createRoom({
    name: 'PokerDom',
    cashCurrency: 'RUB',
    tournamentCurrency: 'RUB',
    rateSource: 'pokerdom'
  }).id
  upsertRate(D1, 'USD', 'RUB', 90 * 10_000, 'pokerdom')
  upsertRate(D2, 'USD', 'RUB', 80 * 10_000, 'pokerdom')
  upsertRate(D3, 'USD', 'RUB', 100 * 10_000, 'pokerdom')
})

afterEach(() => resetDbForTests())

function setup(finalBalance: number) {
  upsertBalance(room, D1, 0, 'RUB')
  replaceDayTournaments(room, D2, [{ buyin: 500_00, result: 1500_00, currency: 'RUB' }])
  replaceDayTournaments(room, D3, [{ buyin: 500_00, result: 2500_00, currency: 'RUB' }])
  upsertBalance(room, D3, finalBalance, 'RUB')
  recomputeRoomBalances(room)
}

const imported = (id: number, date: string, result: number): TournamentImportInput => ({
  tournamentId: id,
  name: `Импорт ${id}`,
  date,
  buyin: 500_00,
  result,
  rank: 4,
  entrants: 90,
  currency: 'RUB'
})

function casinoRows() {
  return getDb()
    .prepare("SELECT id, amount, date, writeoff, writeoff_reason FROM transactions WHERE room_id = ? AND type = 'casino' ORDER BY id")
    .all(room) as unknown as { id: number; amount: number; date: string; writeoff: number; writeoff_reason: string | null }[]
}

describe('многодневная сверка (A, M] при пропущенных снимках баланса', () => {
  it('сверяет итоговый ручной день по всему окну, а не только по турнирам этого дня', () => {
    setup(3000_00)

    const intermediate = reconcileDay(room, D2)
    expect(intermediate.blank).toMatch(/ручного баланса/)

    const final = reconcileDay(room, D3)
    expect(final.blank).toBeNull()
    // 1000 RUB @ 80 + 2000 RUB @ 100 would be $32.50; the honest window
    // converts the whole 3000 RUB balance delta at the measurement day's rate.
    expect(final.tournamentProfitUsd).toBe(3000)
    expect(final.sessionProfitUsd).toBe(3000)
    expect(final.remainderUsd).toBe(0)
    expect(final.flagged).toBe(false)
  })

  it('не задваивает pokerProfitUsd в «Сессиях» и не показывает ложное расхождение', () => {
    setup(3000_00)

    const days = sessionsInRange(D1, D3)
    expect(days.map((d) => d.date)).toEqual([D1, D2, D3])
    const byDate = new Map(days.map((d) => [d.date, d]))
    expect(byDate.get(D2)!.rooms[0]!.pokerProfitUsd).toBe(0)
    expect(byDate.get(D3)!.rooms[0]!.pokerProfitUsd).toBe(3000)
    expect(days.reduce((sum, d) => sum + (d.totalUsd ?? 0), 0)).toBe(3000)
  })

  it('списывает остаток окна одной строкой и не сдвигает ручной баланс', () => {
    setup(4000_00)
    const before = getDb().prepare('SELECT amount FROM balance_entries WHERE room_id = ? AND date = ?').get(room, D3) as { amount: number }

    const closed = writeoffRemainder(room, D3)
    expect(closed.remainderUsd).toBe(0)
    expect(casinoRows()).toEqual([expect.objectContaining({ amount: 10_00, date: D3, writeoff: 1 })])
    const after = getDb().prepare('SELECT amount FROM balance_entries WHERE room_id = ? AND date = ?').get(room, D3) as { amount: number }
    expect(after.amount).toBe(before.amount)
  })

  it('ревизует существующую системную строку writeoff=1 при ретро-импорте, не создавая вторую', () => {
    setup(4000_00)
    writeoffRemainder(room, D3)
    const [original] = casinoRows()
    expect(original?.amount).toBe(10_00)

    saveDayBatch(room, D3, [{ buyin: 500_00, result: 2500_00, currency: 'RUB' }], [imported(700_001, D2, 1000_00)])

    const rows = casinoRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.id).toBe(original!.id)
    expect(rows[0]!.amount).toBe(5_00)
    expect(reconcileDay(room, D3).remainderUsd).toBe(0)
    expect(reconcileDay(room, D3).flagged).toBe(false)
  })

  it('удаляет системную строку, когда ретро-импорт полностью объясняет остаток', () => {
    setup(4000_00)
    writeoffRemainder(room, D3)

    saveDayBatch(room, D3, [{ buyin: 500_00, result: 2500_00, currency: 'RUB' }], [imported(700_002, D2, 1500_00)])

    expect(casinoRows()).toHaveLength(0)
    expect(reconcileDay(room, D3).remainderUsd).toBe(0)
  })
})
