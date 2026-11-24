import { existsSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { parseUsdRateFromPage } from './parse.js'

/**
 * Mirrors are configurable through `POKERDOM_MIRRORS` (comma-separated). The defaults
 * hold the mirror the user confirmed live (2026-11-24) first and the older ones as
 * fallbacks — a dead mirror costs one navigation timeout instead of the whole refresh.
 *
 * PokerDom rotates mirror domains, and a rotation is not instantaneous across all of
 * them: on 2026-11-24 both 45.149.14.0/24 mirrors were unreachable at the same time
 * (`page.goto` timeout / `ERR_CONNECTION_RESET`) while `pd-play-8n5r3.com`
 * (185.171.229.0/24) served the rate. That is why the list keeps mirrors from
 * different netblocks rather than two aliases of one host group.
 */
const DEFAULT_POKERDOM_MIRRORS: readonly string[] = [
  'https://pd-play-8n5r3.com/poker',
  'https://plk7pokerdom.com/poker',
  'https://pd-play-x7wq3.com/poker'
]
const PAGE_TIMEOUT_MS = 30_000
const TEXT_WAIT_MS = 30_000
/**
 * Ceiling for every Playwright call that would otherwise be unbounded. `goto`
 * and `waitForSelector` pass their timeouts explicitly; the context default
 * covers the rest — `locator.innerText()` defaults to no timeout at all, so a
 * wedged page would leave `scrapeUsdRub` pending forever and the refresh retry
 * would never even start (the attempt would never settle).
 */
const ACTION_TIMEOUT_MS = 30_000
const ATTEMPTS = 3

/** Ordered, deduplicated mirror list; an empty/garbage variable falls back to the defaults. */
export function resolvePokerDomUrls(raw: string | undefined = process.env.POKERDOM_MIRRORS): string[] {
  const parsed = (raw ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => /^https?:\/\/\S+$/i.test(part))
  const unique = [...new Set(parsed)]
  return unique.length > 0 ? unique : [...DEFAULT_POKERDOM_MIRRORS]
}

let browserPromise: Promise<Browser> | null = null

const WIN_SYSTEM_APPS = [
  ['Google', 'Chrome', 'Application', 'chrome.exe'],
  ['Microsoft', 'Edge', 'Application', 'msedge.exe']
] as const

// Playwright ships one binary layout per OS; the fallback probes every known
// layout inside a cached `chromium-*` folder so a folder moved between platforms
// (or a machine where only a system browser exists) still resolves.
const CHROMIUM_LAYOUTS = [
  { sub: 'chrome-win64', exe: 'chrome.exe' },
  { sub: 'chrome-linux', exe: 'chrome' },
  { sub: 'chrome-mac', exe: path.join('Chromium.app', 'Contents', 'MacOS', 'Chromium') },
  { sub: 'chrome-headless-shell-win64', exe: 'chrome-headless-shell.exe' },
  { sub: 'chrome-headless-shell-linux64', exe: 'chrome-headless-shell' },
  { sub: 'chrome-headless-shell-mac-arm64', exe: 'chrome-headless-shell' },
  { sub: 'chrome-headless-shell-mac-x64', exe: 'chrome-headless-shell' }
] as const

// System browsers on Unix-like systems live at fixed absolute locations (unlike
// Windows, where they sit under Program Files roots resolved at runtime).
const POSIX_SYSTEM_APPS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
] as const

/** Playwright's browser cache directory for the running OS (or `PLAYWRIGHT_BROWSERS_PATH`). */
export function defaultPlaywrightRoot(platform: NodeJS.Platform = os.platform(), home: string = os.homedir()): string {
  const override = process.env.PLAYWRIGHT_BROWSERS_PATH
  if (override && override !== '0') return override
  if (platform === 'win32') return path.join(home, 'AppData', 'Local', 'ms-playwright')
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'ms-playwright')
  return path.join(home, '.cache', 'ms-playwright')
}

export function resolveBrowserCandidates(
  playwrightRoot = defaultPlaywrightRoot(),
  systemRoots: readonly string[] = winSystemRoots()
): string[] {
  const candidates: string[] = []
  const dirs = (() => {
    try {
      return readdirSync(playwrightRoot)
    } catch {
      return [] as string[]
    }
  })()
  for (const dir of dirs) {
    if (!dir.startsWith('chromium')) continue
    for (const layout of CHROMIUM_LAYOUTS) {
      const exe = path.join(playwrightRoot, dir, layout.sub, layout.exe)
      if (existsSync(exe)) candidates.push(exe)
    }
  }
  for (const root of systemRoots) {
    for (const parts of WIN_SYSTEM_APPS) {
      const exe = path.join(root, ...parts)
      if (existsSync(exe)) candidates.push(exe)
    }
  }
  if (os.platform() !== 'win32') {
    for (const exe of POSIX_SYSTEM_APPS) {
      if (existsSync(exe)) candidates.push(exe)
    }
  }
  return candidates
}

