// a photo is deleted only through src/app/photos/deletions.ts, which saves the file's id first and tries until it's gone. a
// deleteImage call anywhere else would lose the photo's id at the first failure.
// called by check-repo.js

const MODULE = 'src/app/photos/deletions.ts'
const DEFINED_IN = 'src/utils/imagekit.ts'

// files: path to source, for everything in src/
export function checkPhotoDeletions(files) {
  const failures = Object.entries(files)
    .filter(([file, source]) => file !== MODULE && file !== DEFINED_IN && /\bdeleteImage\b/.test(source))
    .map(([file]) => `${file}: uses deleteImage directly. let go of a photo with queuePhotoDeletion and deletePhotoSoon (${MODULE})`)
  // renamed or moved: the check would pass without looking at anything
  if(!/\bdeleteImage\(/.test(files[MODULE] ?? '')) {
    failures.push(`no deleteImage call found in ${MODULE}: the check that photos are deleted only there no longer works (scripts/checks/photo-deletions.js)`)
  }
  return failures
}
