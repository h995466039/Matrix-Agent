import { readFileSync } from 'node:fs'

const { revision, projects } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const checks = projects.map(({ code, directory }) => ({
  name: `${code} checkout`,
  passed: readFileSync(`${directory}/README.md`, 'utf8').includes('Sample Repo'),
}))
console.log(JSON.stringify({ revision, checks }))
