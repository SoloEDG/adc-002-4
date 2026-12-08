# adc-002 Chunk Protocol Workbench

Local run

```bash
npm ci
npm run dev
```

Container run

```bash
docker compose up --build
```

The parser accepts UTF-8 JSON Lines input and lets you compare deterministic byte chunk boundaries.

## EOF policy

Input is fed as fixed-size byte slices (`0x0A` is the only frame delimiter), so
at end-of-file the line buffer decides the outcome:

| buffer at EOF | classification | range shown by every view |
| --- | --- | --- |
| empty | `complete-empty` — stream completed | zero-length point `len..len` |
| blanks only (`SP`, `HT`, `CR`) | `blank-tail` — ignored, complete | the blank bytes |
| anything else | `truncated` — retained fragment, not a record | the fragment bytes |
| invalid / incomplete UTF-8 and no delimiter | `invalid-utf8` — retained fragment | the fragment bytes, offending sequence as `detailSpan` |

A new stream always starts from an empty buffer. `parseChunks` / `parseByteStream`
create a fresh session on every call and each run keeps an immutable byte
snapshot, so a fragment retained by an earlier run can never be glued into a
later one. The `开新流` button closes the session without touching history.

## Three views, one range

For a given run the EOF range appears in three places and must be byte-identical:

- 状态机轨迹 (trace): the final `EOF` row's slice;
- 错误恢复 (recovery): the EOF card and the fragment error entry;
- 解析记录 (records): the last row of the record list.

`crossViewAgreement(run)` compares them, the recovery card shows the verdict
for the displayed run, and the 三视图同范围核验 matrix repeats the check for the
three fixtures at every chunk size.

## Byte trace

Every trace row keeps the original slice bytes (`rawBytes`, `rawHex`, `rawText`)
plus `bufferBefore → bufferAfter` and the frames it closed. Any span shown in
the UI (slice, frame, error `detailSpan`, EOF tail) can be clicked and sliced
back out of the same snapshot. Offsets are absolute byte offsets; JSON
character offsets are converted back to byte offsets before display.

## History

The run history is append-only. Each entry stores the input bytes, chunk
boundaries, buffer transitions, frames and EOF result of the run that produced
it. Re-running after editing the input adds a new entry; earlier entries are
never replaced. Opening an old entry reads its stored snapshot instead of
re-parsing the editor text, and a stale banner marks when the editor no longer
matches the displayed snapshot.

## Verify

```bash
npm run typecheck
npm test
npm run build
```

`tests/domain.test.mjs` covers EOF classification, byte-range agreement across
the three views, error-offset resolution, UTF-8 handling, partition invariance
and append-only history. `tests/eof-terminal.test.mjs` pins the terminal-state
policy, including that reopening a stream starts empty.

## Fixtures

The UI ships three inputs that exercise the three EOF outcomes plus a
malformed-JSON sample:

- `末尾换行 · 完整帧` — last record ends with `0x0A`, buffer empty at EOF;
- `末尾空格 · 空白尾部` — last record ends with `0x0A`, buffer holds three spaces;
- `半条 JSON · 截断片段` — last record has no `0x0A`, buffer stops mid-value;
- `含错样例` — complete record containing an invalid JSON token, used to check
  that error offsets resolve to the right bytes.
