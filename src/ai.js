import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { nowIso } from './db.js';
import { logActivity } from './auth.js';
import { listLearnings } from './memory.js';
import { getBrand, getDeck, updateDeck } from './slides.js';

export const PROVIDER_PRESETS = {
  anthropic: {
    label: 'Anthropic (Claude)',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5',
  },
  gemini: {
    label: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
  },
  openai: {
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
  },
  'openai-compatible': {
    label: 'OpenAI-Compatible (OpenRouter / GPUStack / Ollama)',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4.5',
  },
};

function deriveKey(secret) {
  return createHash('sha256').update(`trail-hub-ai-key:${secret}`).digest();
}

export function encryptSecret(plaintext, secret) {
  const clean = String(plaintext || '').trim();
  if (!clean) return '';
  const key = deriveKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(stored, secret) {
  if (!stored) return '';
  const parts = String(stored).split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return '';
  const [, ivB64, tagB64, dataB64] = parts;
  const key = deriveKey(secret);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

export function maskApiKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 6)}•••${s.slice(-4)}`;
}

function serializeProvider(row) {
  if (!row) return null;
  return {
    id: row.id,
    team_id: row.team_id,
    workspace_id: row.workspace_id || null,
    name: row.name,
    provider_type: row.provider_type,
    base_url: row.base_url,
    model: row.model,
    has_api_key: Boolean(row.api_key_enc),
    api_key_hint: row.api_key_hint || '',
    is_default: Boolean(row.is_default),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listAiProviders(db, { teamId, workspaceId = null }) {
  const rows = db
    .prepare(
      `SELECT * FROM ai_providers
       WHERE team_id = ? AND (workspace_id IS NULL OR workspace_id = ?)
       ORDER BY (workspace_id IS NOT NULL) DESC, is_default DESC, updated_at DESC`,
    )
    .all(teamId, workspaceId || '');
  return rows.map(serializeProvider);
}

export function createAiProvider(db, config, user, { teamId, workspaceId = null, payload }) {
  const providerType = Object.keys(PROVIDER_PRESETS).includes(payload.provider_type)
    ? payload.provider_type
    : 'openai-compatible';
  const preset = PROVIDER_PRESETS[providerType];
  const name = String(payload.name || preset.label).trim();
  const baseUrl = String(payload.base_url || preset.defaultBaseUrl).trim().replace(/\/+$/, '');
  const model = String(payload.model || preset.defaultModel).trim();
  if (!name || !model) throw new Error('Provider name and model are required');

  const rawKey = String(payload.api_key || '').trim();
  const apiKeyEnc = rawKey ? encryptSecret(rawKey, config.sessionSecret) : '';
  const apiKeyHint = maskApiKey(rawKey);
  const isDefault = Boolean(payload.is_default);
  const id = randomUUID();
  const ts = nowIso();

  if (isDefault) {
    if (workspaceId) {
      db.prepare('UPDATE ai_providers SET is_default = 0 WHERE team_id = ? AND workspace_id = ?').run(
        teamId,
        workspaceId,
      );
    } else {
      db.prepare('UPDATE ai_providers SET is_default = 0 WHERE team_id = ? AND workspace_id IS NULL').run(
        teamId,
      );
    }
  }

  db.prepare(
    `INSERT INTO ai_providers (
      id, team_id, workspace_id, name, provider_type, base_url, model,
      api_key_enc, api_key_hint, is_default, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    teamId,
    workspaceId || null,
    name,
    providerType,
    baseUrl,
    model,
    apiKeyEnc,
    apiKeyHint,
    isDefault ? 1 : 0,
    user?.id || null,
    ts,
    ts,
  );

  return serializeProvider(db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(id));
}

