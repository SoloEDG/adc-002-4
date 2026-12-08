import { eofStateTransitions } from './domain'
import type {
  ByteSpan,
  ByteTraceEntry,
  CrossViewAgreement,
  Frame,
  FixtureVerification,
  ParseError,
  ParseRun,
  PartitionResult,
  TraceRecord,
  TraceRow,
} from './domain'

export function spanLabel(span: ByteSpan): string {
  return `${span.start}..${span.end}`
}

export function spanSize(span: ByteSpan): number {
  return span.end - span.start
}

/**
 * Single source of truth for how each board describes the EOF tail, so the
 * state-machine row, the recovery card and the record list cannot drift.
 */
export function eofTailSummary(run: ParseRun): string {
  const fragment = run.problemFrames.find((frame) => frame.status === 'fragment')
  if (run.eof.kind === 'complete-empty') return '缓冲为空（零字节），正常收尾'
  if (run.eof.kind === 'blank-tail') return `“${run.eof.bufferText}” 为空白，忽略且不计为记录`
  if (fragment) return `“${fragment.rawText}” 保留为 ${fragment.id}，不计为记录`
  return '缓冲非空但未形成片段'
}

export function eofStatePath(run: ParseRun): string {
  const buffered = spanSize(run.eof.bufferBefore)
  const path = eofStateTransitions(run.eof.kind).map((step) => step.replace('n B', `${buffered} B`))
  return [...path, `span ${spanLabel(run.eof.span)}`].join(' → ')
}

export function eofLabel(kind: string): string {
  if (kind === 'complete-empty') return '完整收尾'
  if (kind === 'blank-tail') return '空白尾部'
  if (kind === 'invalid-utf8') return '编码错误'
  return '截断片段'
}

type SelectFn = (span: ByteSpan, label: string, tone?: 'ok' | 'warn' | 'muted') => void

export function SpanChip({
  span,
  tone,
  onSelect,
  suffix,
}: {
  span: ByteSpan | null
  tone?: 'ok' | 'warn' | 'muted'
  onSelect?: () => void
  suffix?: string
}) {
  if (!span) return <span className="span-chip muted">—</span>
  const className = `span-chip${tone ? ` ${tone}` : ''}${onSelect ? ' clickable' : ''}`
  const content = (
    <>
      <span className="span-range">[{spanLabel(span)}]</span>
      <span className="span-size">{spanSize(span)} B</span>
      {suffix && <span className="span-note">{suffix}</span>}
    </>
  )
  return onSelect ? (
    <button type="button" className={className} onClick={onSelect} title="在字节流中定位">
      {content}
    </button>
  ) : (
    <span className={className}>{content}</span>
  )
}

export function HexInline({ bytes }: { bytes: number[] }) {
  if (bytes.length === 0) return <span className="hex-empty">∅</span>
  const shown = bytes.slice(0, 40)
  return (
    <span className="hex-inline">
      {shown.map((byte, index) => (
        <i key={index} className={byte === 0x0a ? 'hex-nl' : byte === 0x20 ? 'hex-space' : ''}>
          {byte.toString(16).padStart(2, '0')}
        </i>
      ))}
      {bytes.length > shown.length && <em>+{bytes.length - shown.length}</em>}
    </span>
  )
}

export function ByteDump({ bytes, span, radius = 16 }: { bytes: number[]; span: ByteSpan; radius?: number }) {
  const total = bytes.length
  if (total === 0) return <div className="byte-dump empty">字节流为空</div>
  const windowStart = Math.max(0, span.start - radius)
  const windowEnd = Math.min(total, Math.max(span.end, span.start) + radius)
  const lineStarts: number[] = []
  for (let base = windowStart; base < windowEnd; base += 16) lineStarts.push(base)
  return (
    <div className="byte-dump">
      {windowStart > 0 && <div className="dump-gap">… 前 {windowStart} B 未显示（快照仍保留全部字节）</div>}
      {lineStarts.map((base) => {
        const length = Math.min(16, windowEnd - base)
        return (
          <div className="dump-line" key={base}>
            <span className="dump-offset">{base.toString().padStart(4, '0')}</span>
            <span className="dump-hex">
              {Array.from({ length }, (_, i) => {
                const index = base + i
                const inSpan = index >= span.start && index < span.end
                return (
                  <i key={index} className={inSpan ? 'in-span' : ''}>
                    {bytes[index].toString(16).padStart(2, '0')}
                  </i>
                )
              })}
            </span>
            <span className="dump-ascii">
              {Array.from({ length }, (_, i) => {
                const index = base + i
                const byte = bytes[index]
                const inSpan = index >= span.start && index < span.end
                return (
                  <i key={index} className={inSpan ? 'in-span' : ''}>
                    {byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : byte === 0x0a ? '⏎' : '·'}
                  </i>
                )
              })}
            </span>
          </div>
        )
      })}
      {windowEnd < total && <div className="dump-gap">… 后 {total - windowEnd} B 未显示</div>}
    </div>
  )
}