function winSystemRoots(): readonly string[] {
  if (os.platform() !== 'win32') return []
  return [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((p): p is string => Boolean(p))
}

async function launchBrowser(): Promise<Browser> {
  let defaultErr: unknown
  try {
    return await chromium.launch({ headless: true })
  } catch (err) {
    defaultErr = err
  }
  const msg = defaultErr instanceof Error ? defaultErr.message : String(defaultErr)
  if (!msg.includes('Executable doesn\'t exist')) throw defaultErr
  const candidates = resolveBrowserCandidates()
  if (candidates.length === 0) {
    throw new Error('Chromium для Playwright не установлен, и системный Chrome/Edge не найден. Выполните: npx playwright install chromium', { cause: defaultErr })
  }
  let lastErr: unknown = defaultErr
  for (const candidate of candidates) {
    try {
      return await chromium.launch({ headless: true, executablePath: candidate })
    } catch (fallbackErr) {
      lastErr = fallbackErr
    }
  }
  const detail = lastErr instanceof Error ? lastErr.message : String(lastErr)
  throw new Error(`Не удалось запустить ни один из браузеров (проверены: ${candidates.join(', ')}): ${detail}`, { cause: lastErr })
}

export function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    const pending = launchBrowser()
    browserPromise = pending
    pending.then(
      (browser) => {
        // A crashed Chromium (OOM, killed by the OS, a manual close) keeps its
        // promise resolved but rejects every `newContext` from then on, so the
        // cache has to be dropped — otherwise each later attempt fails
        // instantly and only a restart would heal the scraper.
        browser.on('disconnected', () => {
          if (browserPromise === pending) browserPromise = null
        })
      },
      // A failed launch must not be cached: the next call has to try again.
      // The handler also keeps the rejection from surfacing as an unhandled one
      // — the awaiting caller still gets it.
      () => {
        if (browserPromise === pending) browserPromise = null
      }
    )
  }
  return browserPromise
}

export async function closeBrowser(): Promise<void> {
  if (browserPromise) {
    const browser = await browserPromise.catch(() => null)
    if (browser) await browser.close().catch(() => undefined)
    browserPromise = null
  }
}

/** Fetch the USD → RUB rate from the PokerDom page using a headless browser. */
export async function scrapeUsdRub(): Promise<number> {
  const urls = resolvePokerDomUrls()
  const browser = await getBrowser()
  let lastErr: unknown = null

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const context = await browser.newContext({ locale: 'ru-RU' })
      try {
        // every call without an explicit timeout (page creation, innerText) is
        // capped by this, so an attempt always settles
        context.setDefaultTimeout(ACTION_TIMEOUT_MS)
        const page: Page = context.pages()[0] ?? (await context.newPage())
        return await scrapeFromMirrors(page, urls)
      } finally {
        await context.close().catch(() => undefined)
      }
    } catch (err) {
      lastErr = err
      if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, 5_000 * attempt))
    }
  }
  throw new Error(`PokerDom scraper failed after ${ATTEMPTS} attempts: ${errorMessage(lastErr)}`)
}

export type MirrorLog = (url: string, reason: string) => void

const defaultMirrorLog: MirrorLog = (url, reason) => {
  console.info(`[rates] PokerDom mirror unavailable ${url}: ${reason}`)
}

/**
 * Walks the mirrors in order and returns the rate from the first one that answers.
 * A navigation timeout, a DNS failure (`ERR_NAME_NOT_RESOLVED`), a page that never
 * shows the USD block, or an unparsable rate only demotes that single mirror: it is
 * reported at info level and the loop moves on. When every mirror is exhausted we
 * throw one aggregated error naming each mirror and its reason — that message is what
 * the rate notification shows in the UI.
 */
export async function scrapeFromMirrors(
  page: Page,
  urls: readonly string[],
  log: MirrorLog = defaultMirrorLog
): Promise<number> {
  const failures: string[] = []
  for (const url of urls) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS })
      await page.waitForSelector('body:has-text("USD")', { timeout: TEXT_WAIT_MS })
      return await parsePage(page)
    } catch (err) {
      const reason = errorMessage(err)
      failures.push(`${url} — ${reason}`)
      log(url, reason)
    }
  }
  throw new Error(`Все зеркала PokerDom недоступны (${urls.length}): ${failures.join('; ')}`)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function parsePage(page: Page): Promise<number> {
  const text = await page.locator('body').innerText({ timeout: ACTION_TIMEOUT_MS })
  return parseUsdRateFromPage(text)
}