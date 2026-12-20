import { HttpError } from '../lib/errors.js'
import { addDays, isValidDayKey } from '../lib/date.js'
import { getDb } from '../db.js'
import { getBalance, getBalanceBefore, flowsNativeRange, flowsUsdRange, roomFlowsUsd } from './balances.js'
import { convertCross, convertToUsd, withRateCache } from './rates/convert.js'
import { tournamentProfitUsd } from './tournamentProfit.js'
import type { TournamentProfitRow } from './tournamentProfit.js'
import { acksInRange, getAck } from './reconcileAcks.js'
import type { BalanceEntry, CashFlow, ReconcileMode } from './balances.js'

export interface RoomProfit {
  roomId: number
  roomName: string
  currency: string
  /** Where the day's balance came from: an absolute snapshot the user typed
   *  ('manual') or an interpolated carry-forward ('auto'). Reconciliation can
   *  only be trusted for 'manual' — see `computeReconcile`. */
  source: 'manual' | 'auto'
  /** `null` when the previous balance could not be converted into this entry's
   *  currency: the delta would mix units, so the day is not reconcilable. */
  delta: number | null
  flowInUsd: number
  flowOutUsd: number
  /** Balance-based session result: `delta − (in − out)`. Casino P&L and room
   *  bonuses are part of it (both shift the balance and are not external flows).
   *  Kept as the reconcile input (`R = S − T − X − B`) — do not repurpose it. */
  profitUsd: number | null
  /** Signed casino P&L of the day in USD (0 when none) — the part of the
   *  balance delta that is gaming, not poker, shown for reference in «Сессии». */
  casinoUsd: number
  /** Signed room bonuses of the day in USD (0 when none): rakeback, cashback,
   *  promotional credits. Money the room itself paid out, so it is neither a
   *  deposit from outside nor a tournament result — it leaves `pokerProfitUsd`
   *  and leaves the reconcile remainder explained, in its own line. */
  bonusUsd: number
  /** The residual the user explicitly accepted (`reconcile_acks`) and that still
   *  matches `profitUsd − tournaments − casinoUsd − bonusUsd`, in USD (0 when none).
   *  It is forgiven, not spent: excluded from `pokerProfitUsd`, never a casino row. */
  acknowledgedUsd: number
  /** Pure poker result: `profitUsd − casinoUsd − bonusUsd − acknowledgedUsd`. What
   *  the «Профит» column and the day/KPI totals display, so chips never masquerade
   *  as poker play, a room bonus never looks like a won tournament, and an
   *  accepted residual never shows up as a phantom loss. */
  pokerProfitUsd: number | null
  convertible: boolean
}

export interface SessionDay {
  date: string
  rooms: RoomProfit[]
  /** Pure-poker day total in USD (sum of `pokerProfitUsd`), null when no room is convertible. */
  totalUsd: number | null
}

const EMPTY_FLOW: CashFlow = { inUsd: 0, outUsd: 0, convertible: true }

/** Day profit of one room from an already-fetched previous balance and flows.
 *
 *  `tournamentUsd` and `ackRemainder` let the acknowledgment be re-validated
 *  here: the stored residual is only subtracted when it still equals
 *  `S − T − X − B`, exactly the same comparison `reconcileFromSession` makes. */
