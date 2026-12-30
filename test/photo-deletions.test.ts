import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, beforeEach, describe, mock, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'

import { deletePhoto, deletePhotoSoon, deleteUnsavedPhoto, queuePhotoDeletion, retryPhotoDeletions } from '../src/app/photos/deletions.js'
import { db } from '../src/db/index.js'
import { pendingPhotoDeletionsTable, usersTable } from '../src/db/schema.js'
import { settled } from '../src/utils/background.js'
import { logger } from '../src/utils/logger.js'
import { captureLogs, createAdmin, createUser, findUser, freshCode, resetDatabase, signIn, startApp } from './helpers.js'

// an imagekit of our own: the real client talks to it over http. a refusal is a 403, which the client doesn't try again
const NOTHING = async () => {}
const imagekit = {status: 204, deleted: [] as string[], uploads: 0, retryAfter: '', before: NOTHING as (fileId: string) => Promise<unknown>}
const server = http.createServer(async (req, res) => {
  req.resume()
  if(req.method === 'DELETE') {
    const fileId = decodeURIComponent(req.url!.split('/').at(-1)!)
    imagekit.deleted.push(fileId)
    await imagekit.before(fileId)
    res.writeHead(imagekit.status, {'content-type': 'application/json', ...(imagekit.retryAfter && {'retry-after': imagekit.retryAfter})}).end(imagekit.status === 204 ? undefined : '{"message": "no"}')
    return
  }
  imagekit.uploads += 1
  const fileId = `new-${imagekit.uploads}`
  await imagekit.before(fileId)
  res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({fileId, url: `https://ik.example.com/${fileId}.png`}))
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
process.env.IMAGE_KIT_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
process.env.IMAGEKIT_PRIVATE_KEY = 'private_test'

const baseUrl = await startApp()
after(() => {
  server.closeAllConnections()
  server.close()
})

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

beforeEach(async () => {
  await resetDatabase()
  Object.assign(imagekit, {status: 204, deleted: [], uploads: 0, retryAfter: '', before: NOTHING})
})

const waiting = () => db.select().from(pendingPhotoDeletionsTable).orderBy(pendingPhotoDeletionsTable.fileId)
const waitingIds = async () => (await waiting()).map(({fileId}) => fileId)
const about = (time: Date | undefined, ms: number) => assert.ok(Math.abs(time!.getTime() - Date.now() - ms) < 20_000, `${time?.toISOString()} is not ${ms} ms from now`)

// a photo waiting since `age` ago and due now
const due = (fileId: string, age = 0, attempts = 0) => db.insert(pendingPhotoDeletionsTable)
  .values({fileId, attempts, nextTryAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - age)})

async function withPhoto(options: Parameters<typeof createUser>[0] = {}, fileId = 'old') {
  const user = await createUser(options)
  await db.update(usersTable).set({avatarFileId: fileId, avatarUrl: `https://ik.example.com/${fileId}.png`}).where(eq(usersTable.id, user.id))
  return user
}

function photoForm() {
  const bytes = new Uint8Array(64)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const form = new FormData()
  form.append('avatar', new Blob([bytes], {type: 'image/png'}), 'avatar.png')
  return form
}

// what this work logged about photos, as [level, message]
async function logged(work: () => Promise<unknown>) {
  const log = captureLogs(logger)
  try {
    await work()
    await settled()
  } finally {
    log.restore()
  }
  return log.entries().filter(({msg}) => /photo|background/.test(msg)).map(({level, msg}) => [level, msg])
}

function manageUsers(...args: string[]) {
  return new Promise<{exitCode: number | null, output: string}>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/scripts/manage-users.ts', ...args], {env: process.env})
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.on('error', reject)
    child.on('close', (exitCode) => resolve({exitCode, output}))
  })
}

