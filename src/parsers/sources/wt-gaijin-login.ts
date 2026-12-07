import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserContext, Cookie, Locator, Page } from 'playwright-core'
import { GAIJIN_ORIGIN, GSEA_FETCH_URL, gaijinRenewalCookies, isSignedInSession, sessionToken } from './wt-sign-in.js'

const LOGIN_FORM = 'form#js-form'
const LOGIN_INPUT = 'input[type=email][name=login]'
const PASSWORD_INPUT = 'input[type=password][name=password]'
const SUBMIT = 'button[type=submit]:visible, input[type=submit]:visible'
const VERIFICATION_INPUT = [
  'input[autocomplete=one-time-code]:visible',
  'input[name=code]:visible',
  'iframe[src*="/recaptcha/api2/bframe"]:visible',
  'iframe[src*="challenges.cloudflare.com"]:visible',
].join(', ')
const CREDENTIALS_FILE = 'gaijin-login.json'
const CREDENTIALS_MAX_BYTES = 4_096
const FORM_TIMEOUT_MS = 15_000
const AUTOFILL_WAIT_MS = 3_000
const SESSION_WAIT_MS = 20_000
const SESSION_POLL_MS = 500
const NO_FORM_RETRY_MS = 30 * 60_000
/** A rejected password or verification prompt must not be submitted on each renewal. */
const SUBMISSION_RETRY_MS = 6 * 60 * 60_000

export interface LoginCredentials {
  login: string
  password: string
}

let nextLoginAt = 0
let verificationPage: Page | null = null

/** GSEA confirmed a working Gaijin session, so any recovery prompt is finished. */
export async function finishGaijinLogin(): Promise<void> {
  const page = verificationPage
  verificationPage = null
  nextLoginAt = 0
  await page?.close().catch(() => undefined)
}

export function isGaijinVerificationPage(page: Page): boolean {
  return page === verificationPage
}

/** Reads a private owner-only (0600) JSON `{ login, password }` file. */
export async function readGaijinCredentialsFile(file: string): Promise<LoginCredentials | null> {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.size > CREDENTIALS_MAX_BYTES || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
      throw new Error('Invalid credentials file metadata')
    }
    const data: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (typeof data === 'object' && data !== null) {
      const { login, password } = data as Partial<Record<keyof LoginCredentials, unknown>>
      if (typeof login === 'string' && login.trim() !== '' && typeof password === 'string' && password !== '') {
        return { login: login.trim(), password }
      }
    }
    throw new Error('Invalid credentials file content')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[wt-browser] Check the private Gaijin credentials file ${file.split(/[/\\]/).pop() ?? CREDENTIALS_FILE}`)
    }
    return null
  }
}

/** An optional local secret in the parser's persistent browser profile. */
export function readGaijinCredentials(profile: string): Promise<LoginCredentials | null> {
  return readGaijinCredentialsFile(join(profile, CREDENTIALS_FILE))
}

export async function hasGaijinVerificationPrompt(page: Page): Promise<boolean> {
  return page.locator(VERIFICATION_INPUT).first().isVisible().catch(() => false)
}

/**
 * Fills and submits Gaijin's verified first-party login form (`form#js-form`)
 * on an already loaded `login.gaijin.net` page. Never touches CAPTCHAs or 2FA.
 */
export async function submitGaijinLoginForm(
  page: Page,
  credentials: LoginCredentials | null,
): Promise<'submitted' | 'verification-needed' | 'no-form'> {
  if (await hasGaijinVerificationPrompt(page)) return 'verification-needed'
  const login = await loginForm(page)
  if (login === null) return 'no-form'
  if (credentials === null) {
    if (!(await autofillAvailable(page))) return 'no-form'
  } else {
    await login.form.locator(LOGIN_INPUT).fill(credentials.login, { timeout: FORM_TIMEOUT_MS })
    await login.form.locator(PASSWORD_INPUT).fill(credentials.password, { timeout: FORM_TIMEOUT_MS })
  }
  const submission = await loginForm(page)
  if (submission === null) return 'no-form'
  await submission.submit.click({ timeout: FORM_TIMEOUT_MS })
  return 'submitted'
}

/**
 * Clicks a single trusted first-party confirm/authorize submit button on
 * `login.gaijin.net` when the browser is already signed in (no email/password
 * fields and no logout target).
 */
export async function submitGaijinGsidConfirmation(page: Page): Promise<boolean> {
  if (URL.parse(page.url())?.origin !== GAIJIN_ORIGIN) return false
  if (await hasGaijinVerificationPrompt(page)) return false
  if (await page.locator(LOGIN_FORM).isVisible().catch(() => false)) return false
  const submit = page.locator(SUBMIT)
  if (await submit.count() !== 1) return false
  const trusted = await submit.evaluate((element, origin) => {
    const button = element as unknown as {
      getAttribute(name: string): string | null
      form: { getAttribute(name: string): string | null; querySelector(s: string): unknown } | null
      ownerDocument: { baseURI: string; location: { origin: string } }
    }
    const form = button.form
    if (!form) return false
    if (form.querySelector('input[type=password]')) return false
    const action = button.getAttribute('formaction') ?? form.getAttribute('action') ?? button.ownerDocument.baseURI
    const destination = new URL(action, button.ownerDocument.baseURI)
    if (button.ownerDocument.location.origin !== origin || destination.origin !== origin) return false
    if (/logout|signout/i.test(destination.pathname)) return false
    return true
  }, GAIJIN_ORIGIN, { timeout: 5_000 }).catch(() => false)
  if (!trusted) return false
  await submit.click({ timeout: 5_000 }).catch(() => undefined)
  return true
}

