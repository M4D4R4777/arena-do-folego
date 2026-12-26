# Arena do Fôlego

Jogo de arena 3D em que a luta se decide no fôlego: stamina, defesa (50% do dano),
esquiva com dash, mana, matos de emboscada e paredes de cobertura.
Modos: Todos x Todos, 3v3 e Arena Ranqueada em torre de 10 andares com patentes.
17 lutadores com armas próprias, 7 magos elementais, loja e cofre de skins com ouro
ganho nas partidas.

## Como funciona a hospedagem e as atualizações

Este repositório é a fonte única do jogo hospedado. O fluxo é:

1. **Atualiza aqui** — o jogo é editado e exportado como um HTML único.
2. **Commit + push** para o GitHub:
   ```bash
   scripts/atualizar-jogo.sh /caminho/do/jogo-exportado.html 1.2.0
   git add -A
   git commit -m "jogo v1.2.0"
   git push
   ```
3. **GitHub Pages** publica automaticamente o `index.html` (jogo jogável no navegador)
   e o `version.json` (manifest de versão).
4. **APK baixa sozinho** — ao abrir, a casca do APK consulta o `version.json`,
   vê se há versão nova, baixa o `game.html`, confere o `sha256` e usa a cópia
   mais nova. Sem internet, usa a última cópia boa guardada no aparelho.
5. **Render redeploya o servidor** — a cada push, o serviço definido em
   `render.yaml` é atualizado automaticamente com o código de `server/`.

## Estrutura

| Arquivo/pasta | O que é |
|---|---|
| `index.html` | O jogo completo (arquivo único), servido pelo GitHub Pages |
| `game.html` | Cópia idêntica, é o arquivo que o APK baixa na atualização automática |
| `version.json` | Manifest: versão atual, URL do `game.html` e `sha256` para conferência |
| `server/` | Servidor do online futuro (Node puro, sem dependências): salas por código, lobby 3v3, relay de inputs/estado, reconexão e fila ranqueada |
| `render.yaml` | Blueprint do Render para hospedar o servidor no plano grátis |
| `scripts/atualizar-jogo.sh` | Copia o HTML novo, recalcula o `sha256` e sobe a versão no manifest |

## Primeira publicação (passo a passo)

1. Crie uma conta no GitHub (se ainda não tiver) e um repositório **público**
   chamado `arena-do-folego` (público é necessário para o GitHub Pages grátis).
2. No `version.json` (e em `server/version.json`), troque `M4D4R4777`
   pelo seu usuário real do GitHub.
3. Envie este repositório local para lá:
   ```bash
   cd arena-do-folego-repo
   git remote add origin https://github.com/M4D4R4777/arena-do-folego.git
   git branch -M main
   git push -u origin main
   ```
4. No GitHub, abra **Settings → Pages** e selecione: branch `main`, pasta `/ (root)`.
   Em alguns minutos o jogo fica em
   `https://M4D4R4777.github.io/arena-do-folego/`.
5. No Render (conta grátis), **New → Blueprint**, conecte este mesmo repositório.
   O `render.yaml` cria o serviço do servidor; a URL dele
   (algo como `https://arena-do-folego-online.onrender.com`) é o endereço do
   online — WebSocket em `/ws`, saúde em `/health`.
   No plano grátis o servidor dorme após ~15 minutos sem uso e demora cerca de
   1 minuto para acordar na primeira conexão.
6. Com o Pages no ar, o APK passa a se atualizar sozinho a cada push
   (a URL do manifest é configurada na casca do APK uma única vez).

## Rodar o servidor localmente

```bash
cd server
node server.js        # http://127.0.0.1:8787  (PORT/HOST via variáveis de ambiente)
node client-test.js   # teste com dois clientes na mesma sala
```

## Segurança

A chave de assinatura do APK e senhas **nunca** entram neste repositório
(o `.gitignore` bloqueia `*.keystore`, `*.jks`, `.env` e APKs).
Perder a chave impede atualizar o app já instalado, então ela fica guardada
fora daqui, com backup.
