/* Node test harness for the OpenCode Mobile engine: real NVIDIA streaming + GitHub tools. */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ENGINE = require(path.join(__dirname, '..', 'assets', 'www', 'js', 'engine.js'));

function load_config() {
    const text = fs.readFileSync(path.join(__dirname, '..', 'assets', 'www', 'js', 'config.js'), 'utf8');
    const pick = (key) => {
        const m = new RegExp(key + '\\s*:\\s*"([^"]*)"').exec(text);
        return m ? m[1] : '';
    };
    return {
        apiKey: pick('defaultApiKey'),
        baseUrl: pick('defaultBaseUrl'),
        model: pick('defaultModel')
    };
}

async function node_http({ url, method = 'GET', headers = {}, body, onLine }) {
    const res = await fetch(url, { method, headers, body });
    const status = res.status;
    let text = '';
    if (onLine && res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, idx).replace(/\r$/, '');
                buf = buf.slice(idx + 1);
                text += line + '\n';
                onLine(line);
            }
        }
        if (buf) { text += buf; onLine(buf.replace(/\r$/, '')); }
    } else {
        text = await res.text();
        if (onLine) text.split(/\r?\n/).forEach((line) => onLine(line));
    }
    return { status, text };
}

function gh_token() {
    try {
        return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
    } catch (e) {
        return '';
    }
}

async function test_plain_chat(cfg) {
    const messages = [{ role: 'user', content: 'Responda apenas uma palavra: oi' }];
    const events = [];
    const result = await ENGINE.runAgent({
        settings: { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model, maxTokens: 2048 },
        systemPrompt: 'Você é um assistente conciso. Responda em português.',
        messages,
        tools: [],
        executeTool: async () => ({}),
        http: node_http,
        onEvent: (ev) => {
            if (ev.type === 'assistant_message') events.push(ev.message);
            if (ev.type === 'error') events.push({ error: String(ev.error && ev.error.message || ev.error) });
        },
        maxSteps: 4
    });
    const last = events.find((e) => e && e.role === 'assistant');
    console.log('[chat] ok=' + result.ok + ' finish=' + (last && last._finish) + ' content=' + JSON.stringify(last && last.content));
    if (!result.ok || !last || !String(last.content || '').trim()) throw new Error('plain chat failed');
}

async function test_github_tools(cfg) {
    const token = gh_token();
    if (!token) { console.log('[github] token ausente — pulando'); return; }
    const settings = {
        apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model, maxTokens: 2048,
        githubToken: token, repo: 'anomalyco/opencode', branch: 'dev'
    };
    const calls = [];
    const messages = [{
        role: 'user',
        content: 'Use a ferramenta github_list_tree com path vazio para listar a raiz do repositório e depois responda em uma frase dizendo quantos arquivos existem na raiz.'
    }];
    const events = [];
    const result = await ENGINE.runAgent({
        settings,
        systemPrompt: 'Você é o OpenCode Mobile. Responda em português do Brasil, de forma direta. Use as ferramentas antes de responder. Repositório: anomalyco/opencode branch dev.',
        messages,
        tools: ENGINE.githubToolDefinitions(),
        executeTool: async (call) => {
            const args = JSON.parse(call.function.arguments || '{}');
            const out = await ENGINE.executeGithubTool(call.function.name, args, settings, node_http);
            calls.push({ name: call.function.name, summary: out.files ? (out.total_files + ' arquivos, primeiros: ' + out.files.slice(0, 5).join(', ')) : JSON.stringify(out).slice(0, 140) });
            return out;
        },
        http: node_http,
        onEvent: (ev) => {
            if (ev.type === 'assistant_message') events.push(ev.message);
            if (ev.type === 'error') events.push({ error: String(ev.error && ev.error.message || ev.error) });
        },
        maxSteps: 6
    });
    const last = [...events].reverse().find((e) => e && e.role === 'assistant' && String(e.content || '').trim());
    console.log('[github] calls=' + calls.length + (calls[0] ? ' | ' + calls[0].name + ': ' + calls[0].summary : ''));
    console.log('[github] ok=' + result.ok + ' answer=' + JSON.stringify(last && last.content));
    if (!result.ok || !calls.length) throw new Error('github tool flow failed');
}

(async () => {
    const cfg = load_config();
    console.log('cfg model=' + cfg.model + ' key=' + cfg.apiKey.slice(0, 12) + '… base=' + cfg.baseUrl);
    await test_plain_chat(cfg);
    await test_github_tools(cfg);
    console.log('ENGINE TESTS PASSED');
    process.exit(0);
})().catch((err) => {
    console.error('ENGINE TESTS FAILED: ' + (err && err.stack || err));
    process.exit(1);
});
