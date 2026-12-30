import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkPhotoDeletions } from './photo-deletions.js'

const files = {
  'src/utils/imagekit.ts': 'export async function deleteImage(fileId: string) {}',
  'src/app/photos/deletions.ts': 'await deleteImage(pending.fileId)',
  'src/app/auth/controller.ts': 'deletePhotoSoon(req.log, photo)',
}

test('passes when only the photo module deletes an image', () => {
  assert.deepEqual(checkPhotoDeletions(files), [])
})

test('a call anywhere else fails, and is named', () => {
  for(const source of ['deleteImage(fileId).catch(() => {})', "import { deleteImage as remove } from '../../utils/imagekit.js'"]) {
    const failures = checkPhotoDeletions({...files, 'src/app/admin/controller.ts': source})
    assert.equal(failures.length, 1)
    assert.match(failures[0], /^src\/app\/admin\/controller\.ts: /)
  }
})

test('finding no call at all fails, instead of passing without looking', () => {
  assert.match(checkPhotoDeletions({...files, 'src/app/photos/deletions.ts': 'await removeImage(id)'}).join(), /no deleteImage call found/)
  assert.match(checkPhotoDeletions({}).join(), /no deleteImage call found/)
})
