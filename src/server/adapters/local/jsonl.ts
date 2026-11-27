import 'server-only';

// JSONL 프레이밍 (SPEC 2.5): UTF-8 바이트 기준 LF(옵션 CRLF), 파일 시작 BOM 1회 허용,
// invalid UTF-8 / JSON 오류 / 줄 상한 초과는 손상 레코드. offset 은 커밋한 마지막 LF 직후.

export const MAX_LINE_BYTES = 8 * 1024 * 1024;

export type FramedRecord =
  | { kind: 'json'; value: unknown; endOffset: number }
  | { kind: 'invalid'; reason: 'utf8' | 'json' | 'too_long'; endOffset: number };

export type FrameResult = {
  records: FramedRecord[];
  /** 커밋 가능한 다음 offset (마지막 LF 직후, 절대 바이트 위치) */
  nextOffset: number;
  /** LF 없는 끝이 남아 있는지 */
  pendingTail: boolean;
};

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function collectBytes(bytes: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of bytes) chunks.push(Buffer.from(c.buffer, c.byteOffset, c.byteLength));
  return Buffer.concat(chunks);
}

export async function* asAsync(buf: Uint8Array): AsyncIterable<Uint8Array> {
  yield buf;
}

/**
 * `buf` 는 파일의 `startOffset` 위치부터 읽은 바이트. startOffset=0 이면 시작 BOM 을 한 번 건너뛴다.
 * 빈 줄은 레코드로 만들지 않는다.
 */
export function frameJsonl(buf: Uint8Array, startOffset: number, maxLine = MAX_LINE_BYTES): FrameResult {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;
  if (startOffset === 0 && b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) pos = 3;
  const records: FramedRecord[] = [];
  let committed = 0;
  for (;;) {
    const lf = b.indexOf(0x0a, pos);
    if (lf === -1) break;
    let end = lf;
    if (end > pos && b[end - 1] === 0x0d) end -= 1;
    const endOffset = startOffset + lf + 1;
    const len = end - pos;
    if (len > maxLine) {
      records.push({ kind: 'invalid', reason: 'too_long', endOffset });
    } else if (len > 0) {
      let text: string | null = null;
      try {
        text = decoder.decode(b.subarray(pos, end));
      } catch {
        records.push({ kind: 'invalid', reason: 'utf8', endOffset });
      }
      if (text !== null) {
        if (text.trim().length === 0) {
          // 공백만 있는 줄은 무시
        } else {
          try {
            records.push({ kind: 'json', value: JSON.parse(text) as unknown, endOffset });
          } catch {
            records.push({ kind: 'invalid', reason: 'json', endOffset });
          }
        }
      }
    }
    pos = lf + 1;
    committed = pos;
  }
  return { records, nextOffset: startOffset + committed, pendingTail: committed < b.length };
}

/** 전체 JSON 문서 디코딩 (Gemini .json). BOM 허용, invalid UTF-8 / JSON 오류면 null */
export function decodeJsonDocument(buf: Uint8Array): unknown | null {
  let b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  try {
    return JSON.parse(decoder.decode(b)) as unknown;
  } catch {
    return null;
  }
}
