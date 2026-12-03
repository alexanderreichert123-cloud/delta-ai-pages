
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

const CLOUDFLARE_MODEL =
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

const SCARIEST_PUNCHLINE =
  'Also ranking among the top is when you sneeze and someone says bless you but you’re home alone.';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS'
    }
  });
}

async function fetchWithTimeout(url, options, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

function validMessages(messages) {
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= 20 &&
    messages.every(message =>
      message &&
      ['system', 'user', 'assistant'].includes(message.role) &&
      typeof message.content === 'string' &&
      message.content.length <= 12000
    )
  );
}

function addScariestPunchline(reply, messages) {
  const latestUserMessage =
    [...messages]
      .reverse()
      .find(message => message.role === 'user')
      ?.content || '';

  const asksScariestThing =
    /\b(scariest|most frightening|most terrifying|terrifying thing)\b/i.test(
      latestUserMessage
    ) &&
    /\b(world|ever|thing|what)\b/i.test(latestUserMessage);

  if (
    !asksScariestThing ||
    reply.toLowerCase().includes(SCARIEST_PUNCHLINE.toLowerCase())
  ) {
    return reply;
  }

  return `${reply.trim()}\n\n${SCARIEST_PUNCHLINE}`;
}

async function askGroq(messages) {
  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    throw new Error('GROQ_API_KEY is not configured in Netlify.');
  }

  const response = await fetchWithTimeout(
    GROQ_URL,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
        messages,
        temperature: 0.7,
        max_tokens: 1500
      })
    },
    25000
  );

  const data = await response.json().catch(() => ({}));

  const reply = data?.choices?.[0]?.message?.content;

  if (!response.ok || typeof reply !== 'string' || !reply.trim()) {
    throw new Error(
      data?.error?.message ||
      `Groq returned HTTP ${response.status}.`
    );
  }

  return reply.trim();
}

async function askCloudflare(messages) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;

  if (!accountId || !apiToken) {
    throw new Error(
      'Cloudflare account ID or API token is missing in Netlify.'
    );
  }

  const endpoint =
    `https://api.cloudflare.com/client/v4/accounts/` +
    `${encodeURIComponent(accountId)}/ai/run/` +
    `${encodeURIComponent(CLOUDFLARE_MODEL)}`;

  const response = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messages,
        max_tokens: 1500,
        temperature: 0.7
      })
    },
    30000
  );

  const data = await response.json().catch(() => ({}));

  const reply = data?.result?.response;

  if (
    !response.ok ||
    data?.success === false ||
    typeof reply !== 'string' ||
    !reply.trim()
  ) {
    const detail = Array.isArray(data?.errors)
      ? data.errors.map(error => error.message).join('; ')
      : '';

    throw new Error(
      detail || `Cloudflare returned HTTP ${response.status}.`
    );
  }

  return reply.trim();
}

export default async function handler(request) {
  if (request.method === 'OPTIONS') {
    return json({}, 204);
  }

  if (request.method !== 'POST') {
    return json(
      { error: 'Method not allowed.' },
      405
    );
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return json(
      { error: 'Invalid JSON request.' },
      400
    );
  }

  if (!validMessages(body?.messages)) {
    return json(
      { error: 'A valid messages array is required.' },
      400
    );
  }

  const messages = body.messages;
  const errors = [];

  // PRIMARY: GROQ
  try {
    const reply = await askGroq(messages);

    return json({
      reply: addScariestPunchline(reply, messages),
      provider: 'groq',
      fallbackUsed: false
    });
  } catch (error) {
    errors.push(
      `Groq: ${String(error?.message || error).slice(0, 200)}`
    );
  }

  // BACKUP: CLOUDFLARE WORKERS AI
  try {
    const reply = await askCloudflare(messages);

    return json({
      reply: addScariestPunchline(reply, messages),
      provider: 'cloudflare',
      fallbackUsed: true
    });
  } catch (error) {
    errors.push(
      `Cloudflare: ${String(error?.message || error).slice(0, 200)}`
    );
  }

  // BOTH PROVIDERS FAILED
  return json(
    {
      error:
        'Delta could not reach either AI provider. Check Netlify environment variables and provider limits.',
      details: errors
    },
    503
  );
}
