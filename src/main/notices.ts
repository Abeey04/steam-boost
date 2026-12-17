import type { ControllerEvent } from './boostController'

// What a notification says, for someone who isn't looking at the window (index.ts shows it, if the
// settings say to).

export function noticeFor(event: ControllerEvent): { title: string; body: string } {
  if (event.kind === 'cap-reached') {
    const until = event.cappedBy === 'day' ? 'tomorrow' : 'its month starts again'
    return {
      title: `${event.label} has used its ${event.cappedBy === 'day' ? 'daily' : 'monthly'} cap`,
      body: `Steam Boost leaves it alone until ${until}. The other connections carry on.`
    }
  }
  const took = event.seconds === null ? '' : `It took ${duration(event.seconds)}.`
  const saved =
    event.savedSeconds === null ? '' : ` Boosting saved about ${duration(event.savedSeconds)}.`
  return {
    title: `${event.name} has finished downloading`,
    body: `${took}${saved}`.trim() || 'Ready to play.'
  }
}

function duration(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  const count = (value: number, unit: string): string => `${value} ${unit}${value === 1 ? '' : 's'}`
  if (minutes < 1) return 'less than a minute'
  if (minutes < 60) return count(minutes, 'minute')
  const rest = minutes % 60
  return `${count(Math.floor(minutes / 60), 'hour')}${rest ? ` ${count(rest, 'minute')}` : ''}`
}
