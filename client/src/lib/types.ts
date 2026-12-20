export interface Room {
  id: number
  name: string
  cashCurrency: string
  tournamentCurrency: string
  rateSource: string | null
  color: string
  isWallet: boolean
  createdAt: string
}

export const DEFAULT_ROOM_COLOR = '#f1f5f9'

export const ROOM_COLORS: string[] = [
  '#f1f5f9',
  '#cbd5e1',
  '#fde68a',
  '#fef08a',
  '#d9f99d',
  '#bbf7d0',
  '#6ee7b7',
  '#5eead4',
  '#a5f3fc',
  '#bae6fd',
  '#bfdbfe',
  '#93c5fd',
  '#c7d2fe',
  '#a5b4fc',
  '#ddd6fe',
  '#c4b5fd',
  '#e9d5ff',
  '#fbcfe8',
  '#fda4af',
  '#fdba74'
]

export interface Notification {
  id: number
  kind: string
  message: string
  createdAt: string
  dismissedAt: string | null
}

export interface AppSettings {
  dayStartHour: number
}

export interface AppVersionInfo {
  version: string
  repository: string
}

export interface UpdateCheckResult {
  hasUpdate: boolean
  currentVersion: string
  latestVersion: string | null
  releaseUrl: string | null
  releaseNotes: string | null
}

export interface SystemUpdateResult {
  ok: boolean
  files: number
  message: string
}

export type TransactionType = 'deposit' | 'withdraw' | 'transfer' | 'casino' | 'bonus'
export type Direction = 'in' | 'out'

/**
 * Why a day-closing write-off was made. The row itself is always of type
 * `casino` (that is its accounting shape); the reason is what the popup records
 * and the badge in «Транзакции» shows.
 */
export type WriteoffReason = 'casino' | 'fx' | 'other'

export const WRITEOFF_REASONS: readonly WriteoffReason[] = ['casino', 'fx', 'other']

export const WRITEOFF_REASON_LABELS: Record<WriteoffReason, string> = {
  casino: 'Казино',
  fx: 'Разница курсов',
  other: 'Прочее'
}

export const WRITEOFF_REASON_HINTS: Record<WriteoffReason, string> = {
  casino: 'Остаток дня — игра в казино',
  fx: 'Курс изменился между записью баланса и операцией',
  other: 'Ничего из перечисленного — поясни в комментарии'
}

export interface Transaction {
  id: number
  roomId: number
  roomName: string
  type: TransactionType
  amount: number
  fee: number
  currency: string
  direction: Direction
  counterpart: string | null
  destinationRoomId: number | null
  destinationRoomName: string | null
  /** Exact credited amount of a cross-currency transfer; null = derived from the day rate. */
  destAmount: number | null
  /** Cash currency of the destination room; null when there is no destination. */
  destCurrency: string | null
  date: string
  comment: string | null
  createdAt: string
  amountUsd: number | null
  /** `fee` converted to USD; null when its currency has no rate on that day. */
  feeUsd: number | null
  /** What the program would have credited (receiver currency); null when there is nothing to compare. */
  fxExpectedDest: number | null
  /** `fxExpectedDest - destAmount` in USD: positive = loss, negative = gain, null = nothing to compare. */
  fxDiffUsd: number | null
  /** Стоимость строки: `feeUsd` плюс `fxDiffUsd`; null, как `feeUsd`, когда курса для комиссии нет. */
  costUsd: number | null
  /** System day-closing write-off: immutable on the server, no edit controls. */
  writeoff: boolean
  /** Why the write-off was made; null for user-entered rows. */
  writeoffReason: WriteoffReason | null
}

/**
 * Зеркало серверного `transactionsTotals` (`services/funds.ts`): итоги по тем же
 * строкам, что вернул список. Клиент их не пересчитывает — только форматирует.
 */
export type FlowScope = 'all_without_transfers' | 'type' | 'none'

