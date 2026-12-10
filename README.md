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
| Contador "N vizins por perto" (quem está com o app aberto dentro do raio) | `viewFor` |
| Mensagens somem após 2 h ou quando você sai do raio delas | `viewFor` + `sweep` |
| Bloquear; denunciar (também bloqueia); shadowban após 3 denúncias | `block`, `report`, `isShadowbanned` |
| Coordenadas só entram no servidor, nunca saem | `messageDto` + teste em [test/server.test.js](test/server.test.js) |

O servidor ([src/server.js](src/server.js)) serve os arquivos de `public/` e fala WebSocket em `/ws`.
A cada mudança ele calcula, para cada pessoa conectada, o que ela pode ver e envia só a diferença (`add`/`remove`/`meta`).

Limites conhecidos (aceitáveis para brincadeira entre amigos):

- Quem falsificar o GPS consegue estimar onde os outros estão observando o contador.
- O shadowban vale por identidade do navegador: limpar os dados do site gera uma identidade nova.
- O cálculo percorre todo mundo a cada mudança. Funciona bem até algumas centenas de pessoas simultâneas.
