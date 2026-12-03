import fs from 'fs'
import path from 'path'
import { ZipArchive } from 'archiver'
import walkDirSync from './walk-dir-sync.js'

// Every entry gets this date and a fixed mode, and entries go in name order,
// so the same files always give a byte-identical zip, on any machine and at
// any time. Deploy change detection compares zip hashes with the last deploy's,
// so a zip rebuilt on a fresh machine (a CI runner) must hash the same.
const FIXED_ENTRY_DATE = new Date(0)
const FILE_MODE = 0o644

async function createZipFile(srcDirPath, outputFilePath) {
  const files = walkDirSync(srcDirPath)
    .filter((file) => fs.lstatSync(file).isFile())
    .map((file) => ({
      input: file,
      output: path.relative(srcDirPath, file).split(path.sep).join('/'),
    }))
    .sort((a, b) => (a.output < b.output ? -1 : a.output > b.output ? 1 : 0))

  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputFilePath)
    const archive = new ZipArchive({
      zlib: { level: 9 },
    })

    output.on('open', () => {
      archive.pipe(output)

      files.forEach((file) => {
        archive.append(fs.createReadStream(file.input), {
          name: file.output,
          date: FIXED_ENTRY_DATE,
          mode: FILE_MODE,
        })
      })

      archive.finalize()
    })

    archive.on('error', (err) => reject(err))
    output.on('close', () => resolve(outputFilePath))
  })
}

export default createZipFile