export interface TransactionTotals {
  feeUsd: number
  /** Сырые мин. единицы по валютам — между валютами не складываются. */
  feeByCurrency: Record<string, number>
  missingRateRows: number
  /** Знаковая сумма внешних потоков без переводов; null — нет курса или режим без суммы. */
  flowUsd: number | null
  flowScope: FlowScope
  flowCountedRows: number
  flowMissingRateRows: number
  transfers: { count: number; feeUsd: number }
  /** Чистая курсовая разница переводов: потери минус выгоды. */
  fxNetLossUsd: number
  /** «Комиссии по фильтру»: `feeUsd + fxNetLossUsd`, посчитано сервером. */
  costUsd: number
  /** Кросс-валютные переводы, где разницу посчитать нельзя: нет точной суммы либо нет курса. */
  fxNotCountedTransfers: number
}

/**
 * Зеркало серверного `services/moneyOverview.ts` (виджет «Куда уходят деньги»).
 * Все суммы приходят готовыми в минимальных единицах USD: клиент их не пересчитывает.
 */
export interface OverviewPeriod {
  dateFrom: string
  dateTo: string
}

export interface SumCount {
  usd: number
  count: number
}

export interface OverviewCash {
  depositedUsd: number
  withdrawnUsd: number
  netInUsd: number
  missingRateRows: number
}

export interface OverviewFeeRoom {
  roomId: number
  name: string
  usd: number
  count: number
}

export type OverviewFeeType = Extract<TransactionType, 'deposit' | 'withdraw' | 'transfer'>

export interface OverviewFees {
  totalUsd: number
  rows: number
  missingRateRows: number
  byType: Record<OverviewFeeType, SumCount>
  /** Сырые мин. единицы по валютам — между валютами не складываются. */
  byCurrency: Record<string, number>
  byRoom: OverviewFeeRoom[]
}

export interface OverviewCasino {
  totalUsd: number
  winsUsd: number
  lossesUsd: number
  manualUsd: number
  autoUsd: number
  rows: number
  missingRateRows: number
  byReason: Record<WriteoffReason, SumCount>
}

export interface OverviewBonus {
  totalUsd: number
  /** Сумма положительных начислений. */
  creditedUsd: number
  /** Сумма отрицательных строк (удержаний), знаком. */
  withheldUsd: number
  rows: number
  missingRateRows: number
}

export interface OverviewFxExcluded {
  noDestAmount: number
  sameCurrency: number
  noRate: number
}

export interface OverviewFx {
  lossesUsd: number
  gainsUsd: number
  netLossUsd: number
  rows: number
  excluded: OverviewFxExcluded
}

export interface OverviewRoom {
  roomId: number
  name: string
  depositedUsd: number
  withdrawnUsd: number
  feesUsd: number
  casinoUsd: number
  /** Начисления рума за период (рейкбек/кэшбэк), знаком. Вне `cash`: это прибыль, а не внесённые деньги. */
  bonusUsd: number
  fxUsd: number
  /** Комиссии рума вместе с курсовой разницей: `feesUsd + fxUsd`. Сумма по румам равна `costs.totalUsd`. */
  costsUsd: number
  transfersOut: number
  transfersIn: number
}

export interface OverviewRoute {
  fromRoomId: number
  fromRoomName: string
  /** null, когда рум-получатель удалён. */
  toRoomId: number | null
  toRoomName: string
  count: number
  feeUsd: number
  /** Курсовая разница переводов этого маршрута; 0 там, где посчитать нельзя. */
  fxUsd: number
  /** Стоимость маршрута: `feeUsd + fxUsd`. */
  costsUsd: number
  feeByCurrency: Record<string, number>
}

/** «Комиссии» одной сущностью: явные комиссии плюс курсовая разница переводов. */
export interface OverviewCosts {
  totalUsd: number
  feesUsd: number
  fxNetLossUsd: number
  fxLossesUsd: number
  fxGainsUsd: number
  missingRateRows: number
  /** Кросс-валютные переводы, где курсовую разницу посчитать нельзя: нет точной суммы либо нет курса. */
  fxNotCountedTransfers: number
}

