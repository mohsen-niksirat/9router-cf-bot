import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownToTelegramHtml } from '../src/lib/markdown_html.js';

test('returns empty string for empty or nullish input', () => {
  assert.equal(markdownToTelegramHtml(), '');
  assert.equal(markdownToTelegramHtml(''), '');
  assert.equal(markdownToTelegramHtml(null), '');
  assert.equal(markdownToTelegramHtml(undefined), '');
});

test('escapes raw HTML including <script> tags', () => {
  const input = 'Hello <script>alert("xss")</script> & 1 < 2 > 0';
  const expected = 'Hello &lt;script&gt;alert("xss")&lt;/script&gt; &amp; 1 &lt; 2 &gt; 0';
  assert.equal(markdownToTelegramHtml(input), expected);
});

test('converts fenced code blocks with and without language and protects contents', () => {
  const withLang = '```js\nconst x = 1 < 2 && **not bold**;\n```';
  assert.equal(
    markdownToTelegramHtml(withLang),
    '<pre><code class="language-js">const x = 1 &lt; 2 &amp;&amp; **not bold**;</code></pre>'
  );

  const withoutLang = '```\n<script>alert(1)</script>\n```';
  assert.equal(
    markdownToTelegramHtml(withoutLang),
    '<pre><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></pre>'
  );
});

test('converts inline code and protects contents from formatting and HTML', () => {
  const input = 'Use `<b>*not italic*</b>` in your code.';
  assert.equal(
    markdownToTelegramHtml(input),
    'Use <code>&lt;b&gt;*not italic*&lt;/b&gt;</code> in your code.'
  );
});

test('converts markdown headings h1 through h6 to bold', () => {
  const input = '# Heading 1\n### Heading 3\n###### Heading 6';
  assert.equal(
    markdownToTelegramHtml(input),
    '<b>Heading 1</b>\n<b>Heading 3</b>\n<b>Heading 6</b>'
  );
});

test('converts bold, italic, and strikethrough', () => {
  const input = '**bold1** and __bold2__ and *italic* and ~~strike~~';
  assert.equal(
    markdownToTelegramHtml(input),
    '<b>bold1</b> and <b>bold2</b> and <i>italic</i> and <s>strike</s>'
  );
});

test('does not mangle snake_case identifiers with underscores', () => {
  const input = 'my__var__name stays intact';
  assert.equal(markdownToTelegramHtml(input), 'my__var__name stays intact');
});

test('converts safe http/https links and rejects unsafe schemes', () => {
  const safe = 'Visit [Example](https://example.com/path?a=1&b=2) and [HTTP](http://example.org).';
  assert.equal(
    markdownToTelegramHtml(safe),
    'Visit <a href="https://example.com/path?a=1&amp;b=2">Example</a> and <a href="http://example.org">HTTP</a>.'
  );

  const unsafe = 'Bad [click](javascript:alert(1)) and [data](data:text/html,hi).';
  assert.equal(
    markdownToTelegramHtml(unsafe),
    'Bad [click](javascript:alert(1)) and [data](data:text/html,hi).'
  );
});

test('converts consecutive blockquote lines into a single blockquote', () => {
  const input = '> First **bold** line\n> Second *italic* line\nNormal line';
  assert.equal(
    markdownToTelegramHtml(input),
    '<blockquote>First <b>bold</b> line\nSecond <i>italic</i> line</blockquote>\nNormal line'
  );
});
