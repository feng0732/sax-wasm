import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SAXParser, SaxEventType } from '../saxWasm.ts';

const wasm = readFileSync(new URL('../../../lib/sax-wasm.wasm', import.meta.url));
const encoder = new TextEncoder();

// A document exercising split UTF-8 sequences in text, quoted attributes,
// comments and CDATA, plus tags and processing instructions.
const DOC = `<?xml version="1.0" encoding="UTF-8"?>
<root id="r1" title="café 🚀" count="42">
  <text>Héllo 世界 🐉</text>
  <item key="v" num="7"/>
  <comment>café 🐉 comment</comment>
  <![CDATA[cd 🎉 data]]>
  <?pi target="x" data="y"?>
</root>`;

const ALL_EVENTS =
  SaxEventType.Text |
  SaxEventType.ProcessingInstruction |
  SaxEventType.Declaration |
  SaxEventType.Doctype |
  SaxEventType.Comment |
  SaxEventType.OpenTagStart |
  SaxEventType.Attribute |
  SaxEventType.OpenTag |
  SaxEventType.CloseTag |
  SaxEventType.Cdata |
  SaxEventType.CloseTagSignal;

type TraceEntry = [number, unknown];

async function trace(bytes: Uint8Array, chunkSize: number): Promise<TraceEntry[]> {
  const parser = new SAXParser(ALL_EVENTS);
  await parser.prepareWasm(wasm);
  const trace: TraceEntry[] = [];
  parser.eventHandler = (event, detail) => {
    trace.push([event, event === SaxEventType.CloseTagSignal ? null : (detail as { toJSON(): unknown }).toJSON()]);
  };
  if (chunkSize >= bytes.length) {
    parser.write(bytes);
  } else {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      parser.write(bytes.subarray(offset, offset + chunkSize));
    }
  }
  parser.end();
  return trace;
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

describe('Chunked byte-stream invariance', () => {
  const bytes = encoder.encode(DOC);

  it('matches the whole-input trace for every tested chunk size', async () => {
    const whole = await trace(bytes, bytes.length);
    const wholeJson = JSON.stringify(whole);
    for (const chunkSize of [1, 2, 3, 7, 16, 64, 4096]) {
      const chunked = await trace(bytes, chunkSize);
      assert.equal(
        JSON.stringify(chunked),
        wholeJson,
        `chunk size ${chunkSize} must produce identical events, content and positions to one write`
      );
    }
  });

  it('never emits replacement characters and preserves multibyte content', async () => {
    for (const chunkSize of [1, 2, 3, 7, 16, 64]) {
      const result = await trace(bytes, chunkSize);
      const strings = collectStrings(result);
      assert.ok(!strings.some((s) => s.includes('�')), `chunk ${chunkSize}: replacement character found`);
      assert.ok(strings.includes('Héllo 世界 🐉'), `chunk ${chunkSize}: multibyte text lost`);
      assert.ok(strings.includes('café 🐉 comment'), `chunk ${chunkSize}: multibyte comment lost`);
      assert.ok(strings.includes('cd 🎉 data'), `chunk ${chunkSize}: multibyte CDATA lost`);
      assert.ok(strings.includes('café 🚀'), `chunk ${chunkSize}: multibyte attribute value lost`);
    }
  });

  it('is invariant for every two-way split point of a multibyte document', async () => {
    const shortDoc = encoder.encode('<root>é🚀<a>世界</a></root>');
    for (let cut = 1; cut < shortDoc.length; cut++) {
      const parser = new SAXParser(SaxEventType.Text);
      await parser.prepareWasm(wasm);
      const texts: string[] = [];
      parser.eventHandler = (event, detail) => {
        if (event === SaxEventType.Text) texts.push((detail as { value: string }).value);
      };
      parser.write(shortDoc.subarray(0, cut));
      parser.write(shortDoc.subarray(cut));
      parser.end();
      assert.ok(!texts.some((t) => t.includes('�')), `cut ${cut}: replacement character`);
      assert.deepEqual(texts, ['é🚀', '世界'], `cut ${cut}: text mismatch`);
    }
  });
});
