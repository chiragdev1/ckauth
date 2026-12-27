import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkUnlimitedRoutes } from './unlimited-routes.js'

const FILE = 'src/app/shop/routes.ts'
const limited = "shopRouter.post('/buy', rateLimits.buyPerUser, controller.handleBuy)"
const open = "shopRouter.get('/list', controller.handleList)"
const check = (lines, listed = {'shopRouter get /list': 'a public list'}) => checkUnlimitedRoutes(new Map([[FILE, lines.join('\n')]]), {[FILE]: listed})

test('a limited route and a listed one are fine', () => {
  assert.deepEqual(check([limited, open]), [])
})

test('a new route without a limit fails, whatever guards it', () => {
  for(const route of ["shopRouter.delete('/list', authenticateToken, controller.handleClear)", "shopRouter.all('/any', controller.handleAny)"]) {
    const failures = check([limited, open, route])
    assert.equal(failures.length, 1, route)
    assert.match(failures[0], /no rate limit/)
  }
})

test('a route the check cannot read fails', () => {
  for(const route of ["shopRouter.post(\n  '/split', controller.handleSplit)", "shopRouter.route('/x').get(controller.handleX)", 'shopRouter.get("/quotes", controller.handleQuotes)', "  shopRouter.get('/inside', controller.handleInside)"]) {
    assert.match(check([open, route]).join(), /could read/, route)
  }
})

test('an entry that no longer applies fails', () => {
  assert.equal(check([limited]).length, 1)
  assert.equal(checkUnlimitedRoutes(new Map(), {[FILE]: {}}).length, 1)
})

test('a route on the app itself fails, except the one that says node is running', () => {
  const failures = checkUnlimitedRoutes(new Map(), {}, "  app.get('/', hello)\n  app.post('/shop', buy)\n  app.route('/x').get(look)\n")
  assert.equal(failures.length, 2)
  assert.match(failures[0], /post \/shop/)
})

test('a limiter that never runs is not a limit', () => {
  for(const route of [
    "shopRouter.post('/x', controller.handleX) // rateLimits.buyPerUser",
    "shopRouter.post('/x', controller.handleX) /* rateLimits.buyPerUser */",
    "shopRouter.post('/x', controller.handleX.bind(controller), rateLimits.buyPerUser)",
    "shopRouter.post('/x', authenticateToken, controller.handleX.bind(controller), rateLimits.buyPerUser, handleShopFailure)",
    "shopRouter.post('/x', (req, res) => res.end(), rateLimits.buyPerUser)",
  ]) {
    assert.match(check([open, route]).join(), /"shopRouter post \/x" has no rate limit/, route)
  }
})

test('a limiter before the handler counts, and comments are not code', () => {
  assert.deepEqual(check([
    open,
    "shopRouter.post('/x', rateLimits.buyPerUser, controller.handleX.bind(controller), handleShopFailure) // it's limited",
    "shopRouter.post('/url', rateLimits.buyPerUser, redirectTo('http://shop.example/*'))",
    "// shopRouter.post('/old', controller.handleOld)",
    "/* shopRouter.use('/old', oldRouter) */",
  ]), [])
})

test('an excuse belongs to one router', () => {
  assert.match(check([open, "second.get('/list', controller.handleList)"]).join(), /"second get \/list" has no rate limit/)
})

test('nothing is put on a whole router, a path or another router included', () => {
  for(const use of ["shopRouter.use('/x', controller.handleX)", "shopRouter.use(\n  '/x', controller.handleX)", 'shopRouter.use(otherRouter)', 'shopRouter.use (controller.handleX)']) {
    assert.match(check([open, use]).join(), /use\(…\) may not/, use)
  }
})

test('the other ways to write a route fail too', () => {
  for(const route of ["shopRouter.options('/x', controller.handleX)", "shopRouter.head('/x', controller.handleX)", "shopRouter.get ('/x', controller.handleX)"]) {
    assert.match(check([open, route]).join(), /could read|\/x" has no rate limit/, route)
  }
})

const AUTH = 'src/app/auth/routes.ts'
const mounted = (lines, sources = new Map([[AUTH, 'export const authRouter = express.Router()']])) => checkUnlimitedRoutes(sources, {}, lines.join('\n'))
const importAuth = "import { authRouter } from './auth/routes.js';"
const useAuth = "  app.use('/auth', refuseCrossSite, authRouter)"

test('the app mounts only what is known', () => {
  assert.deepEqual(mounted([importAuth, "  app.use(cookieParser()) // app.use('/shop', shop)", useAuth]), [])
  for(const use of ["  app.use('/shop', shopRouter)", "  app.use('/shop', (req, res) => res.end())", '  app.use(buy)']) {
    assert.match(mounted([importAuth, useAuth, use]).join(), /is not a known mount/, use)
  }
})

test('a mounted router comes from a routes file that was read', () => {
  for(const [lines, sources] of [
    [["import { authRouter } from './auth/more-routes.js';", useAuth]],
    [[useAuth]],
    [[importAuth, useAuth], new Map()],
    [[importAuth, useAuth], new Map([[AUTH, '// export const authRouter']])],
  ]) {
    assert.match(mounted(lines, sources).join(), /authRouter is mounted, but/, lines.join(' '))
  }
})
