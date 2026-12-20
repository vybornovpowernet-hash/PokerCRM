import { getDb, withTransaction } from '../db.js'
import { registerMigrationHook } from '../migrationHooks.js'
import { HttpError } from '../lib/errors.js'
import { isValidDayKey, addDays } from '../lib/date.js'
import { getRoom, validateCurrency } from './rooms.js'
import { getBalance, getBalanceBefore, listForDate, upsertBalance, recomputeRoomBalances } from './balances.js'
import { recordCasinoPnl } from './funds.js'
import type { WriteoffReason } from './funds.js'
import { anchorBalanceAt, reconcileSpan, windowFacts } from './sessions.js'
import type { ReconcileSpan, WindowFacts } from './sessions.js'
import type { TournamentProfitRow } from './tournamentProfit.js'
import { convertCross, withRateCache } from './rates/convert.js'
import { pendingImportPairs, reconcilePendingImports, clearPendingImport } from './pending.js'
import { deleteAck, saveAck, validateAckNote } from './reconcileAcks.js'

export { tournamentProfitUsd } from './tournamentProfit.js'

export interface TournamentRow {
  id: number
  roomId: number
  roomName: string
  date: string
  buyin: number
  result: number
  currency: string
  name: string | null
  rank: number | null
  entrants: number | null
  tournamentId: number | null
  isMbr: boolean
}

interface TournamentRowDb {
  id: number
  room_id: number
  room_name: string
  date: string
  buyin: number
  result: number
  currency: string
  name: string | null
  rank: number | null
  entrants: number | null
  tournament_id: number | null
  is_mbr: number
}

export interface TournamentLineInput {
  buyin: number
  result: number
  currency: string
}

/** A tournament parsed from a GG report; `date` is its own start date. */
export interface TournamentImportInput {
  tournamentId: number
  name: string | null
  date: string
  buyin: number
  result: number
  rank: number | null
  entrants: number | null
  currency: string
  buyinUsd?: number | null
  resultUsd?: number | null
}

export interface DayReconcile {
  date: string
  roomId: number
  roomName: string
  /** Last manual balance before this day (exclusive); present when the
   *  snapshot covers several days because intermediate ones had no anchor. */
  spanFrom: string | null
  spanTo: string
  multiDay: boolean
  sessionProfitUsd: number | null
  tournamentProfitUsd: number
  casinoUsd: number
  /** Signed room bonuses of the day (rakeback, cashback) in USD: explained money,
   *  but not a tournament result — its own term of `R = S − T − X − B`. */
  bonusUsd: number
  remainderUsd: number | null
  discrepancyPct: number | null
  flagged: boolean
  /** The user accepted this residual as unexplainable (`reconcile_acks`) and the
   *  stored value still matches the computed one. No casino row exists: the day
   *  is simply forgiven and stops being flagged. */
  acknowledged: boolean
  blank: string | null
}

export interface ReconcileFlag {
  date: string
  roomId: number
  roomName: string
  tournamentCount: number
  flagged: boolean
  acknowledged: boolean
  remainderUsd: number | null
}

/** An orphaned discrepancy surfaced in the Депозиты и выводы tab. */
export interface OrphanedDiscrepancy {
  date: string
  roomId: number
  roomName: string
  amountUsd: number
}

const DISCREPANCY_THRESHOLD = 0.05

/**
 * Calendar days of a range, by day key. A local-time loop with a fixed 24h step
 * drifts across a DST fall-back: it repeats one day and never reaches the last
 * day of the range, so a discrepancy scan silently skips it.
 */
function eachDay(dateFrom: string, dateTo: string, cb: (date: string) => void): void {
  for (let date = dateFrom; date <= dateTo; date = addDays(date, 1)) cb(date)
}

function mapRow(r: TournamentRowDb): TournamentRow {
  return {
    id: r.id,
    roomId: r.room_id,
    roomName: r.room_name,
    date: r.date,
    buyin: r.buyin,
    result: r.result,
    currency: r.currency,
    name: r.name,
    rank: r.rank,
    entrants: r.entrants,
    tournamentId: r.tournament_id,
    isMbr: r.is_mbr === 1
  }
}

const MBR_PATTERN = 'mystery battle royale'

/**
 * MBR (Mystery Battle Royale) detection by tournament name — the same
 * case-insensitive, trimmed prefix the v14 backfill migration uses. Only GG
 * produces these; they must stay out of MTT analytics while their money keeps
 * flowing through reconciliation and the profit chart.
 */
export function isMbrByName(name: string | null): boolean {
  return name !== null && name.trim().toLowerCase().startsWith(MBR_PATTERN)
}

/**
 * Lookup of (room_id:date) pairs that have at least one tournament row (MBR
 * included). A played day — even an MBR-only hyper-turbo session — counts, so
 * the day-level "has tournaments" flag stays in sync with the import-pending
 * marker, which any tournament now clears.
 */
export function tournamentsExistMap(): Map<string, true> {
  const rows = getDb()
    .prepare(`SELECT DISTINCT room_id, date FROM tournaments`)
    .all() as unknown as { room_id: number; date: string }[]
  const map = new Map<string, true>()
  for (const row of rows) map.set(`${row.room_id}:${row.date}`, true)
  return map
}

