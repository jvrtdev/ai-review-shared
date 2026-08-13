# AI Review — setup multi-repo (api + web), Caminho A: repo central público

Contexto: `api` e `web` pertencem à conta pessoal de outra pessoa (dono), e
você é colaborador. Repo privado só pode ser chamado como reusable workflow
por outro repo do MESMO dono — então um `ai-review-shared` privado na sua
conta nunca funcionaria chamado de `api`/`web`. Solução: deixar o repo
central **público**. Repo público pode ser chamado de qualquer conta, sem
restrição de dono, e não expõe nada sensível (a API key continua em secret).

## 1. Estrutura do repo central

```
ai-review-shared/          (público, na sua conta)
├── scripts/ai-review/review.mjs
└── .github/workflows/reusable-review.yml
```

- `scripts/ai-review/review.mjs` — lógica de review: lê o diff, filtra arquivos
  irrelevantes (lockfiles, `.snap`, `dist/`, `build/`), trunca diffs gigantes,
  chama a OpenRouter com o modelo `nvidia/nemotron-3-ultra-550b-a55b:free` e
  posta um comentário no PR com os findings (P0/P1/P2).
- `.github/workflows/reusable-review.yml` — reusable workflow (`workflow_call`)
  que roda o script dentro do runner do repo que chamou (api/web), lendo o
  diff do PR em tempo de execução.

Como é público, não existe config de "Access" pra mexer — funciona assim
que o repo é criado e os arquivos estão em `main`.

## 2. Como consumir (repos api e web)

Cada repo alvo adiciona um caller fino em `.github/workflows/ai-review.yml`:

```yaml
name: AI Review

on:
  pull_request:
    types: [opened, synchronize, reopened]

concurrency:
  group: ai-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  call:
    uses: jvrtdev/ai-review-shared/.github/workflows/reusable-review.yml@main
    with:
      pr_number: ${{ github.event.pull_request.number }}
    secrets: inherit
```

O `secrets: inherit` repassa os secrets do repo alvo (api ou web) pro reusable
workflow — incluindo o `OPENROUTER_API_KEY`, que precisa ser cadastrado em
**cada** repo que consome este workflow.

## 3. Secret obrigatório

O secret `OPENROUTER_API_KEY` deve ser cadastrado separadamente em **api** E
em **web** (Settings → Secrets and variables → Actions → New repository
secret). Não é possível compartilhar um secret entre repos de contas pessoais
como dá pra fazer em organizações — precisa cadastrar duas vezes. Sem ele, o
workflow falha ao rodar.

## 4. Fluxo

1. PR aberto em `api`/`web` → caller dispara o reusable workflow.
2. O reusable faz checkout do repo alvo + do `ai-review-shared`, e roda
   `node scripts/ai-review/review.mjs`.
3. O script captura o diff, filtra/trunca, chama a OpenRouter com o modelo
   `nvidia/nemotron-3-ultra-550b-a55b:free`.
4. O resultado (P0/P1/P2) vira um comentário no PR.

## Sobre segurança do repo público

O que fica público: a lógica de filtro de diff e o prompt do revisor.
Nenhum código de `api`/`web` fica público — o script só roda dentro dos
runners deles, lendo o diff em tempo de execução; nada do conteúdo dos
repos privados é commitado ou exposto no `ai-review-shared`.

## Evolução

`@main` aponta pro branch principal do repo central — qualquer commit ali
afeta `api` e `web` no próximo PR, sem precisar tocar nos repos deles. Bom
enquanto está ajustando o prompt; quando estabilizar, troque por uma tag
fixa (`@v1`) pra não correr risco de quebrar os dois de uma vez com um
commit ruim.