export function ByteInspector({
  bytes,
  selection,
}: {
  bytes: number[]
  selection: { span: ByteSpan; label: string; tone?: 'ok' | 'warn' | 'muted'; source: string } | null
}) {
  return (
    <section className="console-panel byte-panel">
      <div className="panel-bar">
        <span>字节回查</span>
        <span>BYTE RESOLVER · 原始快照 · 可逐字节切片</span>
      </div>
      {!selection ? (
        <div className="byte-placeholder">点选轨迹行、恢复条目或记录列表中的任意范围：这里会用同一份快照回查原始字节、切片边界与缓冲变化。</div>
      ) : (
        <>
          <div className="byte-meta">
            <div>
              <span>来源</span>
              <b>{selection.source}</b>
            </div>
            <div>
              <span>选中范围</span>
              <b>{selection.label}</b>
            </div>
            <div>
              <span>绝对偏移</span>
              <b>
                {selection.span.start} → {selection.span.end}（{spanSize(selection.span)} B）
              </b>
            </div>
            <div>
              <span>原始字节</span>
              <b>
                <HexInline bytes={bytes.slice(selection.span.start, selection.span.end)} />
              </b>
            </div>
          </div>
          <ByteDump bytes={bytes} span={selection.span} />
        </>
      )}
    </section>
  )
}

function FrameRef({ id, onSelectFrame }: { id: string; onSelectFrame?: (frameId: string) => void }) {
  return (
    <button type="button" className="frame-link" onClick={() => onSelectFrame?.(id)}>
      {id}
    </button>
  )
}

export function TraceBoard({
  run,
  onSelect,
  onSelectFrame,
}: {
  run: ParseRun
  onSelect: SelectFn
  onSelectFrame?: (frameId: string) => void
}) {
  const chunkCount = run.chunks.filter((row) => row.kind === 'chunk').length
  return (
    <section className="console-panel trace-panel">
      <div className="panel-bar">
        <span>状态机轨迹 · {run.label}</span>
        <span>
          {chunkCount} chunks · {run.chunkSize} B · DECODER → LINE BUFFER → JSON
        </span>
      </div>
      <div className="trace-head">
        <span># / SLICE</span>
        <span>BYTES</span>
        <span>STATE</span>
        <span>BUFFER Δ</span>
        <span>EVENT</span>
      </div>
      <div className="trace-body">
        {run.chunks.map((row) => (
          <TraceRowView key={`${row.kind}-${row.index}`} row={row} onSelect={onSelect} onSelectFrame={onSelectFrame} />
        ))}
      </div>
      <div className="trace-foot">
        EOF 行由终态处理生成；缓冲变化列显示 <code>bufferBefore → bufferAfter</code>，收尾后二者均为空。
      </div>
    </section>
  )
}

