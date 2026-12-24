#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { m } from './app/messages.js'
import { openInBrowser, startApp } from './app/start.js'

declare const __MT_UPDATER_VERSION__: string | undefined

function version(): string {
  if (typeof __MT_UPDATER_VERSION__ === 'string') return __MT_UPDATER_VERSION__
  // ビルドせずに実行したとき（開発時）は package.json から読む。
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
  }
  return pkg.version
}

interface Arguments {
  port: number | undefined
  open: boolean
}

function parseArguments(argv: string[]): Arguments | { exit: number } {
  const result: Arguments = { port: undefined, open: true }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] as string
    if (argument === '--version' || argument === '-v') {
      console.log(version())
      return { exit: 0 }
    }
    if (argument === '--help' || argument === '-h') {
      console.log(m.cli.help)
      return { exit: 0 }
    }
    if (argument === '--no-open') {
      result.open = false
      continue
    }
    const port = argument === '--port' ? argv[++index] : argument.match(/^--port=(.*)$/)?.[1]
    if (port !== undefined && /^\d+$/.test(port) && Number(port) <= 65535) {
      result.port = Number(port)
      continue
    }
    console.error(m.cli.unknownOption(argument))
    console.error(m.cli.help)
    return { exit: 2 }
  }
  return result
}

async function main(argv: string[]): Promise<void> {
  const parsed = parseArguments(argv)
  if ('exit' in parsed) {
    process.exitCode = parsed.exit
    return
  }

  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    console.log(m.cli.stopping)
    void app.close().finally(() => process.exit(0))
  }
  const app = await startApp({ port: parsed.port, onQuit: stop })

  console.log(m.cli.started(version()))
  console.log(`\n  ${app.url}\n`)
  console.log(m.cli.howToStop)
  // 思わぬエラーで更新の途中に落ちないようにする。内容はターミナルに出す。
  process.on('unhandledRejection', (reason) => {
    console.error(m.cli.unexpected(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)))
  })
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  // 合い言葉を含む URL は、コマンドの引数に渡さない。転送用のファイルを開かせる。
  // ファイルを作れなければ開かない（URL はターミナルに出してある）。
  if (parsed.open) void app.createLaunchPage().then(openInBrowser, () => undefined)
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(m.cli.failed(error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
})
