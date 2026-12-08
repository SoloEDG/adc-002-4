import { useMemo, useRef, useState } from 'react'
import {
  Braces,
  Bug,
  Check,
  CircleAlert,
  ClipboardList,
  FileCode2,
  FlaskConical,
  History,
  ListTree,
  Play,
  RotateCcw,
  ScanSearch,
  Scissors,
  Terminal,
} from 'lucide-react'
import {
  byteTrace,
  bytesForSpan,
  crossViewAgreement,
  eofFixtures,
  fixtureById,
  inputChanged,
  parseChunks,
  partitionGroup,
  runPartitionGroup,
  spanLabelText,
  toTraceRecord,
  hexOf,
  verifyFixtureSet,
} from './domain'
import type { ByteSpan, FixtureId, ParseRun, TraceRecord } from './domain'
import { ByteInspector, HistoryBoard, PartitionsBoard, RecoveryBoard, RecordsBoard, TraceBoard, VerifyMatrix, eofLabel } from './components'

const tabs = [
  { id: 'trace', label: '状态机轨迹', icon: ListTree },
  { id: 'recovery', label: '错误恢复', icon: Bug },
  { id: 'records', label: '解析记录', icon: ClipboardList },
  { id: 'bytes', label: '字节回查', icon: ScanSearch },
  { id: 'verify', label: '三视图核验', icon: Braces },
  { id: 'partitions', label: '切分测试', icon: Scissors },
  { id: 'history', label: '解析历史', icon: History },
]

interface Selection {
  span: ByteSpan
  label: string
  tone?: 'ok' | 'warn' | 'muted'
  source: string
}

interface HistoryEntry {
  run: ParseRun
  record: TraceRecord
}

const badJsonSample = '{"type":"hello","seq":9}\n{"type":"metric","value":23.4x,"unit":"C"}\n{"type":"close","ok":true}\n'

