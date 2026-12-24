export class CliError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'CliError'
    this.exitCode = options.exitCode ?? 1
    this.code = options.code ?? 'CLI_ERROR'
    this.status = options.status
    this.details = options.details
  }
}

export class UsageError extends CliError {
  constructor(message) {
    super(message, { exitCode: 2, code: 'USAGE' })
    this.name = 'UsageError'
  }
}
