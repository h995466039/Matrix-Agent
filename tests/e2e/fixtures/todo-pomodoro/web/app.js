const API = 'http://127.0.0.1:8101'
const AUTH = 'http://127.0.0.1:8100'

export async function login(email, password) {
  const response = await fetch(`${AUTH}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  return response.json()
}

export async function listTasks(token) {
  const response = await fetch(`${API}/tasks`, {
    headers: { authorization: `Bearer ${token}` },
  })
  return response.json()
}

export function startPomodoro(seconds = 25 * 60) {
  return { seconds, startedAt: Date.now() }
}