function TraceRowView({
  row,
  onSelect,
  onSelectFrame,
}: {
  row: TraceRow
  onSelect: SelectFn
  onSelectFrame?: (frameId: string) => void
}) {
  const warn =
    row.kind === 'eof'
      ? row.status !== 'END / COMPLETE'
      : row.status.includes('INVALID') || row.status.includes('FRAME')
  const bufferMoved = row.bufferBefore.start !== row.bufferAfter.start || row.bufferBefore.end !== row.bufferAfter.end
  const eof = row.kind === 'eof'
  return (
    <div className={`trace-row${eof ? ' eof-row' : ''}${warn ? ' warn-row' : ''}`}>
      <span className="trace-index">
        <b>{eof ? 'EOF' : row.index}</b>
        <button
          type="button"
          className="span-link"
          onClick={() => onSelect(row.span, eof ? `EOF 行 span ${spanLabel(row.span)}` : `chunk ${row.index} 切片`)}
        >
          {spanLabel(row.span)}
        </button>
      </span>
      <span className="trace-bytes">
        <b>{row.bytes}</b>
        <HexInline bytes={row.rawBytes} />
      </span>
      <span className={warn ? 'state-warn' : 'state-ok'}>
        {row.stateBefore}
        <em> → </em>
        {row.stateAfter}
      </span>
      <span className={`buffer-cell${bufferMoved ? ' moved' : ''}`}>
        {spanLabel(row.bufferBefore)} → {spanLabel(row.bufferAfter)}
        <small>
          {row.bufferBeforeText === '' ? '∅' : `“${row.bufferBeforeText}”`} ⇒ {row.bufferAfterText === '' ? '∅' : `“${row.bufferAfterText}”`}
        </small>
      </span>
      <span className="trace-events">
        {row.events.map((event, index) =>
          event.span ? (
            <i
              key={index}
              className="event-link"
              onClick={() => onSelect(event.span!, event.text, event.frameId ? 'warn' : 'muted')}
            >
              {event.text}
            </i>
          ) : (
            <i key={index}>{event.text}</i>
          ),
        )}
        {row.frameIds.length > 0 && (
          <small>
            帧：
            {row.frameIds.map((id) => (
              <FrameRef key={id} id={id} onSelectFrame={onSelectFrame} />
            ))}
          </small>
        )}
      </span>
    </div>
  )
}

export function RecoveryBoard({
  run,
  agreement,
  onSelect,
}: {
  run: ParseRun
  agreement: CrossViewAgreement
  onSelect: SelectFn
}) {
  const eofTone: 'ok' | 'warn' = run.eof.kind === 'truncated' || run.eof.kind === 'invalid-utf8' ? 'warn' : 'ok'
  return (
    <section className="console-panel recovery-panel">
      <div className="panel-bar">
        <span>错误恢复面板 · {run.label}</span>
        <span>
          {run.errors.length} error(s) · {run.eof.kind.toUpperCase()}
        </span>
      </div>
      <div className="eof-card">
        <div className="eof-title">
          <b>EOF 判定</b>
          <SpanChip span={run.eof.span} tone={eofTone} onSelect={() => onSelect(run.eof.span, `EOF ${run.eof.kind}`, eofTone)} />
          <em className={`eof-badge ${eofTone}`}>{eofLabel(run.eof.kind)}</em>
          <em className={agreement.agree ? 'agree-badge' : 'agree-badge bad'}>
            {agreement.agree
              ? `三视图同范围 ✓ ${spanLabel(agreement.spans[0].span)}`
              : `范围不一致 ✕ ${agreement.spans.map((entry) => `${entry.board}:${spanLabel(entry.span)}`).join(' ')}`}
          </em>
        </div>
        <div className="eof-grid">
          <span>EOF 前缓冲</span>
          <b>
            {spanLabel(run.eof.bufferBefore)} · “{run.eof.bufferText || '∅'}”
          </b>
          <span>EOF 后缓冲</span>
          <b>{spanLabel(run.eof.bufferAfter)} · 新流从空缓冲开始</b>
          <span>处置</span>
          <b>{run.eof.message}</b>
          <span>片段帧</span>
          <b>{run.eof.frameId ? `${run.eof.frameId}（保留但不计为记录）` : '无'}</b>
          <span>状态迁移</span>
          <b className="mono-dim">{eofStatePath(run)}</b>
        </div>
      </div>
      {run.errors.length === 0 && (
        <div className="empty-note">没有错误帧；EOF 按空缓冲 / 空白尾部规则正常收尾，未完成片段只会在非空缓冲时出现。</div>
      )}
      {run.errors.map((error) => (
        <ErrorRow key={error.id} error={error} onSelect={onSelect} />
      ))}
    </section>
  )
}

function ErrorRow({ error, onSelect }: { error: ParseError; onSelect: SelectFn }) {
  return (
    <div className="error-row">
      <div className="error-head">
        <code>{error.code}</code>
        <span>{error.frameId}</span>
        <SpanChip span={error.span} tone="warn" onSelect={() => onSelect(error.span, `${error.id} 帧范围`, 'warn')} suffix="frame" />
        <SpanChip span={error.detailSpan} tone="warn" onSelect={() => onSelect(error.detailSpan, `${error.id} 出错字节`, 'warn')} suffix="detail" />
      </div>
      <p>{error.message}</p>
      {error.charOffset !== null && (
        <small>
          载荷内字符偏移 {error.charOffset} → 原始字节 {error.detailSpan.start}（两者已对齐到同一字节）
        </small>
      )}
    </div>
  )
}

