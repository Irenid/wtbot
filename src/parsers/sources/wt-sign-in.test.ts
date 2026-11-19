import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extLoginUrl,
  gaijinRenewalCookies,
  GAIJIN_RELOGIN_URL,
  gseaFetchBody,
  gseaSessionFromJson,
  isSignedInSession,
  isSiteLogout,
  pageAccountId,
  reLoginUrlFromHtml,
  sessionToken,
} from './wt-sign-in.js'

/** The GSEA_init block of https://warthunder.com/en/ as an anonymous visitor got it on 2026-10-13. */
const ANONYMOUS_PAGE = `
        w['GSEA_init'] = {
            debug: false,
            loginURI: 'https://login.gaijin.net',
            embedURI: 'https://embed.gaijin.net',
            autoLogin: true,
            uid: '',
            jwt: '',
            queryContext: '${GAIJIN_RELOGIN_URL}',
            onLoad: (client) => {
                client.on('change', (newSession, oldSession) => {
                    if (newSession.uid !== oldSession.uid) {`

test('reLoginUrlFromHtml reads the reLogin address of the site page', () => {
  assert.equal(reLoginUrlFromHtml(ANONYMOUS_PAGE), GAIJIN_RELOGIN_URL)
  assert.equal(reLoginUrlFromHtml('<html><body>no sign-in script</body></html>'), null)
})

test('reLoginUrlFromHtml accepts only a Gaijin SSO page', () => {
  const page = (url: string) => `queryContext: '${url}',`
  assert.equal(reLoginUrlFromHtml(page('https://login.example.com/en/sso/reLogin/?a=1')), null)
  assert.equal(reLoginUrlFromHtml(page('https://login.gaijin.net/en/download/')), null)
  assert.equal(reLoginUrlFromHtml(page('not a url')), null)
  assert.equal(
    reLoginUrlFromHtml(page('https://login.gaijin.net/en/sso/reLogin/?return_url=x&crc=y')),
    'https://login.gaijin.net/en/sso/reLogin/?return_url=x&crc=y',
  )
})

test('pageAccountId tells an anonymous page from a signed-in one', () => {
  assert.equal(pageAccountId(ANONYMOUS_PAGE), '')
  assert.equal(pageAccountId(ANONYMOUS_PAGE.replace("uid: ''", "uid: '123456789'")), '123456789')
  assert.equal(pageAccountId('<html></html>'), null)
})

test('a signed-in set names the account and carries its token', () => {
  const anonymous = [{ name: 'identity_sid', value: 'sid' }]
  const signedIn = [...anonymous, { name: 'identity_id', value: '42' }, { name: 'identity_token', value: 'tok' }]
  assert.equal(isSignedInSession(anonymous), false)
  assert.equal(isSignedInSession(signedIn), true)
  assert.equal(isSignedInSession(signedIn.filter(({ name }) => name !== 'identity_id')), false)
  assert.equal(isSignedInSession([{ name: 'identity_id', value: '42' }, { name: 'identity_token', value: '' }]), false)
  assert.equal(sessionToken(signedIn), 'tok')
  assert.equal(sessionToken(anonymous), null)
})

const gaijinIdentityCookie = {
  domain: '.login.gaijin.net', path: '/', secure: true,
}
const gaijinSignIn = [
  { ...gaijinIdentityCookie, name: 'identity_id', value: '42' },
  { ...gaijinIdentityCookie, name: 'identity_token', value: 'gaijin-token' },
  { ...gaijinIdentityCookie, name: 'identity_sid', value: 'gaijin-sid' },
]
const duplicateGaijinSid = {
  name: 'identity_sid', value: 'host-sid', domain: 'login.gaijin.net', path: '/', secure: false,
}

test('Gaijin renewal sends the secure domain SID when an insecure host-only copy would shadow it', () => {
  const otherCookie = { ...duplicateGaijinSid, name: 'locale', value: 'en' }
  const cookies = [duplicateGaijinSid, ...gaijinSignIn, otherCookie]

  assert.deepEqual(gaijinRenewalCookies(cookies), [...gaijinSignIn, otherCookie])
})

test('Gaijin renewal preserves a host-only SID without a matching secure domain sign-in', () => {
  const withoutDomainSid = gaijinSignIn.filter(({ name }) => name !== 'identity_sid')
  const withoutDomainToken = gaijinSignIn.filter(({ name }) => name !== 'identity_token')
  const pathScoped = { ...duplicateGaijinSid, path: '/api' }
  const secureHost = { ...duplicateGaijinSid, secure: true }

  for (const cookies of [
    [...withoutDomainSid, duplicateGaijinSid],
    [...withoutDomainToken, duplicateGaijinSid],
    [...gaijinSignIn, pathScoped],
    [...gaijinSignIn, secureHost],
  ]) {
    assert.deepEqual(gaijinRenewalCookies(cookies), cookies)
  }
})

test('isSiteLogout matches the site sign-out in every language and nothing else', () => {
  const at = (url: string) => isSiteLogout(new URL(url))
  assert.equal(at('https://warthunder.com/en/logout'), true)
  assert.equal(at('https://warthunder.com/ru/logout/?_csrf=x'), true)
  assert.equal(at('https://WARTHUNDER.com/logout'), true)
  assert.equal(at('https://warthunder.com/en/community/searchplayers?name=logout'), false)
  assert.equal(at('https://warthunder.com/en/logout-guide'), false)
  assert.equal(at('https://login.gaijin.net/en/logout'), false)
  assert.equal(at('https://warthunder.com.example.org/en/logout'), false)
})

const gseaAnswer = (payload: object) => JSON.stringify({ status: 'OK', payload })

test('the GSEA v2 JSON body uses the site script’s query context encoding', () => {
  const { q } = gseaFetchBody(GAIJIN_RELOGIN_URL)
  assert.match(q, /^[\w.-]+$/)
  const decoded = Buffer.from(q.replaceAll('.', '+').replaceAll('_', '/').replaceAll('-', '='), 'base64').toString('latin1')
  assert.equal(decoded, GAIJIN_RELOGIN_URL)
})

test('GSEA v2 distinguishes a refresh token, a missing session and a failed response', () => {
  const signedIn = { status: 'ok', secondary: false, uname: 'nick', uid: '42', jwt: 'j.w.t', source: 'session', rt: 'rt_Token-123' }
  assert.deepEqual(gseaSessionFromJson(gseaAnswer(signedIn)), { signedIn: true, accountId: '42', refreshToken: 'rt_Token-123' })
  assert.deepEqual(gseaSessionFromJson(gseaAnswer({
    status: 'unknown', secondary: false, source: 'session', errors: [{ error: 'no_session' }],
  })), { signedIn: false })
  // Signed in without a token, or a token with odd characters: a format change, not "signed out".
  assert.equal(gseaSessionFromJson(gseaAnswer({ ...signedIn, rt: undefined })), null)
  assert.equal(gseaSessionFromJson(gseaAnswer({ ...signedIn, rt: 'a b"c<d>e' })), null)
  assert.equal(gseaSessionFromJson(gseaAnswer({ status: 'unknown', errors: [{ error: 'temporary_failure' }] })), null)
  assert.equal(gseaSessionFromJson('<html>error</html>'), null)
  assert.equal(gseaSessionFromJson('{"status":"ERROR","payload":{}}'), null)
})

test('extLoginUrl hands the token to the site', () => {
  assert.equal(extLoginUrl('a+b/c='), 'https://warthunder.com/extLogin?refresh_token=a%2Bb%2Fc%3D')
})