function buildRoomProfit(
  entry: BalanceEntry,
  prev: BalanceEntry | null,
  flows: CashFlow,
  casinoUsd: number,
  bonusUsd: number,
  tournamentUsd: number,
  ackRemainder: number | null
): RoomProfit {
  let prevAmount = prev ? prev.amount : 0
  let prevResolved = true
  if (prev && prev.currency !== entry.currency) {
    const converted = convertCross(prev.amount, prev.currency, entry.currency, entry.date, entry.roomId)
    if (converted === null) {
      prevResolved = false
    } else {
      prevAmount = converted
    }
  }
  const delta = prevResolved ? entry.amount - prevAmount : null
  const deltaUsd = delta === null ? null : convertToUsd(delta, entry.currency, entry.date, entry.roomId)
  const convertible = deltaUsd !== null && flows.convertible
  const profitUsd = convertible ? (deltaUsd as number) - (flows.inUsd - flows.outUsd) : null
  const remainderUsd = profitUsd !== null ? profitUsd - tournamentUsd - casinoUsd - bonusUsd : null
  const acknowledgedUsd = remainderUsd !== null && ackRemainder !== null && ackRemainder === remainderUsd ? remainderUsd : 0
  return {
    roomId: entry.roomId,
    roomName: entry.roomName,
    currency: entry.currency,
    source: entry.source,
    delta,
    flowInUsd: flows.inUsd,
    flowOutUsd: flows.outUsd,
    profitUsd,
    casinoUsd,
    bonusUsd,
    acknowledgedUsd,
    pokerProfitUsd: profitUsd !== null ? profitUsd - casinoUsd - bonusUsd - acknowledgedUsd : null,
    convertible
  }
}

type SignedType = 'casino' | 'bonus'

/**
 * Знаковые строки рума за день, в USD: `casino` — результат игры, `bonus` —
 * начисление рума (рейкбек, кэшбэк). Оба двигают баланс и оба не являются
 * внешним потоком, поэтому в сверке дня вычитаются отдельными членами.
 */
function signedUsdFor(type: SignedType, roomId: number, date: string): number {
  const rows = getDb()
    .prepare('SELECT amount, currency FROM transactions WHERE type = ? AND room_id = ? AND date = ?')
    .all(type, roomId, date) as unknown as { amount: number; currency: string }[]
  let total = 0
  for (const row of rows) {
    const usd = convertToUsd(row.amount, row.currency, date, roomId)
    if (usd !== null) total += usd
  }
  return total
}

/** Tournament profit of a room on a day, in USD — the `T` of `R = S − T − X − B`. */
function tournamentProfitFor(roomId: number, date: string): number {
  const rows = getDb()
    .prepare('SELECT room_id, date, buyin, result, currency FROM tournaments WHERE room_id = ? AND date = ?')
    .all(roomId, date) as unknown as { room_id: number; date: string; buyin: number; result: number; currency: string }[]
  return tournamentProfitUsd(
    rows.map((row) => ({ roomId: row.room_id, date: row.date, buyin: row.buyin, result: row.result, currency: row.currency }))
  )
}

/**
 * Which days a manual balance on `date` actually measures. When the immediately
 * preceding balance entry is an interpolated carry-forward, the snapshot spans
 * every day since the last *manual* anchor — not just its own calendar day.
 * Comparing only that day's tournaments would report the earlier games as a
 * phantom discrepancy. `from` is exclusive; an inactive span means a plain
 * single-day reconcile and keeps the old behaviour byte-for-byte.
 */
export interface ReconcileSpan {
  active: boolean
  from: string | null
  to: string
}

function lastManualDateBefore(roomId: number, date: string): string | null {
  const row = getDb()
    .prepare("SELECT MAX(date) AS date FROM balance_entries WHERE room_id = ? AND date < ? AND source = 'manual'")
    .get(roomId, date) as { date: string | null }
  return row.date
}

/**
 * Is there a tournament on a non-manual day strictly between the previous
 * manual anchor and `date`? Only those days need a multi-day window: auto
 * entries already carry all deposits, withdrawals, fees, casino and bonus
 * effects, so without an unmeasured tournament day the plain single-day
 * formula anchored at the previous entry is exact.
 */
function hasIntermediateTournament(roomId: number, anchor: string | null, date: string): boolean {
  const db = getDb()
  const sql = `SELECT 1 FROM tournaments t
    WHERE t.room_id = ? AND t.date < ? ${anchor === null ? '' : 'AND t.date > ?'}
      AND NOT EXISTS (
        SELECT 1 FROM balance_entries b
        WHERE b.room_id = t.room_id AND b.date = t.date AND b.source = 'manual'
      )
    LIMIT 1`
  const row = anchor === null ? db.prepare(sql).get(roomId, date) : db.prepare(sql).get(roomId, date, anchor)
  return row !== undefined
}

