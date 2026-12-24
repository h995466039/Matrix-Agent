#!/usr/bin/env node
import { main } from '../cli/main.mjs'

const exitCode = await main(process.argv.slice(2))
process.exitCode = exitCode
