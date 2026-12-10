# Vizin

Chat hiperlocal e efêmero: você abre e conversa com quem está a até 100 m.
É um PWA (abre pelo navegador do celular) com um servidor Node pequeno, tudo em memória.

## Rodar no computador

```powershell
npm install
npm start
```

Abra http://localhost:3000.

**Testar com várias pessoas numa máquina só:** abra `http://localhost:3000/?dev` em várias abas.
No modo `?dev`, cada aba é uma pessoa diferente, a posição é simulada e aparece uma barra para "andar" 50 m ou 2 km.
Para começar em outro ponto, use `?dev&lat=-23.54994&lng=-46.6339`.

```powershell
npm test
```

## Colocar no ar para os amigos

O GPS do navegador só funciona com **HTTPS**, então abrir `http://192.168...` no celular não serve.
O jeito mais simples é publicar no [Render](https://render.com) (plano grátis).

**1. Subir para o GitHub.** Crie um repositório vazio em https://github.com/new (sem README, sem .gitignore) e rode:

```powershell
git remote add origin https://github.com/<seu-usuario>/vizin.git
git push -u origin main
```

**2. Publicar no Render.** Em https://dashboard.render.com: **New → Blueprint**, conecte o GitHub e escolha o repositório.
O arquivo [render.yaml](render.yaml) já diz tudo (Node 22, `npm ci`, `npm start`, plano grátis). Clique em **Apply**.

**3. Compartilhar.** Mande o link `https://vizin-xxxx.onrender.com` para a galera.
No celular, "Adicionar à tela inicial" instala como app. Cada `git push` publica uma versão nova automaticamente.

No plano grátis o servidor dorme depois de ~15 min sem uso. A primeira visita depois disso demora uns 50 s,
e as mensagens antigas somem (estão só em memória). Para um app efêmero, isso não é problema.

## Como funciona

| Regra | Onde |
|---|---|
| Raio de 100 m que cresce para 500 m e 1 km sem atividade nos últimos 15 min (modo automático) | `autoRadius` em [src/core.js](src/core.js) |
| Tocar no balão do raio abre círculos aninhados (100 m ⊂ 500 m ⊂ 1 km) com quantos vizins há em cada um; a pessoa escolhe um ou volta ao automático | `setRadius` + `tiers` em `viewFor` |
| Conversa nunca é de mão única: cada par usa o mesmo alcance (os dois no automático → o maior; um escolheu → a escolha dele; os dois escolheram → o menor) | `pairRadius` |
| Contador "N vizins por perto" pela mesma regra de par, então bate com a conversa | `viewFor` |
| Mensagens somem após 2 h ou quando você se afasta de verdade (oscilação de GPS não apaga o que já chegou) | `viewFor` (`seen` + `leaveMarginMeters`) + `sweep` |
| Precisão do GPS vira folga de até 150 m por pessoa; a mensagem usa a melhor leitura do último minuto | `gap`, `sendingFix` |
| Envio confiável: cada mensagem tem um `cid`, fica como "enviando…" até o `ack`, é reenviada após reconectar e o servidor não duplica | `postMessage` + fila em [public/app.js](public/app.js) |
| Bloquear; denunciar (também bloqueia); shadowban após 3 denúncias | `block`, `report`, `isShadowbanned` |
| Avatar com emoji escolhido na entrada (lista fixa, validada no servidor) | `join`, `AVATARS` |
| Tocar numa mensagem: reagir (👍😂❤️😮), responder com citação, bloquear/denunciar | `react`, `postMessage(…, replyTo)`, `dtoFor` |
| Citação de alguém bloqueado ou banido aparece como "Mensagem indisponível" | `dtoFor` |
| "Fulano está digitando…" só para quem está na mesma conversa | `typing`, `viewFor().typing` |
| Contador de não lidas no título da aba e no ícone do app instalado | `renderUnread` em [public/app.js](public/app.js) |
| Coordenadas só entram no servidor, nunca saem | `messageDto` + teste em [test/server.test.js](test/server.test.js) |

O servidor ([src/server.js](src/server.js)) serve os arquivos de `public/` e fala WebSocket em `/ws`.
A cada mudança ele calcula, para cada pessoa conectada, o que ela pode ver e envia só a diferença (`add`/`remove`/`meta`).

Limites conhecidos (aceitáveis para brincadeira entre amigos):

- Quem falsificar o GPS consegue estimar onde os outros estão observando o contador.
- O shadowban vale por identidade do navegador: limpar os dados do site gera uma identidade nova.
- O cálculo percorre todo mundo a cada mudança. Funciona bem até algumas centenas de pessoas simultâneas.
- Tudo fica em memória. O plano grátis do Render pode reiniciar o servidor a qualquer momento e, em cada deploy,
  a instância antiga e a nova convivem por até ~60 s: nesse intervalo duas pessoas podem cair em processos
  diferentes e não se ver até reconectar. O servidor avisa os apps ao encerrar (código 1012) para eles reconectarem logo.
