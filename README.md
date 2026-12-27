# OpenCode Mobile

Agente de código **OpenCode** rodando como app nativo Android (WebView + bridge Java), com a **API da NVIDIA** como cérebro e o **GitHub** conectado para ler, pesquisar, editar e executar comandos no repositório direto do celular. Sem PC ligado, sem pareamento.

- **APK pronto (última release):** https://github.com/ronilsondesouza045-beep/opencode-mobile/releases/latest
- **Chave NVIDIA:** embutida no APK (troca ou sobrescreve nas configurações do app).
- **Modelo padrão:** `qwen/qwen4-35b-a3b` (tool calling, streaming).
- **Atualização automática:** o app checa releases em `ronilsondesouza045-beep/opencode-mobile` e abre o instalador do Android.

## Recursos

| Recurso | Onde |
|---|---|
| Chat com streaming, raciocínio colapsável e Markdown (código, tabelas, listas) | tela principal |
| Ferramentas GitHub: listar árvore, ler arquivo, buscar código, gravar arquivo (commit + aprovação) | automático quando GitHub conectado |
| **Terminal:** `github_run_command` roda bash num runner Ubuntu efêmero do GitHub Actions e devolve saída + exit code | botão **Instalar terminal no repo** no ⚙ |
| Aprovação antes de cada gravação/comando (com preview) ou modo automático | modal ⚙ |
| Editor de API key / modelo / token / repo / branch | modal ⚙ |
| Testes de conexão NVIDIA e GitHub dentro do app | modal ⚙ |
| Atualização automática por GitHub Releases (baixa e abre o instalador) | modal ⚙ e botão flutuante **Atualizar** |
| Histórico persistente no aparelho, `/new` e `/settings` no campo de mensagem | app |

## Instalar no celular

1. Abra https://github.com/ronilsondesouza045-beep/opencode-mobile/releases/latest no navegador do celular e baixe o `.apk` (ou transfira `dist/opencode-mobile-v1.0.1.apk`).
2. Abra o arquivo e permita **instalar apps desconhecidos** para o app usado na abertura (Chrome/Arquivos).
3. Abra **OpenCode Mobile**. A chave NVIDIA já vem preenchida e o repositório de atualizações já aponta para `ronilsondesouza045-beep/opencode-mobile`; toque em ⚙ → **Testar chave NVIDIA** para confirmar.

Requisitos: Android 8.0+ (minSdk 26) e internet.

## Conectar o GitHub

1. Crie um token em `github.com/settings/tokens`.
   - **Fine-grained:** nos repositórios desejados: **Contents: Read and write**, **Workflows: Read and write** (para instalar o workflow do terminal) e **Actions: Read and write** (para disparar o terminal).
   - **Classic:** escopos `repo` e `workflow`.
2. No app, toque em ⚙.
3. Preencha **Token**, **Repositório** (`usuario/repositorio`) e **Branch** (`main` ou `dev`).
4. Toque em **Testar conexão GitHub** → deve mostrar `GitHub OK — @login · repo … · branch OK · terminal instalado/NÃO instalado`.
5. Toque em **Instalar terminal no repo** → grava `.github/workflows/mobile-agent-shell.yml` no branch escolhido.
6. Toque em **Salvar**.

O token fica apenas no `localStorage` do WebView do aparelho. Sem GitHub conectado, o app funciona como chat de código normal.

### Como o agente age no repo

- **Ler:** `github_list_tree`, `github_read_file` e `github_search_code` usam o branch configurado.
- **Gravar:** `github_write_file` grava o conteúdo completo do arquivo com um **commit direto no branch**.
- **Terminal:** `github_run_command` dispara o workflow `mobile-agent-shell.yml` via `workflow_dispatch`, espera o runner (até 180s), publica a saída no branch `opencode-terminal` (arquivo `.ocm/result.txt`) e devolve `exit_code` + `output`.
  - O runner é Ubuntu efêmero: dá para rodar `npm test`, `build`, `grep`, `git log`, instalar dependências etc.; alterações de arquivos feitas no comando **não persistem** no repositório (use `github_write_file` para gravar).
  - O workflow precisa existir no branch conectado e no branch padrão do repositório para o GitHub aceitar o disparo. Se o workflow não existir, o app orienta instalar pelo botão no ⚙.
  - O workflow usa o `GITHUB_TOKEN` do próprio Actions (`permissions: contents: write`) e força push para o branch `opencode-terminal`.
- Por padrão o app mostra **Aprovar escrita / Aprovar execução** (com preview) antes de cada commit ou comando; para desativar, marque "Aprovar gravações e comandos automaticamente" nas configurações.

## Trocar o modelo NVIDIA

No modal ⚙, campo **Modelo**. Sugestões que respondem com tool calling:

- `qwen/qwen4-35b-a3b` (padrão, rápido)
- `moonshotai/kimi-k3.1-pro`
- `z-ai/glm-5.3-flash`
- `nvidia/nemotron-3.5-lightning-30b-a3b`
- `minimaxai/minimax-m3.1-flash`

