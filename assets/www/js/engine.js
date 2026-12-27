/* OpenCode Mobile — agent engine (browser + Node testable). */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.OpenCodeEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var GITHUB_API = 'https://api.github.com';

  function safeJsonParse(text, fallback) {
    try { return JSON.parse(text); } catch (e) { return fallback; }
  }

  function truncate(text, max) {
    text = String(text == null ? '' : text);
    if (text.length <= max) return text;
    return text.slice(0, max) + '\n… [truncado: ' + (text.length - max) + ' caracteres omitidos]';
  }

  function cleanMessages(messages) {
    return messages.map(function (m) {
      var out = { role: m.role };
      if (typeof m.content === 'string') out.content = m.content;
      else out.content = m.content == null ? null : m.content;
      if (m.tool_calls) out.tool_calls = m.tool_calls;
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
      if (m.name) out.name = m.name;
      return out;
    });
  }

  function b64EncodeUtf8(str) {
    str = String(str == null ? '' : str);
    if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64');
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function b64DecodeUtf8(b64) {
    var clean = String(b64 || '').replace(/\s+/g, '');
    if (typeof Buffer !== 'undefined') return Buffer.from(clean, 'base64').toString('utf8');
    var bin = atob(clean);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  function parseRepo(repoStr) {
    var s = String(repoStr || '').trim();
    s = s.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
    var parts = s.split('/');
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    return { owner: parts[0], repo: parts[1] };
  }

  function apiErrorMessage(err) {
    if (!err) return 'Erro desconhecido';
    if (typeof err === 'string') return err;
    if (err.message) return err.message;
    return JSON.stringify(err);
  }

  /* ---------- NVIDIA / OpenAI-compatible streaming chat ---------- */

  async function streamChatCompletion(options) {
    var http = options.http;
    var baseUrl = String(options.baseUrl || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
    var url = baseUrl + '/chat/completions';
    var onDelta = options.onDelta || function () {};
    var payload = {
      model: options.model,
      messages: options.messages,
      stream: true
    };
    if (options.tools && options.tools.length) {
      payload.tools = options.tools;
      payload.tool_choice = options.toolChoice || 'auto';
    }
    if (options.maxTokens) payload.max_tokens = options.maxTokens;
    if (typeof options.temperature === 'number' && !isNaN(options.temperature)) payload.temperature = options.temperature;

    var content = '';
    var reasoning = '';
    var toolAcc = {};
    var finishReason = null;
    var usage = null;
    var apiError = null;
    var sawData = false;

    function handleLine(rawLine) {
      if (rawLine == null) return;
      var line = String(rawLine).replace(/\r$/, '');
      if (line.indexOf('data:') !== 0) return;
      var dataStr = line.slice(5).trim();
      if (!dataStr) return;
      if (dataStr === '[DONE]') return;
      var evt = safeJsonParse(dataStr, null);
      if (!evt) return;
      sawData = true;
      if (evt.error) {
        apiError = (typeof evt.error === 'string') ? evt.error : (evt.error.message || JSON.stringify(evt.error));
        return;
      }
      if (evt.usage) usage = evt.usage;
      var choice = evt.choices && evt.choices[0];
      if (!choice) return;
      var delta = choice.delta || {};
      var rchunk = null;
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) rchunk = delta.reasoning_content;
      else if (typeof delta.reasoning === 'string' && delta.reasoning) rchunk = delta.reasoning;
      if (rchunk) {
        reasoning += rchunk;
        onDelta('reasoning', rchunk);
      }
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        onDelta('content', delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (var i = 0; i < delta.tool_calls.length; i++) {
          var tc = delta.tool_calls[i];
          var idx = (tc.index != null) ? tc.index : 0;
          var acc = toolAcc[idx] || (toolAcc[idx] = { id: '', name: '', arguments: '' });
          if (tc.id) acc.id = tc.id;
          if (tc.function) {
            if (tc.function.name) acc.name += tc.function.name;
            if (typeof tc.function.arguments === 'string') acc.arguments += tc.function.arguments;
          }
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }

    var res;
    try {
      res = await http({
        url: url,
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + options.apiKey,
          'Content-Type': 'application/json',
          'Accept': 'text/event-stream, application/json'
        },
        body: JSON.stringify(payload),
        onLine: handleLine
      });
    } catch (netErr) {
      throw new Error('Falha de rede ao chamar a NVIDIA: ' + apiErrorMessage(netErr));
    }

    var text = res && res.text ? res.text : '';
    var status = res && typeof res.status === 'number' ? res.status : 0;

    if (apiError || status < 200 || status >= 300) {
      var msg = apiError;
      if (!msg) {
        var parsed = safeJsonParse(text, null);
        if (parsed && parsed.error) msg = (typeof parsed.error === 'string') ? parsed.error : (parsed.error.message || JSON.stringify(parsed.error));
        if (!msg && parsed && parsed.detail) msg = (typeof parsed.detail === 'string') ? parsed.detail : JSON.stringify(parsed.detail);
        if (!msg) msg = 'HTTP ' + status + (text ? ': ' + truncate(text.trim(), 600) : '');
      }
      var err = new Error('NVIDIA API: ' + msg);
      err.status = status;
      throw err;
    }

    /* Fallback: some proxies/models answer with a plain JSON completion. */
    if (!sawData && !content && !reasoning && !Object.keys(toolAcc).length && text) {
      var j = safeJsonParse(text, null);
      if (j && j.choices && j.choices[0]) {
        var m = j.choices[0].message || {};
        content = m.content || '';
        reasoning = m.reasoning_content || m.reasoning || '';
        finishReason = j.choices[0].finish_reason || finishReason;
        usage = j.usage || usage;
        if (Array.isArray(m.tool_calls)) {
          m.tool_calls.forEach(function (t, i) {
            toolAcc[i] = {
              id: t.id || '',
              name: (t.function && t.function.name) || '',
              arguments: (t.function && t.function.arguments) || '{}'
            };
          });
        }
        if (content && onDelta) onDelta('content', content);
      }
    }

    var toolCalls = Object.keys(toolAcc)
      .map(function (k) { return parseInt(k, 10); })
      .sort(function (a, b) { return a - b; })
      .map(function (i) {
        var t = toolAcc[i];
        return {
          id: t.id || ('call_' + i + '_' + Date.now().toString(36)),
          type: 'function',
          function: { name: t.name, arguments: t.arguments || '{}' }
        };
      })
      .filter(function (t) { return !!t.function.name; });

    return {
      content: content,
      reasoning: reasoning,
      toolCalls: toolCalls,
      finishReason: finishReason,
      usage: usage
    };
  }

  /* ---------- Agent loop ---------- */

  async function runAgent(opts) {
    var settings = opts.settings || {};
    var messages = opts.messages;
    var tools = opts.tools || [];
    var executeTool = opts.executeTool;
    var http = opts.http;
    var onEvent = opts.onEvent || function () {};
    var maxSteps = opts.maxSteps || 8;

    for (var step = 0; step < maxSteps; step++) {
      onEvent({ type: 'step_start', step: step });
      var apiMessages = [{ role: 'system', content: opts.systemPrompt || '' }].concat(cleanMessages(messages));
      var result;
      try {
        result = await streamChatCompletion({
          http: http,
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.model,
          messages: apiMessages,
          tools: tools,
          maxTokens: settings.maxTokens,
          temperature: settings.temperature,
          onDelta: function (kind, text) { onEvent({ type: 'delta', kind: kind, text: text }); }
        });
      } catch (err) {
        onEvent({ type: 'error', error: err });
        return { ok: false, error: err };
      }

      var assistant = {
        role: 'assistant',
        content: result.content || (result.toolCalls.length ? null : '')
      };
      if (result.toolCalls.length) assistant.tool_calls = result.toolCalls;
      if (result.reasoning) assistant._reasoning = result.reasoning;
      if (result.finishReason) assistant._finish = result.finishReason;
      messages.push(assistant);
      onEvent({ type: 'assistant_message', message: assistant });

      if (!result.toolCalls.length) {
        return { ok: true, done: true, message: assistant };
      }

      for (var i = 0; i < result.toolCalls.length; i++) {
        var call = result.toolCalls[i];
        onEvent({ type: 'tool_start', call: call });
        var toolResult;
        try {
          toolResult = await executeTool(call);
        } catch (execErr) {
          toolResult = { ok: false, error: apiErrorMessage(execErr) };
        }
        var content;
        if (typeof toolResult === 'string') content = toolResult;
        else if (toolResult && toolResult.ok === false) content = 'ERRO: ' + (toolResult.error || JSON.stringify(toolResult));
        else content = JSON.stringify(toolResult);
        var toolMsg = {
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: truncate(content, 24000),
          _args: call.function.arguments
        };
        messages.push(toolMsg);
        onEvent({ type: 'tool_message', call: call, message: toolMsg });
      }
    }

    var limitErr = new Error('Limite de ' + maxSteps + ' passos atingido sem resposta final.');
    onEvent({ type: 'error', error: limitErr });
    return { ok: false, error: limitErr };
  }

  /* ---------- GitHub tools ---------- */

  function githubHeaders(token, extra) {
    var h = {
      'Accept': 'application/vnd.github+json',
      'Authorization': 'Bearer ' + token,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'OpenCode-Mobile'
    };
    if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
    return h;
  }

  async function ghFetch(http, token, method, path, body, extraHeaders) {
    var headers = githubHeaders(token, extraHeaders);
    var payload = null;
    if (body !== undefined && body !== null) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    var res = await http({ url: GITHUB_API + path, method: method || 'GET', headers: headers, body: payload });
    var data = safeJsonParse(res.text, null);
    if (res.status < 200 || res.status >= 300) {
      var msg = data && data.message ? data.message : ('HTTP ' + res.status);
      var e = new Error('GitHub: ' + msg);
      e.status = res.status;
      e.data = data;
      throw e;
    }
    return data;
  }

  function encodePath(path) {
    return String(path).replace(/^\/+/, '').split('/').map(function (p) { return encodeURIComponent(p); }).join('/');
  }

  var SHELL_WORKFLOW_PATH = '.github/workflows/mobile-agent-shell.yml';
  var SHELL_RESULT_BRANCH = 'opencode-terminal';
  var SHELL_RESULT_FILE = '.ocm/result.txt';

  var SHELL_WORKFLOW_YAML = [
    'name: mobile-agent-shell',
    '',
    'on:',
    '  workflow_dispatch:',
    '    inputs:',
    '      token:',
    '        description: "ID da execucao gerado pelo OpenCode Mobile"',
    '        required: true',
    '      command:',
    '        description: "Comando bash para executar no repositorio"',
    '        required: true',
    '',
    'permissions:',
    '  contents: write',
    '',
    'jobs:',
    '  shell:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    steps:',
    '      - name: Checkout',
    '        uses: actions/checkout@v6',
    '        with:',
    '          persist-credentials: true',
    '',
    '      - name: Run command',
    '        shell: bash',
    '        env:',
    '          CMD: ${{ inputs.command }}',
    '          RUN_TOKEN: ${{ inputs.token }}',
    '        run: |',
    '          set +e',
    '          out_cmd="$(mktemp)"',
    '          bash -c "$CMD" > "$out_cmd" 2>&1',
    '          status=$?',
    '          {',
    '            echo "== OCM-RESULT $RUN_TOKEN =="',
    '            tail -c 58000 "$out_cmd"',
    '            echo',
    '            echo "== OCM-EXIT $RUN_TOKEN:$status =="',
    '          } > "$RUNNER_TEMP/ocm-out.txt"',
    '          tail -c 60000 "$RUNNER_TEMP/ocm-out.txt"',
    '          exit 0',
    '',
    '      - name: Publish result',
    '        if: always()',
    '        shell: bash',
    '        env:',
    '          RUN_TOKEN: ${{ inputs.token }}',
    '        run: |',
    '          set -e',
    '          out="$RUNNER_TEMP/ocm-out.txt"',
    '          if [ ! -f "$out" ]; then',
    "            printf '== OCM-RESULT %s ==\\n(sem saida registrada)\\n== OCM-EXIT %s:1 ==\\n' \"$RUN_TOKEN\" \"$RUN_TOKEN\" > \"$out\"",
    '          fi',
    '          git config user.name "opencode-mobile[bot]"',
    '          git config user.email "opencode-mobile@users.noreply.github.com"',
    '          git checkout --orphan "ocm-result-${RUN_TOKEN}"',
    '          git rm -rf --cached . >/dev/null 2>&1 || true',
    '          mkdir -p .ocm',
    '          cp "$out" .ocm/result.txt',
    '          git add -f .ocm/result.txt',
    '          git commit -m "ocm result ${RUN_TOKEN}"',
    '          git push -f origin "HEAD:refs/heads/opencode-terminal"',
    ''
  ].join('\n');

  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function installShellWorkflow(input, http) {
    var settings = {
      githubToken: input.githubToken,
      repo: input.repo,
      branch: String(input.branch || 'main').trim() || 'main'
    };
    return await executeGithubTool('github_write_file', {
      path: SHELL_WORKFLOW_PATH,
      content: SHELL_WORKFLOW_YAML,
      message: 'Add OpenCode Mobile agent shell workflow'
    }, settings, http);
  }

  async function runGithubShell(args, settings, http, onProgress) {
    var repoInfo = parseRepo(settings.repo);
    if (!repoInfo) throw new Error('Repositório GitHub não configurado.');
    var token = settings.githubToken;
    if (!token) throw new Error('Token do GitHub não configurado.');
    var owner = repoInfo.owner;
    var repo = repoInfo.repo;
    var branch = String(settings.branch || 'main').trim() || 'main';
    var command = String(args && args.command != null ? args.command : '').trim();
    if (!command) throw new Error('command é obrigatório.');
    if (command.length > 7000) command = command.slice(0, 7000);

    var run_token = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    if (onProgress) onProgress('disparando workflow…');
    try {
      await ghFetch(http, token, 'POST', '/repos/' + owner + '/' + repo + '/actions/workflows/mobile-agent-shell.yml/dispatches', {
        ref: branch,
        inputs: { token: run_token, command: command }
      });
    } catch (e) {
      if (e.status === 404) {
        throw new Error('Workflow não encontrado em ' + owner + '/' + repo + '@' + branch + '. Use Configurações → "Instalar terminal no repo" e confira se o token tem permissão de Actions/Workflow.');
      }
      if (e.status === 403 || e.status === 422) {
        throw new Error('O GitHub recusou o disparo (' + e.message + '). Verifique se o token tem permissão de Actions/Workflow e se o workflow está no branch ' + branch + '.');
      }
      throw e;
    }

    var timeout_ms = 180000;
    var deadline = Date.now() + timeout_ms;
    var last_error = null;
    while (Date.now() < deadline) {
      await delay(2500);
      if (onProgress) onProgress('runner aguardando…');
      var data;
      try {
        data = await ghFetch(http, token, 'GET', '/repos/' + owner + '/' + repo + '/contents/' + SHELL_RESULT_FILE + '?ref=' + SHELL_RESULT_BRANCH + '&t=' + Date.now());
      } catch (e) {
        if (e.status === 404) continue;
        last_error = e;
        continue;
      }
      if (!data || typeof data.content !== 'string' || data.encoding !== 'base64') continue;
      var text = b64DecodeUtf8(data.content);
      var marker = '== OCM-RESULT ' + run_token + ' ==';
      var start = text.indexOf(marker);
      if (start < 0) continue;
      var exit_re = new RegExp('== OCM-EXIT ' + run_token + ':(\\d+) ==');
      var match = exit_re.exec(text);
      var exit_code = match ? parseInt(match[1], 10) : null;
      var body = text.slice(start + marker.length).replace(/^\r?\n/, '');
      if (match) {
        var cut = body.lastIndexOf('== OCM-EXIT ' + run_token);
        if (cut >= 0) body = body.slice(0, cut);
      }
      body = body.replace(/\s+$/, '');
      return {
        ok: exit_code === 0,
        exit_code: exit_code,
        runner: 'github-actions/ubuntu-latest',
        command: truncate(command, 400),
        output: truncate(body, 16000),
        truncated: body.length > 16000,
        note: 'Runner efêmero: alterações de arquivos feitas no comando não persistem no repositório.'
      };
    }
    throw new Error('Tempo esgotado (180s) aguardando o GitHub Actions.' + (last_error ? ' Último erro: ' + last_error.message : '') + ' O workflow pode estar desabilitado, sem permissão de escrita no branch ' + SHELL_RESULT_BRANCH + ' ou ainda na fila.');
  }

  function githubToolDefinitions() {
    return [
      {
        type: 'function',
        function: {
          name: 'github_list_tree',
          description: 'Lista os arquivos do repositório GitHub conectado (árvore recursiva do branch configurado). Use path para filtrar por diretório.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Prefixo de diretório opcional, ex: "src" ou "src/components". Vazio lista tudo.' }
            }
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'github_read_file',
          description: 'Lê o conteúdo completo de um arquivo de texto do repositório conectado, no branch configurado.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Caminho do arquivo no repositório, ex: "src/index.js".' }
            },
            required: ['path']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'github_search_code',
          description: 'Pesquisa trechos de código no repositório conectado (GitHub code search).',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Texto ou consulta de busca no código.' }
            },
            required: ['query']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'github_write_file',
          description: 'Cria ou substitui um arquivo no branch configurado com o conteúdo completo informado, criando um commit diretamente no branch. Pede aprovação do usuário antes de gravar.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Caminho do arquivo no repositório.' },
              content: { type: 'string', description: 'Conteúdo completo e final do arquivo (texto UTF-8).' },
              message: { type: 'string', description: 'Mensagem do commit (opcional).' }
            },
            required: ['path', 'content']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'github_run_command',
          description: 'Executa um comando bash no repositório conectado dentro de um runner Ubuntu efêmero do GitHub Actions e retorna a saída e o código de saída (exit code). Use para instalar dependências, rodar testes, builds, grep, git log e qualquer comando de terminal. O runner é limpo a cada chamada: alterações de arquivos feitas no comando não voltam para o repositório; para alterar arquivos do repo use github_write_file. Requer o workflow mobile-agent-shell.yml no branch conectado (Configurações → "Instalar terminal no repo") e token com permissão de Actions/Workflow. Limite de espera: 180 segundos por comando.',
          parameters: {
            type: 'object',
            properties: {
              command: { type: 'string', description: 'Comando bash a executar na raiz do repositório, ex: "npm test", "ls -la", "cat README.md | head -40".' }
            },
            required: ['command']
          }
        }
      }
    ];
  }

  async function executeGithubTool(name, args, settings, http, onProgress) {
    var repoInfo = parseRepo(settings.repo);
    if (!repoInfo) throw new Error('Repositório GitHub não configurado (use owner/repo nas configurações).');
    var token = settings.githubToken;
    if (!token) throw new Error('Token do GitHub não configurado nas configurações.');
    var branch = String(settings.branch || 'main').trim() || 'main';
    var owner = repoInfo.owner;
    var repo = repoInfo.repo;
    args = args || {};

    if (name === 'github_list_tree') {
      var tree = await ghFetch(http, token, 'GET', '/repos/' + owner + '/' + repo + '/git/trees/' + encodeURIComponent(branch) + '?recursive=1');
      var prefix = String(args.path || '').replace(/^\/+|\/+$/g, '');
      var blobs = (tree.tree || []).filter(function (e) {
        if (e.type !== 'blob') return false;
        if (prefix && e.path.indexOf(prefix) !== 0) return false;
        return true;
      });
      var maxFiles = 400;
      var files = blobs.slice(0, maxFiles).map(function (e) { return e.path + (e.size != null ? ' (' + e.size + 'b)' : ''); });
      return {
        branch: branch,
        path: prefix || '/',
        truncated: !!tree.truncated || blobs.length > maxFiles,
        total_files: blobs.length,
        files: files
      };
    }

    if (name === 'github_read_file') {
      var path = String(args.path || '').replace(/^\/+/, '');
      if (!path) throw new Error('path é obrigatório.');
      var data = await ghFetch(http, token, 'GET', '/repos/' + owner + '/' + repo + '/contents/' + encodePath(path) + '?ref=' + encodeURIComponent(branch));
      if (Array.isArray(data)) {
        return { type: 'directory', path: path, entries: data.map(function (e) { return e.type + ': ' + e.path; }) };
      }
      if (!data || data.type !== 'file') {
        return { type: data && data.type || 'unknown', path: path, note: 'Não é um arquivo regular.' };
      }
      if (typeof data.content !== 'string' || data.encoding !== 'base64') {
        return { path: path, sha: data.sha, size: data.size, error: 'Arquivo sem conteúdo retornável pela API (muito grande ou binário?).' };
      }
      var text = b64DecodeUtf8(data.content);
      return {
        path: data.path || path,
        sha: data.sha,
        size: data.size,
        truncated: text.length > 40000,
        content: truncate(text, 40000)
      };
    }

    if (name === 'github_search_code') {
      var q = String(args.query || '').trim();
      if (!q) throw new Error('query é obrigatória.');
      var search = await ghFetch(http, token, 'GET', '/search/code?q=' + encodeURIComponent(q + ' repo:' + owner + '/' + repo) + '&per_page=10', null, { 'Accept': 'application/vnd.github.text-match+json' });
      var items = (search.items || []).slice(0, 10).map(function (it) {
        return {
          path: it.path,
          fragments: (it.text_matches || []).slice(0, 3).map(function (tm) { return tm.fragment; })
        };
      });
      return { total_count: search.total_count || 0, returned: items.length, items: items };
    }

    if (name === 'github_write_file') {
      var wpath = String(args.path || '').replace(/^\/+/, '');
      if (!wpath) throw new Error('path é obrigatório.');
      if (wpath.split('/').indexOf('..') !== -1) throw new Error('path inválido.');
      var wcontent = String(args.content == null ? '' : args.content);
      var sha = null;
      try {
        var existing = await ghFetch(http, token, 'GET', '/repos/' + owner + '/' + repo + '/contents/' + encodePath(wpath) + '?ref=' + encodeURIComponent(branch));
        if (existing && existing.sha) sha = existing.sha;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      var commitBody = {
        message: String(args.message || (sha ? 'Update ' : 'Create ') + wpath),
        content: b64EncodeUtf8(wcontent),
        branch: branch
      };
      if (sha) commitBody.sha = sha;
      var put = await ghFetch(http, token, 'PUT', '/repos/' + owner + '/' + repo + '/contents/' + encodePath(wpath), commitBody);
      return {
        ok: true,
        path: wpath,
        branch: branch,
        commit: put && put.commit ? put.commit.sha : null,
        url: put && put.commit ? put.commit.html_url : null,
        message: commitBody.message,
        bytes: wcontent.length
      };
    }

    if (name === 'github_run_command') {
      return await runGithubShell(args, settings, http, onProgress);
    }

    throw new Error('Ferramenta desconhecida: ' + name);
  }

  async function testGithubConnection(input, http) {
    var repoInfo = parseRepo(input.repo);
    if (!input.githubToken) throw new Error('Informe o token do GitHub.');
    var user = await ghFetch(http, input.githubToken, 'GET', '/user');
    var out = { login: user.login, name: user.name || null, repo: null };
    if (repoInfo) {
      var r = await ghFetch(http, input.githubToken, 'GET', '/repos/' + repoInfo.owner + '/' + repoInfo.repo);
      out.repo = {
        full_name: r.full_name,
        private: !!r.private,
        default_branch: r.default_branch,
        permissions: r.permissions || null
      };
      var branch = String(input.branch || 'main').trim() || 'main';
      try {
        await ghFetch(http, input.githubToken, 'GET', '/repos/' + repoInfo.owner + '/' + repoInfo.repo + '/branches/' + encodeURIComponent(branch));
        out.branch_ok = true;
      } catch (e) {
        out.branch_ok = false;
        out.branch_error = e.message;
      }
      try {
        var workflow = await ghFetch(http, input.githubToken, 'GET', '/repos/' + repoInfo.owner + '/' + repoInfo.repo + '/contents/' + encodePath(SHELL_WORKFLOW_PATH) + '?ref=' + encodeURIComponent(branch));
        out.shell_workflow_ok = !!(workflow && workflow.type === 'file');
      } catch (e) {
        out.shell_workflow_ok = false;
      }
    }
    return out;
  }

  async function testNvidia(input, http) {
    var baseUrl = String(input.baseUrl || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, '');
    var res = await http({
      url: baseUrl + '/models',
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + input.apiKey, 'Accept': 'application/json' }
    });
    if (res.status < 200 || res.status >= 300) {
      var parsed = safeJsonParse(res.text, null);
      var msg = parsed && parsed.error ? (parsed.error.message || JSON.stringify(parsed.error)) : truncate(res.text, 300);
      throw new Error('NVIDIA HTTP ' + res.status + ': ' + msg);
    }
    var data = safeJsonParse(res.text, { data: [] });
    return { count: (data.data || []).length, models: (data.data || []).map(function (m) { return m.id; }) };
  }

  return {
    GITHUB_API: GITHUB_API,
    safeJsonParse: safeJsonParse,
    truncate: truncate,
    cleanMessages: cleanMessages,
    b64EncodeUtf8: b64EncodeUtf8,
    b64DecodeUtf8: b64DecodeUtf8,
    parseRepo: parseRepo,
    streamChatCompletion: streamChatCompletion,
    runAgent: runAgent,
    githubToolDefinitions: githubToolDefinitions,
    executeGithubTool: executeGithubTool,
    ghFetch: ghFetch,
    testGithubConnection: testGithubConnection,
    testNvidia: testNvidia,
    SHELL_WORKFLOW_PATH: SHELL_WORKFLOW_PATH,
    SHELL_WORKFLOW_YAML: SHELL_WORKFLOW_YAML,
    SHELL_RESULT_BRANCH: SHELL_RESULT_BRANCH,
    installShellWorkflow: installShellWorkflow,
    runGithubShell: runGithubShell
  };
});