export interface MoneyOverview {
  period: OverviewPeriod
  cash: OverviewCash
  fees: OverviewFees
  casino: OverviewCasino
  bonus: OverviewBonus
  fx: OverviewFx
  costs: OverviewCosts
  rooms: OverviewRoom[]
  routes: OverviewRoute[]
}

export interface FlowTotal {
  roomId: number
  currency: string
  direction: Direction
  total: number
}

export const TRANSACTION_TYPE_LABELS: Record<TransactionType, string> = {
  deposit: 'Депозит',
  withdraw: 'Вывод',
  casino: 'Казино',
  bonus: 'Бонус',
  transfer: 'Перевод'
}

/**
 * Подпись «Направления» для знаковых типов: направление читается из знака суммы,
 * и депозитные слова («В рум»/«Из рума») соврали бы о происхождении денег.
 * Казино — игра, бонус — начисление рума (рейкбек, кэшбэк).
 */
export const SIGNED_TYPE_LABELS: Record<'casino' | 'bonus', Record<Direction, string>> = {
  casino: { in: 'Выигрыш', out: 'Проигрыш' },
  bonus: { in: 'Начисление', out: 'Удержание' }
}

/** Типы, у которых направление читается из знака суммы, а комиссии не бывает. */
export function isSignedType(type: TransactionType): boolean {
  return type === 'casino' || type === 'bonus'
}

export const DIRECTION_LABELS: Record<Direction, string> = {
  in: 'В рум',
  out: 'Из рума'
}

export interface BalanceEntry {
  roomId: number
  roomName: string
  date: string
  amount: number
  currency: string
  source: 'manual' | 'auto'
}

export interface RateInfo {
  /** Latest known rate for the pair (the value conversions fall back to). */
  rate: number | null
  /** Day that rate belongs to. */
  date: string | null
  /** When the feed last wrote that row (ISO). */
  updatedAt: string | null
  /** This feed has not updated within the staleness window. */
  stale: boolean
}

export interface CurrentBalances {
  balances: Array<
    BalanceEntry & {
      amountUsd: number | null
      staleRate: boolean
      hasTournaments: boolean
      pendingImport: boolean
    }
  >
  totalUsd: number | null
  rates: { stale: boolean; usdRub: RateInfo; eurUsd: RateInfo; cnyUsd: RateInfo }
}

export interface RoomProfit {
  roomId: number
  roomName: string
  currency: string
  delta: number | null
  flowInUsd: number
  flowOutUsd: number
  profitUsd: number | null
  casinoUsd: number
  /** Начисления рума за день (рейкбек, кэшбэк), знаком: свои деньги дня, вне турнира и вне казино. */
  bonusUsd: number
  /** The residual the user accepted and that still matches the day's math (0 when none). */
  acknowledgedUsd: number
  pokerProfitUsd: number | null
  convertible: boolean
}

export interface SessionDay {
  date: string
  rooms: RoomProfit[]
  totalUsd: number | null
}

export type Currency = string

export const COMMON_CURRENCIES = ['RUB', 'USD', 'EUR', 'CNY'] as const

export interface RoomTemplate {
  key: string
  label: string
  insertName: string
  rateSource: string
  rateSourceLabel: string
}

export const RATE_SOURCE_LABEL: Record<string, string> = {
  pokerdom: 'Курс PokerDom (USD→RUB)',
  'er-api': 'Курс EUR/USD и CNY/USD (er-api)'
}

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
}

export interface TournamentLineInput {
  buyin: number
  result: number
  currency: string
}