O endpoint é fixo em `https://integrate.api.nvidia.com/v1` (compatível com OpenAI). A chave pode ser trocada no campo **API key**; o valor padrão continua sendo o embutido no APK.

## Atualização automática (GitHub Releases)

O app consulta `GET /repos/<owner>/<repo>/releases/latest` (padrão `ronilsondesouza045-beep/opencode-mobile`) e procura um asset `.apk`. Se a tag for maior que a versão instalada, aparece o botão **Atualizar vX.Y.Z**; ao tocar, o app baixa o APK em cache (`ApkProvider`), abre o instalador do Android e pede a confirmação do sistema. Na primeira vez o Android pede que você permita **instalar apps desconhecidos** para o OpenCode Mobile.

Para publicar uma nova versão:

1. Edite o código e gere o APK com o mesmo keystore:

```powershell
powershell -ExecutionPolicy Bypass -File build.ps1 -Version 1.0.2 -VersionCode 7
```

2. Publique o release com o APK anexado:

```powershell
gh release create v1.0.2 dist/opencode-mobile-v1.0.2.apk --repo ronilsondesouza045-beep/opencode-mobile --title "v1.0.2" --notes "Notas da versão"
```

O `versionCode` precisa ser maior que o da versão instalada (o Android usa o versionCode para aceitar a atualização). O APK precisa ser assinado com `keystore/lunar.keystore` (mesma chave).

## Build local

Requisitos: JDK 17 (`javac`, `keytool`), Android SDK com `platforms/android-35+` e `build-tools` (aapt2, d8, zipalign, apksigner). `ANDROID_HOME` ou `ANDROID_SDK_ROOT` apontando para o SDK.

```powershell
powershell -ExecutionPolicy Bypass -File build.ps1 -Version 1.0.1 -VersionCode 6
# com chave explícita (build limpo sem config.js):
powershell -ExecutionPolicy Bypass -File build.ps1 -NvidiaKey nvapi-... -Model qwen/qwen4-35b-a3b -Version 1.0.1 -VersionCode 6
# com token GitHub embutido + repo conectado por padrão (build pessoal, não publicar):
powershell -ExecutionPolicy Bypass -File build.ps1 -Version 1.0.1 -VersionCode 6 -GithubToken gho_...
```

O script gera `assets/www/js/config.js` (chave NVIDIA, modelo, versão, repo de updates e, se passado, token/repo/branch do GitHub embutidos). Sem `-GithubToken`, ele reaproveita o token que já estiver no `config.js` ou a variável `GITHUB_TOKEN`.

O script gera `assets/www/js/config.js` (chave/modelo/versão/repo de updates embutidos), compila recursos com `aapt2`, compila o Java, converte para DEX com `d8`, adiciona assets + `classes.dex` ao APK com barras `/`, alinha e assina com `keystore/lunar.keystore`. Na primeira execução o keystore é criado (senha `lunar123`).

> **Importante:** guarde `keystore/lunar.keystore`. Só atualizações assinadas com ele são aceitas pelo Android por cima do app instalado.

## Testes

```powershell
node tests/engine_test.js     # chat NVIDIA + github_list_tree
node tests/shell_test.js      # instala o workflow e roda comandos reais no GitHub Actions
```

- `engine_test.js` usa a chave de `config.js` (gerado pelo build), chama a API NVIDIA em streaming e exercita `github_list_tree` em `anomalyco/opencode` com o token do `gh auth token` local.
- `shell_test.js` usa `OCM_TEST_REPO` (padrão `ronilsondesouza045-beep/opencode-mobile`) e o token do `gh auth token`; instala o workflow, executa `echo`, `ls` e um comando com exit code diferente de zero, e valida as saídas.

## Estrutura

```
opencode-mobile/
├─ dist/opencode-mobile-v1.0.1.apk   # APK assinado (gerado no build)
├─ build.ps1                         # build sem Gradle
├─ .github/workflows/mobile-agent-shell.yml  # workflow do terminal (instalado pelo app)
├─ android/
│  ├─ AndroidManifest.xml
│  ├─ src/com/lunar/opencodemobile/
│  │  ├─ MainActivity.java           # WebView, bridge HTTP streaming, insets, instalador de update
│  │  └─ ApkProvider.java            # ContentProvider mínimo para entregar o APK ao instalador
│  └─ res/                           # tema, ícone adaptativo
├─ assets/www/
│  ├─ index.html
│  ├─ css/style.css
│  └─ js/{config,engine,app}.js      # config gerada, motor do agente + tools, UI
├─ tests/{engine_test,shell_test}.js
├─ docs/                             # capturas do emulador
└─ keystore/lunar.keystore           # ignorado pelo git — faça backup
```

## Notas

- A chave NVIDIA e, quando embutido com `-GithubToken`, o token do GitHub ficam legíveis em `assets/www/js/config.js` dentro do APK. `config.js`, `keystore/`, `dist/` e `build/` são ignorados pelo git — **nunca** anexe um APK com token em release público.
- O histórico guarda as últimas 80 mensagens no aparelho; `/new` limpa a sessão.
- Cada resposta pode consumir créditos/taxa da API NVIDIA conforme sua conta em `build.nvidia.com`.