export function App() {
  const [active, setActive] = useState('trace')
  const [input, setInput] = useState(fixtureById('newline').input)
  const [chunkSize, setChunkSize] = useState(5)
  const [activeRun, setActiveRun] = useState<ParseRun | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [selectedRun, setSelectedRun] = useState<ParseRun | null>(null)
  const [partitions, setPartitions] = useState<ReturnType<typeof runPartitionGroup> | null>(null)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [selectedFrameId, setSelectedFrameId] = useState<string | null>(null)
  const [runCounter, setRunCounter] = useState(0)
  // Monotonic, ref-backed so rapid clicks can never reuse a session id.
  const counterRef = useRef(0)

  const shownRun = selectedRun ?? activeRun
  const selectedEntryId = selectedRun ? `${selectedRun.sessionId}@${selectedRun.createdAt}` : null
  const stale = activeRun ? inputChanged(activeRun, input) : false
  const dirty = shownRun ? inputChanged(shownRun, input) : true
  const byteLength = new TextEncoder().encode(input).length

  const verifications = useMemo(() => verifyFixtureSet(chunkSize, runCounter * 20, 'matrix'), [chunkSize, runCounter])
  const matrixAgree = verifications.every((verification) => verification.agree)

  const currentLabel = shownRun ? shownRun.label : '尚未解析'
  const shownBytes = shownRun?.inputBytes ?? []

  function scrollTo(id: string) {
    setActive(id)
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  function selectSpan(span: ByteSpan, label: string, tone?: 'ok' | 'warn' | 'muted') {
    setSelection({ span, label, tone, source: `${currentLabel} · ${spanLabelText(span)}` })
  }

  function selectFrame(frameId: string) {
    const frame = shownRun?.frames.find((candidate) => candidate.id === frameId)
    if (!frame) return
    setSelectedFrameId(frameId)
    selectSpan(frame.span, `${frameId} ${frame.status}`, frame.status === 'record' || frame.status === 'blank' ? 'ok' : 'warn')
  }

  function nextCounter(): number {
    counterRef.current += 1
    setRunCounter(counterRef.current)
    return counterRef.current
  }

  function commitInput(chunk: number, prefix = 'live') {
    if (new TextEncoder().encode(input).length > 8192) return
    const counter = nextCounter()
    const now = Date.now() + counter
    const run = parseChunks(input, chunk, {
      sessionId: `${prefix}-${counter}`,
      label: `${prefix} · ${chunk} B · ${input.length} chars`,
      createdAt: now,
    })
    setActiveRun(run)
    setSelectedRun(null)
    setSelectedFrameId(null)
    const fragment = run.problemFrames.find((frame) => frame.status === 'fragment')
    const firstError = run.errors[0]?.detailSpan
    const initial = fragment?.span ?? firstError ?? run.eof.span
    setSelection({
      span: initial,
      label: fragment ? `${fragment.id} 片段` : run.errors[0] ? `${run.errors[0].id} 出错字节` : `EOF ${run.eof.kind}`,
      tone: fragment || run.errors[0] ? 'warn' : 'ok',
      source: `${run.label} · ${spanLabelText(initial)}`,
    })
    // Append-only: never replace an earlier snapshot.
    setHistory((previous) => {
      const record = toTraceRecord(run)
      if (previous.some((entry) => entry.record.runId === record.runId)) return previous
      return [...previous, { run, record }]
    })
    setPartitions(runPartitionGroup(input, partitionGroup, now + 100, `partition-${counter}`))
  }

  function rerunPartitions() {
    const counter = nextCounter()
    const now = Date.now() + counter
    setPartitions(runPartitionGroup(input, partitionGroup, now + 100, `partition-${counter}`))
    const run = parseChunks(input, chunkSize, {
      sessionId: `rerun-${counter}`,
      label: `重跑 · ${chunkSize} B · ${input.length} chars`,
      createdAt: now,
    })
    setActiveRun(run)
    setSelectedRun(null)
    setSelectedFrameId(null)
    const fragment = run.problemFrames.find((frame) => frame.status === 'fragment')
    const initial = fragment?.span ?? run.errors[0]?.detailSpan ?? run.eof.span
    setSelection({
      span: initial,
      label: fragment ? `${fragment.id} 片段` : run.errors[0] ? `${run.errors[0].id} 出错字节` : `EOF ${run.eof.kind}`,
      tone: fragment || run.errors[0] ? 'warn' : 'ok',
      source: `${run.label} · ${spanLabelText(initial)}`,
    })
    setHistory((previous) => {
      const record = toTraceRecord(run)
      if (previous.some((entry) => entry.record.runId === record.runId)) return previous
      return [...previous, { run, record }]
    })
  }

  function loadFixture(id: FixtureId) {
    setInput(fixtureById(id).input)
  }

  /** Closes the current session without touching history: buffer starts at 0..0. */
  function openNewStream() {
    setActiveRun(null)
    setSelectedRun(null)
    setSelectedFrameId(null)
    setSelection(null)
    setPartitions(null)
  }

  const signaturePass = partitions ? partitions.every((result) => result.signature === partitions[0].signature) : false
  const errorOffsets = partitions
    ? partitions.map((result) => ({
        size: result.chunkSize,
        spans: result.run.errors.map((error) => `frame ${spanLabelText(error.span)} · detail ${spanLabelText(error.detailSpan)} = ${hexOf(bytesForSpan(result.run, error.detailSpan)) || '∅ 结束点'}`),
        resolvable: result.run.errors.every((error) => {
          const bytes = bytesForSpan(result.run, error.detailSpan)
          return error.detailSpan.end <= result.run.inputBytes.length && (error.detailSpan.start === error.detailSpan.end || bytes.length > 0)
        }),
      }))
    : []

  return (
    <main className="console-shell">
      <header className="console-top">
        <div className="console-brand">
          <span className="brand-glyph">
            <Terminal size={18} />
          </span>
          <div>
            <b>Chunk Protocol Workbench</b>
            <small>STREAM TERMINAL / BYTE EXACT</small>
          </div>
        </div>
        <div className="top-right">
          <span className="build-state">
            <i /> local fixture
          </span>
          <span className="top-sep" /> UTF-8 · JSONL
          <button
            className="icon-btn"
            aria-label="重置样例"
            onClick={() => {
              setInput(fixtureById('newline').input)
              setPartitions(null)
            }}
          >
            <RotateCcw size={15} />
          </button>
        </div>
      </header>
      <div className="console-layout">
        <aside className="console-sidebar">
          <div className="side-label">TERMINAL PIPELINE</div>
          <nav>
            {tabs.map(({ id, label, icon: Icon }) => (
              <button key={id} onClick={() => scrollTo(id)} className={active === id ? 'side-item active' : 'side-item'}>
                <Icon size={16} />
                <span>{label}</span>
                {id === 'verify' && matrixAgree && <Check size={14} className="side-ok" />}
              </button>
            ))}
          </nav>
          <div className="side-info">
            <span>EOF POLICY</span>
            <b>empty → complete</b>
            <small>blank tail → ignored</small>
            <small>non-empty → retained fragment</small>
            <div className="side-divider" />
            <span>SESSION</span>
            <b>{shownRun ? shownRun.sessionId : '未开启'}</b>
            <small>{shownRun ? `${shownRun.inputBytes.length} B snapshot · ${history.length} runs kept` : '每次解析开新流，不继承旧缓冲'}</small>
          </div>
        </aside>
        <section className="console-main">
          <div className="console-title">
            <div>
              <div className="kicker">WORKSPACE / {active.toUpperCase()}</div>
              <h1>EOF 终态与字节回查</h1>
              <p>完整帧、空白尾部与截断片段必须分开；任何偏移都能切回原始字节。</p>
            </div>
            <div className="title-actions">
              <button className="run-button" disabled={byteLength > 8192} onClick={() => commitInput(chunkSize, 'live')}>
                <Play size={14} fill="currentColor" />解析输入
              </button>
              <button className="run-button ghost" onClick={rerunPartitions}>
                <FlaskConical size={14} />重跑切分测试
              </button>
            </div>
          </div>

          {byteLength > 8192 && (
            <div className="stale-banner">
              <CircleAlert size={14} />
              <span>输入 {byteLength} B 超过 8 KB 上限；解析按钮会拒绝执行，请缩短输入。</span>
            </div>
          )}
          {(stale || dirty) && shownRun && (
            <div className="stale-banner">
              <CircleAlert size={14} />
              <span>
                输入已修改。当前展示的是 {shownRun.label} 的旧快照（{shownRun.inputDigest}），它不会被新结果覆盖；点击“重跑切分测试”生成新快照。
              </span>
            </div>
          )}

          <div className="editor-grid">
            <section id="editor" className="console-panel input-panel">
              <div className="panel-bar">
                <span>
                  <FileCode2 size={15} />输入字节流
                </span>
                <span>{byteLength} bytes · {input.length} chars</span>
              </div>
              <textarea
                aria-label="输入协议数据"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                spellCheck={false}
              />
              <div className="editor-controls">
                <label>
                  每块字节数
                  <input
                    type="range"
                    min="1"
                    max="16"
                    value={chunkSize}
                    onChange={(event) => setChunkSize(Number(event.target.value))}
                  />
                  <b>{chunkSize} B</b>
                </label>
                <span className="fixture-buttons">
                  <button onClick={openNewStream} title="关闭当前会话，缓冲归零；历史保留">
                    开新流
                  </button>
                  {eofFixtures.map((fixture) => (
                    <button key={fixture.id} onClick={() => loadFixture(fixture.id)} title={fixture.description}>
                      {fixture.label}
                    </button>
                  ))}
                  <button onClick={() => setInput(badJsonSample)}>含错样例</button>
                </span>
              </div>
              <div className="byte-ruler">
                {Array.from({ length: Math.min(40, byteLength) }, (_, index) => (
                  <span key={index} className={index % chunkSize === 0 ? 'chunk-start' : ''}>
                    {index.toString(16).padStart(2, '0')}
                  </span>
                ))}
                {byteLength > 40 && <em>… {byteLength - 40} B</em>}
              </div>
            </section>

            <section id="verify" className="console-panel summary-panel">
              <div className="panel-bar">
                <span>
                  <Braces size={15} />当前快照
                </span>
                <span>{currentLabel}</span>
              </div>
              {shownRun ? (
                <div className="summary-body">
                  <div className="summary-stat">
                    <strong>{shownRun.records.length.toString().padStart(2, '0')}</strong>
                    <span>完整记录</span>
                  </div>
                  <div className="summary-stat">
                    <strong className={shownRun.problemFrames.length ? 'warn-text' : ''}>
                      {shownRun.problemFrames.length.toString().padStart(2, '0')}
                    </strong>
                    <span>未完成 / 错误</span>
                  </div>
                  <div className="summary-kv">
                    <span>EOF 判定</span>
                    <b>{eofLabel(shownRun.eof.kind)} · {spanLabelText(shownRun.eof.span)}</b>
                    <span>EOF 缓冲</span>
                    <b>
                      {spanLabelText(shownRun.eof.bufferBefore)} → {spanLabelText(shownRun.eof.bufferAfter)}
                    </b>
                    <span>快照摘要</span>
                    <b className="mono">{shownRun.inputDigest}</b>
                    <span>切片</span>
                    <b>
                      {shownRun.chunks.filter((row) => row.kind === 'chunk').length} 块 · {shownRun.chunkSize} B
                    </b>
                  </div>
                  <div className="summary-tail">
                    <code>{JSON.stringify({ eof: shownRun.eof.kind, span: shownRun.eof.span, buffer: shownRun.eof.bufferBefore })}</code>
                  </div>
                </div>
              ) : (
                <div className="byte-placeholder">
                  已开新流：行缓冲 = 0..0（不继承上一流的片段）。点击“解析输入”生成快照。
                </div>
              )}
            </section>
          </div>

          <div id="trace">
            {shownRun ? (
              <TraceBoard run={shownRun} onSelect={selectSpan} onSelectFrame={selectFrame} />
            ) : (
              <section className="console-panel">
                <div className="panel-bar">
                  <span>
                    <ListTree size={15} />状态机轨迹
                  </span>
                  <span>IDLE</span>
                </div>
                <div className="byte-placeholder">尚无快照。解析后会逐块显示切片、状态迁移与缓冲变化。</div>
              </section>
            )}
          </div>

          <div className="lower-grid">
            {shownRun ? (
              <div id="recovery">
                <RecoveryBoard run={shownRun} agreement={crossViewAgreement(shownRun)} onSelect={selectSpan} />
              </div>
            ) : (
              <section id="recovery" className="console-panel">
                <div className="panel-bar">
                  <span>
                    <Bug size={15} />错误恢复面板
                  </span>
                  <span>IDLE</span>
                </div>
                <div className="byte-placeholder">EOF 判定、片段帧与错误字节范围显示在这里。</div>
              </section>
            )}
            {shownRun ? (
              <div id="records">
                <RecordsBoard
                  run={shownRun}
                  selectedFrameId={selectedFrameId}
                  onSelect={selectSpan}
                  onSelectFrame={selectFrame}
                />
              </div>
            ) : (
              <section id="records" className="console-panel">
                <div className="panel-bar">
                  <span>
                    <ClipboardList size={15} />解析记录列表
                  </span>
                  <span>IDLE</span>
                </div>
                <div className="byte-placeholder">完整记录与末行 EOF 观察显示在这里。</div>
              </section>
            )}
          </div>

          <div id="bytes" className="lower-grid">
            {!shownRun && (
              <section className="console-panel byte-panel">
                <div className="panel-bar">
                  <span>
                    <ScanSearch size={15} />字节回查
                  </span>
                  <span>IDLE</span>
                </div>
                <div className="byte-placeholder">点选任意范围后，这里显示它的原始字节与切片边界。</div>
              </section>
            )}
            {shownRun && (
              <>
              <ByteInspector bytes={shownBytes} selection={selection} />
              <section className="console-panel byte-side">
                <div className="panel-bar">
                  <span>轨迹与缓冲变化</span>
                  <span>{byteTrace(shownRun).length} spans retained</span>
                </div>
                <div className="byte-side-body">
                  <div className="byte-side-row">
                    <span>原始快照</span>
                    <b>
                      {shownRun.inputBytes.length} B · {shownRun.input.length} chars
                    </b>
                  </div>
                  <div className="byte-side-row">
                    <span>切片边界</span>
                    <b>
                      {shownRun.chunks
                        .filter((row) => row.kind === 'chunk')
                        .map((row) => spanLabelText(row.span))
                        .join(' | ')}
                    </b>
                  </div>
                  <div className="byte-side-row">
                    <span>缓冲变化</span>
                    <b>
                      {shownRun.chunks
                        .filter((row) => row.kind === 'chunk' && (row.bufferBefore.start !== row.bufferAfter.start || row.bufferBefore.end !== row.bufferAfter.end))
                        .slice(-6)
                        .map((row) => `${row.index}: ${spanLabelText(row.bufferBefore)}→${spanLabelText(row.bufferAfter)}`)
                        .join(' | ') || '无变化'}
                    </b>
                  </div>
                  <div className="byte-side-row">
                    <span>EOF 收尾</span>
                    <b>
                      {spanLabelText(shownRun.eof.bufferBefore)} → {spanLabelText(shownRun.eof.bufferAfter)}（{eofLabel(shownRun.eof.kind)}）
                    </b>
                  </div>
                  <div className="byte-side-list">
                    {byteTrace(shownRun)
                      .filter((entry) => entry.source === 'error' || entry.source === 'eof')
                      .slice(0, 8)
                      .map((entry, index) => (
                        <div key={`${entry.label}-${index}`} className="byte-side-item">
                          <span>{entry.source}</span>
                          <b>{spanLabelText(entry.span)}</b>
                          <code>{entry.hex || '∅'}</code>
                          <em>{entry.label}</em>
                        </div>
                      ))}
                  </div>
                </div>
              </section>
              </>
            )}
          </div>

          <VerifyMatrix verifications={verifications} chunkSize={chunkSize} />

          <div className="lower-grid">
            <section id="partitions" className="console-panel partition-panel">
              <div className="panel-bar">
                <span>
                  <Scissors size={15} />切分测试 · {partitionGroup.join(' / ')} B
                </span>
                <span className={signaturePass ? '' : 'bar-warn'}>{partitions ? (signaturePass ? 'ALL PARTITIONS AGREE' : 'DIVERGENCE') : '待运行'}</span>
              </div>
              {partitions ? (
                <>
                  <PartitionsBoard
                    results={partitions}
                    signaturePass={signaturePass}
                    onSelectRun={(run) => {
                      setSelectedRun(run)
                      setSelection({ span: run.eof.span, label: `切分 ${run.chunkSize} B · EOF ${run.eof.kind}`, tone: run.eof.kind === 'truncated' ? 'warn' : 'ok', source: run.label })
                    }}
                  />
                  <div className="offset-table">
                    <div className="offset-head">
                      <span>CHUNK</span>
                      <span>ERROR SPAN(S)</span>
                      <span>BYTE RESOLVE</span>
                    </div>
                    {errorOffsets.map((entry) => (
                      <div className="offset-row" key={entry.size}>
                        <span>{entry.size} B</span>
                        <span>{entry.spans.length ? entry.spans.join(' | ') : '没有错误，EOF ' + partitions.find((result) => result.chunkSize === entry.size)?.run.eof.kind}</span>
                        <span className={entry.resolvable ? 'ok-text' : 'warn-text'}>{entry.resolvable ? '可切片 ✓' : '失败 ✕'}</span>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="empty-note">修改输入后点击“重跑切分测试”：同一组边界重新送入，旧结果保留在历史里。</div>
              )}
            </section>

            <section id="history" className="console-panel">
              <div className="panel-bar">
                <span>
                  <History size={15} />解析记录历史
                </span>
                <span>APPEND-ONLY · {history.length} runs</span>
              </div>
              <HistoryBoard
                history={history.map((entry) => entry.record)}
                selectedRunId={selectedEntryId}
                stale={stale}
                onSelect={(record) => {
                  const entry = history.find((candidate) => candidate.record.runId === record.runId)
                  if (!entry) return
                  setSelectedRun(entry.run)
                  setSelectedFrameId(null)
                  setSelection({
                    span: entry.run.eof.span,
                    label: `历史 ${entry.record.label} · EOF ${entry.run.eof.kind}`,
                    tone: entry.run.eof.kind === 'truncated' ? 'warn' : 'ok',
                    source: `${entry.record.runId}（只读快照）`,
                  })
                }}
                onDelete={(runId) => setHistory((previous) => previous.filter((entry) => entry.record.runId !== runId))}
              />
              <div className="history-extra">
                <span>当前查看</span>
                <b>{shownRun ? `${shownRun.sessionId} · ${shownRun.eof.kind}` : '无'}</b>
                <button className="ghost-btn" onClick={() => setSelectedRun(null)} disabled={!selectedRun}>
                  回到最新快照
                </button>
              </div>
            </section>
          </div>

          <footer className="console-footer">
            <span>{shownRun ? `${shownRun.label} · ${shownRun.sessionId}` : '尚未解析'}</span>
            <span>
              {matrixAgree ? '三视图核验: pass' : '三视图核验: FAIL'} · {signaturePass ? 'partition invariance: pass' : 'partition invariance: 待运行/失败'} ·{' '}
              {shownRun?.inputBytes.length ?? 0} bytes
            </span>
          </footer>
        </section>
      </div>
    </main>
  )
}