export function reconcileSpan(
  roomId: number,
  date: string,
  draftDates: readonly string[] = [],
  modeOverride?: ReconcileMode
): ReconcileSpan {
  const prev = getBalanceBefore(roomId, date)
  const entry = getBalance(roomId, date)
  const mode = modeOverride ?? (entry?.source === 'manual' ? entry.reconcileMode : 'window')
  if (mode === 'legacy_day') return { active: false, from: prev?.date ?? null, to: date }

  const anchor = lastManualDateBefore(roomId, date)
  const draftInside = draftDates.some((d) => d < date && (anchor === null || d > anchor))
  if (!draftInside && !hasIntermediateTournament(roomId, anchor, date)) {
    return { active: false, from: prev?.date ?? null, to: date }
  }
  return { active: true, from: anchor, to: date }
}

/** The balance anchor a multi-day span is measured from (null before the first snapshot). */
export function anchorBalanceAt(roomId: number, date: string | null): BalanceEntry | null {
  if (date === null) return null
  return (getDb()
    .prepare(
      `SELECT b.room_id AS roomId, r.name AS roomName, b.date, b.amount, b.currency, b.source, b.reconcile_mode AS reconcileMode
       FROM balance_entries b JOIN rooms r ON r.id = b.room_id
       WHERE b.room_id = ? AND b.date = ?`
    )
    .get(roomId, date) as BalanceEntry | undefined) ?? null
}

/** Sum min units of rows that happened on their own days into the target
 *  currency, then convert the total once at the measurement day's rate. Doing
 *  it per row would bake an FX drift into the residual: 1000 ₽ on an 80₽ day
 *  and 2000 ₽ on a 100₽ day are 3000 ₽ of real money, not $12.50 + $20. */
function totalAt(
  rows: readonly { amount: number; currency: string; date: string }[],
  target: string,
  date: string,
  roomId: number
): number {
  let native = 0
  for (const row of rows) {
    const units = convertCross(row.amount, row.currency, target, row.date, roomId)
    if (units !== null) native += units
  }
  return convertToUsd(native, target, date, roomId) ?? 0
}

/**
 * External flows of the whole span measured by `date`, expressed in USD at that
 * same day's rate. Summing native units first is what keeps a deposit booked on
 * an earlier day from masquerading as a rate-driven profit inside the window.
 */
export function windowFlows(roomId: number, span: ReconcileSpan, target: string, date: string): CashFlow {
  const start = span.active ? (span.from === null ? null : addDays(span.from, 1)) : date
  let inUnits = 0
  let outUnits = 0
  let convertible = true
  for (const flow of flowsNativeRange(start, date, target, [roomId]).values()) {
    inUnits += flow.inUsd
    outUnits += flow.outUsd
    if (!flow.convertible) convertible = false
  }
  const inUsd = convertToUsd(inUnits, target, date, roomId)
  const outUsd = convertToUsd(outUnits, target, date, roomId)
  return { inUsd: inUsd ?? 0, outUsd: outUsd ?? 0, convertible: convertible && inUsd !== null && outUsd !== null }
}

export interface WindowFacts {
  span: ReconcileSpan
  profit: RoomProfit | null
  rows: TournamentProfitRow[]
  tournamentUsd: number
  casinoUsd: number
  bonusUsd: number
  ackRemainder: number | null
}

/**
 * The single source of truth for what a reconcile compares: the session profit
 * of the measured day plus every tournament, casino row, room bonus and
 * acknowledgement in the span that balance covers. `sessions.ts` (the «Сессии»
 * tab) and `tournaments.ts` (popup preview, save, write-off, acknowledgement)
 * both read this, so a period can never be reconciled differently in one tab
 * than in another. Projected rows/session let a stateless preview model a save
 * that has not landed yet.
 */