export function updateAiProvider(db, config, teamId, id, payload) {
  const row = db.prepare('SELECT * FROM ai_providers WHERE id = ? AND team_id = ?').get(id, teamId);
  if (!row) return null;

  const providerType = Object.keys(PROVIDER_PRESETS).includes(payload.provider_type)
    ? payload.provider_type
    : row.provider_type;
  const name = payload.name !== undefined ? String(payload.name).trim() : row.name;
  const baseUrl =
    payload.base_url !== undefined ? String(payload.base_url).trim().replace(/\/+$/, '') : row.base_url;
  const model = payload.model !== undefined ? String(payload.model).trim() : row.model;
  const isDefault = payload.is_default !== undefined ? Boolean(payload.is_default) : Boolean(row.is_default);

  let apiKeyEnc = row.api_key_enc;
  let apiKeyHint = row.api_key_hint;
  if (payload.api_key !== undefined && String(payload.api_key).trim() !== '') {
    const rawKey = String(payload.api_key).trim();
    apiKeyEnc = encryptSecret(rawKey, config.sessionSecret);
    apiKeyHint = maskApiKey(rawKey);
  }

  if (isDefault) {
    if (row.workspace_id) {
      db.prepare('UPDATE ai_providers SET is_default = 0 WHERE team_id = ? AND workspace_id = ?').run(
        teamId,
        row.workspace_id,
      );
    } else {
      db.prepare('UPDATE ai_providers SET is_default = 0 WHERE team_id = ? AND workspace_id IS NULL').run(
        teamId,
      );
    }
  }

  db.prepare(
    `UPDATE ai_providers
     SET name = ?, provider_type = ?, base_url = ?, model = ?, api_key_enc = ?, api_key_hint = ?, is_default = ?, updated_at = ?
     WHERE id = ? AND team_id = ?`,
  ).run(name, providerType, baseUrl, model, apiKeyEnc, apiKeyHint, isDefault ? 1 : 0, nowIso(), id, teamId);

  return serializeProvider(db.prepare('SELECT * FROM ai_providers WHERE id = ?').get(id));
}

export function deleteAiProvider(db, teamId, id) {
  const info = db.prepare('DELETE FROM ai_providers WHERE id = ? AND team_id = ?').run(id, teamId);
  return info.changes > 0;
}

function getRawProvider(db, teamId, workspaceId, providerId = null) {
  if (providerId) {
    return (
      db
        .prepare(
          'SELECT * FROM ai_providers WHERE id = ? AND team_id = ? AND (workspace_id IS NULL OR workspace_id = ?)',
        )
        .get(providerId, teamId, workspaceId || '') || null
    );
  }
  return (
    db
      .prepare(
        `SELECT * FROM ai_providers
         WHERE team_id = ? AND (workspace_id IS NULL OR workspace_id = ?)
         ORDER BY (workspace_id = ?) DESC, is_default DESC, updated_at DESC
         LIMIT 1`,
      )
      .get(teamId, workspaceId || '', workspaceId || '') || null
  );
}

function extractJsonObject(text) {
  const s = String(text || '').trim();
  if (!s) throw new Error('AI returned an empty response');
  try {
    return JSON.parse(s);
  } catch {
    // Strip markdown code fences if present
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) {
      return JSON.parse(fence[1].trim());
    }
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first !== -1 && last > first) {
      return JSON.parse(s.slice(first, last + 1));
    }
    throw new Error('Could not parse JSON slide response from AI provider');
  }
}

export async function callAiModel(providerRow, apiKey, { systemPrompt, userPrompt }, fetchImpl = fetch) {
  const type = providerRow.provider_type;
  const baseUrl = providerRow.base_url.replace(/\/+$/, '');
  const model = providerRow.model;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);

  try {
    if (type === 'anthropic') {
      if (!apiKey) throw new Error('Anthropic provider requires an API key');
      const r = await fetchImpl(`${baseUrl}/v1/messages`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data.error?.message || `Anthropic HTTP ${r.status}`);
      }
      const textBlock = (data.content || []).find((b) => b.type === 'text');
      return textBlock?.text || '';
    }

    if (type === 'gemini') {
      if (!apiKey) throw new Error('Gemini provider requires an API key');
      const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const r = await fetchImpl(url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(data.error?.message || `Gemini HTTP ${r.status}`);
      }
      return data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    }

    // OpenAI / OpenAI-compatible (OpenRouter, GPUStack, Ollama, LiteLLM, vLLM, Groq)
    const endpoint = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : `${baseUrl}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const r = await fetchImpl(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers,
      body: JSON.stringify({
        model,
        temperature: 0.5,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(data.error?.message || data.message || `OpenAI-compatible HTTP ${r.status}`);
    }
    return data.choices?.[0]?.message?.content || '';
  } finally {
    clearTimeout(timer);
  }
}

export function buildCliHandoffPrompt({ publicUrl, workspace, deck, instruction = '' }) {
  const task = instruction.trim() || `Improve and sharpen the marketing presentation "${deck.title}"`;
  return `Use the Trail Hub MCP server (${publicUrl}/mcp?workspace=${workspace.slug}) for project "${workspace.name}":

1. Call \`get_brand\` and \`get_context\` (query: "${workspace.name} brand marketing product") and \`make_collateral\` (kind: "deck").
2. Review deck "${deck.title}" (slug: "${deck.slug}") and all unresolved iteration feedback notes.
3. Follow every always_follow guardrail and avoid all off-brand terms.
4. Task: ${task}
5. Save the updated slides directly back to Slide Studio using \`save_deck\` with id: "${deck.id}", title: "${deck.title}", and the full updated \`slides\` array (layouts: cover, bullets, two-col, metrics, quote, cta).`;
}