function parseLines(lines: TournamentLineInput[], roomId: number, roomName: string, date: string): TournamentRow[] {
  const cleaned: TournamentRow[] = []
  for (const line of lines) {
    if (!Number.isInteger(line.buyin) || line.buyin < 0) throw new HttpError(400, 'buyin: must be a non-negative integer (min units)')
    if (!Number.isInteger(line.result) || line.result < 0) throw new HttpError(400, 'result: must be a non-negative integer (min units)')
    const currency = validateCurrency(line.currency, 'currency')
    if (line.buyin === 0 && line.result === 0) continue
    cleaned.push({ id: 0, roomId, roomName, date, buyin: line.buyin, result: line.result, currency, name: null, rank: null, entrants: null, tournamentId: null, isMbr: false })
  }
  return cleaned
}

function parseRemovedImportIds(ids: unknown): number[] {
  if (!Array.isArray(ids)) throw new HttpError(400, 'removedImportIds must be an array of positive integers')
  const out: number[] = []
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i] as unknown
    if (!Number.isInteger(id) || (id as number) <= 0) throw new HttpError(400, `removedImportIds[${i}]: must be a positive integer`)
    if (!out.includes(id as number)) out.push(id as number)
  }
  return out
}

function parseImport(input: TournamentImportInput, index: number): TournamentRow {
  if (input === null || typeof input !== 'object') throw new HttpError(400, `imports[${index}]: must be an object`)
  const { tournamentId, date, buyin, result, rank, entrants, currency, name } = input
  if (!Number.isInteger(tournamentId) || tournamentId <= 0) throw new HttpError(400, `imports[${index}]: tournamentId must be a positive integer`)
  if (!isValidDayKey(date)) throw new HttpError(400, `imports[${index}]: date must be a valid YYYY-MM-DD day`)
  if (!Number.isInteger(buyin) || buyin < 0) throw new HttpError(400, `imports[${index}]: buyin must be a non-negative integer (min units)`)
  if (!Number.isInteger(result) || result < 0) throw new HttpError(400, `imports[${index}]: result must be a non-negative integer (min units)`)
  if (rank !== null && (!Number.isInteger(rank) || rank < 0)) throw new HttpError(400, `imports[${index}]: rank must be null or a non-negative integer`)
  if (entrants !== null && (!Number.isInteger(entrants) || entrants < 0)) throw new HttpError(400, `imports[${index}]: entrants must be null or a non-negative integer`)
  const ccy = validateCurrency(currency, `imports[${index}].currency`)
  return { id: 0, roomId: 0, roomName: '', date, buyin, result, currency: ccy, name: name ?? null, rank, entrants, tournamentId, isMbr: isMbrByName(name ?? null) }
}

/**
 * Per room+day discrepancy summary for a date range. Days without a balance
 * entry are skipped (there is nothing to reconcile against).
 */
export function reconcileSummary(dateFrom: string, dateTo: string): ReconcileFlag[] {
  if (!isValidDayKey(dateFrom) || !isValidDayKey(dateTo)) throw new HttpError(400, 'reconcile-summary: invalid date range')

  const flags: ReconcileFlag[] = []
  withRateCache(() => {
    eachDay(dateFrom, dateTo, (date) => {
      for (const entry of listForDate(date)) {
        const reconcile = reconcileDay(entry.roomId, date)
        const count = getDb()
          .prepare('SELECT COUNT(*) AS c FROM tournaments WHERE room_id = ? AND date = ?')
          .get(entry.roomId, date) as { c: number }
        if (reconcile.flagged || count.c > 0) {
          flags.push({
            date,
            roomId: entry.roomId,
            roomName: entry.roomName,
            tournamentCount: count.c,
            flagged: reconcile.flagged,
            acknowledged: reconcile.acknowledged,
            remainderUsd: reconcile.remainderUsd
          })
        }
      }
    })
  })
  return flags
}

/**
 * Flagged room+day mismatches that are NOT waiting for a tournament import
 * (no pending marker) — orphaned leftovers that only a "Списать" write-off can
 * close. When no range is given the whole recorded history (min..max balance
 * date) is scanned. Excludes days already attributed to casino games.
 */
export function orphanedDiscrepancies(dateFrom?: string, dateTo?: string, roomId?: number): OrphanedDiscrepancy[] {
  if (dateFrom !== undefined && !isValidDayKey(dateFrom)) throw new HttpError(400, 'transactions: invalid dateFrom')
  if (dateTo !== undefined && !isValidDayKey(dateTo)) throw new HttpError(400, 'transactions: invalid dateTo')

  const bounds = getDb().prepare('SELECT MIN(date) AS min, MAX(date) AS max FROM balance_entries').get() as
    | { min: string | null; max: string | null }
    | undefined
  if (!bounds?.min || !bounds?.max) return []
  const from = dateFrom ?? bounds.min
  const to = dateTo ?? bounds.max

  const pending = pendingImportPairs()
  const orphans: OrphanedDiscrepancy[] = []
  withRateCache(() => {
    eachDay(from, to, (date) => {
      for (const entry of listForDate(date)) {
        if (roomId !== undefined && entry.roomId !== roomId) continue
        if (pending.has(`${entry.roomId}:${date}`)) continue
        const reconcile = reconcileDay(entry.roomId, date)
        if (reconcile.acknowledged) continue
        if (reconcile.flagged && reconcile.remainderUsd !== null && reconcile.remainderUsd !== 0) {
          orphans.push({ date, roomId: entry.roomId, roomName: entry.roomName, amountUsd: reconcile.remainderUsd })
        }
      }
    })
  })
  return orphans
}

/**
 * Replace the *manual* tournament rows of a room on a day; imported rows
 * (tournament_id NOT NULL) survive — they are owned by the GG report identity.
 * Blank rows (0/0) are skipped.
 */
