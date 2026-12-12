import { Pause, Play, X } from 'lucide-react'
import type { KeyboardEvent, MouseEvent } from 'react'
import { useLocale } from '../../LocaleContext'
import { formatClock } from '../../utils'

interface ReplayMessage {
  id: string
  type: string
  state: string
}

interface ReplayTimelineItem {
  id: string
  at: number
}

interface ReplayControlsProps {
  message: ReplayMessage | null | undefined
  route: string
  text: string
  at: number
  pct: number
  start: number
  end: number
  visibleCount: number
  messageCount: number
  timeline: ReplayTimelineItem[]
  speed: number
  playing: boolean
  onPlayToggle: () => void
  onTrackClick: (event: MouseEvent<HTMLDivElement>) => void
  onTrackKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
  onCycleSpeed: () => void
  onExit: () => void
}

/**
 * Replay transport bar: play/pause, the seek track with message ticks, the
 * visible/total counter, speed cycling and exit. Purely presentational - the
 * replay clock and seek maths stay with the caller.
 */
export function ReplayControls({
  message,
  route,
  text,
  at,
  pct,
  start,
  end,
  visibleCount,
  messageCount,
  timeline,
  speed,
  playing,
  onPlayToggle,
  onTrackClick,
  onTrackKeyDown,
  onCycleSpeed,
  onExit,
}: ReplayControlsProps) {
  const { t } = useLocale()

  return (
    <div className="wr-replay" role="region" aria-label={t('协作回放', 'Collaboration replay')}>
      <div className="wr-replay__caption">
        <span
          className={`wr-dot ${
            message && message.type === 'escalation' && message.state === 'pending'
              ? 'wr-dot--warn'
              : 'wr-dot--live'
          }`}
        />
        <span className="wr-replay__route mono">{route}</span>
        <span className="wr-replay__text" key={message?.id ?? 'start'}>
          {text}
        </span>
        <span className="wr-replay__clock mono">{formatClock(new Date(at))}</span>
      </div>
      <div className="wr-replay__controls">
        <button
          type="button"
          className="wr-replay__play"
          onClick={onPlayToggle}
          aria-label={playing ? t('暂停回放', 'Pause replay') : t('继续回放', 'Resume replay')}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <div
          className="wr-replay__track"
          role="slider"
          tabIndex={0}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct)}
          aria-label={t('回放进度', 'Replay position')}
          onClick={onTrackClick}
          onKeyDown={onTrackKeyDown}
        >
          <span className="wr-replay__fill" style={{ width: `${pct}%` }} />
          {timeline.length <= 90
            ? timeline.map((item) => (
                <i
                  key={item.id}
                  className="wr-replay__tick"
                  style={{
                    left: `${((item.at - start) / (end - start)) * 100}%`,
                  }}
                />
              ))
            : null}
          <span className="wr-replay__thumb" style={{ left: `${pct}%` }} />
        </div>
        <span className="wr-replay__count mono">
          {visibleCount}/{messageCount}
        </span>
        <button
          type="button"
          className="wr-replay__speed mono"
          onClick={onCycleSpeed}
          title={t('切换回放速度', 'Replay speed')}
        >
          {speed}×
        </button>
        <button
          type="button"
          className="wr-icon-btn wr-icon-btn--sm"
          onClick={onExit}
          aria-label={t('退出回放', 'Exit replay')}
        >
          <X size={14} />
        </button>
      </div>
    </div>
  )
}