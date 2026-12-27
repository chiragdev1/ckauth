import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkUnlimitedRoutes } from './unlimited-routes.js'

const FILE = 'src/app/shop/routes.ts'
const limited = "shopRouter.post('/buy', rateLimits.buyPerUser, controller.handleBuy)"
const open = "shopRouter.get('/list', controller.handleList)"
const check = (lines, listed = {'get /list': 'a public list'}) => checkUnlimitedRoutes(new Map([[FILE, lines.join('\n')]]), {[FILE]: listed})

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