export function windowFacts(
  roomId: number,
  date: string,
  override: { span?: ReconcileSpan; entry?: BalanceEntry | null; rows?: TournamentProfitRow[]; draftDates?: readonly string[] } = {}
): WindowFacts {
  const entry = override.entry !== undefined ? override.entry : getBalance(roomId, date)
  const mode: ReconcileMode = entry?.source === 'manual' ? entry.reconcileMode : 'window'
  const rawSpan = override.span ?? reconcileSpan(roomId, date, override.draftDates ?? [], mode)
  const span: ReconcileSpan = mode === 'legacy_day' ? { active: false, from: rawSpan.from, to: date } : rawSpan

  if (!span.active) {
    // Legacy days and ordinary single-day days use the old formula byte-for-byte:
    // previous entry delta, day flows, day tournaments/casino/bonus.
    const rows: TournamentProfitRow[] = (
      override.rows ??
      (
        getDb()
          .prepare('SELECT room_id, date, buyin, result, currency FROM tournaments WHERE room_id = ? AND date = ? ORDER BY date, id')
          .all(roomId, date) as unknown as {
          room_id: number
          date: string
          buyin: number
          result: number
          currency: string
        }[]
      ).map((r) => ({ roomId: r.room_id, date: r.date, buyin: r.buyin, result: r.result, currency: r.currency }))
    ).filter((r) => r.date === date)
    const profit = entry === null ? null : computeRoomProfit(entry)
    return {
      span,
      profit,
      rows,
      tournamentUsd: tournamentProfitUsd(rows),
      casinoUsd: profit ? profit.casinoUsd : signedUsdFor('casino', roomId, date),
      bonusUsd: profit ? profit.bonusUsd : signedUsdFor('bonus', roomId, date),
      ackRemainder: getAck(roomId, date)?.remainderUsd ?? null
    }
  }

  const target = entry?.currency ?? getBalance(roomId, date)?.currency ?? 'USD'
  const bounds = span.from === null
    ? { where: 'date <= ?', params: [date] }
    : { where: 'date > ? AND date <= ?', params: [span.from, date] }
  const rows: TournamentProfitRow[] = (override.rows ?? (
    getDb()
      .prepare(
        `SELECT room_id, date, buyin, result, currency FROM tournaments WHERE room_id = ? AND ${bounds.where} ORDER BY date, id`
      )
      .all(roomId, ...bounds.params) as unknown as {
        room_id: number
        date: string
        buyin: number
        result: number
        currency: string
      }[]
  ).map((r) => ({ roomId: r.room_id, date: r.date, buyin: r.buyin, result: r.result, currency: r.currency })))
    .filter((r) => (span.from === null ? r.date <= date : r.date > span.from && r.date <= date))

  const signed = (type: 'casino' | 'bonus'): number => {
    const found = getDb()
      .prepare(`SELECT date, amount, currency FROM transactions WHERE room_id = ? AND type = ? AND ${bounds.where}`)
      .all(roomId, type, ...bounds.params) as unknown as { date: string; amount: number; currency: string }[]
    return totalAt(found, target, date, roomId)
  }

  const tournamentUsd = totalAt(
    rows.map((r) => ({ amount: r.result - r.buyin, currency: r.currency, date: r.date })),
    target,
    date,
    roomId
  )
  const casinoUsd = signed('casino')
  const bonusUsd = signed('bonus')
  const ackRemainder = getAck(roomId, date)?.remainderUsd ?? null
  const profit = entry === null
    ? null
    : buildRoomProfit(
        entry,
        anchorBalanceAt(roomId, span.from),
        windowFlows(roomId, span, entry.currency, date),
        casinoUsd,
        bonusUsd,
        tournamentUsd,
        ackRemainder
      )

  return {
    span,
    profit,
    rows,
    tournamentUsd,
    casinoUsd,
    bonusUsd,
    ackRemainder
  }
}

/** Per-room day profit, all converted to USD. An explicit flow is used when a
 *  multi-day window needs its flows converted at the measurement day instead. */