export function replaceDayTournaments(roomId: number, date: string, lines: TournamentLineInput[]): TournamentRow[] {
  if (!isValidDayKey(date)) throw new HttpError(400, 'date: must be a valid YYYY-MM-DD day')
  const room = getRoom(roomId)
  const cleaned = parseLines(lines, roomId, room.name, date)

  withTransaction(() => {
    getDb().prepare('DELETE FROM tournaments WHERE room_id = ? AND date = ? AND tournament_id IS NULL').run(roomId, date)
    const insert = getDb().prepare('INSERT INTO tournaments (room_id, date, buyin, result, currency) VALUES (?, ?, ?, ?, ?)')
    for (const line of cleaned) {
      insert.run(roomId, date, line.buyin, line.result, line.currency)
    }
    reconcilePendingImports(roomId)
  })
  return listDayTournaments(roomId, date)
}

/**
 * Delete one imported tournament (by its report id, whichever day it landed
 * on) and re-derive the balance chain — the auto-interpolation for a day that
 * loses its last tournament is removed as well. Manual rows cannot go through
 * here: they live under the modal-date editor and have no tournament_id.
 */
export function deleteImportedTournament(roomId: number, tournamentId: number): void {
  if (!Number.isInteger(tournamentId) || tournamentId <= 0) throw new HttpError(400, 'tournamentId: must be a positive integer')
  withTransaction(() => {
    const result = getDb().prepare('DELETE FROM tournaments WHERE room_id = ? AND tournament_id = ?').run(roomId, tournamentId)
    if (result.changes === 0) throw new HttpError(404, 'Импортированный турнир не найден')
    recomputeRoomBalances(roomId)
    reconcilePendingImports(roomId)
  })
}

export function listDayTournaments(roomId: number, date: string): TournamentRow[] {
  if (!isValidDayKey(date)) throw new HttpError(400, 'date: must be a valid YYYY-MM-DD day')
  const rows = getDb()
    .prepare(
      `SELECT t.id, t.room_id, r.name AS room_name, t.date, t.buyin, t.result, t.currency,
              t.name, t.rank, t.entrants, t.tournament_id, t.is_mbr
       FROM tournaments t JOIN rooms r ON r.id = t.room_id
       WHERE t.room_id = ? AND t.date = ?
       ORDER BY t.id`
    )
    .all(roomId, date) as unknown as TournamentRowDb[]
  return rows.map(mapRow)
}

/**
 * The `R = S − T − X − B` comparison. Every term comes from one window helper,
 * so «Сессии», the popup preview, the save, the write-off and the acknowledgment
 * all compare exactly the same numbers. An 'auto' entry is an interpolated
 * carry-forward that replays deposits/casino/bonus but NOT tournament results,
 * so a day without its own measured balance stays unreconcilable; it becomes
 * comparable the moment `upsertBalance` flips it to 'manual'.
 */
function reconcileFromFacts(room: { id: number; name: string }, date: string, facts: WindowFacts): DayReconcile {
  const session = facts.profit
  const tournamentProfitUsdValue = facts.tournamentUsd

  let remainderUsd: number | null = null
  let discrepancyPct: number | null = null
  let flagged = false
  let acknowledged = false
  let blank: string | null = null

  if (session?.profitUsd === null) {
    blank = 'нет курса для конвертации баланса'
  } else if (session === null) {
    blank = 'нет баланса за день'
  } else if (session.source === 'auto') {
    blank = 'нет ручного баланса за день — сверить не с чем, запиши его в «Балансах»'
  } else {
    remainderUsd = session.profitUsd - tournamentProfitUsdValue - facts.casinoUsd - facts.bonusUsd
    const base = Math.max(Math.abs(session.profitUsd), Math.abs(tournamentProfitUsdValue), 1)
    discrepancyPct = Math.abs(remainderUsd) / base
    flagged = discrepancyPct > DISCREPANCY_THRESHOLD
    // An acknowledgement only covers the exact residual the user saw. Any later
    // ledger change moves R and the day honestly reopens.
    if (facts.ackRemainder !== null && facts.ackRemainder === remainderUsd) {
      acknowledged = true
      flagged = false
    }
  }

  return {
    date,
    roomId: room.id,
    roomName: room.name,
    spanFrom: facts.span.active ? facts.span.from : null,
    spanTo: facts.span.to,
    multiDay: facts.span.active,
    sessionProfitUsd: session?.profitUsd ?? null,
    tournamentProfitUsd: tournamentProfitUsdValue,
    casinoUsd: facts.casinoUsd,
    bonusUsd: facts.bonusUsd,
    remainderUsd,
    discrepancyPct,
    flagged,
    acknowledged,
    blank
  }
}

function computeReconcile(roomId: number, date: string, rows?: TournamentRow[]): DayReconcile {
  const room = getRoom(roomId)
  const facts = windowFacts(roomId, date, rows === undefined ? {} : { rows })
  return reconcileFromFacts(room, date, facts)
}

export function reconcileDay(roomId: number, date: string): DayReconcile {
  if (!isValidDayKey(date)) throw new HttpError(400, 'date: must be a valid YYYY-MM-DD day')
  return computeReconcile(roomId, date)
}

/**
 * Must the room's latest manual balance be pulled onto the batch's last day?
 * Read-only — the very same decision `saveDayBatch` runs before actually
 * moving the entry, so a preview and a save can never disagree about it.
 */
