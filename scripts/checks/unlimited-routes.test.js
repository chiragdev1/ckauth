import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkUnlimitedRoutes } from './unlimited-routes.js'

const FILE = 'src/app/shop/routes.ts'
const limited = "shopRouter.post('/buy', rateLimits.buyPerUser, controller.handleBuy)"
const open = "shopRouter.get('/list', controller.handleList)"
const made = 'export const shopRouter: Router = express.Router()'
const check = (lines, listed = {'shopRouter get /list': 'a public list'}) => checkUnlimitedRoutes(new Map([[FILE, [made, ...lines].join('\n')]]), {[FILE]: listed})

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
  const root = '  app.get("/", hello)'
  assert.deepEqual(mounted([root]), [])
  for(const route of [
    "  app.post('/shop', buy)", "  app.route('/x').get(look)", '  app.post(PATH, buy)', "  app.post<Body>('/x', buy)", "  app.options('/x', buy)",
    "  app.head('/x', buy)", "  app.get ('/x', buy)", root,
  ]) {
    assert.match(mounted([root, route]).join(), /only app\.get\("\/", …\) may be/, route)
  }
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
  for(const use of ["shopRouter.use('/x', controller.handleX)", "shopRouter.use(\n  '/x', controller.handleX)", 'shopRouter.use(otherRouter)', 'shopRouter.use (controller.handleX)', "shopRouter.use<Body>('/x', controller.handleX)"]) {
    assert.match(check([open, use]).join(), /use\(…\) may not/, use)
  }
})

test('the other ways to write a route fail too', () => {
  for(const route of ["shopRouter.options('/x', controller.handleX)", "shopRouter.head('/x', controller.handleX)", "shopRouter.get ('/x', controller.handleX)", "shopRouter.post<Body>('/x', controller.handleX)"]) {
    assert.match(check([open, route]).join(), /could read|\/x" has no rate limit/, route)
  }
})

const AUTH = 'src/app/auth/routes.ts'
const mounted = (lines, sources = new Map([[AUTH, 'export const authRouter: Router = express.Router()']])) => checkUnlimitedRoutes(sources, {}, lines.join('\n'))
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

test('a router is not handed to something that could add routes to it', () => {
  for(const line of ['addRoutes(shopRouter)', 'const other = shopRouter', "shopRouter['post']('/x', controller.handleX)", 'export const giftRouter = importedRouter']) {
    assert.match(check([open, line]).join(), /may only be made here/, line)
  }
  assert.match(check([open, 'const hidden = express.Router()']).join(), /makes 2 routers/)
  for(const line of ["  authRouter.post('/x', buy)", '  addRoutes(authRouter)']) assert.match(mounted([importAuth, useAuth, line]).join(), /a router may only be imported and mounted/, line)
  for(const line of ['  addRoutes(app)', "  app['post']('/x', buy)"]) assert.match(mounted([line]).join(), /the app may only be made/, line)
})

test('no other file touches a router or adds a route', () => {
  const other = text => checkUnlimitedRoutes(new Map(), {}, '', new Map([['src/app/auth/extra.ts', text]]))
  for(const text of ["import { authRouter } from './routes.js'", 'const r = express.Router()', 'const app = express()', "app.post('/x', buy)", "app.post<Body>(\n  '/x', buy)"]) {
    assert.match(other(text).join(), /makes or uses a router/, text)
  }
  assert.deepEqual(other("const limit = store.get('key') // authRouter\nexport const x = 1"), [])
})