export function computeRoomProfit(entry: BalanceEntry, flows?: CashFlow, prevOverride?: BalanceEntry | null): RoomProfit {
  const prev = prevOverride === undefined ? getBalanceBefore(entry.roomId, entry.date) : prevOverride
  return buildRoomProfit(
    entry,
    prev,
    flows ?? roomFlowsUsd(entry.roomId, entry.date),
    signedUsdFor('casino', entry.roomId, entry.date),
    signedUsdFor('bonus', entry.roomId, entry.date),
    tournamentProfitFor(entry.roomId, entry.date),
    getAck(entry.roomId, entry.date)?.remainderUsd ?? null
  )
}

/** Session profit of a single room on a single day. */
export function sessionRoomProfit(roomId: number, date: string): RoomProfit | null {
  const entry = getBalance(roomId, date)
  if (!entry) return null
  return computeRoomProfit(entry)
}

/** Day profit per room: profit = delta_balance − (in − out), all converted to USD.
 *  Casino P&L and room bonuses are folded into `profitUsd` (reconcile input) and
 *  broken out as `casinoUsd` / `bonusUsd` / `pokerProfitUsd` (the pure-poker figure the UI shows).
 *
 * A room is part of a session day only when it is actually a gaming day:
 *  - a MANUAL balance entry exists (source='manual'), or
 *  - tournaments were played that day, or
 *  - a casino transaction happened that day.
 * A room bonus (rakeback, cashback) does NOT make a day a session: it is money the
 * room paid out, not play. Hiding such a day is safe because `lastByRoom` below
 * advances before the day is skipped — the carry-forward chain still runs through
 * it, so the next real session measures its delta from the bonus day's own entry
 * and `R = S − T − X − B` stays explained instead of surfacing −B as a phantom gap.
 * A manual snapshot on a bonus day keeps that day visible: it is an anchor.
 * Auto-derived entries created by transactions alone do NOT make a session row:
 * a deposit/withdraw/transfer is bookkeeping, not play.
 *
 * Balances, tournaments and fund flows are fetched once for the whole range
 * (no per-day/per-room N+1); rate resolution is memoized for the pass.
 */