function reanchorTarget(roomId: number, batchDates: string[]): { from: string; to: string } | null {
  if (batchDates.length === 0) return null
  const db = getDb()
  const target = batchDates.reduce((a, b) => (a > b ? a : b))

  const latestManual = db
    .prepare("SELECT date FROM balance_entries WHERE room_id = ? AND source = 'manual' ORDER BY date DESC LIMIT 1")
    .get(roomId) as { date: string } | undefined
  if (!latestManual) return null
  const from = latestManual.date
  if (from <= target) return null

  const manualAtTarget = db
    .prepare("SELECT 1 FROM balance_entries WHERE room_id = ? AND date = ? AND source = 'manual'")
    .get(roomId, target)
  if (manualAtTarget) return null

  const tournamentAfter = db.prepare('SELECT 1 FROM tournaments WHERE room_id = ? AND date > ?').get(roomId, target)
  if (tournamentAfter) return null

  const txnInGap = db
    .prepare('SELECT 1 FROM transactions WHERE (room_id = ? OR destination_room_id = ?) AND date > ? AND date <= ?')
    .get(roomId, roomId, target, from)
  if (txnInGap) return null

  return { from, to: target }
}

function previewWindowRows(
  roomId: number,
  span: ReconcileSpan,
  date: string,
  modalDate: string,
  deduped: TournamentRow[],
  cleaned: TournamentRow[]
): TournamentProfitRow[] {
  const existing = (
    span.active
      ? span.from === null
        ? (getDb()
            .prepare('SELECT tournament_id, date, buyin, result, currency FROM tournaments WHERE room_id = ? AND date <= ? ORDER BY date, id')
            .all(roomId, date) as unknown as { tournament_id: number | null; date: string; buyin: number; result: number; currency: string }[])
        : (getDb()
            .prepare(
              'SELECT tournament_id, date, buyin, result, currency FROM tournaments WHERE room_id = ? AND date > ? AND date <= ? ORDER BY date, id'
            )
            .all(roomId, span.from, date) as unknown as { tournament_id: number | null; date: string; buyin: number; result: number; currency: string }[])
      : (getDb()
          .prepare('SELECT tournament_id, date, buyin, result, currency FROM tournaments WHERE room_id = ? AND date = ? ORDER BY date, id')
          .all(roomId, date) as unknown as { tournament_id: number | null; date: string; buyin: number; result: number; currency: string }[])
  )
  const draftIds = new Set(deduped.map((r) => r.tournamentId as number))
  const rows: TournamentProfitRow[] = existing
    .filter((r) => !(r.tournament_id === null && r.date === modalDate) && !(r.tournament_id !== null && draftIds.has(r.tournament_id)))
    .map((r) => ({ roomId, date: r.date, buyin: r.buyin, result: r.result, currency: r.currency }))
  for (const r of [...cleaned, ...deduped]) {
    const inside = span.active
      ? span.from === null
        ? r.date <= date
        : r.date > span.from && r.date <= date
      : r.date === date
    if (inside) rows.push({ roomId, date: r.date, buyin: r.buyin, result: r.result, currency: r.currency })
  }
  return rows
}

/**
 * Compute the discrepancy for unsaved draft lines — used by the "Проверить" button.
 * The window `(A, M]` activates both when the DB already has an interpolated
 * entry before `M` and when the draft imports contain a tournament strictly
 * between the previous anchor `A` and `M`. Existing rows inside the window are
 * merged with the draft batch: manual lines replace the modal day's manual rows,
 * imported rows upsert by id; nothing is persisted.
 *
 * The preview models the save's re-anchor as well: a batch that would pull the
 * room's misplaced manual balance onto its own last day (see `reanchorTarget`)
 * reconciles THAT day, not the modal one — the modal day will be left without
 * a balance once the save lands. The session is projected by re-dating the
 * manual entry onto the target day, exactly what the post-save chain computes.
 */
export function previewDayReconcile(
  roomId: number,
  date: string,
  lines: TournamentLineInput[],
  imports: TournamentImportInput[] = []
): { reconcile: DayReconcile; wouldReanchor: { from: string; to: string } | null } {
  if (!isValidDayKey(date)) throw new HttpError(400, 'date: must be a valid YYYY-MM-DD day')
  const room = getRoom(roomId)
  const cleaned = parseLines(lines, roomId, room.name, date)
  const imported = imports.map((input, i) => ({ ...parseImport(input, i), roomId, roomName: room.name }))
  const byId = new Map<number, TournamentRow>()
  for (const row of imported) byId.set(row.tournamentId as number, row)
  const deduped = [...byId.values()]

  const batchDates = deduped.map((r) => r.date)
  if (cleaned.length > 0) batchDates.push(date)
  const wouldReanchor = deduped.length > 0 ? reanchorTarget(roomId, batchDates) : null

  if (wouldReanchor) {
    const to = wouldReanchor.to
    const manual = getBalance(roomId, wouldReanchor.from)
    const mode = manual?.source === 'manual' ? manual.reconcileMode : 'window'
    const span = reconcileSpan(roomId, to, batchDates, mode)
    const rows = previewWindowRows(roomId, span, to, date, deduped, cleaned)
    const facts = windowFacts(roomId, to, { span, entry: manual ? { ...manual, date: to } : null, rows })
    return { reconcile: reconcileFromFacts(room, to, facts), wouldReanchor }
  }

  const existing = getBalance(roomId, date)
  const mode = existing?.source === 'manual' ? existing.reconcileMode : 'window'
  const span = reconcileSpan(roomId, date, deduped.map((r) => r.date), mode)
  const rows = previewWindowRows(roomId, span, date, date, deduped, cleaned)
  const facts = windowFacts(roomId, date, { span, rows })
  return { reconcile: reconcileFromFacts(room, date, facts), wouldReanchor: null }
}

