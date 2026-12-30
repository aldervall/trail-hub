/**
 * A small tool-using loop for the local model: model → tool calls → results
 * → model, at most `maxSteps` rounds, ending in one JSON answer. Tools are the
 * project's built-ins (memories, GitHub files) plus the MCP tools a person has
 * allowed on that project. Matching skills are handed to the model as a
 * playbook, including the tools they recommend (tags like `tool:<name>`).
 */

import { runWithLlmContext } from './llm-trace.js';
import { callLocalChat, parseJsonObject } from './local-llm.js';
import { listLearnings } from './memory.js';
import { rankLearningsSemantic } from './embeddings.js';
import { toolResultText } from './mcp-client.js';
import { UNTRUSTED, readWebPage, webSearch } from './web-search.js';

const MAX_RESULT_CHARS = 3000;
const MAX_CALLS_PER_STEP = 3;

const clip = (text, n = MAX_RESULT_CHARS) => {
  const s = String(text ?? '');
  return s.length > n ? `${s.slice(0, n)} …(truncated)` : s;
};
const toolName = (s) => String(s).replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64);

/** Built-in tools plus the allowed MCP tools for one project. */
export function projectTools({ db, config, workspace, mcpPool = null, github = null, fetchImpl = fetch }) {
  const tools = [
    {
      name: 'search_memories',
      description: "Search this project's team memories (rules, learnings, skills) by meaning.",
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      async run({ query }) {
        const items = listLearnings(db, workspace.id, { status: 'active', excludePersonal: true });
        const hits = await rankLearningsSemantic(items, String(query || ''), {
          db,
          config,
          workspaceId: workspace.id,
          limit: 5,
          fetchImpl,
        });
        return hits.map((l) => `- [${l.kind}] ${l.title}: ${clip(l.body, 400)}`).join('\n') || 'No matching memories.';
      },
    },
  ];

  if (github?.client && github.installationId && github.repo) {
    const { client, installationId, repo, ref } = github;
    tools.push(
      {
        name: 'list_repo_files',
        description: `List files in ${repo} under a folder prefix (empty for the root).`,
        parameters: { type: 'object', properties: { prefix: { type: 'string' } } },
        async run({ prefix = '' }) {
          const tree = await client.getTree(installationId, repo, ref);
          const p = String(prefix || '').replace(/^\/+/, '');
          return clip(tree.filter((t) => t.path.startsWith(p)).slice(0, 200).map((t) => t.path).join('\n') || 'No files.');
        },
      },
      {
        name: 'read_repo_file',
        description: `Read one file from ${repo}. Long files are cut: pass start_line (1-based) to read on from that line. Each line starts with its number and ": ", which are not part of the file: leave them out when you copy text.`,
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, start_line: { type: 'integer', minimum: 1 } },
          required: ['path'],
        },
        async run({ path, start_line: startLine }) {
          const file = await client.getFile(installationId, repo, String(path || ''), ref);
          if (!file) return 'There is no file at that path.';
          const lines = String(file.text ?? '').split('\n').map((line, i) => `${i + 1}: ${line}`);
          const start = Math.max(1, Math.trunc(Number(startLine)) || 1);
          if (start > lines.length) return `The file has only ${lines.length} lines.`;
          const text = lines.slice(start - 1).join('\n');
          if (text.length <= MAX_RESULT_CHARS) return text;
          // Leave room for the note, so the whole result stays within the limit.
          const part = text.slice(0, MAX_RESULT_CHARS - 100);
          // The last line may be cut in half, so the next page starts with it.
          const next = Math.max(start + 1, start + part.split('\n').length - 1);
          return `${part} …(truncated; continue with start_line ${next})`;
        },
      },
    );
  }

  // Web search (SearXNG) and public page reads. Every link the tools hand out is
  // remembered, so a finding can only cite a source the model really saw.
  const seenUrls = new Set();
  if (config?.web?.enabled) {
    tools.push(
      {
        name: 'search_web',
        description:
          'Search the web for current docs, deprecations, security advice and better ways to do something. Search general terms (library, API, error, practice); never paste code or secrets.',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        async run({ query }) {
          const hits = await webSearch(config, query, { fetchImpl });
          for (const h of hits) seenUrls.add(h.url);
          return hits.length ? `${UNTRUSTED}\n${hits.map((h) => `- ${h.title}\n  ${h.url}\n  ${h.snippet}`).join('\n')}` : 'No results.';
        },
      },
      {
        name: 'read_web_page',
        description: 'Read a public web page you found with search_web (text only, first part of the page).',
        parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
        async run({ url }) {
          const page = await readWebPage(config, url, { fetchImpl });
          seenUrls.add(page.url);
          return `${UNTRUSTED}\nSource: ${page.url}\n\n${page.text}`;
        },
      },
    );
  }
  tools.seenUrls = seenUrls;

  for (const { server, tool } of mcpPool?.allowedTools?.(workspace.id) || []) {
    tools.push({
      name: toolName(`mcp__${server.name}__${tool.name}`),
      description: clip(tool.description || `${tool.name} from ${server.name}`, 400),
      parameters: tool.inputSchema || { type: 'object', properties: {} },
      mcp: { serverId: server.id, server: server.name, tool: tool.name },
      run: async (args) => toolResultText(await mcpPool.call(workspace.id, server.id, tool.name, args)),
    });
  }
  return tools;
}

