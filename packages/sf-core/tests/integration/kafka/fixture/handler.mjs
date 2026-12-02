// Logs each record's value on its own line, and fails a batch that holds a
// value starting with FAIL, so the suite can follow delivery and the
// on-failure destination through the function's logs and the queue.
export const worker = async (event) => {
  const records = Object.values(event.records ?? {}).flat()
  const values = records.map((record) =>
    Buffer.from(record.value ?? '', 'base64').toString('utf8'),
  )
  for (const value of values) console.log(`record-value ${value}`)
  const failing = values.filter((value) => value.startsWith('FAIL'))
  if (failing.length) throw new Error(`failing records: ${failing.join(',')}`)
}