export function RecordsBoard({
  run,
  selectedFrameId,
  onSelect,
  onSelectFrame,
}: {
  run: ParseRun
  selectedFrameId: string | null
  onSelect: SelectFn
  onSelectFrame?: (frameId: string) => void
}) {
  const complete = run.records
  const problems = run.problemFrames
  return (
    <section className="console-panel records-panel">
      <div className="panel-bar">
        <span>解析记录列表 · {run.label}</span>
        <span>
          {complete.length} records · {problems.length} 未完成
        </span>
      </div>
      <div className="records-body">
        {complete.map((frame) => (
          <FrameRow key={frame.id} frame={frame} selected={frame.id === selectedFrameId} onSelect={onSelect} onSelectFrame={onSelectFrame} />
        ))}
        {problems.map((frame) => (
          <FrameRow key={frame.id} frame={frame} selected={frame.id === selectedFrameId} onSelect={onSelect} onSelectFrame={onSelectFrame} />
        ))}
        <div className={`eof-record-row${run.eof.kind === 'truncated' || run.eof.kind === 'invalid-utf8' ? ' warn' : ''}`}>
          <span className="record-id">EOF</span>
          <button type="button" className="span-link" onClick={() => onSelect(run.eof.span, `记录列表尾部 · EOF ${run.eof.kind}`)}>
            {spanLabel(run.eof.span)}
          </button>
          <span className="record-status">{eofLabel(run.eof.kind)}</span>
          <span className="record-value">{eofTailSummary(run)}</span>
        </div>
        {complete.length === 0 && problems.length === 0 && <div className="empty-note">还没有完整记录。</div>}
      </div>
    </section>
  )
}

function FrameRow({
  frame,
  selected,
  onSelect,
  onSelectFrame,
}: {
  frame: Frame
  selected: boolean
  onSelect: SelectFn
  onSelectFrame?: (frameId: string) => void
}) {
  const tone = frame.status === 'record' || frame.status === 'blank' ? 'ok' : 'warn'
  return (
    <div className={`record-row${selected ? ' selected' : ''}`}>
      <span className="record-id">
        <FrameRef id={frame.id} onSelectFrame={onSelectFrame} />
      </span>
      <button type="button" className="span-link" onClick={() => onSelect(frame.span, `${frame.id} ${frame.status} 帧范围`, tone)}>
        {spanLabel(frame.span)}
      </button>
      <span className={`record-status ${tone}`}>{frame.status === 'record' ? 'COMPLETE' : frame.status === 'blank' ? 'BLANK' : frame.status === 'fragment' ? 'FRAGMENT' : 'INVALID'}</span>
      <span className="record-value">
        {frame.status === 'record' && <code>{JSON.stringify(frame.value)}</code>}
        {frame.status === 'blank' && <em>空白行</em>}
        {frame.status !== 'record' && frame.status !== 'blank' && (
          <>
            <code className="warn-text">{frame.error?.code}</code>
            <em>{frame.error?.message}</em>
            {frame.error && (
              <SpanChip
                span={frame.error.detailSpan}
                tone="warn"
                onSelect={() => onSelect(frame.error!.detailSpan, `${frame.error!.id} 出错字节`, 'warn')}
                suffix="detail"
              />
            )}
          </>
        )}
      </span>
    </div>
  )
}