// every way to let go of a photo: what it does, the answer it gives, and the file it leaves behind
const ways: Record<string, {fileId: string, letGo: () => Promise<unknown>}> = {
  'replaced': {fileId: 'old', letGo: async () => {
    const user = await withPhoto()
    const answer = await (await signIn(baseUrl, user)).post('/auth/upload-avatar', photoForm())
    assert.equal(answer.status, 200)
    assert.equal((await findUser(user.email))?.avatarFileId, 'new-1')
  }},
  'removed': {fileId: 'old', letGo: async () => {
    const user = await withPhoto()
    assert.equal((await (await signIn(baseUrl, user)).delete('/auth/avatar')).status, 200)
    assert.equal((await findUser(user.email))?.avatarFileId, null)
  }},
  'account deleted by its owner': {fileId: 'old', letGo: async () => {
    const user = await withPhoto()
    assert.equal((await (await signIn(baseUrl, user)).delete('/auth/me', {password: user.password})).status, 200)
    assert.equal(await findUser(user.email), undefined)
  }},
  'account deleted by an admin': {fileId: 'old', letGo: async () => {
    const user = await withPhoto()
    const account = await createAdmin()
    const admin = await signIn(baseUrl, account)
    assert.equal((await admin.post('/admin/reauth', {password: account.password, code: await freshCode(account)})).status, 200)
    assert.equal((await admin.delete(`/admin/users/${user.id}`)).status, 200)
    assert.equal(await findUser(user.email), undefined)
  }},
  'uploaded, but the save failed': {fileId: 'new-1', letGo: async () => {
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    // the account goes while its photo is on the way to imagekit
    const hold = imagekit.before
    imagekit.before = async (fileId) => {
      if(imagekit.deleted.length > 0) return hold(fileId)
      await db.delete(usersTable).where(eq(usersTable.id, user.id))
    }
    assert.equal((await client.post('/auth/upload-avatar', photoForm())).status, 401)
  }},
  'deleted with manage-users': {fileId: 'old', letGo: async () => {
    const user = await withPhoto()
    const {exitCode, output} = await manageUsers('delete', user.email)
    assert.equal(exitCode, 0, output)
    assert.equal(/the api will keep trying/.test(output), imagekit.status !== 204, output)
  }},
}

describe('every way to let go of a photo', () => {
  for(const [way, {fileId, letGo}] of Object.entries(ways)) {
    test(`${way}: the file is deleted at once, and nothing is left waiting`, async () => {
      await letGo()
      assert.deepEqual(imagekit.deleted, [fileId])
      assert.deepEqual(await waiting(), [])
    })

    test(`${way}: when imagekit fails, the answer is the same and the file waits 5 minutes for the next try`, async () => {
      imagekit.status = 403
      await letGo()
      const [row, ...others] = await waiting()
      assert.deepEqual([row?.fileId, row?.attempts, others.length], [fileId, 0, 0])
      about(row?.nextTryAt, 5 * MINUTE)
      about(row?.createdAt, 0)
    })
  }

  for(const [way, {letGo}] of Object.entries(ways).filter(([way]) => way !== 'deleted with manage-users')) {
    test(`${way}: the answer doesn't wait for imagekit`, async () => {
      // requests to the api without an answer yet. the test client itself waits for the background work, so it can't tell
      let unanswered = 0
      const realFetch = globalThis.fetch
      const counted = mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
        if(!String(args[0]).startsWith(baseUrl)) return realFetch(...args)
        unanswered += 1
        try {
          return await realFetch(...args)
        } finally {
          unanswered -= 1
        }
      })
      let answeredFirst = false
      imagekit.before = async () => {
        if(imagekit.deleted.length === 0) return
        for(const deadline = Date.now() + 2000; unanswered > 0 && Date.now() < deadline;) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        answeredFirst = unanswered === 0
      }
      try {
        await letGo()
      } finally {
        counted.mock.restore()
      }
      assert.ok(answeredFirst)
    })
  }

  for(const [way, {letGo}] of Object.entries(ways).filter(([way]) => way !== 'uploaded, but the save failed')) {
    test(`${way}: if the file's id can't be saved, the photo isn't let go of either`, async () => {
      await db.execute(sql`alter table pending_photo_deletions rename to moved_away`)
      try {
        await assert.rejects(letGo())
      } finally {
        await db.execute(sql`alter table moved_away rename to pending_photo_deletions`)
      }
      assert.equal((await db.select().from(usersTable).where(eq(usersTable.avatarFileId, 'old'))).length, 1)
      assert.ok(!imagekit.deleted.includes('old'))
    })
  }

  test('no photo, nothing waiting: removing twice, deleting an account without one', async () => {
    imagekit.status = 403
    const user = await createUser()
    const client = await signIn(baseUrl, user)
    assert.equal((await client.delete('/auth/avatar')).status, 200)
    assert.equal((await client.delete('/auth/me', {password: user.password})).status, 200)
    assert.deepEqual([await waiting(), imagekit.deleted], [[], []])
  })

  test('a file already waiting starts again, and fails neither a removal nor an account\'s deletion', async () => {
    imagekit.status = 403
    for(const letGo of [ways.removed!.letGo, ways['account deleted by its owner']!.letGo]) {
      await resetDatabase()
      await due('old', 3 * DAY, 7)
      await letGo()
      const [row] = await waiting()
      assert.equal(row?.attempts, 0)
      about(row?.nextTryAt, 5 * MINUTE)
      about(row?.createdAt, 0)
    }
  })

  test('a change that is rolled back lets go of nothing', async () => {
    await assert.rejects(db.transaction(async (tx) => {
      await queuePhotoDeletion(tx, 'old')
      throw new Error('rolled back')
    }), /rolled back/)
    assert.deepEqual(await waiting(), [])
  })
})

