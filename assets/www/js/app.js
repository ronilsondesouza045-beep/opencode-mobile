/* OpenCode Mobile — UI, bridge, settings, approvals and self-update. */
(function () {
  'use strict';

  var E = window.OpenCodeEngine;
  var CFG = window.OPENCODE_MOBILE_CONFIG || {};
  var STORE_SETTINGS = 'ocm.settings.v1';
  var STORE_MESSAGES = 'ocm.messages.v1';

  var DEFAULT_SETTINGS = {
    apiKey: CFG.defaultApiKey || '',
    baseUrl: CFG.defaultBaseUrl || 'https://integrate.api.nvidia.com/v1',
    model: CFG.defaultModel || 'qwen/qwen4-35b-a3b',
    githubToken: CFG.defaultGithubToken || '',
    repo: CFG.defaultRepo || '',
    branch: CFG.defaultBranch || 'main',
    updateRepo: CFG.defaultUpdateRepo || '',
    autoApproveWrites: false,
    checkUpdates: true,
    maxTokens: 4096
  };

  function $(id) { return document.getElementById(id); }
  var messagesEl, chatEl, welcomeEl, promptEl, sendBtn, composerStatus;
  var repoBadge, modelBadge, toastEl, settingsModal, testStatusEl, appVersionLabel;
  var updateBtn, btnCheckUpdate;

  var settings = loadSettings();
  var messages = loadMessages();
  var appVersion = getAppVersion();
  var busy = false;
  var pendingReq = 0;
  var reqs = {};
  var draft = null;
  var toastTimer = null;
  var updateInfo = null;
  var lastScrollCheck = 0;

  /* ---------- settings / persistence ---------- */

  function loadSettings() {
    var loaded = {};
    try { loaded = JSON.parse(localStorage.getItem(STORE_SETTINGS) || '{}') || {}; } catch (e) { loaded = {}; }
    var merged = {};
    Object.keys(DEFAULT_SETTINGS).forEach(function (k) { merged[k] = DEFAULT_SETTINGS[k]; });
    Object.keys(loaded).forEach(function (k) { if (loaded[k] !== undefined && loaded[k] !== null) merged[k] = loaded[k]; });
    /* Empty saved credentials fall back to the values embedded in the APK. */
    ['githubToken', 'apiKey', 'repo', 'branch'].forEach(function (k) {
      if (!merged[k] && DEFAULT_SETTINGS[k]) merged[k] = DEFAULT_SETTINGS[k];
    });
    return merged;
  }

  function saveSettings() {
    try { localStorage.setItem(STORE_SETTINGS, JSON.stringify(settings)); } catch (e) {}
  }

  function loadMessages() {
    var raw = [];
    try { raw = JSON.parse(localStorage.getItem(STORE_MESSAGES) || '[]'); } catch (e) { raw = []; }
    if (!Array.isArray(raw)) return [];
    var clean = raw.filter(function (m) { return m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant' || m.role === 'tool'); });
    return sanitizeHistory(clean).slice(-80);
  }

  /* Keeps only complete assistant tool-call turns (all tool results present). */
  function sanitizeHistory(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
        var expected = {};
        m.tool_calls.forEach(function (c) { expected[c.id] = true; });
        var j = i + 1;
        var found = {};
        while (j < list.length && list[j].role === 'tool') {
          if (expected[list[j].tool_call_id]) found[list[j].tool_call_id] = true;
          j++;
        }
        var complete = Object.keys(expected).every(function (id) { return found[id]; });
        if (complete) {
          out.push(m);
          for (var k = i + 1; k < j; k++) out.push(list[k]);
        }
        i = j - 1;
      } else if (m.role === 'tool') {
        /* orphan tool result without its assistant turn: drop */
      } else {
        out.push(m);
      }
    }
    return out;
  }

  function persist() {
    try {
      localStorage.setItem(STORE_MESSAGES, JSON.stringify(messages.slice(-80)));
    } catch (e) {
      try {
        messages.splice(0, Math.max(0, messages.length - 30));
        localStorage.setItem(STORE_MESSAGES, JSON.stringify(messages));
      } catch (e2) {}
    }
  }

  function getAppVersion() {
    try {
      if (window.Native && typeof window.Native.getVersion === 'function') {
        var v = window.Native.getVersion();
        if (v) return String(v);
      }
    } catch (e) {}
    return CFG.appVersion || '1.0.0';
  }

  function normalizeRepoInput(value) {
    var s = String(value || '').trim();
    if (!s) return '';
    var parsed = E.parseRepo(s);
    return parsed ? (parsed.owner + '/' + parsed.repo) : s;
  }

  /* ---------- native HTTP bridge ---------- */

  function errorMessage(err) {
    if (!err) return 'Erro desconhecido';
    if (typeof err === 'string') return err;
    return err.message || String(err);
  }

  function nativeHttpAvailable() {
    return !!(window.Native && typeof window.Native.http === 'function');
  }

  window.__nativeHttpChunk = function (id, line) {
    var entry = reqs[id];
    if (!entry) return;
    entry.chunks.push(line);
    if (entry.onLine) {
      try { entry.onLine(line); } catch (e) { entry.lineError = e; }
    }
  };

  window.__nativeHttpDone = function (id, status, err) {
    var entry = reqs[id];
    if (!entry) return;
    delete reqs[id];
    if (err) { entry.reject(new Error(String(err))); return; }
    entry.resolve({ status: status, text: entry.chunks.join('\n') });
  };

  function bridgeHttp(opts) {
    var method = opts.method || 'GET';
    var headers = opts.headers || {};
    var body = (opts.body === undefined || opts.body === null) ? null : String(opts.body);
    var onLine = opts.onLine || null;

    if (nativeHttpAvailable()) {
      return new Promise(function (resolve, reject) {
        var id = ++pendingReq;
        var entry = { chunks: [], onLine: onLine, resolve: resolve, reject: reject };
        reqs[id] = entry;
        try {
          window.Native.http(id, method, opts.url, JSON.stringify(headers), body);
        } catch (e) {
          delete reqs[id];
          reject(e);
        }
      });
    }

    /* Browser fallback (dev/testing outside Android): buffered. */
    return fetch(opts.url, { method: method, headers: headers, body: body === null ? undefined : body })
      .then(function (res) {
        return res.text().then(function (text) {
          if (onLine) {
            text.split(/\r?\n/).forEach(function (line) { try { onLine(line); } catch (e) {} });
          }
          return { status: res.status, text: text };
        });
      });
  }

  /* ---------- markdown ---------- */

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function inlineMarkdown(escapedLine) {
    return escapedLine
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  }

  function splitTableRow(row) {
    var s = String(row).trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|') s = s.slice(0, -1);
    return s.split('|').map(function (c) { return c.trim(); });
  }

  function renderTable(rows) {
    var head = splitTableRow(rows[0]);
    var body = rows.slice(2).map(splitTableRow);
    var html = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
    head.forEach(function (c) { html += '<th>' + inlineMarkdown(c) + '</th>'; });
    html += '</tr></thead><tbody>';
    body.forEach(function (r) {
      html += '<tr>';
      for (var c = 0; c < head.length; c++) html += '<td>' + inlineMarkdown(r[c] || '') + '</td>';
      html += '</tr>';
    });
    html += '</tbody></table></div>';
    return html;
  }

  var TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
  var TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;

  function renderMarkdown(src) {
    var text = String(src == null ? '' : src).replace(/\r\n/g, '\n');
    var blocks = [];
    text = text.replace(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g, function (m, lang, code) {
      var idx = blocks.length;
      var label = (lang || '').trim();
      blocks.push('<pre class="code-block"><div class="code-lang">' + escapeHtml(label || 'code') + '</div><code>' + escapeHtml(code.replace(/\n$/, '')) + '</code></pre>');
      return '\n\u0000B' + idx + '\u0000\n';
    });
    var escaped = escapeHtml(text);
    var lines = escaped.split('\n');
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var blockMatch = /^\u0000B(\d+)\u0000$/.exec(line);
      if (blockMatch) {
        out.push(blocks[parseInt(blockMatch[1], 10)]);
        continue;
      }
      if (!line.trim()) { out.push(''); continue; }
      var h = /^(#{1,3})\s+(.*)$/.exec(line);
      if (h) {
        var level = Math.min(3, h[1].length) + 1;
        out.push('<div class="md-h md-h' + level + '">' + inlineMarkdown(h[2]) + '</div>');
        continue;
      }
      if (TABLE_ROW_RE.test(line)) {
        var row_end = i;
        while (row_end + 1 < lines.length && TABLE_ROW_RE.test(lines[row_end + 1])) row_end++;
        if (row_end > i && TABLE_SEP_RE.test(lines[i + 1])) {
          var trows = lines.slice(i, row_end + 1);
          out.push(renderTable(trows));
          i = row_end;
          continue;
        }
      }
      var bullet = /^\s*[-*]\s+(.*)$/.exec(line);
      if (bullet) {
        out.push('<div class="md-li">• ' + inlineMarkdown(bullet[1]) + '</div>');
        continue;
      }
      var numbered = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
      if (numbered) {
        out.push('<div class="md-li md-oli"><span class="md-num">' + numbered[1] + '.</span> ' + inlineMarkdown(numbered[2]) + '</div>');
        continue;
      }
      var quote = /^\s*&gt;\s?(.*)$/.exec(line);
      if (quote) {
        out.push('<div class="md-quote">' + inlineMarkdown(quote[1]) + '</div>');
        continue;
      }
      out.push('<div class="md-line">' + inlineMarkdown(line) + '</div>');
    }
    return out.join('');
  }

  /* ---------- rendering ---------- */

  function scrollNearBottom() {
    if (!chatEl) return true;
    return (chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight) < 140;
  }

  function scrollToBottom(force) {
    if (!chatEl) return;
    if (force || scrollNearBottom()) {
      chatEl.scrollTop = chatEl.scrollHeight;
    }
  }

  function showWelcome(show) {
    if (!welcomeEl || !messagesEl) return;
    if (show) { welcomeEl.classList.remove('hidden'); messagesEl.classList.add('hidden'); }
    else { welcomeEl.classList.add('hidden'); messagesEl.classList.remove('hidden'); }
  }

  function appendElement(node, forceScroll) {
    messagesEl.appendChild(node);
    scrollToBottom(forceScroll);
    return node;
  }

  function appendUserMessage(msg) {
    var wrap = document.createElement('div');
    wrap.className = 'msg msg-user';
    wrap.innerHTML = '<div class="msg-role">you</div><div class="msg-body"></div>';
    wrap.querySelector('.msg-body').innerHTML = escapeHtml(msg.content).replace(/\n/g, '<br>');
    return appendElement(wrap);
  }

  function appendAssistantMessage(msg) {
    var hasText = !!(msg.content && String(msg.content).trim());
    var hasReasoning = !!(msg._reasoning && String(msg._reasoning).trim());
    if (!hasText && !hasReasoning) return null;
    var wrap = document.createElement('div');
    wrap.className = 'msg msg-assistant';
    var html = '<div class="msg-role">opencode</div>';
    if (hasReasoning) {
      html += '<details class="reasoning"><summary>raciocínio</summary><pre class="reasoning-text"></pre></details>';
    }
    html += '<div class="msg-body md"></div>';
    wrap.innerHTML = html;
    if (hasReasoning) wrap.querySelector('.reasoning-text').textContent = msg._reasoning;
    if (hasText) wrap.querySelector('.msg-body').innerHTML = renderMarkdown(msg.content);
    return appendElement(wrap);
  }

  function toolShortName(name) {
    return String(name || 'tool').replace(/^github_/, '');
  }

  function summarizeToolArgs(args) {
    if (!args || typeof args !== 'object') return '';
    if (args.path) return String(args.path);
    if (args.query) return String(args.query);
    if (args.command) return E.truncate(String(args.command).replace(/\s+/g, ' '), 64);
    if (args._raw) return String(args._raw);
    return '';
  }

  function formatResult(result, max) {
    var text;
    if (typeof result === 'string') text = result;
    else {
      try { text = JSON.stringify(result, null, 2); } catch (e) { text = String(result); }
    }
    return E.truncate(text, max || 6000);
  }

  function formatShellResult(result) {
    if (!result || typeof result !== 'object' || typeof result.output !== 'string') return formatResult(result, 8000);
    var head = 'exit=' + result.exit_code + ' · ' + (result.runner || 'github-actions/ubuntu-latest');
    var text = head + '\n' + result.output;
    if (result.truncated) text += '\n…(saída truncada)';
    if (result.note) text += '\n\n' + result.note;
    return text;
  }

  var STATUS_ICON = { running: '◌', pending: '?', ok: '✓', error: '✕', denied: '⊘' };

  function setCardStatus(card, status, text) {
    card.className = 'tool-card status-' + status;
    var icon = card.querySelector('.tool-status');
    if (icon) icon.textContent = STATUS_ICON[status] || '•';
    var label = card.querySelector('.tool-state');
    if (label) label.textContent = text || '';
  }

  function createToolCard(name, args, status) {
    var card = document.createElement('div');
    card.className = 'tool-card status-' + (status || 'running');
    card.dataset.tool = name || '';
    card.innerHTML =
      '<div class="tool-head">' +
        '<span class="tool-status"></span>' +
        '<span class="tool-name"></span>' +
        '<span class="tool-target"></span>' +
        '<span class="tool-state"></span>' +
      '</div>' +
      '<div class="tool-approval hidden"></div>' +
      '<details class="tool-details"><summary>detalhes</summary>' +
        '<div class="tool-label">argumentos</div><pre class="tool-args"></pre>' +
        '<div class="tool-label">resultado</div><pre class="tool-result"></pre>' +
      '</details>';
    card.querySelector('.tool-name').textContent = toolShortName(name);
    card.querySelector('.tool-target').textContent = summarizeToolArgs(args);
    card.querySelector('.tool-args').textContent = formatResult(args || {}, 4000);
    setCardStatus(card, status || 'running', '');
    return card;
  }

  function setCardResult(card, status, result) {
    setCardStatus(card, status, '');
    var pre = card.querySelector('.tool-result');
    if (!pre) return;
    if (card.dataset.tool === 'github_run_command' && result && typeof result.output === 'string') {
      pre.textContent = E.truncate(formatShellResult(result), 8000);
    } else {
      pre.textContent = formatResult(result, 8000);
    }
  }

  function appendToolMessageCard(msg) {
    var args = null;
    try { args = JSON.parse(msg._args || '{}'); } catch (e) { args = { _raw: msg._args || '' }; }
    var content = String(msg.content || '');
    var failed = /^ERRO:/.test(content) || /^Operação negada/.test(content);
    var denied = /^Operação negada/.test(content);
    var card = createToolCard(msg.name, args, denied ? 'denied' : (failed ? 'error' : 'ok'));
    card.querySelector('.tool-result').textContent = E.truncate(content, 8000);
    return appendElement(card);
  }

  function appendErrorCard(err) {
    var wrap = document.createElement('div');
    wrap.className = 'msg msg-error';
    wrap.innerHTML = '<div class="msg-role">erro</div><div class="msg-body"></div>';
    wrap.querySelector('.msg-body').textContent = errorMessage(err);
    return appendElement(wrap, true);
  }

  function renderHistory() {
    messagesEl.innerHTML = '';
    if (!messages.length) { showWelcome(true); return; }
    showWelcome(false);
    messages.forEach(function (m) {
      if (m.role === 'user') appendUserMessage(m);
      else if (m.role === 'assistant') appendAssistantMessage(m);
      else if (m.role === 'tool') appendToolMessageCard(m);
    });
    scrollToBottom(true);
  }

  /* ---------- streaming draft ---------- */

  function ensureDraft() {
    if (draft) return draft;
    showWelcome(false);
    var node = document.createElement('div');
    node.className = 'msg msg-assistant msg-draft';
    node.innerHTML =
      '<div class="msg-role">opencode</div>' +
      '<details class="reasoning hidden" open><summary>raciocínio</summary><pre class="reasoning-text"></pre></details>' +
      '<div class="msg-body md"><span class="thinking-dots">pensando<span>.</span><span>.</span><span>.</span></span></div>';
    messagesEl.appendChild(node);
    draft = {
      el: node,
      reasoning: '',
      content: '',
      pending: false,
      reasoningBox: node.querySelector('.reasoning'),
      reasoningText: node.querySelector('.reasoning-text'),
      body: node.querySelector('.msg-body')
    };
    return draft;
  }

  function scheduleDraftRender() {
    if (!draft || draft.pending) return;
    draft.pending = true;
    var run = function () {
      if (!draft) return;
      draft.pending = false;
      if (draft.reasoning) {
        draft.reasoningBox.classList.remove('hidden');
        draft.reasoningText.textContent = draft.reasoning;
      }
      if (draft.content) {
        if (draft.reasoningBox.open) draft.reasoningBox.open = false;
        draft.body.innerHTML = renderMarkdown(draft.content);
      } else {
        draft.body.innerHTML = '<span class="thinking-dots">pensando<span>.</span><span>.</span><span>.</span></span>';
      }
      scrollToBottom(false);
    };
    if (window.requestAnimationFrame) window.requestAnimationFrame(run);
    else setTimeout(run, 30);
  }

  function discardDraft() {
    if (draft && draft.el && draft.el.parentNode) draft.el.parentNode.removeChild(draft.el);
    draft = null;
  }

  function finalizeDraft(msg) {
    discardDraft();
    var node = appendAssistantMessage(msg);
    if (node) scrollToBottom(false);
  }

  /* ---------- tool execution with write approval ---------- */

  function askActionApproval(card, name, args) {
    return new Promise(function (resolve) {
      var box = card.querySelector('.tool-approval');
      box.classList.remove('hidden');
      box.innerHTML = '';
      var isShell = name === 'github_run_command';
      var text = document.createElement('div');
      text.className = 'approval-text';
      var previewText;
      if (isShell) {
        previewText = args && typeof args.command === 'string' ? args.command : '';
        text.textContent = 'Executar comando no GitHub Actions (runner Ubuntu efêmero, até 180s) em ' + (settings.branch || 'main') + '?';
      } else {
        var path = args && args.path ? String(args.path) : '(sem caminho)';
        previewText = args && typeof args.content === 'string' ? args.content : '';
        text.textContent = 'Gravar "' + path + '" (' + previewText.length + ' caracteres) como commit em ' + (settings.branch || 'main') + '?';
      }
      box.appendChild(text);
      if (previewText) {
        var preview = document.createElement('pre');
        preview.className = 'approval-preview';
        preview.textContent = E.truncate(previewText, 1600);
        box.appendChild(preview);
      }
      var row = document.createElement('div');
      row.className = 'approval-actions';
      var btnOk = document.createElement('button');
      btnOk.type = 'button'; btnOk.className = 'btn primary small'; btnOk.textContent = isShell ? 'Aprovar execução' : 'Aprovar escrita';
      var btnNo = document.createElement('button');
      btnNo.type = 'button'; btnNo.className = 'btn ghost small'; btnNo.textContent = 'Negar';
      row.appendChild(btnOk); row.appendChild(btnNo);
      box.appendChild(row);
      btnOk.addEventListener('click', function () { box.classList.add('hidden'); box.innerHTML = ''; resolve(true); });
      btnNo.addEventListener('click', function () { box.classList.add('hidden'); box.innerHTML = ''; resolve(false); });
    });
  }

  async function executeToolWithUI(call) {
    var name = call.function.name;
    var args = null;
    try { args = JSON.parse(call.function.arguments || '{}'); } catch (e) { args = null; }
    var card = createToolCard(name, args || { _raw: call.function.arguments || '' }, 'running');
    appendElement(card, false);
    scrollToBottom(false);

    if (!args || typeof args !== 'object') {
      var bad = 'Argumentos inválidos (JSON): ' + (call.function.arguments || '');
      setCardResult(card, 'error', bad);
      return { ok: false, error: bad };
    }

    if ((name === 'github_write_file' || name === 'github_run_command') && !settings.autoApproveWrites) {
      setCardStatus(card, 'pending', name === 'github_run_command' ? 'Aguardando aprovação do comando' : 'Aguardando aprovação');
      var allowed = await askActionApproval(card, name, args);
      if (!allowed) {
        setCardResult(card, 'denied', 'Operação negada pelo usuário.');
        return { ok: false, error: 'Operação negada pelo usuário.' };
      }
      setCardStatus(card, 'running', name === 'github_run_command' ? 'Disparando workflow…' : 'Gravando…');
    }

    try {
      var result = await E.executeGithubTool(name, args, settings, bridgeHttp, function (text) {
        setCardStatus(card, 'running', text || 'executando…');
      });
      setCardResult(card, (result && result.ok === false) ? 'error' : 'ok', result);
      return result;
    } catch (err) {
      var msg = errorMessage(err);
      setCardResult(card, 'error', msg);
      return { ok: false, error: msg };
    }
  }

  /* ---------- agent loop handling ---------- */

  function buildSystemPrompt(hasGithub) {
    var lines = [];
    lines.push('Você é o OpenCode Mobile, um agente de código autônomo rodando no celular do usuário.');
    lines.push('Responda sempre em português do Brasil, de forma direta, técnica e concisa.');
    lines.push('Data atual: ' + new Date().toISOString().slice(0, 10) + '.');
    if (hasGithub) {
      lines.push('Repositório GitHub conectado: ' + settings.repo + ' (branch: ' + (settings.branch || 'main') + ').');
      lines.push('Ferramentas disponíveis: github_list_tree, github_read_file, github_search_code, github_write_file e github_run_command.');
      lines.push('Regras:');
      lines.push('- Leia os arquivos relevantes antes de propor ou fazer alterações; nunca invente conteúdo de arquivo.');
      lines.push('- github_write_file grava o conteúdo COMPLETO do arquivo e cria um commit direto no branch conectado. Cada escrita pede aprovação do usuário.');
      lines.push('- github_run_command executa um comando bash na raiz do repositório em um runner Ubuntu efêmero do GitHub Actions (até 180s) e retorna saída e exit code. Use para rodar testes, builds, instalar dependências, grep, git log e qualquer comando de terminal. Alterações de arquivos feitas pelo comando não persistem no repositório: depois de rodar, se precisar mudar o repo, use github_write_file.');
      lines.push('- Se github_run_command falhar dizendo que o workflow não foi encontrado, oriente o usuário a tocar em ⚙ → "Instalar terminal no repo".');
      lines.push('- Preserve o estilo do projeto. Ao alterar, explique o que mudou e liste os caminhos.');
      lines.push('- Não invente saídas de comandos: só diga que algo rodou ou passou se a ferramenta retornou isso.');
      lines.push('- Se faltar contexto, use as ferramentas antes de responder.');
    } else {
      lines.push('Nenhum repositório GitHub está conectado agora.');
      lines.push('Você pode conversar, explicar e ajudar com código, mas não consegue ler nem editar repositórios.');
      lines.push('Se o usuário pedir para mexer em um repositório, oriente a abrir as configurações (⚙) e conectar o token e o repositório do GitHub.');
    }
    return lines.join('\n');
  }

  function handleAgentEvent(ev) {
    if (ev.type === 'delta') {
      var d = ensureDraft();
      if (ev.kind === 'reasoning') d.reasoning += ev.text || '';
      else if (ev.kind === 'content') d.content += ev.text || '';
      scheduleDraftRender();
    } else if (ev.type === 'assistant_message') {
      finalizeDraft(ev.message);
      if (busy) setComposerStatus('executando…');
      persist();
    } else if (ev.type === 'tool_message') {
      persist();
    } else if (ev.type === 'error') {
      discardDraft();
      appendErrorCard(ev.error);
    }
  }

  function setComposerStatus(text) {
    if (!composerStatus) return;
    composerStatus.textContent = text || '';
    composerStatus.classList.toggle('hidden', !text);
  }

  function setBusy(value) {
    busy = value;
    if (sendBtn) sendBtn.disabled = value;
    if (promptEl) promptEl.classList.toggle('disabled', value);
    document.body.classList.toggle('busy', value);
    if (value) setComposerStatus('executando…');
    else setComposerStatus('');
  }

  async function sendMessage(rawText) {
    if (busy) return;
    var text = (rawText == null ? (promptEl ? promptEl.value : '') : rawText);
    text = String(text || '').trim();
    if (!text) return;
    if (text === '/new') { if (promptEl) promptEl.value = ''; newSession(); return; }
    if (text === '/settings') { if (promptEl) promptEl.value = ''; openSettings(); return; }
    if (!settings.apiKey) {
      showToast('Configure a API key da NVIDIA nas configurações.');
      openSettings();
      return;
    }
    if (promptEl) { promptEl.value = ''; autoGrow(); }
    showWelcome(false);
    hideUpdateToastMaybe();
    var userMsg = { role: 'user', content: text };
    messages.push(userMsg);
    appendUserMessage(userMsg);
    persist();
    setBusy(true);
    scrollToBottom(true);

    var hasGithub = !!(settings.githubToken && E.parseRepo(settings.repo));
    var tools = hasGithub ? E.githubToolDefinitions() : [];
    var result;
    try {
      result = await E.runAgent({
        settings: settings,
        systemPrompt: buildSystemPrompt(hasGithub),
        messages: messages,
        tools: tools,
        executeTool: executeToolWithUI,
        http: bridgeHttp,
        onEvent: handleAgentEvent,
        maxSteps: 10
      });
    } catch (err) {
      result = { ok: false, error: err };
      discardDraft();
      appendErrorCard(err);
    }
    if (draft) discardDraft();
    if (result && result.ok === false && result.error) {
      /* error event already rendered an error card when emitted by runAgent */
      if (!messagesEl.querySelector('.msg-error:last-of-type')) appendErrorCard(result.error);
    }
    setBusy(false);
    persist();
  }

  function newSession() {
    if (busy) { showToast('Aguarde a execução atual terminar.'); return; }
    if (!messages.length || window.confirm('Iniciar uma nova sessão? O histórico desta conversa será apagado.')) {
      messages.length = 0;
      try { localStorage.removeItem(STORE_MESSAGES); } catch (e) {}
      renderHistory();
      showToast('Nova sessão iniciada.');
    }
  }

  /* ---------- settings modal ---------- */

  function val(id) { var el = $(id); return el ? el.value : ''; }
  function checked(id) { var el = $(id); return !!(el && el.checked); }

  function populateSettingsForm() {
    if ($('s-api-key')) $('s-api-key').value = settings.apiKey || '';
    if ($('s-model')) $('s-model').value = settings.model || '';
    if ($('s-github-token')) $('s-github-token').value = settings.githubToken || '';
    if ($('s-repo')) $('s-repo').value = settings.repo || '';
    if ($('s-branch')) $('s-branch').value = settings.branch || 'main';
    if ($('s-update-repo')) $('s-update-repo').value = settings.updateRepo || '';
    if ($('s-check-updates')) $('s-check-updates').checked = !!settings.checkUpdates;
    if ($('s-auto-approve')) $('s-auto-approve').checked = !!settings.autoApproveWrites;
    if (appVersionLabel) appVersionLabel.textContent = 'v' + appVersion;
    setTestStatus('');
  }

  function setTestStatus(text) {
    if (!testStatusEl) return;
    testStatusEl.textContent = text || '';
    testStatusEl.classList.toggle('hidden', !text);
    if (text) showToast(E.truncate(text, 170));
  }

  function openSettings() {
    populateSettingsForm();
    if (settingsModal) settingsModal.classList.remove('hidden');
  }

  function closeSettings() {
    if (settingsModal) settingsModal.classList.add('hidden');
  }

  function saveSettingsFromForm() {
    settings.apiKey = val('s-api-key').trim();
    settings.model = val('s-model').trim() || DEFAULT_SETTINGS.model;
    settings.githubToken = val('s-github-token').trim();
    settings.repo = normalizeRepoInput(val('s-repo'));
    settings.branch = val('s-branch').trim() || 'main';
    settings.updateRepo = normalizeRepoInput(val('s-update-repo'));
    settings.checkUpdates = checked('s-check-updates');
    settings.autoApproveWrites = checked('s-auto-approve');
    saveSettings();
    updateBadges();
    closeSettings();
    showToast('Configurações salvas.');
    if (settings.checkUpdates) checkForUpdates(false);
  }

  async function testNvidiaFromForm() {
    setTestStatus('Testando NVIDIA…');
    try {
      var res = await E.testNvidia({ apiKey: val('s-api-key').trim(), baseUrl: settings.baseUrl }, bridgeHttp);
      setTestStatus('NVIDIA OK — ' + res.count + ' modelos disponíveis.');
    } catch (err) {
      setTestStatus('NVIDIA falhou: ' + errorMessage(err));
    }
  }

  async function testGithubFromForm() {
    setTestStatus('Testando GitHub…');
    try {
      var res = await E.testGithubConnection({
        githubToken: val('s-github-token').trim(),
        repo: val('s-repo').trim(),
        branch: val('s-branch').trim()
      }, bridgeHttp);
      var extra = '';
      if (res.repo) {
        extra = ' · repo ' + res.repo.full_name + (res.repo.private ? ' (privado)' : '') +
          ' · branch ' + (res.branch_ok ? 'OK' : 'ERRO: ' + (res.branch_error || 'não encontrado')) +
          ' · terminal ' + (res.shell_workflow_ok ? 'instalado' : 'NÃO instalado (use "Instalar terminal no repo")');
      } else {
        extra = ' · repositório não informado (só usuário validado)';
      }
      setTestStatus('GitHub OK — @' + res.login + extra);
    } catch (err) {
      setTestStatus('GitHub falhou: ' + errorMessage(err));
    }
  }

  async function installShellFromForm() {
    var token = val('s-github-token').trim();
    var repoRaw = val('s-repo').trim();
    var branch = val('s-branch').trim() || 'main';
    var parsed = E.parseRepo(repoRaw);
    if (!token) { setTestStatus('Informe o token do GitHub antes de instalar o terminal.'); return; }
    if (!parsed) { setTestStatus('Informe o repositório (owner/repo) antes de instalar o terminal.'); return; }
    var btn = $('btn-install-shell');
    if (btn) btn.disabled = true;
    setTestStatus('Instalando terminal em ' + parsed.owner + '/' + parsed.repo + '@' + branch + '…');
    try {
      var res = await E.installShellWorkflow({ githubToken: token, repo: repoRaw, branch: branch }, bridgeHttp);
      setTestStatus('Terminal instalado: ' + E.SHELL_WORKFLOW_PATH + ' em ' + branch + (res && res.commit ? ' · commit ' + String(res.commit).slice(0, 7) : '') + '.');
    } catch (err) {
      setTestStatus('Falha ao instalar terminal: ' + errorMessage(err));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function updateBadges() {
    var repo = E.parseRepo(settings.repo);
    var connected = !!(repo && settings.githubToken);
    if (repoBadge) {
      repoBadge.textContent = connected ? ('github: ' + repo.owner + '/' + repo.repo + ' @ ' + (settings.branch || 'main')) : 'github: não conectado';
      repoBadge.classList.toggle('ok', connected);
    }
    if (modelBadge) modelBadge.textContent = settings.model || '';
  }

  /* ---------- auto-update ---------- */

  function parseVersion(v) {
    return String(v || '').replace(/^v/i, '').split(/[^0-9]+/).filter(function (p) { return p !== ''; }).map(function (p) { return parseInt(p, 10) || 0; });
  }

  function compareVersions(a, b) {
    var pa = parseVersion(a), pb = parseVersion(b);
    var n = Math.max(pa.length, pb.length);
    for (var i = 0; i < n; i++) {
      var x = pa[i] || 0, y = pb[i] || 0;
      if (x > y) return 1;
      if (x < y) return -1;
    }
    return 0;
  }

  async function checkForUpdates(manual) {
    var repoStr = normalizeRepoInput(settings.updateRepo);
    var parsed = E.parseRepo(repoStr);
    if (!parsed) {
      if (manual) showToast('Configure o repositório de atualizações nas configurações.');
      return;
    }
    if (manual) setTestStatus('Verificando atualizações…');
    try {
      var res = await bridgeHttp({
        url: 'https://api.github.com/repos/' + parsed.owner + '/' + parsed.repo + '/releases/latest',
        method: 'GET',
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'OpenCode-Mobile', 'X-GitHub-Api-Version': '2022-11-28' }
      });
      if (res.status === 404) {
        if (manual) setTestStatus('Nenhum release encontrado em ' + repoStr + '.');
        return;
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error('GitHub HTTP ' + res.status);
      }
      var rel = JSON.parse(res.text);
      var tag = String(rel.tag_name || '').replace(/^v/i, '');
      if (!tag) throw new Error('release sem tag');
      if (compareVersions(tag, appVersion) > 0) {
        var assets = Array.isArray(rel.assets) ? rel.assets : [];
        var apk = null;
        for (var i = 0; i < assets.length; i++) {
          if (/\.apk$/i.test(assets[i].name)) { apk = assets[i]; break; }
        }
        if (!apk) {
          if (manual) setTestStatus('Release v' + tag + ' não tem APK anexado.');
          return;
        }
        updateInfo = { version: tag, url: apk.browser_download_url, name: apk.name, size: apk.size || 0 };
        showUpdatePill('Atualizar v' + tag);
        if (manual) setTestStatus('Atualização disponível: v' + tag + ' (' + apk.name + ').');
        return;
      }
      if (manual) setTestStatus('Você já está na versão mais recente (v' + appVersion + ').');
    } catch (err) {
      if (manual) setTestStatus('Falha ao verificar: ' + errorMessage(err));
    }
  }

  function showUpdatePill(label) {
    if (!updateBtn) return;
    updateBtn.textContent = label;
    updateBtn.classList.remove('hidden');
  }

  function startInstallUpdate() {
    if (!updateInfo) return;
    if (!(window.Native && typeof window.Native.installUpdate === 'function')) {
      showToast('A atualização automática só funciona no app Android.');
      return;
    }
    updateBtn.disabled = true;
    updateBtn.textContent = 'Baixando…';
    setTestStatus('Baixando atualização v' + updateInfo.version + '…');
    try {
      window.Native.installUpdate(updateInfo.url);
    } catch (err) {
      updateBtn.disabled = false;
      updateBtn.textContent = 'Atualizar v' + updateInfo.version;
      showToast('Falha ao iniciar download: ' + errorMessage(err));
    }
  }

  window.__updateProgress = function (phase, info) {
    if (phase === 'downloading') {
      var text = 'Baixando ' + (info || '');
      if (updateBtn) updateBtn.textContent = text;
      setTestStatus('Baixando atualização… ' + (info || ''));
    } else if (phase === 'installing') {
      if (updateBtn) updateBtn.textContent = 'Instalando…';
      setTestStatus('Abrindo instalador…');
    } else if (phase === 'confirm') {
      if (updateBtn) updateBtn.textContent = 'Confirme…';
      setTestStatus('Confirme a instalação na tela do Android.');
    }
  };

  window.__updateDone = function (ok, message) {
    var success = (ok === 'true' || ok === true);
    if (updateBtn) {
      updateBtn.disabled = false;
      if (success) updateBtn.textContent = 'Instalado';
      else if (updateInfo) updateBtn.textContent = 'Atualizar v' + updateInfo.version;
    }
    setTestStatus(message || '');
    showToast(message || (success ? 'Atualização instalada.' : 'Falha na atualização.'));
  };

  /* ---------- toast / composer ---------- */

  function showToast(text) {
    if (!toastEl) return;
    toastEl.textContent = text;
    toastEl.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.add('hidden'); }, 3200);
  }

  function hideUpdateToastMaybe() {}

  function autoGrow() {
    if (!promptEl) return;
    promptEl.style.height = 'auto';
    var max = 132;
    var h = Math.min(promptEl.scrollHeight, max);
    promptEl.style.height = Math.max(22, h) + 'px';
  }

  /* ---------- init ---------- */

  function init() {
    messagesEl = $('messages');
    chatEl = $('chat');
    welcomeEl = $('welcome');
    promptEl = $('prompt');
    sendBtn = $('btn-send');
    composerStatus = $('composer-status');
    repoBadge = $('repo-badge');
    modelBadge = $('model-badge');
    toastEl = $('toast');
    settingsModal = $('settings-modal');
    testStatusEl = $('test-status');
    appVersionLabel = $('app-version-label');
    updateBtn = $('btn-update');
    btnCheckUpdate = $('btn-check-update');

    saveSettings();
    renderHistory();
    updateBadges();
    if (appVersionLabel) appVersionLabel.textContent = 'v' + appVersion;

    if (sendBtn) sendBtn.addEventListener('click', function () { sendMessage(); });
    if (promptEl) {
      promptEl.addEventListener('input', autoGrow);
      promptEl.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          sendMessage();
        }
      });
    }
    if ($('btn-settings')) $('btn-settings').addEventListener('click', openSettings);
    if (repoBadge) repoBadge.addEventListener('click', openSettings);
    if ($('btn-new')) $('btn-new').addEventListener('click', newSession);
    if ($('btn-close-settings')) $('btn-close-settings').addEventListener('click', closeSettings);
    if (settingsModal) {
      settingsModal.addEventListener('click', function (e) {
        if (e.target === settingsModal) closeSettings();
      });
    }
    if ($('btn-save-settings')) $('btn-save-settings').addEventListener('click', saveSettingsFromForm);
    if ($('btn-test-nvidia')) $('btn-test-nvidia').addEventListener('click', testNvidiaFromForm);
    if ($('btn-test-github')) $('btn-test-github').addEventListener('click', testGithubFromForm);
    if ($('btn-install-shell')) $('btn-install-shell').addEventListener('click', installShellFromForm);
    if (btnCheckUpdate) btnCheckUpdate.addEventListener('click', function () { checkForUpdates(true); });
    if (updateBtn) updateBtn.addEventListener('click', startInstallUpdate);

    var suggestions = document.querySelectorAll('[data-suggestion]');
    for (var i = 0; i < suggestions.length; i++) {
      suggestions[i].addEventListener('click', function () {
        if (busy) return;
        var text = this.getAttribute('data-suggestion') || '';
        if (promptEl) { promptEl.value = text; autoGrow(); promptEl.focus(); }
      });
    }

    setTimeout(function () {
      if (settings.checkUpdates) checkForUpdates(false);
    }, 1200);

    try { console.log('OpenCode Mobile v' + appVersion + ' UI pronta'); } catch (e) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  /* Test hooks (used by Node tests; harmless in WebView). */
  window.__OCM_TEST__ = {
    renderMarkdown: renderMarkdown,
    sanitizeHistory: sanitizeHistory,
    compareVersions: compareVersions,
    normalizeRepoInput: normalizeRepoInput
  };
})();