export function sessionsInRange(dateFrom: string, dateTo: string): SessionDay[] {
  if (!isValidDayKey(dateFrom) || !isValidDayKey(dateTo)) throw new HttpError(400, 'sessions: invalid date range')
  if (dateFrom > dateTo) throw new HttpError(400, 'sessions: dateFrom must be <= dateTo')

  return withRateCache(() => {
    const entries = getDb()
      .prepare(
        `SELECT b.room_id AS roomId, r.name AS roomName, b.date, b.amount, b.currency, b.source, b.reconcile_mode AS reconcileMode
         FROM balance_entries b JOIN rooms r ON r.id = b.room_id
         WHERE b.date >= ? AND b.date <= ?
         ORDER BY b.date, r.name`
      )
      .all(dateFrom, dateTo) as unknown as BalanceEntry[]

    const gaming = new Set(
      (getDb()
        .prepare('SELECT DISTINCT room_id, date FROM tournaments WHERE date >= ? AND date <= ?')
        .all(dateFrom, dateTo) as unknown as { room_id: number; date: string }[]).map((r) => `${r.room_id}:${r.date}`)
    )

    const flows = flowsUsdRange(dateFrom, dateTo)

    const tournamentRowsByKey = new Map<string, TournamentProfitRow[]>()
    for (const row of getDb()
      .prepare('SELECT room_id, date, buyin, result, currency FROM tournaments WHERE date >= ? AND date <= ?')
      .all(dateFrom, dateTo) as unknown as { room_id: number; date: string; buyin: number; result: number; currency: string }[]) {
      const key = `${row.room_id}:${row.date}`
      const mapped: TournamentProfitRow = { roomId: row.room_id, date: row.date, buyin: row.buyin, result: row.result, currency: row.currency }
      const list = tournamentRowsByKey.get(key)
      if (list) list.push(mapped)
      else tournamentRowsByKey.set(key, [mapped])
    }

    const acks = acksInRange(dateFrom, dateTo)

    const casinoByKey = new Map<string, number>()
    const bonusByKey = new Map<string, number>()
    // Один проход по знаковым строкам дня. Игровым день делают КАЗИНО (и турниры),
    // но не бонус: рейкбек — не игра. Это безопасно именно потому, что `lastByRoom`
    // в цикле ниже сдвигается ДО проверки `gaming`: carry-forward течёт через
    // спрятанный бонусный день, и дельта следующей реальной сессии меряется от его же
    // auto-записи. Убрать это свойство означало бы выдать остаток −B фантомным окном.
    for (const row of getDb()
      .prepare("SELECT room_id, date, type, amount, currency FROM transactions WHERE type IN ('casino', 'bonus') AND date >= ? AND date <= ?")
      .all(dateFrom, dateTo) as unknown as { room_id: number; date: string; type: SignedType; amount: number; currency: string }[]) {
      const key = `${row.room_id}:${row.date}`
      const usd = convertToUsd(row.amount, row.currency, row.date, row.room_id)
      if (row.type === 'casino') {
        gaming.add(key)
        if (usd !== null) casinoByKey.set(key, (casinoByKey.get(key) ?? 0) + usd)
        continue
      }
      if (usd !== null) bonusByKey.set(key, (bonusByKey.get(key) ?? 0) + usd)
    }

    const beforeByRoom = new Map<number, BalanceEntry | null>()
    for (const roomId of new Set(entries.map((e) => e.roomId))) {
      beforeByRoom.set(roomId, getBalanceBefore(roomId, dateFrom))
    }

    const byDate = new Map<string, RoomProfit[]>()
    const lastByRoom = new Map<number, BalanceEntry>()
    for (const entry of entries) {
      const prev = lastByRoom.get(entry.roomId) ?? beforeByRoom.get(entry.roomId) ?? null
      // Порядок важен: carry помечается ДО пропуска дня. Именно поэтому спрятанный
      // бонусный день не «растворяет» начисление — следующая сессия меряется от него.
      lastByRoom.set(entry.roomId, entry)
      if (entry.source !== 'manual' && !gaming.has(`${entry.roomId}:${entry.date}`)) continue
      const flow = flows.get(`${entry.roomId}:${entry.date}`) ?? EMPTY_FLOW
      const key = `${entry.roomId}:${entry.date}`
      // A manual snapshot taken after skipped days measures the whole span. Its
      // casino/bonus/acknowledgement columns must be the span's too, otherwise
      // «Сессии» would show the balance-derived period profit next to a
      // single-day casino figure and report a discrepancy the popup does not.
      // Intermediate auto days keep their day-only zero profit; no window total
      // is ever added to them, so the period total cannot be double counted.
      const span = entry.source === 'manual' ? reconcileSpan(entry.roomId, entry.date, [], entry.reconcileMode) : null
      const facts = span?.active ? windowFacts(entry.roomId, entry.date, { span, entry }) : null
      const profit = facts
        ? facts.profit ?? buildRoomProfit(entry, prev, flow, 0, 0, 0, null)
        : buildRoomProfit(
            entry,
            prev,
            flow,
            casinoByKey.get(key) ?? 0,
            bonusByKey.get(key) ?? 0,
            tournamentProfitUsd(tournamentRowsByKey.get(key) ?? []),
            acks.get(key) ?? null
          )
      const list = byDate.get(entry.date)
      if (list) list.push(profit)
      else byDate.set(entry.date, [profit])
    }

    const days: SessionDay[] = []
    for (const [date, rooms] of byDate) {
      const convertibleRooms = rooms.filter((r) => r.convertible)
      days.push({
        date,
        rooms,
        totalUsd: convertibleRooms.length > 0 ? convertibleRooms.reduce((acc, r) => acc + (r.pokerProfitUsd as number), 0) : null
      })
    }
    return days
  })
}
