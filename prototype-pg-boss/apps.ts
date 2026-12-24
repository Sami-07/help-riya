// THROWAWAY PROTOTYPE for ticket 25. Never merged. Not the product.
// A small real HTTP server that plays Riya's apps. Each app has a switch, and every request is written down.

import { createServer } from 'node:http'
import { APPS_PORT } from './config.ts'

// Real values are 5 and 15 seconds, against a 10 second limit. Shortened to match the 3 second limit used here.
export const SLOW_MS = 1_500
export const TOO_SLOW_MS = 4_500

export type Mode = 'working' | 'slow' | 'too slow' | 'failing'
type Behaviour = { delayMs: number; status: number }

type App = {
  mode: Mode
  // Overrides the switch for one event, for the cases that need one event to behave differently.
  perEvent: Map<string, Behaviour>
  // When set, the app accepts this many more requests and then fails every one after.
  acceptOnly: number | null
  running: number
  mostRunning: number
}

export type Received = { appId: string; eventId: string; tryId: string; at: number }

export const apps = new Map<string, App>()
export const received: Received[] = []
export const totals = { running: 0, mostRunning: 0 }

export function resetApps(modes: Record<string, Mode>) {
  apps.clear()
  received.length = 0
  totals.running = 0
  totals.mostRunning = 0
  for (const [id, mode] of Object.entries(modes)) {
    apps.set(id, { mode, perEvent: new Map(), acceptOnly: null, running: 0, mostRunning: 0 })
  }
}

export function app(id: string): App {
  const found = apps.get(id)
  if (!found) throw new Error(`no app ${id}`)
  return found
}

export const appUrl = (id: string) => `http://127.0.0.1:${APPS_PORT}/app/${id}`

function behaviourOf(target: App, eventId: string): Behaviour {
  const override = target.perEvent.get(eventId)
  if (override) return override
  if (target.acceptOnly !== null) {
    if (target.acceptOnly === 0) return { delayMs: 0, status: 500 }
    target.acceptOnly -= 1
    return { delayMs: 0, status: 200 }
  }
  if (target.mode === 'working') return { delayMs: 0, status: 200 }
  if (target.mode === 'slow') return { delayMs: SLOW_MS, status: 200 }
  if (target.mode === 'too slow') return { delayMs: TOO_SLOW_MS, status: 200 }
  return { delayMs: 0, status: 500 }
}

export const server = createServer((req, res) => {
  const appId = (req.url ?? '').replace('/app/', '')
  const target = apps.get(appId)
  if (!target) {
    res.writeHead(404).end()
    return
  }
  const eventId = String(req.headers['x-event-id'])
  received.push({ appId, eventId, tryId: String(req.headers['x-try-id']), at: Date.now() })

  // "Running" means the worker still has this request open, which is what the limits are about.
  target.running += 1
  totals.running += 1
  target.mostRunning = Math.max(target.mostRunning, target.running)
  totals.mostRunning = Math.max(totals.mostRunning, totals.running)
  res.on('close', () => {
    target.running -= 1
    totals.running -= 1
  })

  req.resume()
  const { delayMs, status } = behaviourOf(target, eventId)
  setTimeout(() => res.writeHead(status).end(), delayMs)
})