/**
 * Persist a "save" batch: manual lines replace the day's manual detail rows,
 * imported tournaments are upserted by (room_id, tournament_id) across their
 * own dates, then the balance chain is re-derived so every touched day's
 * missing balance is interpolated as a carry-forward auto entry.
 *
 * Marker semantics: an explicit save of at least one tournament is the user's
 * acknowledgement ("I imported what I had"), so the room's pending-import
 * marker is dropped (`clearPendingImport`) even when the batch only covered
 * older days while the balance sits on a newer, tournament-less day (e.g.
 * balance recorded today, archive holds yesterday's games). An empty save
 * falls back to `reconcilePendingImports`, which keeps/re-derives the marker
 * from the newest manual balance day.
 *
 * `options.writeoff` rides along with the save: the popup's write-off choice
 * closes the modal day through the very same core the Транзакции tab uses, in
 * this transaction (`options.writeoffReason` names why — casino / rate drift /
 * other). That is what makes the button atomic — the import
 * and the closing casino transaction land together or not at all, and the
 * returned reconciles already describe the closed day (no second round-trip).
 * The re-anchor runs BEFORE the write-off: a batch saved a day late leaves the
 * modal day with an interpolated balance, and closing it would be refused with
 * nothing saved — pulling the snapshot onto the modal day first is what gives
 * the write-off a real measurement to reconcile against. `recomputeRoomBalances`
 * still runs before both, so the residual is computed on committed state.
 */
/**
 * Anchor a room's latest manual balance to the import's own dates.
 *
 * The balance form has no date field — it always writes "today", so a session
 * played on day D and reported later creates a phantom session on the entry
 * day with all of D's money attached to it. The import knows the real play
 * dates, so when a batch is saved the misplaced balance (recorded after the
 * imported games, on a day with no tournaments and no transactions of its
 * own) is moved to the last day of the batch instead. The user enters no
 * dates anywhere: import dates own the sessions.
 *
 * Deliberate guards — the move is skipped when it would lie about money:
 * - the balance day carries its own tournaments or transactions (between the
 *   batch and the balance), i.e. something really happened there;
 * - tournaments exist after the batch (the import is retrospective and the
 *   balance already measures a later state);
 * - a manual anchor already sits on the target day (UNIQUE room+date).
 *
 * Runs inside the caller's transaction, before the optional write-off: a
 * write-off reconciles against a manual balance, so the re-anchor has to make
 * the modal day manual first (otherwise the day is still "auto" and the close
 * is refused with nothing saved).
 *
 * `requireTo` pins the destination day. «Списать» passes the modal day, so a
 * write-off can never pull the snapshot onto a different day than the one it
 * closes — the closed day would silently lose its basis.
 */
function reanchorBalanceToBatch(roomId: number, batchDates: string[], requireTo?: string): { from: string; to: string } | null {
  const move = reanchorTarget(roomId, batchDates)
  if (move === null) return null
  if (requireTo !== undefined && move.to !== requireTo) return null

  const db = getDb()
  db.prepare("DELETE FROM balance_entries WHERE room_id = ? AND date = ? AND source = 'auto'").run(roomId, move.to)
  db.prepare("UPDATE balance_entries SET date = ? WHERE room_id = ? AND date = ? AND source = 'manual'").run(move.to, roomId, move.from)
  recomputeRoomBalances(roomId)
  return move
}

/**
 * A system write-off describes a residual, it is not a new fact. When a
 * retrospective import changes the ledger that residual was measured against,
 * the row has to be re-valued in place: keeping the old amount would double
 * count (or under-count) money the new import already explains. The row is
 * rewritten with plain SQL on purpose — the public transaction CRUD applies
 * balance legs, and the measured snapshot must not move again.
 */
