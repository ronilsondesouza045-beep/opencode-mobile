/* Node test harness for the GitHub Actions terminal (github_run_command) + agent flow. */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ENGINE = require(path.join(__dirname, '..', 'assets', 'www', 'js', 'engine.js'));
const REPO = process.env.OCM_TEST_REPO || 'ronilsondesouza045-beep/opencode-mobile';
const BRANCH = process.env.OCM_TEST_BRANCH || 'main';

function load_config() {
    const text = fs.readFileSync(path.join(__dirname, '..', 'assets', 'www', 'js', 'config.js'), 'utf8');
    const pick = (key) => {
        const m = new RegExp(key + '\\s*:\\s*"([^"]*)"').exec(text);
        return m ? m[1] : '';
    };
    return { apiKey: pick('defaultApiKey'), baseUrl: pick('defaultBaseUrl'), model: pick('defaultModel') };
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
    try { return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim(); } catch (e) { return ''; }
}

(async () => {
    const token = gh_token();
    if (!token) throw new Error('gh auth token ausente');
    const cfg = load_config();
    const settings = { githubToken: token, repo: REPO, branch: BRANCH };

    console.log('[shell] repo=' + REPO + ' branch=' + BRANCH);
    const install = await ENGINE.installShellWorkflow(settings, node_http);
    console.log('[shell] workflow instalado: commit=' + String(install.commit || '').slice(0, 7) + ' bytes=' + install.bytes);

    const check = await ENGINE.testGithubConnection(settings, node_http);
    console.log('[shell] testGithubConnection: branch_ok=' + check.branch_ok + ' workflow_ok=' + check.shell_workflow_ok);
    if (!check.shell_workflow_ok) throw new Error('workflow não apareceu no branch');

    const t0 = Date.now();
    const ok = await ENGINE.runGithubShell(
        { command: 'echo "ocm-shell-ok"; uname -sr; pwd; ls -la | head -12' },
        settings, node_http,
        (p) => { if (process.env.OCM_PROGRESS) console.log('[shell] progress: ' + p); }
    );
    console.log('[shell] run1 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's ok=' + ok.ok + ' exit=' + ok.exit_code);
    console.log('[shell] output:\n' + ok.output);
    if (!ok.ok || ok.exit_code !== 0 || !/ocm-shell-ok/.test(ok.output)) throw new Error('run1 falhou');

    const fail = await ENGINE.runGithubShell(
        { command: 'echo "falha-controlada"; exit 7' },
        settings, node_http
    );
    console.log('[shell] run2 ok=' + fail.ok + ' exit=' + fail.exit_code + ' output=' + JSON.stringify(fail.output));
    if (fail.ok || fail.exit_code !== 7 || !/falha-controlada/.test(fail.output)) throw new Error('run2 deveria retornar exit 7');

    if (!process.env.OCM_SKIP_AGENT) {
        const messages = [{
            role: 'user',
            content: 'Use a ferramenta github_run_command para executar exatamente: echo OCM_AGENTE_OK && ls | head -5 . Depois responda em uma frase curta em português dizendo o que a saída mostrou.'
        }];
        const calls = [];
        const answers = [];
        const result = await ENGINE.runAgent({
            settings: { ...settings, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model, maxTokens: 2048 },
            systemPrompt: 'Você é o OpenCode Mobile. Responda em português do Brasil, direto. Você tem o terminal github_run_command (bash em runner Ubuntu do GitHub Actions). Use a ferramenta antes de responder. Repositório: ' + REPO + ' branch ' + BRANCH + '.',
            messages,
            tools: ENGINE.githubToolDefinitions(),
            executeTool: async (call) => {
                const args = JSON.parse(call.function.arguments || '{}');
                const out = await ENGINE.executeGithubTool(call.function.name, args, settings, node_http);
                calls.push({ name: call.function.name, command: args.command });
                return out;
            },
            http: node_http,
            onEvent: (ev) => {
                if (ev.type === 'assistant_message' && String(ev.message.content || '').trim()) answers.push(ev.message.content);
                if (ev.type === 'error') console.log('[agent] error: ' + String(ev.error && ev.error.message || ev.error));
            },
            maxSteps: 5
        });
        console.log('[agent] ok=' + result.ok + ' tool_calls=' + JSON.stringify(calls));
        console.log('[agent] answer=' + JSON.stringify(answers[answers.length - 1]));
        if (!calls.some((c) => c.name === 'github_run_command')) throw new Error('agente não chamou github_run_command');
    }

    console.log('SHELL TESTS PASSED');
    process.exit(0);
})().catch((err) => {
    console.error('SHELL TESTS FAILED: ' + (err && err.stack || err));
    process.exit(1);
});