export function VerifyMatrix({
  verifications,
  chunkSize,
}: {
  verifications: FixtureVerification[]
  chunkSize: number
}) {
  return (
    <section className="console-panel matrix-panel">
      <div className="panel-bar">
        <span>三视图同范围核验</span>
        <span>TRACE · RECOVERY · RECORDS · {chunkSize} B</span>
      </div>
      <div className="matrix-body">
        {verifications.map((verification) => (
          <div key={verification.id} className={`matrix-block${verification.agree ? '' : ' disagree'}`}>
            <div className="matrix-head">
              <b>{verification.label}</b>
              <code>{verification.run.eof.kind}</code>
              <SpanChip span={verification.agreeSpan} tone={verification.agree ? 'ok' : 'warn'} />
              <em className={verification.agree ? 'agree-badge' : 'agree-badge bad'}>{verification.agree ? '一致' : '不一致'}</em>
            </div>
            <div className="matrix-rows">
              {verification.checks.map((check) => (
                <div key={check.board} className="matrix-row">
                  <span className="matrix-board">{check.board}</span>
                  <span className="matrix-label">{check.label}</span>
                  <span className="matrix-span">{spanLabel(check.span)}</span>
                  <span className="matrix-bytes">
                    <HexInline bytes={check.bytes} />
                  </span>
                  <span className="matrix-state">{check.state}</span>
                </div>
              ))}
            </div>
            <div className="matrix-foot">{verification.detailLine}</div>
          </div>
        ))}
      </div>
    </section>
  )
}

export function HistoryBoard({
  history,
  selectedRunId,
  stale,
  onSelect,
  onDelete,
}: {
  history: TraceRecord[]
  selectedRunId: string | null
  stale: boolean
  onSelect: (record: TraceRecord) => void
  onDelete?: (runId: string) => void
}) {
  return (
    <div className="history-board">
      {stale && <div className="history-warn">输入已修改：下方结果属于旧快照，不会被新结果覆盖。</div>}
      <div className="history-body">
        {history.length === 0 && <div className="empty-note">第一次解析后写入历史。</div>}
        {[...history].reverse().map((record) => (
          <div key={record.runId} className={`history-row${record.runId === selectedRunId ? ' selected' : ''}`}>
            <span className="history-label">{record.label}</span>
            <span className="history-span">
              EOF {spanLabel(record.eof.span)} · {record.eof.kind}
            </span>
            <span className="history-meta">
              {record.inputBytes.length} B · {record.chunkSize} B chunks · {record.rows.length} rows · {record.errors.length} err
            </span>
            <span className="history-digest">
              <em>{record.runId}</em> · {record.inputDigest}
            </span>
            <span className="history-actions">
              <button type="button" onClick={() => onSelect(record)}>
                查看
              </button>
              {onDelete && (
                <button type="button" className="ghost" onClick={() => onDelete(record.runId)}>
                  删除
                </button>
              )}
            </span>
          </div>
        ))}
      </div>
      <div className="history-foot">历史条目保存原始字节、切片边界与缓冲变化；查看历史只读快照，不重新解析。</div>
    </div>
  )
}

export function PartitionsBoard({
  results,
  signaturePass,
  onSelectRun,
}: {
  results: PartitionResult[]
  signaturePass: boolean
  onSelectRun: (run: ParseRun) => void
}) {
  return (
    <div className="partition-board">
      <div className="partition-body">
        {results.map((result) => (
          <div key={result.chunkSize} className="partition-row">
            <span>{result.chunkSize} B chunks</span>
            <i style={{ width: `${Math.min(100, result.run.chunks.length * 5)}%` }} />
            <b className={result.run.eof.kind === 'complete-empty' ? 'good' : 'bad'}>{eofLabel(result.run.eof.kind)}</b>
            <button type="button" onClick={() => onSelectRun(result.run)}>
              打开
            </button>
          </div>
        ))}
      </div>
      <div className="partition-foot">
        {signaturePass ? '所有切分得到相同记录序列。' : '切分之间出现差异，请对照下方错误偏移。'}
        收尾类型：{results.map((result) => `${result.chunkSize} B → ${result.run.eof.kind}`).join(' · ')}；
        错误字节范围随切分变化，但切回的原始字节必须一致。
      </div>
    </div>
  )
}

export function ByteTraceList({ entries }: { entries: ByteTraceEntry[] }) {
  return (
    <section className="console-panel bytetrace-panel">
      <div className="panel-bar">
        <span>滑窗 / 字节轨迹</span>
        <span>{entries.length} entries · 原始字节 + 切片边界</span>
      </div>
      <div className="bytetrace-body">
        {entries.map((entry, index) => (
          <div key={`${entry.runId}-${index}`} className={`bytetrace-row ${entry.source === 'error' ? 'error' : ''}`}>
            <span>{entry.source}</span>
            <span>{spanLabel(entry.span)}</span>
            <code>{entry.hex || '∅'}</code>
            <span>{entry.label}</span>
          </div>
        ))}
      </div>
    </section>
  )
}