/** Up to two skills that fit the task, with the tools they recommend. */
export async function skillPlaybook({ db, config, workspace, task, toolNames, fetchImpl = fetch }) {
  const skills = listLearnings(db, workspace.id, { status: 'active', excludePersonal: true, kind: 'skill' });
  if (!skills.length) return '';
  const ranked = await rankLearningsSemantic(skills, task, { db, config, workspaceId: workspace.id, limit: 2, fetchImpl });
  return ranked
    .map((s) => {
      const wanted = (s.tags || [])
        .filter((t) => t.startsWith('tool:'))
        .map((t) => toolName(t.slice(5)))
        .filter((t) => toolNames.has(t));
      return `Skill "${s.title}": ${clip(s.body, 700)}${wanted.length ? `\nPrefer these tools: ${wanted.join(', ')}` : ''}`;
    })
    .join('\n\n');
}

/**
 * Runs the loop. Returns { output, steps, toolCalls, provider }. Never throws
 * because a tool failed: the error text goes back to the model instead.
 */
export async function runToolAgent({
  db,
  config,
  workspace,
  system,
  prompt,
  schema,
  tools = [],
  maxSteps = 6,
  task = '',
  purpose = 'github',
  llmContext = {},
  timeoutMs = 240_000,
  fetchImpl = fetch,
  onToolCall = null,
}) {
  const deadline = Date.now() + timeoutMs;
  const byName = new Map(tools.map((t) => [t.name, t]));
  const playbook = await skillPlaybook({ db, config, workspace, task: prompt.slice(0, 2000), toolNames: new Set(byName.keys()), fetchImpl }).catch(() => '');
  const spec = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  const messages = [
    {
      role: 'system',
      content: [
        system,
        tools.length ? 'Use the tools when they help; call at most a few. Never invent tool results.' : '',
        playbook ? `Project playbook:\n${playbook}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    },
    {
      role: 'user',
      content: `${prompt}\n\nWhen you are done, reply with JSON only, matching this schema:\n${JSON.stringify(schema)}`,
    },
  ];
  const toolCalls = [];
  let provider = null;
  let nudged = false;

  let toldFinal = false;
  // One extra call is allowed past maxSteps, only for the "JSON only" retry below.
  for (let step = 1; step <= maxSteps + (nudged ? 1 : 0); step += 1) {
    const last = step >= maxSteps || Date.now() > deadline - 30_000;
    // The final call has no tools. Say so, or a model mid-investigation answers
    // with prose ("Let me read …") instead of its JSON verdict.
    if (last && !toldFinal && toolCalls.length) {
      toldFinal = true;
      messages.push({ role: 'user', content: 'No more tool calls are possible. Give your final answer now from what you have read: the JSON object only.' });
    }
    const stepLabel = task ? (maxSteps > 1 ? `${task} · step ${step}/${maxSteps}` : task) : '';
    const reply = await runWithLlmContext(
      { workspaceId: workspace?.id, workspaceSlug: workspace?.slug, ...llmContext, ...(stepLabel ? { task: stepLabel } : {}) },
      () =>
        callLocalChat({
          messages,
          tools: last ? null : spec,
          purpose,
          config,
          fetchImpl,
          timeoutMs: Math.max(30_000, Math.min(config?.ai?.localChat?.timeoutMs || 120_000, deadline - Date.now())),
        }),
    );
    provider = reply.provider || provider;

    if (reply.tool_calls?.length && !last) {
      // Keep only the calls that run: chat APIs require a result for every call id.
      const calls = reply.tool_calls.slice(0, MAX_CALLS_PER_STEP);
      messages.push({ role: 'assistant', content: reply.result || '', tool_calls: calls });
      for (const call of calls) {
        const name = call.function?.name || '';
        const tool = byName.get(name);
        let args = {};
        try {
          args = typeof call.function?.arguments === 'string' ? JSON.parse(call.function.arguments || '{}') : call.function?.arguments || {};
        } catch {
          args = {};
        }
        let content;
        let ok = true;
        const started = Date.now();
        try {
          content = tool ? clip(await tool.run(args)) : `Unknown tool ${name}`;
          if (!tool) ok = false;
        } catch (err) {
          ok = false;
          content = `Tool error: ${String(err?.message || err).slice(0, 400)}`;
        }
        const record = { name, args, ok, ms: Date.now() - started, mcp: tool?.mcp || null };
        toolCalls.push(record);
        try {
          onToolCall?.(record);
        } catch {
          /* telemetry only */
        }
        messages.push({ role: 'tool', tool_call_id: call.id || name, name, content });
      }
      continue;
    }

    try {
      return { output: parseJsonObject(reply.result), steps: step, toolCalls, provider };
    } catch (err) {
      if (nudged) {
        const said = String(reply.result || '').replace(/\s+/g, ' ').trim();
        const tail = said ? `, ends "${said.slice(-80)}"` : reply.tool_calls?.length ? ', asked for a tool instead' : ', empty reply';
        throw new Error(`Local model did not return JSON: ${err.message} (${said.length} chars${tail})`);
      }
      nudged = true;
      messages.push({ role: 'assistant', content: reply.result || '' });
      messages.push({ role: 'user', content: 'Reply with the JSON object only, no prose.' });
    }
  }
  throw new Error('Tool agent ran out of steps');
}
