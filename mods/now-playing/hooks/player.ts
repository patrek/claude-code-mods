// How now-playing talks to Spotify on each OS: what to run, and how to read the answer.
//   Pure: register.tsx runs every command, so all the processes the mod starts are in one file.
//   macOS asks the app through AppleScript (osascript); Linux asks it over MPRIS (playerctl).
//   Neither ever starts Spotify: osascript checks `is running` first, playerctl only finds a running player.
import type { Track } from '../types'

export type Action = 'toggle' | 'next' | 'prev'

// What process.run hands back.
export type Ran = { exitCode: number; stdout: string; stderr: string }

// One read: the track, `none` when Spotify is closed or stopped (the line goes away),
// `unknown` when the read itself failed (the line stays as it was).
export type Reading = Track | 'none' | 'unknown'

// One control: done, Spotify was closed, or it failed for another reason.
export type Sent = 'ok' | 'closed' | 'failed'

export type Player = {
  process: string // the name pgrep -x matches, a cheap check before asking
  needs?: { argv: string[]; hint: string } // a command that must run first, and what to say when it does not
  read: string[]
  parse: (r: Ran, at: number) => Reading
  control: (action: Action) => string[]
  sent: (r: Ran) => Sent
}

// The player for `uname -s`; undefined on an OS with no way to ask Spotify.
export function playerFor(uname: string): Player | undefined {
  if (uname === 'Darwin') return MACOS
  if (uname === 'Linux') return LINUX
  return undefined
}

// The 7 lines both players print: state, id, name, artist, album, duration, position.
// `units` turns the duration and position into seconds.
export function parseTrack(stdout: string, at: number, units: { duration: number; position: number }): Track | null {
  const f = stdout.replace(/\n$/, '').split('\n')
  if (f.length < 7) return null
  const [state, id, name, artist, album, length, position] = f as [string, string, string, string, string, string, string]
  if (state !== 'playing' && state !== 'paused') return null
  const duration = Number(length) / units.duration
  const pos = Number(position.replace(',', '.')) / units.position // some locales print 38,7
  return {
    state,
    id,
    name: name || 'Unknown track',
    artist: artist || 'Unknown artist',
    album,
    duration: Number.isFinite(duration) ? duration : 0,
    position: Number.isFinite(pos) ? pos : 0,
    at,
  }
}

// --- macOS: AppleScript ---

// One osascript run: closed, stopped, or the player's state and track, a field per line.
// The `is running` check comes first, so asking never launches Spotify.
const READ_SCRIPT = `if application "Spotify" is running then
  tell application "Spotify"
    set s to player state as string
    if s is "stopped" then return "stopped"
    set t to current track
    return s & linefeed & (id of t) & linefeed & (name of t) & linefeed & (artist of t) & linefeed & (album of t) & linefeed & (duration of t) & linefeed & (player position as string)
  end tell
end if
return "closed"`

const APPLESCRIPT: Record<Action, string> = { toggle: 'playpause', next: 'next track', prev: 'previous track' }

const MACOS: Player = {
  process: 'Spotify',
  read: ['osascript', '-e', READ_SCRIPT],
  // duration in ms, position in seconds
  parse: (r, at) => (r.exitCode !== 0 ? 'unknown' : (parseTrack(r.stdout, at, { duration: 1000, position: 1 }) ?? 'none')),
  control: action => [
    'osascript',
    '-e',
    `if application "Spotify" is running then
  tell application "Spotify" to ${APPLESCRIPT[action]}
  return "ok"
end if
return "closed"`,
  ],
  sent: r => (r.exitCode !== 0 ? 'failed' : r.stdout.trim() === 'ok' ? 'ok' : r.stdout.trim() === 'closed' ? 'closed' : 'failed'),
}

// --- Linux: MPRIS through playerctl ---

const PLAYERCTL = ['playerctl', '--player=spotify']
// lc() gives playing, paused or stopped, as AppleScript does.
const FORMAT = ['{{lc(status)}}', '{{mpris:trackid}}', '{{title}}', '{{artist}}', '{{album}}', '{{mpris:length}}', '{{position}}'].join('\n')
const MPRIS: Record<Action, string> = { toggle: 'play-pause', next: 'next', prev: 'previous' }

// playerctl exits 1 and says so when Spotify is not on the session bus.
const isClosed = (r: Ran) => r.exitCode !== 0 && /no players? found/i.test(r.stderr + r.stdout)

const LINUX: Player = {
  process: 'spotify',
  needs: { argv: ['playerctl', '--version'], hint: 'now-playing needs playerctl on Linux. Install it with your package manager (apt, dnf or pacman: playerctl), then restart Claude Code' },
  read: [...PLAYERCTL, 'metadata', '--format', FORMAT],
  // duration and position both in microseconds
  parse: (r, at) => (isClosed(r) ? 'none' : r.exitCode !== 0 ? 'unknown' : (parseTrack(r.stdout, at, { duration: 1e6, position: 1e6 }) ?? 'none')),
  control: action => [...PLAYERCTL, MPRIS[action]],
  sent: r => (r.exitCode === 0 ? 'ok' : isClosed(r) ? 'closed' : 'failed'),
}