async function loginForm(page: Page): Promise<{ form: Locator; submit: Locator } | null> {
  if (URL.parse(page.url())?.origin !== GAIJIN_ORIGIN) return null
  const form = page.locator(LOGIN_FORM)
  if (!(await form.isVisible())) return null
  const submit = form.locator(SUBMIT)
  if (await submit.count() !== 1) return null
  const trusted = await submit.evaluate((element, origin) => {
    const button = element as unknown as {
      getAttribute(name: string): string | null
      form: { getAttribute(name: string): string | null } | null
      ownerDocument: { baseURI: string; location: { origin: string } }
    }
    const action = button.getAttribute('formaction') ?? button.form?.getAttribute('action')
    const method = button.getAttribute('formmethod') ?? button.form?.getAttribute('method')
    if (!action || method?.toLowerCase() !== 'post') return false
    // The browser resolves relative actions against <base> and honors submit-button overrides.
    const destination = new URL(action, button.ownerDocument.baseURI)
    return button.ownerDocument.location.origin === origin
      && destination.origin === origin
      && destination.pathname.endsWith('/sso/login/procedure/')
  }, GAIJIN_ORIGIN, { timeout: FORM_TIMEOUT_MS })
  return trusted ? { form, submit } : null
}

async function autofillAvailable(page: Page): Promise<boolean> {
  return page.waitForFunction(({ login, password }) => {
    const { document } = globalThis as unknown as {
      document: { querySelector(selector: string): { value: string } | null }
    }
    const loginField = document.querySelector(login)
    const passwordField = document.querySelector(password)
    return Boolean(loginField?.value && passwordField?.value)
  }, {
    login: `${LOGIN_FORM} ${LOGIN_INPUT}`,
    password: `${LOGIN_FORM} ${PASSWORD_INPUT}`,
  }, { timeout: AUTOFILL_WAIT_MS })
    .then(() => true, () => false)
}

async function newGaijinCookies(context: BrowserContext, oldToken: string | null): Promise<Cookie[] | null> {
  const cookies = await context.cookies(GSEA_FETCH_URL)
  const auth = gaijinRenewalCookies(cookies)
  return isSignedInSession(auth) && sessionToken(auth) !== oldToken ? cookies : null
}

/**
 * Runs Gaijin's first-party form in the persistent profile so the site can
 * recognize the browser. The caller verifies the resulting session via GSEA.
 */
export async function recoverGaijinLogin(
  context: BrowserContext,
  profile: string,
  previousCookies: readonly Cookie[],
): Promise<Cookie[] | null> {
  if (Date.now() < nextLoginAt) return null
  nextLoginAt = Date.now() + NO_FORM_RETRY_MS
  const previousPrompt = verificationPage
  verificationPage = null
  await previousPrompt?.close().catch(() => undefined)
  const oldToken = sessionToken(gaijinRenewalCookies(previousCookies))
  const credentials = await readGaijinCredentials(profile)
  let page: Page | null = null
  let cookies: Cookie[] | null = null
  let challenge = false
  let submitted = false
  let visitFailed = false
  try {
    page = await context.newPage()
    const response = await page.goto(GAIJIN_ORIGIN, { waitUntil: 'domcontentloaded', timeout: FORM_TIMEOUT_MS })
    challenge = response?.status() === 403 && response.headers()['cf-mitigated'] === 'challenge'
    cookies = await newGaijinCookies(context, oldToken)
    if (cookies !== null) return cookies
    if (response?.ok() !== true || challenge || await page.locator(VERIFICATION_INPUT).first().isVisible()) return null
    const login = await loginForm(page)
    if (login === null) return null
    if (credentials === null) {
      if (!(await autofillAvailable(page))) return null
    } else {
      await login.form.locator(LOGIN_INPUT).fill(credentials.login, { timeout: FORM_TIMEOUT_MS })
      await login.form.locator(PASSWORD_INPUT).fill(credentials.password, { timeout: FORM_TIMEOUT_MS })
    }
    const submission = await loginForm(page)
    if (submission === null) return null
    nextLoginAt = Date.now() + SUBMISSION_RETRY_MS
    submitted = true
    await submission.submit.click({ timeout: FORM_TIMEOUT_MS })

    const deadline = Date.now() + SESSION_WAIT_MS
    while (Date.now() < deadline) {
      cookies = await newGaijinCookies(context, oldToken)
      if (cookies !== null) return cookies
      if (await page.locator(VERIFICATION_INPUT).first().isVisible()) break
      await page.waitForTimeout(SESSION_POLL_MS)
    }
  } catch {
    visitFailed = true
  } finally {
    if (page !== null && cookies === null && URL.parse(page.url())?.origin === GAIJIN_ORIGIN
      && (challenge || await page.locator(VERIFICATION_INPUT).first().isVisible().catch(() => false))) {
      verificationPage = page
      nextLoginAt = Date.now() + SUBMISSION_RETRY_MS
      console.warn('[wt-browser] Gaijin sign-in needs verification in the browser (VNC)')
    } else {
      // Playwright errors at a credential field can include its input.
      if (cookies === null && (visitFailed || submitted)) console.warn('[wt-browser] Gaijin did not complete the automatic sign-in')
      await page?.close().catch(() => undefined)
    }
  }
  return null
}
