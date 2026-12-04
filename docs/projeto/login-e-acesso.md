# Login, acesso e banco de dados

Como o escritório decide quem precisa de senha, onde ficam os usuários e como ligar o login pela rede.

## Situação atual

- **O login está desligado.** Ninguém precisa de senha para usar o escritório.
- **O banco de dados existe e já guarda os usuários.** Ele só passa a ser usado para o login quando o login é ligado
  (`HABBLAUD_LOGIN=1`).
- **Já existe um usuário administrador cadastrado**, que é quem administra o servidor. A senha nunca fica escrita em lugar
  nenhum, só o hash dela no banco.

## Quem precisa de senha

O escritório tem duas portas:

| Porta | Quem usa | Pede senha? |
|---|---|---|
| Local (`http://localhost:<porta>`) | quem está no próprio servidor, os agentes, os hooks e os plugins | **Nunca**, com ou sem login ligado |
| Rede (`https://<IP-do-servidor>:4748`) | os outros PCs da rede | **Só com o login ligado** |

Em resumo:

- **Na máquina do servidor**, a senha nunca é pedida. Ligar o login não tira o acesso de quem está nela.
- **Vindo de outro PC**, a senha é pedida quando o login está ligado.

A porta local não pede senha porque os agentes e os plugins do escritório dependem dela, e ela só aceita conexões da
própria máquina.

## O banco de dados

- **Arquivo:** `escritorio.db`, na pasta de dados do escritório (`~/.habblaud`, ou a pasta de `HABBLAUD_DATA_DIR`).
- **Tecnologia:** SQLite, o que já vem no Node. Não há servidor de banco para instalar nem manter.
- **Permissão:** só o dono do arquivo consegue ler, porque ele guarda os hashes das senhas.
- **Criação:** o banco é criado sozinho quando o escritório sobe, mesmo com o login desligado.
- **Backup:** copie o `escritorio.db` com o servidor parado.
- **Versão do Node:** o banco precisa do Node 22.13 ou mais novo (o projeto usa o 24). Num Node mais antigo, o escritório
  abre normal, só sem o banco, e avisa no terminal.

### Tabelas

| Tabela | O que guarda |
|---|---|
| `usuarios` | usuário, nome, papel (`admin` ou `operador`), **hash** da senha (scrypt), quando foi criado e quando entrou pela última vez |
| `sessoes_encerradas` | as sessões encerradas pelo "Sair", para o cookie deixar de valer na hora |
| `eventos_login` | entradas, senhas erradas, saídas, usuários criados ou removidos, senhas e papéis trocados, com data e IP; **nunca a senha**. Ficam 180 dias |

As tabelas são criadas por migrações numeradas (`server/db/database.ts`). Tabelas novas, como as da linha de
documentos, entram como uma migração nova, sem mexer no que já existe.

## Gerenciar os usuários

Todos os comandos rodam no terminal do servidor, dentro da pasta do projeto, com o Node 24 (`nvm use` antes). As
mudanças valem na hora, sem reiniciar o escritório.

```bash
npm run usuarios                                     # lista os usuários
npm run usuarios -- criar <usuário> --admin --nome "Nome"   # cria um administrador
npm run usuarios -- criar <usuário>                  # cria um operador
npm run usuarios -- senha <usuário>                  # troca a senha
npm run usuarios -- papel <usuário> admin|operador   # troca o papel
npm run usuarios -- remover <usuário>                # remove
npm run usuarios -- eventos                          # mostra quem entrou, errou ou saiu
```

- A senha é pedida no terminal, sem aparecer na tela, e é digitada duas vezes para conferir.
- O primeiro usuário criado é sempre administrador.
- O sistema nunca fica sem administrador: o último não pode ser removido nem rebaixado.
- Trocar a senha, ou remover alguém, encerra as sessões abertas dessa pessoa na hora.
- Se o escritório roda com `HABBLAUD_DATA_DIR`, rode os comandos com a mesma variável. Senão eles usam outro banco.

## Como ligar o login pela rede

Só quando for preciso que outros PCs acessem com senha.

```bash
nvm use
npm run remote:setup          # só da primeira vez: cria o certificado HTTPS
HABBLAUD_LOGIN=1 npm run dev  # ou npm start
```

- Os outros PCs abrem `https://<IP-do-servidor>:4748` e veem a tela de login.
- Na primeira vez, o navegador mostra um aviso de conexão não confiável, porque o certificado foi criado pelo próprio
  servidor. É só aceitar.
- **Para desligar:** suba o escritório sem `HABBLAUD_LOGIN=1`. Nada é apagado, e os usuários continuam no banco.

## Segurança

- A senha nunca é guardada, só o hash scrypt dela.
- Errar o usuário ou errar a senha dá a mesma mensagem, no mesmo tempo. Assim ninguém descobre quais usuários existem.
- Quem erra muitas vezes passa a esperar entre as tentativas, de 1 segundo até 5 minutos.
- A sessão é um cookie assinado, que vale por 30 dias, não pode ser lido por scripts da página e não vai para outros
  sites.
- Na rede, o acesso é só por HTTPS.

## O que ainda falta

- **Os papéis ainda não mudam o acesso.** Administrador e operador ficam gravados, mas hoje quem entra tem acesso a tudo.
- **Não há tela de usuários dentro do escritório.** Por enquanto, os usuários são gerenciados pelo terminal.
- **No cliente**, o Node 24 deve vir pelo Docker (que já usa o 24) ou pelo instalador futuro, sem depender do `nvm`.