function reviseSystemWriteoffs(roomId: number, dates: string[]): void {
  const db = getDb()
  const select = db.prepare('SELECT * FROM transactions WHERE room_id = ? AND date = ? AND writeoff = 1 ORDER BY id')
  const remove = db.prepare('DELETE FROM transactions WHERE id = ?')
  const restore = db.prepare(
    `INSERT INTO transactions
       (id, room_id, type, amount, fee, currency, direction, counterpart, destination_room_id, date, comment, created_at, writeoff, writeoff_reason, dest_amount)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const restoreRow = (row: Snapshot, amount = row.amount, direction = row.direction, currency = row.currency) =>
    restore.run(
      row.id,
      row.room_id,
      row.type,
      amount,
      row.fee,
      currency,
      direction,
      row.counterpart,
      row.destination_room_id,
      row.date,
      row.comment,
      row.created_at,
      row.writeoff,
      row.writeoff_reason,
      row.dest_amount
    )
  interface Snapshot {
    id: number
    room_id: number
    type: string
    amount: number
    fee: number
    currency: string
    direction: string
    counterpart: string | null
    destination_room_id: number | null
    date: string
    comment: string | null
    created_at: string
    writeoff: number
    writeoff_reason: string | null
    dest_amount: number | null
  }
  const manualMode = db.prepare(
    "SELECT reconcile_mode AS mode FROM balance_entries WHERE room_id = ? AND date = ? AND source = 'manual'"
  )
  for (const date of [...new Set(dates)].sort()) {
    const entry = manualMode.get(roomId, date) as { mode: string } | undefined
    if (!entry || entry.mode !== 'window') continue
    const rows = select.all(roomId, date) as unknown as Snapshot[]
    if (rows.length === 0) continue
    for (const row of rows) remove.run(row.id)
    const remainder = reconcileDay(roomId, date).remainderUsd
    if (remainder === null || remainder === 0) {
      if (remainder === null) for (const row of rows) restoreRow(row)
      continue
    }
    // The system row stores remainderUsd, so a legacy/malformed row in the
    // room currency is rewritten in USD rather than relabelling cents.
    restoreRow(rows[0]!, remainder, remainder < 0 ? 'out' : 'in', 'USD')
  }
}

/**
 * Changed days can sit behind a later manual snapshot that already carries a
 * system write-off. The nearest manual day after a changed date closes the
 * window `(anchor, manual]` that includes it — that is where the stale row
 * lives when the retro-import lands on an intermediate auto day.
 */
function writeoffDatesAfter(roomId: number, dates: string[]): string[] {
  const db = getDb()
  const nextManual = db.prepare(
    "SELECT date, reconcile_mode AS mode FROM balance_entries WHERE room_id = ? AND source = 'manual' AND date > ? ORDER BY date LIMIT 1"
  )
  const extra = new Set<string>()
  for (const changed of dates) {
    const manual = nextManual.get(roomId, changed) as { date: string; mode: string } | undefined
    if (!manual || manual.mode !== 'window') continue
    const span = reconcileSpan(roomId, manual.date, [], 'window')
    if (span.active && (span.from === null || changed > span.from)) extra.add(manual.date)
  }
  return [...extra]
}

export function saveDayBatch(
  roomId: number,
  modalDate: string,
  lines: TournamentLineInput[],
  imports: TournamentImportInput[] = [],
  removedImportIds: number[] = [],
  options: { writeoff?: boolean; writeoffReason?: WriteoffReason } = {}
): { rows: TournamentRow[]; reconciles: DayReconcile[]; reanchored: { from: string; to: string } | null } {
  if (!isValidDayKey(modalDate)) throw new HttpError(400, 'date: must be a valid YYYY-MM-DD day')
  const room = getRoom(roomId)
  const removed = parseRemovedImportIds(removedImportIds)
  const cleaned = parseLines(lines, roomId, room.name, modalDate)
  const imported = imports.map((input, i) => ({ ...parseImport(input, i), roomId, roomName: room.name }))
  const byId = new Map<number, TournamentRow>()
  for (const row of imported) byId.set(row.tournamentId as number, row)
  const deduped = [...byId.values()]
  const affectedDates = [...new Set([modalDate, ...deduped.map((r) => r.date)])].sort()

  const reanchored = withTransaction(() => {
    const db = getDb()
    db.prepare('DELETE FROM tournaments WHERE room_id = ? AND date = ? AND tournament_id IS NULL').run(roomId, modalDate)
    const insertManual = db.prepare('INSERT INTO tournaments (room_id, date, buyin, result, currency) VALUES (?, ?, ?, ?, ?)')
    for (const line of cleaned) {
      insertManual.run(roomId, modalDate, line.buyin, line.result, line.currency)
    }
    const deleteRemoved = db.prepare('DELETE FROM tournaments WHERE room_id = ? AND tournament_id = ?')
    for (const id of removed) {
      deleteRemoved.run(roomId, id)
    }
    const upsert = db.prepare(
      `INSERT INTO tournaments (room_id, date, buyin, result, currency, name, rank, entrants, tournament_id, is_mbr)
       VALUES (@roomId, @date, @buyin, @result, @currency, @name, @rank, @entrants, @tournamentId, @isMbr)
       ON CONFLICT(room_id, tournament_id) DO UPDATE SET
         date = excluded.date,
         buyin = excluded.buyin,
         result = excluded.result,
         currency = excluded.currency,
         name = excluded.name,
         rank = excluded.rank,
         entrants = excluded.entrants,
         is_mbr = excluded.is_mbr`
    )
    for (const row of deduped) {
      upsert.run({
        roomId,
        date: row.date,
        buyin: row.buyin,
        result: row.result,
        currency: row.currency,
        name: row.name,
        rank: row.rank,
        entrants: row.entrants,
        tournamentId: row.tournamentId,
        isMbr: row.isMbr ? 1 : 0
      })
    }
    recomputeRoomBalances(roomId)
    if (cleaned.length > 0 || deduped.length > 0) clearPendingImport(roomId)
    else reconcilePendingImports(roomId)
    // Order matters: the write-off below closes `modalDate`, so that day must
    // already be manual — the re-anchor is what makes it so when the snapshot
    // still sits on a later day (import saved a day late). The re-anchor is only
    // allowed to land on `modalDate` while a write-off rides along: «Списать»
    // closes the day the popup is open on and must not move the balance to some
    // other imported day.
    let reanchored: { from: string; to: string } | null = null
    if (deduped.length > 0) {
      const batchDates = deduped.map((r) => r.date)
      if (cleaned.length > 0) batchDates.push(modalDate)
      reanchored = reanchorBalanceToBatch(roomId, batchDates, options.writeoff ? modalDate : undefined)
    }
    const changedDates = [...new Set([...affectedDates, ...(reanchored ? [reanchored.to] : [])])]
    const revisedDates = [...changedDates, ...writeoffDatesAfter(roomId, changedDates)]
    reviseSystemWriteoffs(roomId, revisedDates)
    if (options.writeoff) {
      const reason = options.writeoffReason ?? 'casino'
      applyWriteoff(roomId, modalDate, reason, writeoffComment(reason, modalDate))
    }
    return reanchored
  })

  const reconcileDates = [...new Set([...affectedDates, ...(reanchored ? [reanchored.from, reanchored.to] : [])])].sort()
  return {
    rows: listDayTournaments(roomId, modalDate),
    reconciles: reconcileDates.map((d) => reconcileDay(roomId, d)),
    reanchored
  }
}

/**
 * Adjust today's balance entry so the session profit matches tournaments
 * (+ casino write-off + room bonuses).
 * delta_target = tournaments + casino + bonus + (in − out).
 */
export function adjustBalanceToTournaments(roomId: number, date: string): DayReconcile {
  getRoom(roomId)
  const current = getBalanceRow(roomId, date)
  if (!current) throw new HttpError(400, 'No balance recorded for this day')

  const facts = windowFacts(roomId, date)
  const reconcile = reconcileFromFacts(getRoom(roomId), date, facts)
  if (reconcile.blank || reconcile.remainderUsd === null || reconcile.sessionProfitUsd === null) {
    throw new HttpError(400, reconcile.blank ?? 'Cannot adjust balance: missing conversion data')
  }

  // sessionProfit = deltaUsd − (in − out)  →  deltaUsd_target = tournaments + casino + bonus + (in − out)
  const session = facts.profit
  if (!session) throw new HttpError(400, 'Cannot adjust balance: missing session')
  const deltaUsdTarget = facts.tournamentUsd + facts.casinoUsd + facts.bonusUsd + (session.flowInUsd - session.flowOutUsd)
  const prev = facts.span.active ? anchorBalanceAt(roomId, facts.span.from) : getBalanceBefore(roomId, date)
  // Both operands must live in `current.currency` before they are added: min
  // units of different currencies are not comparable (a RUB kopeck is not a USD
  // cent), so a previous entry in another currency is converted the same way
  // `buildRoomProfit` does it — with this day's frozen rate.
  const prevUnits = prev === null ? 0 : convertCross(prev.amount, prev.currency, current.currency, date, roomId)
  if (prevUnits === null) throw new HttpError(400, 'Cannot adjust balance: no rate for the previous balance currency')
  const deltaUnits = convertCross(deltaUsdTarget, 'USD', current.currency, date, roomId)
  if (deltaUnits === null) throw new HttpError(400, 'Cannot adjust balance: no rate for currency')

  upsertBalance(roomId, date, prevUnits + deltaUnits, current.currency)
  return reconcileDay(roomId, date)
}

function getBalanceRow(roomId: number, date: string): { amount: number; currency: string } | null {
  const row = getDb()
    .prepare('SELECT amount, currency FROM balance_entries WHERE room_id = ? AND date = ?')
    .get(roomId, date) as { amount: number; currency: string } | undefined
  return row ?? null
}

/**
 * The single write-off implementation behind every way of closing a day: the
 * write-off choice of the import popup, the `writeoff` flag of a save batch (the
 * popup rides on it, so "save the import + close the day" is one atomic step)
 * and the «Списать» button of the Депозиты и выводы tab. All of them write the
 * very same thing, only the comment and the `reason` differ.
 *
 * The whole leftover (session − tournaments − casino − bonuses) becomes an ordinary
 * `casino` transaction of that exact amount in USD — the ledger itself, not a
 * marker next to it. It is written with `recordCasinoPnl`, which deliberately
 * does NOT move the balance: the day is reconciled against a balance the user
 * already measured, and that snapshot already contains the delta being
 * attributed (a normal casino transaction *does* move it, see `createTransaction`
 * — which is exactly why it can never close a day: `R` would stay unchanged).
 * `reason` is metadata on that row: whether the residual looked like casino
 * play, exchange-rate drift or something else. It never changes the arithmetic.
 *
 * Consequences of the ledger being honest: a day with nothing left to explain
 * writes no row (pressing the button again is a no-op and never overwrites a
 * comment), and any later change to the ledger — a retrospective tournament
 * import, a balance correction on this or another day — re-opens the day with
 * the part nothing explains, which then gets its own row.
 *
 * Deliberately opens no transaction of its own: it joins the caller's, which is
 * what makes the in-batch write-off atomic. A day that cannot be reconciled
 * (no balance of its own / no rate) throws and takes the whole batch with it —
 * saving an import the user wanted reconciled is never the better half.
 */
function applyWriteoff(roomId: number, date: string, reason: WriteoffReason, comment: string): DayReconcile {
  // read AFTER the caller's writes: `saveDayBatch` persists tournaments and
  // re-anchors the balance, then calls this inside the same transaction, so `S`
  // is the real snapshot and `T` is already the imported total
  const reconcile = reconcileDay(roomId, date)
  const amount = reconcile.remainderUsd
  if (reconcile.blank || amount === null) {
    throw new HttpError(400, reconcile.blank ?? 'Cannot write off: missing conversion data')
  }
  if (amount === 0) return reconcile
  recordCasinoPnl({ roomId, type: 'casino', amount, currency: 'USD', date, comment }, reason)
  return reconcileDay(roomId, date)
}

/** The system comment a write-off writes itself when the user gives none. */
function writeoffComment(reason: WriteoffReason, date: string): string {
  if (reason === 'fx') return `Авто-списание: остаток дня — разница курсов (${date})`
  if (reason === 'other') return `Авто-списание: остаток дня — прочее (${date})`
  return `Авто-списание: баланс за день относится к казино (${date})`
}

/**
 * The write-off of the import popup as a standalone call — the same core the
 * save batch uses, with a self-written comment.
 */
export function writeoffRemainder(roomId: number, date: string, reason: WriteoffReason = 'casino'): DayReconcile {
  return withTransaction(() => applyWriteoff(roomId, date, reason, writeoffComment(reason, date)))
}

/**
 * "Списать" from the Депозиты и выводы tab: attribute an orphaned discrepancy
 * with a user-provided comment and reason. A non-empty comment is mandatory —
 * the write-off is a deliberate judgement call. Same core as
 * `writeoffRemainder`: an ordinary casino transaction of the whole remainder,
 * written as its own row so an earlier decision is never rewritten.
 */
export function writeoffDiscrepancy(roomId: number, date: string, comment: string, reason: WriteoffReason = 'casino'): DayReconcile {
  getRoom(roomId)
  if (!isValidDayKey(date)) throw new HttpError(400, 'date: must be a valid YYYY-MM-DD day')
  const text = typeof comment === 'string' ? comment.trim() : ''
  if (!text) throw new HttpError(400, 'comment: обязательно укажите причину списания')
  if (text.length > 500) throw new HttpError(400, 'comment: не более 500 символов')
  return withTransaction(() => applyWriteoff(roomId, date, reason, text))
}

/**
 * Accept a day's residual instead of writing it off.
 *
 * No ledger row is created: the user says "these money cannot be explained, and
 * I did not spend them". The server computes `R` itself (never trusting the
 * client) and stores it in `reconcile_acks`; `reconcileDay` then reports the day
 * as `acknowledged` — no flag, no orphaned row in «Транзакции» — for as long as
 * `R` stays exactly the accepted number.
 *
 * Refused when there is no measured balance (`blank`) or nothing to accept:
 * accepting a remainder inside the 5% tolerance would just hide a day that is
 * already considered reconciled.
 */
export function acknowledgeDiscrepancy(roomId: number, date: string, note?: unknown): DayReconcile {
  getRoom(roomId)
  if (!isValidDayKey(date)) throw new HttpError(400, 'date: must be a valid YYYY-MM-DD day')
  const text = validateAckNote(note)
  const reconcile = reconcileDay(roomId, date)
  if (reconcile.blank) throw new HttpError(400, reconcile.blank)
  if (reconcile.remainderUsd === null) throw new HttpError(400, 'Нечего принимать: расхождение не рассчитано')
  if (reconcile.remainderUsd === 0) throw new HttpError(400, 'Расхождения нет — принимать нечего')
  if (!reconcile.flagged && !reconcile.acknowledged) {
    throw new HttpError(400, 'Расхождение в пределах 5% — принимать нечего')
  }
  saveAck(roomId, date, reconcile.remainderUsd, text)
  return reconcileDay(roomId, date)
}

/** "Вернуть расхождение": drop the acknowledgement; the flag comes back if the math is still off. */
export function revokeDiscrepancyAck(roomId: number, date: string): DayReconcile {
  getRoom(roomId)
  if (!isValidDayKey(date)) throw new HttpError(400, 'date: must be a valid YYYY-MM-DD day')
  if (!deleteAck(roomId, date)) throw new HttpError(404, 'Принятое расхождение не найдено')
  return reconcileDay(roomId, date)
}

export const RECONCILE_MODE_BACKFILL_PENDING_KEY = 'reconcile_mode_backfill_pending'

export interface ReconcileModeBackfillResult {
  skipped: boolean
  total: number
  legacy: number
  window: number
}

/**
 * One-time v35 data pass for databases that already contain manual snapshots.
 * v35 SQL marks every pre-existing manual row legacy_day and leaves a pending
 * marker. This pass promotes a row to window only when the old single-day
 * formula flagged it while the multi-day window reconciles cleanly; every other
 * historical day is frozen in legacy_day. The marker is removed in the same
 * transaction, so future starts (and future window entries) never re-run it.
 */
export function backfillReconcileModes(): ReconcileModeBackfillResult {
  const db = getDb()
  const hasPending = (): boolean =>
    db.prepare('SELECT 1 FROM settings WHERE key = ?').get(RECONCILE_MODE_BACKFILL_PENDING_KEY) !== undefined
  if (!hasPending()) return { skipped: true, total: 0, legacy: 0, window: 0 }
  return withRateCache(() =>
    withTransaction(() => {
      if (!hasPending()) return { skipped: true, total: 0, legacy: 0, window: 0 }
      const rows = db
        .prepare("SELECT room_id, date FROM balance_entries WHERE source = 'manual' AND reconcile_mode = 'legacy_day' ORDER BY date, room_id")
        .all() as unknown as { room_id: number; date: string }[]
      const setMode = db.prepare("UPDATE balance_entries SET reconcile_mode = ? WHERE room_id = ? AND date = ? AND source = 'manual'")
      let legacy = 0
      let window = 0
      for (const row of rows) {
        const legacyRec = reconcileDay(row.room_id, row.date)
        setMode.run('window', row.room_id, row.date)
        const windowRec = reconcileDay(row.room_id, row.date)
        const finalMode = !legacyRec.flagged ? 'legacy_day' : !windowRec.flagged ? 'window' : 'legacy_day'
        setMode.run(finalMode, row.room_id, row.date)
        if (finalMode === 'legacy_day') legacy += 1
        else window += 1
      }
      db.prepare('DELETE FROM settings WHERE key = ?').run(RECONCILE_MODE_BACKFILL_PENDING_KEY)
      return { skipped: false, total: rows.length, legacy, window }
    })
  )
}

registerMigrationHook(() => {
  backfillReconcileModes()
})