export interface TournamentImportEntry {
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

export interface TournamentImportFailure {
  source: string
  error: string
}

export interface TournamentImportResult {
  tournaments: TournamentImportEntry[]
  successfullyParsed: number
  failures: TournamentImportFailure[]
  totalSources: number
}

export interface TournamentDetailRow {
  date: string
  roomName: string
  place: string | null
  buyinUsd: number | null
  profitUsd: number | null
}

export interface TournamentGroup {
  key: string
  label: string
  count: number
  totalBuyinUsd: number
  totalProfitUsd: number
  roiPercent: number | null
  bestRank: number | null
  avgEntrants: number | null
  rows: TournamentDetailRow[]
}

export interface TournamentSummary {
  count: number
  totalBuyinUsd: number
  totalProfitUsd: number
  roiPercent: number | null
  blank: string | null
  groups: TournamentGroup[]
}

/** Per-buy-in row of the isolated Mystery Battle Royale breakdown. */
export interface MbrBreakdownRow {
  buyin: number
  count: number
  profit: number
  roi: number | null
  avgPosition: number | null
}

/** Isolated Mystery Battle Royale KPI block (server `mbr`). */
export interface MbrSummary {
  count: number
  totalBuyinUsd: number
  totalProfitUsd: number
  roiPercent: number | null
  avgPosition: number | null
  blank: string | null
  breakdown: MbrBreakdownRow[]
}

export interface DayReconcile {
  date: string
  roomId: number
  roomName: string
  /** Окно `(spanFrom, spanTo]`, если ручной баланс покрывает пропущенные дни. */
  spanFrom?: string | null
  spanTo?: string
  multiDay?: boolean
  sessionProfitUsd: number | null
  tournamentProfitUsd: number
  casinoUsd: number
  /** Начисления рума за день (рейкбек, кэшбэк), знаком: отдельный член `R = S − T − X − B`. */
  bonusUsd: number
  remainderUsd: number | null
  discrepancyPct: number | null
  flagged: boolean
  /** The residual was explicitly accepted (no casino row): the day is not flagged. */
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

/** An orphaned discrepancy merged into the Депозиты и выводы tab. */
export interface OrphanedDiscrepancy {
  date: string
  roomId: number
  roomName: string
  amountUsd: number
}

export interface TimelinePoint {
  seq: number
  date: string
  roomId: number
  roomName: string
  profitUsd: number
  cumulativeUsd: number
}

export interface CalendarDay {
  date: string
  count: number
  profitUsd: number | null
}

/** One month bucket of the long-range activity view. */
export interface ActivityMonthCount {
  month: string
  count: number
  profitUsd: number | null
}

interface ActivityTotals {
  dateFrom: string
  dateTo: string
  totalCount: number
  totalProfitUsd: number
  blank: string | null
}

/** One month of the classic calendar grid (every day of the month, empty days included). */
export interface ActivityMonthGrid {
  year: number
  month: number
  days: CalendarDay[]
}

/** Short period — the full month(s) the period touches. */
export interface ActivityViewCalendar extends ActivityTotals {
  mode: 'calendar'
  months: ActivityMonthGrid[]
}

/** Long period — one cell per month. */
export interface ActivityViewMonths extends ActivityTotals {
  mode: 'months'
  months: ActivityMonthCount[]
}

export type ActivityView = ActivityViewCalendar | ActivityViewMonths

export interface SessionStat {
  date: string
  profitUsd: number | null
}

export interface TournamentPoint {
  seq: number
  date: string
  profitUsd: number
  cumulativeUsd: number
}

export interface TournamentDayCount {
  date: string
  count: number
}

export interface TopTournament {
  profitUsd: number
  date: string
  roomId: number
  roomName: string
}

export interface SessionStatsResult {
  sessions: SessionStat[]
  totalProfitUsd: number | null
  bestSessionUsd: number | null
  worstSessionUsd: number | null
  /** Total poker tournaments (MTT + MBR); `mbrCount` is the MBR subset. */
  tournamentCount: number
  mbrCount: number
  topTournament: TopTournament | null
  tournamentDays: TournamentDayCount[]
  profitSeries: TournamentPoint[]
  averageBuyinUsd: number | null
  roiPercent: number | null
}