describe('trying again', () => {
  test('after a crash between the commit and the first try, the file is still deleted', async () => {
    await db.transaction((tx) => queuePhotoDeletion(tx, 'old'))
    await retryPhotoDeletions(logger)
    assert.deepEqual(imagekit.deleted, [], 'not before its time: the first try may still be running')

    await db.update(pendingPhotoDeletionsTable).set({nextTryAt: new Date(Date.now() - 1000)})
    await retryPhotoDeletions(logger)
    assert.deepEqual(imagekit.deleted, ['old'])
    assert.deepEqual(await waiting(), [])
  })

  test('a try asks imagekit once, however long it says to wait', async () => {
    imagekit.status = 503
    imagekit.retryAfter = '30'
    await due('old')
    const started = Date.now()
    await retryPhotoDeletions(logger)
    assert.ok(Date.now() - started < 5000)
    assert.deepEqual(imagekit.deleted, ['old'])
  })

  test('a file imagekit no longer has counts as deleted', async () => {
    imagekit.status = 404
    await due('gone')
    assert.deepEqual(await logged(() => retryPhotoDeletions(logger)), [])
    assert.deepEqual(await waiting(), [])
  })

  test('every hour for the first day with a warning, then every day with an error, and never given up', async () => {
    imagekit.status = 403
    for(const [age, attempts, next, line] of [
      [0, 1, HOUR, ['warn', 'photo deletion delayed']],
      [DAY - MINUTE, 23, HOUR, ['warn', 'photo deletion delayed']],
      [DAY, 24, DAY, ['error', 'photo deletion failed']],
      [400 * DAY, 900, DAY, ['error', 'photo deletion failed']],
    ] as const) {
      await db.delete(pendingPhotoDeletionsTable)
      await due('stuck', age, attempts)
      assert.deepEqual(await logged(() => retryPhotoDeletions(logger)), [line])
      const [row] = await waiting()
      assert.equal(row?.attempts, attempts + 1)
      about(row?.nextTryAt, next)
      about(row?.createdAt, -age)
    }
  })

  test('the first try is a warning too, with the file\'s id and nobody\'s name', async () => {
    imagekit.status = 403
    const log = captureLogs(logger)
    deletePhotoSoon(logger, await db.transaction((tx) => queuePhotoDeletion(tx, 'old')))
    await settled()
    log.restore()
    const [line, ...others] = log.entries()
    assert.deepEqual([line.level, line.msg, line.fileId, others.length], ['warn', 'photo deletion delayed', 'old', 0])
    assert.deepEqual(Object.keys(line).filter((key) => !['level', 'time', 'pid', 'hostname', 'err', 'fileId', 'msg'].includes(key)), [])
  })

  test('the longest waiting goes first, and a run stops after three failures in a row, not three in all', async () => {
    const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    for(const [at, fileId] of files.entries()) {
      await db.insert(pendingPhotoDeletionsTable).values({fileId, nextTryAt: new Date(Date.now() - (60 - at) * 1000)})
    }
    imagekit.before = async (fileId) => { imagekit.status = fileId === 'c' ? 204 : 403 }
    await retryPhotoDeletions(logger)
    assert.deepEqual(imagekit.deleted, ['a', 'b', 'c', 'd', 'e', 'f'])
    assert.deepEqual(await waitingIds(), ['a', 'b', 'd', 'e', 'f', 'g'])
  })

  test('a run ends after 4 minutes and leaves the rest to the next', async () => {
    mock.timers.enable({apis: ['Date'], now: Date.now()})
    try {
      await due('a')
      await due('b')
      await due('c')
      imagekit.before = async () => mock.timers.tick(2 * MINUTE)
      await retryPhotoDeletions(logger)
      assert.equal(imagekit.deleted.length, 2)
    } finally {
      mock.timers.reset()
    }
    imagekit.before = NOTHING
    await retryPhotoDeletions(logger)
    assert.deepEqual(await waiting(), [])
  })

  test('one run at a time, and a run that failed doesn\'t block the next', async () => {
    await due('a')
    await due('b')
    const seen: number[] = []
    // a second run, started while the first is waiting for imagekit, would delete the other photo
    imagekit.before = async () => {
      await retryPhotoDeletions(logger)
      seen.push(imagekit.deleted.length)
    }
    await retryPhotoDeletions(logger)
    assert.deepEqual(seen, [1, 2])

    await db.execute(sql`alter table pending_photo_deletions rename to moved_away`)
    try {
      await assert.rejects(retryPhotoDeletions(logger))
    } finally {
      await db.execute(sql`alter table moved_away rename to pending_photo_deletions`)
    }
    await due('c')
    imagekit.before = NOTHING
    await retryPhotoDeletions(logger)
    assert.deepEqual(await waiting(), [])
  })

  test('a row another process has locked is skipped, not waited for', async () => {
    await due('a')
    await db.transaction(async (tx) => {
      await tx.select().from(pendingPhotoDeletionsTable).for('update')
      await retryPhotoDeletions(logger)
      assert.deepEqual(imagekit.deleted, [])
    })
  })

  test('no transaction is open and no row locked while imagekit is asked', async () => {
    await due('a')
    let open = -1
    imagekit.before = async () => {
      // fails at once if the row is locked
      await db.transaction((tx) => tx.select().from(pendingPhotoDeletionsTable).for('update', {noWait: true}))
      const {rows} = await db.execute<{open: number}>(sql`select count(*)::int as open from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`)
      open = rows[0]!.open
    }
    await retryPhotoDeletions(logger)
    assert.equal(open, 0)
    assert.deepEqual(await waiting(), [])
  })
})