export async function iterateDeckWithAi(
  db,
  config,
  workspace,
  deckIdOrSlug,
  user,
  { providerId = null, instruction, scope = 'deck', slideIndex = 0 },
  fetchImpl = fetch,
) {
  const cleanInstruction = String(instruction || '').trim();
  if (!cleanInstruction) throw new Error('Enter an instruction for the AI slide co-pilot');

  const deck = getDeck(db, workspace.id, deckIdOrSlug);
  if (!deck) throw new Error('Deck not found');

  const provider = getRawProvider(db, workspace.team_id, workspace.id, providerId);
  if (!provider) {
    throw new Error('No AI provider configured yet. Add an API key (Claude, Gemini, OpenAI, or local GPUStack/Ollama) first.');
  }

  const apiKey = decryptSecret(provider.api_key_enc, config.sessionSecret);
  const brand = getBrand(db, workspace.id);
  const learnings = listLearnings(db, workspace.id, { status: 'active' });
  const rules = learnings.filter((l) => l.always_follow);
  const topMemories = learnings.filter((l) => !l.always_follow && l.kind !== 'skill').slice(0, 10);

  const systemPrompt = `You are a sharp, brand-faithful presentation designer working inside Trail Hub Slide Studio.
Respond with ONLY a valid JSON object — no prose outside JSON.

Allowed slide layouts: "cover", "bullets", "two-col", "metrics", "quote", "cta".
Each slide object schema:
{
  "layout": "cover|bullets|two-col|metrics|quote|cta",
  "eyebrow": "SHORT UPPERCASE LABEL",
  "title": "Crisp headline (under 10 words)",
  "subtitle": "Optional concise supporting sentence",
  "bullets": ["Point 1", "Point 2"],
  "rightTitle": "Optional right column heading (for two-col)",
  "rightBullets": ["Right point 1"],
  "metrics": [{"value": "10x", "label": "Short metric label"}],
  "quote": "Quote text (for quote layout)",
  "quoteAuthor": "Attribution",
  "cta": "Button label (for cta layout)",
  "speakerNotes": "Brief presenter guidance"
}

Return JSON in this exact shape:
{
  "summary": "One sentence summarizing what you improved",
  "slides": [ ... ]
}

Strictly obey the project's brand voice, off-brand rules, and always-follow guardrails.`;

  const singleMode = scope === 'slide' && deck.slides[slideIndex];
  const contextPayload = {
    project: { name: workspace.name, slug: workspace.slug, description: workspace.description },
    brand: {
      website: brand.website,
      tagline: brand.tagline,
      voice: brand.voice,
      off_brand: brand.off_brand,
      colors: brand.colors,
      fonts: brand.fonts,
    },
    always_follow_rules: rules.map((r) => ({ title: r.title, body: r.body })),
    project_knowledge: topMemories.map((m) => ({ title: m.title, body: m.body.slice(0, 350) })),
    deck_meta: {
      title: deck.title,
      subtitle: deck.subtitle,
      audience: deck.audience,
      unresolved_feedback: (deck.feedback || []).filter((f) => !f.resolved).map((f) => f.text),
    },
    mode: singleMode ? `Improve ONLY slide #${slideIndex + 1} and return a 1-element slides array.` : 'Return the complete updated slides array for the deck.',
    current_slides: singleMode ? [deck.slides[slideIndex]] : deck.slides,
    user_instruction: cleanInstruction,
  };

  const rawText = await callAiModel(
    provider,
    apiKey,
    {
      systemPrompt,
      userPrompt: JSON.stringify(contextPayload, null, 2),
    },
    fetchImpl,
  );

  const parsed = extractJsonObject(rawText);
  if (!Array.isArray(parsed.slides) || !parsed.slides.length) {
    throw new Error('AI response did not include a non-empty slides array');
  }

  let nextSlides;
  if (singleMode) {
    nextSlides = [...deck.slides];
    nextSlides[slideIndex] = { ...parsed.slides[0], id: deck.slides[slideIndex].id };
  } else {
    nextSlides = parsed.slides;
  }

  const updated = updateDeck(db, workspace.id, deck.id, user, { slides: nextSlides });
  logActivity(db, {
    workspaceId: workspace.id,
    userId: user?.id || null,
    kind: 'deck_ai_iterated',
    targetId: deck.id,
    summary: `AI (${provider.name}/${provider.model}) updated "${deck.title}": ${parsed.summary || cleanInstruction}`,
  });

  return {
    deck: updated,
    summary: String(parsed.summary || 'Slides updated with AI'),
    provider: { id: provider.id, name: provider.name, model: provider.model },
  };
}
