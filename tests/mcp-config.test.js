import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CLIENT_OPTIONS, formatClientConfig, parseMcpConfig, splitCommandLine } from '../src/mcp-config.js';

describe('MCP client config import/export', () => {
  it('parses a Claude/Cursor .mcp.json block, including JSONC comments', () => {
    const { entries, warnings } = parseMcpConfig(`{
      // shared with the team
      "mcpServers": {
        "Fetch Server": { "type": "streamable-http", "url": "https://mcp.example.com/mcp", "headers": { "X-Key": "abc" } },
      }
    }`);
    assert.deepEqual(warnings, []);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0], {
      name: 'fetch-server',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { 'X-Key': 'abc' },
      command: [],
      env: [],
      warnings: [],
    });
  });

  it('parses an OpenCode local server with command array and environment', () => {
    const { entries } = parseMcpConfig({
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        servers: {
          everything: {
            type: 'local',
            command: ['npx', '-y', '@modelcontextprotocol/server-everything@1.0.0'],
            environment: { LOG_LEVEL: 'info' },
          },
        },
      },
    });
    assert.equal(entries[0].transport, 'stdio');
    assert.deepEqual(entries[0].command, ['npx', '-y', '@modelcontextprotocol/server-everything@1.0.0']);
    assert.deepEqual(entries[0].env, [['LOG_LEVEL', 'info']]);
  });

  it('parses a Codex config.toml server and its env table', () => {
    const toml = `[mcp_servers.context7]
command = "npx"
args = ["-y", "@upstash/context7-mcp@1.0.0"]

[mcp_servers.context7.env]
MY_KEY = "value"

[mcp_servers.figma]
url = "https://mcp.figma.com/mcp"
http_headers = { "X-Region" = "us-east-1" }
`;
    const { entries } = parseMcpConfig(toml);
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0].command, ['npx', '-y', '@upstash/context7-mcp@1.0.0']);
    assert.deepEqual(entries[0].env, [['MY_KEY', 'value']]);
    assert.equal(entries[1].transport, 'http');
    assert.deepEqual(entries[1].headers, { 'X-Region': 'us-east-1' });
    const one = parseMcpConfig(toml, { index: 1 });
    assert.equal(one.entries.length, 1);
    assert.equal(one.entries[0].name, 'figma');
  });

  it('parses multi-line TOML arrays', () => {
    const { entries } = parseMcpConfig(`[mcp_servers.docs]
command = "npx"
args = [
  "-y", # skip the prompt [y/n
  "some-server",

  "--port=1",
  "a]b",
]

[mcp_servers.docs.env]
MY_KEY = "value"
`);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].command, ['npx', '-y', 'some-server', '--port=1', 'a]b']);
    assert.deepEqual(entries[0].env, [['MY_KEY', 'value']]);
  });

  it('ignores inline TOML comments but keeps # inside quotes', () => {
    const { entries } = parseMcpConfig(`# whole-line comment
[mcp_servers.docs] # note
command = "npx" # launcher
args = ["-y", "pkg#tag"] # note

[mcp_servers.docs.env] # variables
COLOR = "#fff" # it's white
TAG = '#1' # note
QUOTED = "say \\"#hi\\"" # note

[mcp_servers.remote] # note
url = "https://mcp.example.com/mcp#top" # note
http_headers = { "X-Channel" = "#general" } # note
`);
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0].command, ['npx', '-y', 'pkg#tag']);
    assert.deepEqual(entries[0].env, [['COLOR', '#fff'], ['TAG', '#1'], ['QUOTED', 'say "#hi"']]);
    assert.equal(entries[1].url, 'https://mcp.example.com/mcp#top');
    assert.deepEqual(entries[1].headers, { 'X-Channel': '#general' });
  });

  it('parses a JSONC config that starts with a comment', () => {
    const config = '{ "mcpServers": { "docs": { "url": "https://mcp.example.com/mcp" } } }';
    for (const comment of ['// team servers', '/* team\n servers */']) {
      const { entries } = parseMcpConfig(`${comment}\n${config}`);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].name, 'docs');
      assert.equal(entries[0].transport, 'http');
      assert.equal(entries[0].url, 'https://mcp.example.com/mcp');
    }
  });

  it('strips trailing commas that are followed by comments', () => {
    const line = parseMcpConfig('{"mcpServers":{"a":{"command":"npx", // launcher\n}}}');
    assert.deepEqual(line.entries[0].command, ['npx']);
    const block = parseMcpConfig('{"mcpServers":{"a":{"command":"npx","args":["-y", /* yes */ ], /* end */ }}}');
    assert.deepEqual(block.entries[0].command, ['npx', '-y']);
  });

  it('keeps commas before brackets inside JSON strings', () => {
    const { entries } = parseMcpConfig('{"mcpServers":{"a":{"command":"npx","args":["x,}","y, ]",],}}}');
    assert.deepEqual(entries[0].command, ['npx', 'x,}', 'y, ]']);
  });

  it('uses the own name of a single entry unless a name override is given', () => {
    const named = '{"name":"docs","url":"https://mcp.example.com/mcp"}';
    assert.equal(parseMcpConfig(named).entries[0].name, 'docs');
    assert.equal(parseMcpConfig(named, { name: 'custom' }).entries[0].name, 'custom');
    assert.equal(parseMcpConfig('{"url":"https://mcp.example.com/mcp"}').entries[0].name, 'mcp-server');
    assert.equal(parseMcpConfig('https://mcp.example.com/mcp').entries[0].name, 'mcp-server');
  });

  it('accepts a bare URL or command and tokenises quoted arguments', () => {
    assert.equal(parseMcpConfig('https://mcp.example.com/mcp').entries[0].transport, 'http');
    assert.deepEqual(parseMcpConfig('node server.mjs --label "two words"').entries[0].command, ['node', 'server.mjs', '--label', 'two words']);
  });

  it('selects a single unnamed entry by index 0 and rejects index 1', () => {
    const url = 'https://mcp.example.com/mcp';
    const { entries } = parseMcpConfig(url, { index: 0 });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].url, url);
    assert.deepEqual(parseMcpConfig('node server.mjs', { index: 0 }).entries[0].command, ['node', 'server.mjs']);
    assert.equal(parseMcpConfig({ url }, { index: 0 }).entries[0].url, url);
    assert.throws(() => parseMcpConfig(url, { index: 1 }), /MCP server index is out of range/);
  });

  it('keeps backslashes in double-quoted Windows paths', () => {
    assert.deepEqual(
      splitCommandLine('"C:\\Program Files\\nodejs\\node.exe" server.js'),
      ['C:\\Program Files\\nodejs\\node.exe', 'server.js'],
    );
  });

  it('still unescapes quotes and backslashes inside double quotes', () => {
    assert.deepEqual(splitCommandLine('node --label "say \\"hi\\""'), ['node', '--label', 'say "hi"']);
    assert.deepEqual(splitCommandLine('node "a\\\\b"'), ['node', 'a\\b']);
  });

  it('keeps empty quoted arguments in a command line', () => {
    assert.deepEqual(splitCommandLine('a "" b'), ['a', '', 'b']);
    assert.deepEqual(splitCommandLine("a b ''"), ['a', 'b', '']);
    assert.deepEqual(splitCommandLine('npx server --prefix "" --port 3000'), ['npx', 'server', '--prefix', '', '--port', '3000']);
  });

  it('adds no empty arguments for repeated spaces in a command line', () => {
    assert.deepEqual(splitCommandLine('  a   b \t c  '), ['a', 'b', 'c']);
    assert.deepEqual(splitCommandLine('   '), []);
  });

  it('rejects unsupported environment placeholders, transports and bad shapes', () => {
    assert.throws(() => parseMcpConfig('{"mcpServers":{"x":{"url":"https://a.test/mcp","headers":{"Authorization":"Bearer ${TOKEN}"}}}}'), /placeholders/);
    assert.throws(() => parseMcpConfig('{"mcpServers":{"x":{"type":"sse","url":"https://a.test/sse"}}}'), /not supported/);
    assert.throws(() => parseMcpConfig('{"mcpServers":{"x":{"url":"ftp://a.test"}}}'), /http\(s\) URL/);
    assert.throws(() => parseMcpConfig('{ not json at all }'), /Invalid JSON/);
  });

  it('rejects array entries whose names normalize to the same server name', () => {
    assert.throws(
      () => parseMcpConfig('[{"name":"Docs","url":"https://a.test/mcp"},{"name":"docs","url":"https://b.test/mcp"}]'),
      /Duplicate MCP server name/,
    );
  });

  it('keeps array entries with different names in order', () => {
    const { entries } = parseMcpConfig('[{"name":"Docs","url":"https://a.test/mcp"},{"name":"api","url":"https://b.test/mcp"}]');
    assert.deepEqual(entries.map((e) => [e.name, e.url]), [
      ['docs', 'https://a.test/mcp'],
      ['api', 'https://b.test/mcp'],
    ]);
  });

  it('applies a single name override and warns about ignored fields', () => {
    const { entries, warnings } = parseMcpConfig(
      { mcpServers: { old: { url: 'https://a.test/mcp', enabled: false, cwd: '/etc' } } },
      { name: 'New Name' },
    );
    assert.equal(entries[0].name, 'new-name');
    assert.ok(warnings.some((w) => w.includes('cwd')));
  });

  it('accepts older OpenCode mcp maps and warns about mixed URL/command entries', () => {
    const { entries } = parseMcpConfig({
      mcp: { legacy: { type: 'local', command: ['uvx', 'server@1.0.0'] } },
    });
    assert.equal(entries[0].name, 'legacy');
    assert.deepEqual(entries[0].command, ['uvx', 'server@1.0.0']);

    const mixed = parseMcpConfig({
      mcpServers: { mixed: { url: 'https://a.test/mcp', command: 'python', args: ['server.py'] } },
    });
    assert.equal(mixed.entries[0].transport, 'stdio');
    assert.ok(mixed.warnings.some((w) => w.includes('Ignored URL')));
  });

  it('exports each client format with secrets redacted by default', () => {
    const entry = {
      name: 'My Server',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer super-secret' },
      command: [],
      env: {},
    };
    assert.deepEqual(JSON.parse(formatClientConfig(entry, 'claude')).mcpServers['my-server'], {
      type: 'http',
      url: entry.url,
      headers: { Authorization: '<YOUR_VALUE>' },
    });
    assert.ok(!formatClientConfig(entry, 'opencode').includes('super-secret'));
    const opencode = JSON.parse(formatClientConfig(entry, 'opencode', { includeSecrets: true }));
    assert.equal(opencode.mcp.servers['my-server'].oauth, false);
    assert.equal(opencode.mcp.servers['my-server'].headers.Authorization, 'Bearer super-secret');
    const cursor = JSON.parse(formatClientConfig(entry, 'cursor'));
    assert.equal(cursor.mcpServers['my-server'].type, undefined);
    const codex = formatClientConfig(entry, 'codex');
    assert.match(codex, /\[mcp_servers\.my-server\]/);
    assert.match(codex, /http_headers = \{ "Authorization" = "<YOUR_VALUE>" \}/);
  });

  it('points VS Code at the workspace-root .mcp.json, which reads mcpServers', () => {
    const vscode = CLIENT_OPTIONS.find((c) => c.id === 'vscode');
    assert.equal(vscode.filename, '.mcp.json');
    assert.ok(!vscode.label.includes('.vscode/mcp.json'));
  });

  it('exports stdio commands and env vars for VS Code and Codex', () => {
    const entry = {
      name: 'python-tools',
      transport: 'stdio',
      command: ['python', '-m', 'server.mjs'],
      env: { API_KEY: 'secret' },
    };
    const vscode = JSON.parse(formatClientConfig(entry, 'vscode'));
    assert.deepEqual(vscode.mcpServers['python-tools'], {
      type: 'stdio',
      command: 'python',
      args: ['-m', 'server.mjs'],
      env: { API_KEY: '<YOUR_VALUE>' },
    });
    const codex = formatClientConfig(entry, 'codex', { includeSecrets: true });
    assert.match(codex, /command = "python"/);
    assert.match(codex, /args = \["-m", "server.mjs"\]/);
    assert.match(codex, /\[mcp_servers\.python-tools\.env\]/);
    assert.match(codex, /API_KEY = "secret"/);
  });
});
