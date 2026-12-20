import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getDb, initDb, resetDbForTests, setDbForTests } from '../src/db.js'
import { createRoom } from '../src/services/rooms.js'
import { getBalance, recomputeRoomBalances, upsertBalance } from '../src/services/balances.js'
import { createTransaction } from '../src/services/funds.js'
import { saveAck } from '../src/services/reconcileAcks.js'
import { replaceDayTournaments } from '../src/services/tournaments.js'
import { backfillReconcileModes } from '../src/services/tournaments.js'

const D0 = '2026-10-31'
const D1 = '2026-11-01'
const D2 = '2026-11-02'

const usdRoom = (name: string) => createRoom({ name, cashCurrency: 'USD', tournamentCurrency: 'USD' }).id

beforeEach(() => {
  setDbForTests(initDb(':memory:'))
})

afterEach(() => resetDbForTests())

describe('backfill reconcile_mode (v35)', () => {
  it('сохраняет legacy для чистых/списанных/принятых дней, оставляет window только для legacy-flagged + window-clean', () => {
    // A: старый чистый день без турниров
    const clean = usdRoom('Clean')
    upsertBalance(clean, D0, 100_00, 'USD')
    upsertBalance(clean, D1, 100_00, 'USD')

    // B: PokerDom-подобный день — old day flagged, окно чистое → window
    const pokerdom = usdRoom('PokerDomLike')
    upsertBalance(pokerdom, D0, 0, 'USD')
    replaceDayTournaments(pokerdom, D1, [{ buyin: 5_00, result: 15_00, currency: 'USD' }])
    recomputeRoomBalances(pokerdom)
    upsertBalance(pokerdom, D2, 10_00, 'USD')
    recomputeRoomBalances(pokerdom)

    // C: старый чистый день с промежуточным турниром (окно бы его разломило) → legacy
    const cleanWithTournament = usdRoom('CleanWithTournament')
    upsertBalance(cleanWithTournament, D0, 0, 'USD')
    replaceDayTournaments(cleanWithTournament, D1, [{ buyin: 5_00, result: 15_00, currency: 'USD' }])
    recomputeRoomBalances(cleanWithTournament)
    upsertBalance(cleanWithTournament, D2, 0, 'USD')
    recomputeRoomBalances(cleanWithTournament)

    // D: старый принятый ack, который окно бы сломало → legacy
    const acked = usdRoom('Acked')
    upsertBalance(acked, D0, 0, 'USD')
    replaceDayTournaments(acked, D1, [{ buyin: 5_00, result: 15_00, currency: 'USD' }])
    recomputeRoomBalances(acked)
    upsertBalance(acked, D2, 1_00, 'USD')
    recomputeRoomBalances(acked)
    saveAck(acked, D2, 100, 'старый остаток')

    // E: оба флага → legacy
    const bothFlagged = usdRoom('BothFlagged')
    upsertBalance(bothFlagged, D0, 0, 'USD')
    replaceDayTournaments(bothFlagged, D1, [{ buyin: 5_00, result: 15_00, currency: 'USD' }])
    recomputeRoomBalances(bothFlagged)
    upsertBalance(bothFlagged, D2, 5_00, 'USD')
    recomputeRoomBalances(bothFlagged)

    const db = getDb()
    // состояние после миграции v35: все существующие manual уже помечены legacy_day,
    // миграция выставила pending-маркер для одноразового прохода
    db.prepare("UPDATE balance_entries SET reconcile_mode = 'legacy_day' WHERE source = 'manual'").run()
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('reconcile_mode_backfill_pending', '1', datetime('now'))").run()

    const result = backfillReconcileModes()
    expect(result).toMatchObject({ skipped: false, total: 10, legacy: 9, window: 1 })

    expect(getBalance(clean, D1)?.reconcileMode).toBe('legacy_day')
    expect(getBalance(pokerdom, D2)?.reconcileMode).toBe('window')
    expect(getBalance(cleanWithTournament, D2)?.reconcileMode).toBe('legacy_day')
    expect(getBalance(acked, D2)?.reconcileMode).toBe('legacy_day')
    expect(getBalance(bothFlagged, D2)?.reconcileMode).toBe('legacy_day')

    // маркер удалён, повторный вызов — no-op и не откатывает window-день
    expect(db.prepare("SELECT value FROM settings WHERE key = 'reconcile_mode_backfill_pending'").get()).toBeUndefined()
    expect(backfillReconcileModes()).toMatchObject({ skipped: true, total: 0 })
    expect(getBalance(pokerdom, D2)?.reconcileMode).toBe('window')
  })

  it('upsertBalance сохраняет режим существующей manual-строки, но ставит window новой manual и при auto → manual', () => {
    const room = usdRoom('Upsert')
    upsertBalance(room, D1, 100_00, 'USD')
    expect(getBalance(room, D1)?.reconcileMode).toBe('window')

    getDb().prepare("UPDATE balance_entries SET reconcile_mode = 'legacy_day' WHERE room_id = ? AND date = ?").run(room, D1)
    upsertBalance(room, D1, 200_00, 'USD')
    expect(getBalance(room, D1)?.reconcileMode).toBe('legacy_day')

    createTransaction({ roomId: room, type: 'deposit', amount: 10_00, fee: 0, currency: 'USD', direction: 'in', date: D2 })
    recomputeRoomBalances(room)
    expect(getBalance(room, D2)).toMatchObject({ source: 'auto' })
    getDb().prepare("UPDATE balance_entries SET reconcile_mode = 'legacy_day' WHERE room_id = ? AND date = ? AND source = 'auto'").run(room, D2)
    upsertBalance(room, D2, 10_00, 'USD')
    expect(getBalance(room, D2)).toMatchObject({ source: 'manual', reconcileMode: 'window' })
  })
})