describe('a photo somebody uses', () => {
  test('is never deleted, by the first try or a later one, and stops waiting', async () => {
    const user = await withPhoto({}, 'used')
    await due('used')
    await retryPhotoDeletions(logger)
    assert.deepEqual([imagekit.deleted, await waiting()], [[], []])

    // a save whose answer was lost although it had committed
    deleteUnsavedPhoto(logger, user.id, 'used')
    await settled()
    assert.deepEqual([imagekit.deleted, await waiting()], [[], []])
  })

  test('isn\'t deleted when the save that seemed to fail is still committing', async () => {
    const user = await createUser()
    await db.transaction(async (tx) => {
      await tx.update(usersTable).set({avatarFileId: 'late'}).where(eq(usersTable.id, user.id))
      deleteUnsavedPhoto(logger, user.id, 'late')
      // until it waits for the person's row; without that wait it would be done by now
      for(let tries = 0; tries < 100; tries++) {
        const {rows} = await db.execute<{waiting: number}>(sql`select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`)
        if(rows[0]!.waiting > 0 || imagekit.deleted.length > 0) break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    })
    await settled()
    assert.deepEqual([imagekit.deleted, await waiting()], [[], []])
  })

  test('let go of while a try is running: its row stays for the next try', async () => {
    // the try as it was claimed, then the same file let go of again, as a removal would
    for(const again of [{attempts: 0, nextTryAt: new Date(Date.now() + 5 * MINUTE)}, {attempts: 2, nextTryAt: new Date(Date.now() + 5 * MINUTE)}]) {
      await resetDatabase()
      await due('old', 0, 1)
      const [claimed] = await waiting()
      await db.update(pendingPhotoDeletionsTable).set(again)
      await deletePhoto(claimed!)
      assert.deepEqual(await waitingIds(), ['old'])
    }
  })

  test('let go of while a failing run has it: the run doesn\'t move its next try', async () => {
    await due('old')
    imagekit.status = 403
    imagekit.before = () => db.transaction((tx) => queuePhotoDeletion(tx, 'old'))
    await retryPhotoDeletions(logger)
    const [row] = await waiting()
    assert.equal(row?.attempts, 0)
    about(row?.nextTryAt, 5 * MINUTE)
  })
})

test('a failed upload whose file can\'t be saved for later is an error at once, since nothing will try it again', async () => {
  const user = await createUser()
  // longer than the column
  assert.deepEqual(await logged(async () => deleteUnsavedPhoto(logger, user.id, 'x'.repeat(256))), [['error', 'photo deletion failed']])
  assert.deepEqual(imagekit.deleted, [])
})

test('the api\'s own database role can do all of it', async () => {
  // as migrate does on every deploy
  await db.execute(sql`select ensure_api_role()`)
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local role ckauth_api`)
    await queuePhotoDeletion(tx, 'a')
    await queuePhotoDeletion(tx, 'a')
    await tx.select().from(pendingPhotoDeletionsTable).for('update', {skipLocked: true})
    await tx.update(pendingPhotoDeletionsTable).set({attempts: 1})
    await tx.delete(pendingPhotoDeletionsTable)
  })
})
