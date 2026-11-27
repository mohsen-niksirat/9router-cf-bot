import test from 'node:test';
import assert from 'node:assert/strict';

import { isManusProvider, parseManusMessages, runManusTask } from '../src/lib/manus.js';
import { formatManusStatusCard } from '../src/lib/chat_runner.js';

test('isManusProvider detects Manus by slug, id, apiType, baseUrl, and string', () => {
  assert.equal(isManusProvider('manus'), true);
  assert.equal(isManusProvider('https://api.manus.ai'), true);
  assert.equal(isManusProvider({ slug: 'manus' }), true);
  assert.equal(isManusProvider({ id: 'manus' }), true);
  assert.equal(isManusProvider({ apiType: 'manus-v2' }), true);
  assert.equal(isManusProvider({ baseUrl: 'https://api.manus.ai/v2' }), true);
  assert.equal(isManusProvider({ slug: 'openai', baseUrl: 'https://api.openai.com/v1' }), false);
  assert.equal(isManusProvider(null), false);
});

test('parseManusMessages extracts plan, tools, sandbox path rewriting, dual images + attachments, and options', () => {
  const messages = [
    { role: 'user', content: 'Old user turn' },
    { role: 'assistant', content: 'Old assistant reply' },
    { role: 'user', content: 'Generate a chart and PDF report' },
    {
      role: 'assistant',
      thinking: 'Planning the chart and PDF generation.',
      content: [
        {
          type: 'plan',
          steps: [
            { id: '1', title: 'Fetch dataset', status: 'completed' },
            { id: '2', title: 'Render chart', status: 'in_progress' },
            { id: '3', title: 'Export PDF', status: 'pending' },
          ],
        },
        {
          type: 'tool_use',
          id: 't1',
          tool: 'shell',
          brief: 'python render_chart.py',
          status: 'completed',
        },
        {
          type: 'text',
          text: 'Here is your chart: /home/ubuntu/chart.png and report: /home/ubuntu/report.pdf',
        },
        {
          type: 'file',
          filename: 'chart.png',
          content_type: 'image/png',
          path: '/home/ubuntu/chart.png',
          url: 'https://cdn.manus.ai/signed/chart.png?sig=1',
        },
        {
          type: 'file',
          filename: 'report.pdf',
          content_type: 'application/pdf',
          path: '/home/ubuntu/report.pdf',
          url: 'https://cdn.manus.ai/signed/report.pdf?sig=2',
        },
        {
          type: 'question',
          text: 'Would you like a CSV export too?',
          options: ['Yes, export CSV', 'No, thanks'],
        },
      ],
    },
  ];

  const parsed = parseManusMessages(messages, true);
  assert.equal(parsed.planSteps.length, 3);
  assert.equal(parsed.planSteps[0].status, 'completed');
  assert.equal(parsed.planSteps[1].status, 'in_progress');
  assert.equal(parsed.toolEvents.length, 1);
  assert.equal(parsed.toolEvents[0].tool, 'shell');
  assert.equal(parsed.thinking, 'Planning the chart and PDF generation.');
  assert.ok(parsed.text.includes('https://cdn.manus.ai/signed/chart.png?sig=1'));
  assert.ok(parsed.text.includes('https://cdn.manus.ai/signed/report.pdf?sig=2'));
  assert.ok(!parsed.text.includes('/home/ubuntu/chart.png'));
  assert.equal(parsed.images.length, 1);
  assert.equal(parsed.images[0].filename, 'chart.png');
  assert.equal(parsed.images[0].isImage, true);
  assert.equal(parsed.attachments.length, 2);
  assert.equal(parsed.attachments[0].filename, 'chart.png');
  assert.equal(parsed.attachments[1].filename, 'report.pdf');
  assert.equal(parsed.attachments[1].isImage, false);
  assert.deepEqual(parsed.questionOptions, ['Yes, export CSV', 'No, thanks']);
});

test('runManusTask sends x-manus-api-key and uses task.create for new tasks', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/v2/task.create')) {
      return new Response(JSON.stringify({ task_id: 'tsk_new_123', task_url: 'https://manus.im/app/tsk_new_123' }), { status: 200 });
    }
    if (String(url).includes('/v2/task.detail')) {
      return new Response(JSON.stringify({ agent_status: 'completed', summary: 'Done!' }), { status: 200 });
    }
    if (String(url).includes('/v2/task.listMessages')) {
      return new Response(
        JSON.stringify({
          messages: [
            { role: 'user', content: 'Hello Manus' },
            { role: 'assistant', content: [{ type: 'text', text: 'Hello from Manus!' }] },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const updates = [];
    const res = await runManusTask({
      provider: { slug: 'manus', baseUrl: 'https://api.manus.ai' },
      apiKey: 'manus_secret_key',
      model: 'max',
      messages: [{ role: 'user', content: 'Hello Manus' }],
      pollIntervalMs: 1,
      maxPollMs: 5000,
      onManusUpdate: (u) => updates.push(u),
    });

    assert.equal(res.manusTaskId, 'tsk_new_123');
    assert.equal(res.text, 'Hello from Manus!');
    assert.equal(res.manusStatus, 'completed');
    assert.ok(updates.length >= 1);

    const createCall = calls.find((c) => c.url.includes('/v2/task.create'));
    assert.ok(createCall, 'expected task.create call');
    assert.equal(createCall.init.headers['x-manus-api-key'], 'manus_secret_key');
    const body = JSON.parse(createCall.init.body);
    assert.equal(body.agent_profile, 'max');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runManusTask uses task.sendMessage when existingTaskId is provided', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/v2/task.sendMessage')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (String(url).includes('/v2/task.detail')) {
      return new Response(JSON.stringify({ agent_status: 'stopped' }), { status: 200 });
    }
    if (String(url).includes('/v2/task.listMessages')) {
      return new Response(
        JSON.stringify({
          messages: [
            { role: 'user', content: 'Follow-up' },
            { role: 'assistant', content: 'Continued response' },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const res = await runManusTask({
      provider: { slug: 'manus', baseUrl: 'https://api.manus.ai' },
      apiKey: 'manus_secret_key',
      model: 'standard',
      existingTaskId: 'tsk_existing_99',
      messages: [{ role: 'user', content: 'Follow-up' }],
      pollIntervalMs: 1,
      maxPollMs: 5000,
    });

    assert.equal(res.manusTaskId, 'tsk_existing_99');
    assert.equal(res.text, 'Continued response');
    const sendCall = calls.find((c) => c.url.includes('/v2/task.sendMessage'));
    assert.ok(sendCall, 'expected task.sendMessage call');
    assert.equal(sendCall.init.headers['x-manus-api-key'], 'manus_secret_key');
    assert.equal(calls.some((c) => c.url.includes('/v2/task.create')), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('formatManusStatusCard renders Persian checklist and tool badge', () => {
  const card = formatManusStatusCard(
    {
      manusPlan: [
        { id: '1', title: 'Analyze data', status: 'completed' },
        { id: '2', title: 'Generate image', status: 'in_progress' },
        { id: '3', title: 'Write summary', status: 'pending' },
      ],
      manusTools: [{ id: 't1', tool: 'browser_navigate', brief: 'Opening docs' }],
    },
    12
  );
  assert.ok(card.includes('🤖 <b>ایجنت Manus در حال اجرا...</b>'));
  assert.ok(card.includes('✅ Analyze data'));
  assert.ok(card.includes('⏳ Generate image'));
  assert.ok(card.includes('⬜ Write summary'));
  assert.ok(card.includes('🌐 مرورگر'));
  assert.ok(card.includes('12 ثانیه'));
});
