import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  transcribeVoice,
  fetchUrlText,
  webSearch,
  generateImage,
  extractPdfText,
  PERSONAS,
  getPersonaPrompt,
} from '../src/lib/tools.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('transcribeVoice', () => {
  it('sends multipart FormData to Groq Whisper and returns trimmed text', async () => {
    let capturedUrl;
    let capturedInit;

    globalThis.fetch = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return new Response(JSON.stringify({ text: '  Hello world  ' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const bytes = new Uint8Array([1, 2, 3, 4]);
    const text = await transcribeVoice({
      bytes,
      filename: 'clip.ogg',
      mimeType: 'audio/ogg',
      groqApiKey: 'gsk_test_123',
    });

    assert.equal(text, 'Hello world');
    assert.equal(
      capturedUrl,
      'https://api.groq.com/openai/v1/audio/transcriptions'
    );
    assert.equal(capturedInit.method, 'POST');
    assert.equal(capturedInit.headers.Authorization, 'Bearer gsk_test_123');
    assert.ok(capturedInit.body instanceof FormData);
    assert.equal(capturedInit.body.get('model'), 'whisper-large-v3-turbo');
    const file = capturedInit.body.get('file');
    assert.ok(file instanceof File);
    assert.equal(file.name, 'clip.ogg');
    assert.equal(file.type, 'audio/ogg');
  });

  it('throws when groqApiKey is missing', async () => {
    await assert.rejects(
      () => transcribeVoice({ bytes: new Uint8Array([1]), groqApiKey: '' }),
      /groqApiKey is required/
    );
  });

  it('throws on non-OK Groq API response', async () => {
    globalThis.fetch = async () =>
      new Response('Unauthorized', { status: 401 });

    await assert.rejects(
      () =>
        transcribeVoice({
          bytes: new Uint8Array([1, 2]),
          groqApiKey: 'bad_key',
        }),
      /Groq transcription failed \(401\)/
    );
  });
});

describe('fetchUrlText', () => {
  it('strips scripts/styles/tags, decodes entities, extracts title, and respects maxChars', async () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>Example &amp; Guide</title>
          <style>body { color: red; }</style>
          <script>console.log("ignore me");</script>
        </head>
        <body>
          <!-- hidden comment -->
          <h1>Hello &lt;World&gt;</h1>
          <p>This is a &quot;test&quot; &amp; it&#39;s clean&nbsp;text.</p>
        </body>
      </html>
    `;

    globalThis.fetch = async (url, init) => {
      assert.ok(init.signal instanceof AbortSignal);
      return {
        ok: true,
        status: 200,
        url: 'https://example.com/final',
        text: async () => html,
      };
    };

    const result = await fetchUrlText('https://example.com/start', 100);
    assert.equal(result.title, 'Example & Guide');
    assert.equal(result.url, 'https://example.com/final');
    assert.ok(!result.text.includes('ignore me'));
    assert.ok(!result.text.includes('color: red'));
    assert.ok(!result.text.includes('hidden comment'));
    assert.ok(result.text.includes('Hello <World>'));
    assert.ok(result.text.includes('This is a "test" & it\'s clean text.'));
  });

  it('truncates text to maxChars', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      url: 'https://example.com/long',
      text: async () => `<p>${'A'.repeat(500)}</p>`,
    });

    const result = await fetchUrlText('https://example.com/long', 50);
    assert.equal(result.text.length, 50);
  });

  it('rejects invalid or non-http URLs', async () => {
    await assert.rejects(() => fetchUrlText('not-a-url'), /Invalid URL/);
    await assert.rejects(
      () => fetchUrlText('file:///etc/passwd'),
      /Unsupported URL protocol/
    );
  });

  it('throws on non-OK HTTP response', async () => {
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      text: async () => 'Not found',
    });

    await assert.rejects(
      () => fetchUrlText('https://example.com/missing'),
      /Failed to fetch URL \(404\)/
    );
  });
});

describe('webSearch', () => {
  it('parses DuckDuckGo HTML results, unwraps uddg redirects, and respects maxResults', async () => {
    const ddgHtml = `
      <div class="results">
        <div class="result results_links results_links_deep web-result">
          <h2 class="result__title">
            <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fworkers.cloudflare.com%2Fdocs&amp;rut=abc">Cloudflare &amp; Workers</a>
          </h2>
          <a class="result__snippet" href="#">Build <b>serverless</b> apps on the edge.</a>
        </div>
        <div class="result results_links web-result">
          <h2 class="result__title">
            <a class="result__a" href="https://example.org/second">Second Result</a>
          </h2>
          <div class="result__snippet">Second snippet with &#39;quotes&#39;.</div>
        </div>
        <div class="result results_links web-result">
          <h2 class="result__title">
            <a class="result__a" href="https://example.org/third">Third Result</a>
          </h2>
          <div class="result__snippet">Should be excluded by maxResults=2.</div>
        </div>
      </div>
    `;

    let capturedUrl;
    let capturedHeaders;
    globalThis.fetch = async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers;
      return new Response(ddgHtml, { status: 200 });
    };

    const results = await webSearch('cloudflare workers', 2);
    assert.equal(
      capturedUrl,
      'https://html.duckduckgo.com/html/?q=cloudflare%20workers'
    );
    assert.ok(capturedHeaders['User-Agent']);
    assert.equal(results.length, 2);
    assert.deepEqual(results[0], {
      title: 'Cloudflare & Workers',
      url: 'https://workers.cloudflare.com/docs',
      snippet: 'Build serverless apps on the edge.',
    });
    assert.deepEqual(results[1], {
      title: 'Second Result',
      url: 'https://example.org/second',
      snippet: "Second snippet with 'quotes'.",
    });
  });

  it('returns empty array for blank query', async () => {
    const results = await webSearch('   ');
    assert.deepEqual(results, []);
  });

  it('throws on non-OK DuckDuckGo response', async () => {
    globalThis.fetch = async () => new Response('Blocked', { status: 403 });
    await assert.rejects(
      () => webSearch('test'),
      /DuckDuckGo search failed \(403\)/
    );
  });
});

describe('generateImage', () => {
  it('uses OpenAI DALL-E 3 when openaiApiKey is provided and succeeds', async () => {
    let capturedUrl;
    let capturedInit;

    globalThis.fetch = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return new Response(
        JSON.stringify({
          data: [{ url: 'https://oaidalle.example.com/img.png' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const result = await generateImage({
      prompt: 'a neon cyberpunk cat',
      openaiApiKey: 'sk-test-key',
    });

    assert.equal(capturedUrl, 'https://api.openai.com/v1/images/generations');
    assert.equal(capturedInit.method, 'POST');
    assert.equal(capturedInit.headers.Authorization, 'Bearer sk-test-key');
    assert.equal(JSON.parse(capturedInit.body).model, 'dall-e-3');
    assert.deepEqual(result, {
      imageUrl: 'https://oaidalle.example.com/img.png',
      provider: 'openai',
      model: 'dall-e-3',
    });
  });

  it('falls back to Pollinations when openaiApiKey is omitted', async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return new Response('', { status: 200 });
    };

    const result = await generateImage({ prompt: 'a mountain sunrise' });
    assert.equal(fetchCalled, false);
    assert.equal(result.provider, 'pollinations');
    assert.equal(result.model, 'flux');
    assert.match(
      result.imageUrl,
      /^https:\/\/image\.pollinations\.ai\/prompt\/a%20mountain%20sunrise\?width=1024&height=1024&seed=\d+&nologo=true$/
    );
  });

  it('falls back to Pollinations when OpenAI returns an error', async () => {
    globalThis.fetch = async () =>
      new Response('Rate limited', { status: 429 });

    const result = await generateImage({
      prompt: 'red sports car',
      openaiApiKey: 'sk-test-key',
    });

    assert.equal(result.provider, 'pollinations');
    assert.match(
      result.imageUrl,
      /^https:\/\/image\.pollinations\.ai\/prompt\/red%20sports%20car\?width=1024&height=1024&seed=\d+&nologo=true$/
    );
  });

  it('throws when prompt is empty', async () => {
    await assert.rejects(
      () => generateImage({ prompt: '   ' }),
      /prompt is required/
    );
  });
});

/**
 * Helper to compress a string using Web CompressionStream('deflate').
 */
async function deflateString(str) {
  const bytes = new TextEncoder().encode(str);
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Concatenate Uint8Arrays into a single ArrayBuffer.
 */
function concatBytes(...parts) {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out.buffer;
}

describe('extractPdfText', () => {
  it('extracts text from uncompressed PDF streams (Tj, TJ, escaped literals, hex strings)', async () => {
    const pdf = [
      '%PDF-1.4',
      '1 0 obj << /Type /Pages /Count 2 >> endobj',
      '2 0 obj << /Type /Page >> endobj',
      '3 0 obj << /Type /Page >> endobj',
      '4 0 obj << /Length 120 >>',
      'stream',
      'BT /F1 12 Tf (Hello \\(PDF\\) World) Tj [(Cloud) -200 (flare)] TJ <486578204F4B> Tj ET',
      'endstream',
      'endobj',
    ].join('\n');

    const buf = new TextEncoder().encode(pdf).buffer;
    const result = await extractPdfText(buf);

    assert.equal(result.pages, 2);
    assert.equal(result.truncated, false);
    assert.ok(result.text.includes('Hello (PDF) World'));
    assert.ok(result.text.includes('Cloud flare'));
    assert.ok(result.text.includes('Hex OK'));
  });

  it('decompresses FlateDecode streams using Web DecompressionStream', async () => {
    const contentStream = 'BT /F1 12 Tf (Compressed FlateDecode Works!) Tj ET';
    const compressed = await deflateString(contentStream);
    const enc = new TextEncoder();

    const buf = concatBytes(
      enc.encode('%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Filter /FlateDecode /Length '),
      enc.encode(String(compressed.length)),
      enc.encode(' >>\nstream\n'),
      compressed,
      enc.encode('\nendstream\nendobj\n')
    );

    const result = await extractPdfText(buf);
    assert.equal(result.pages, 1);
    assert.equal(result.truncated, false);
    assert.equal(result.text, 'Compressed FlateDecode Works!');
  });

  it('survives corrupt FlateDecode streams and still extracts valid streams', async () => {
    const enc = new TextEncoder();
    const corruptBytes = new Uint8Array([0x00, 0xff, 0xde, 0xad, 0xbe, 0xef]);

    const buf = concatBytes(
      enc.encode('%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n'),
      enc.encode('2 0 obj << /Filter /FlateDecode >>\nstream\n'),
      corruptBytes,
      enc.encode('\nendstream\nendobj\n'),
      enc.encode('3 0 obj << /Length 40 >>\nstream\nBT (Recovered Text) Tj ET\nendstream\nendobj\n')
    );

    const result = await extractPdfText(buf);
    assert.equal(result.text, 'Recovered Text');
    assert.equal(result.pages, 1);
  });

  it('truncates extracted text when exceeding maxChars', async () => {
    const longText = 'A'.repeat(200);
    const pdf = `%PDF-1.4\n1 0 obj << /Type /Page >> endobj\nstream\nBT (${longText}) Tj ET\nendstream`;
    const buf = new TextEncoder().encode(pdf).buffer;

    const result = await extractPdfText(buf, 50);
    assert.equal(result.text.length, 50);
    assert.equal(result.truncated, true);
  });

  it('returns scanned_or_encrypted reason when no text can be extracted', async () => {
    const pdf = '%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF';
    const buf = new TextEncoder().encode(pdf).buffer;

    const result = await extractPdfText(buf);
    assert.deepEqual(result, {
      text: '',
      pages: 0,
      truncated: false,
      reason: 'scanned_or_encrypted',
    });
  });
});

describe('PERSONAS and getPersonaPrompt', () => {
  it('exports all 6 curated personas with required fields', () => {
    assert.equal(PERSONAS.length, 6);
    const ids = PERSONAS.map((p) => p.id);
    assert.deepEqual(ids, [
      'default',
      'coder',
      'translator',
      'teacher',
      'writer',
      'analyst',
    ]);
    for (const p of PERSONAS) {
      assert.ok(p.emoji);
      assert.ok(p.name);
      assert.ok(p.label.includes(p.emoji));
      assert.ok(p.prompt.length > 10);
    }
  });

  it('returns matching persona prompt and falls back to default for unknown IDs', () => {
    const coderPrompt = getPersonaPrompt('coder');
    assert.equal(coderPrompt, PERSONAS.find((p) => p.id === 'coder').prompt);

    const fallbackPrompt = getPersonaPrompt('nonexistent');
    assert.equal(fallbackPrompt, PERSONAS[0].prompt);
  });

  it('appends customPrompt when provided', () => {
    const combined = getPersonaPrompt('analyst', 'Respond in English only.');
    const base = PERSONAS.find((p) => p.id === 'analyst').prompt;
    assert.equal(combined, `${base}\n\nRespond in English only.`);
  });
});
