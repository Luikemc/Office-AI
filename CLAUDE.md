# Habblaud — para agentes de IA / for AI agents

O Habblaud é um escritório virtual em pixel art que mostra, em tempo real, o que os agentes do Claude Code e do Codex
estão fazendo: servidor Node sem dependências de runtime (`server/`), página no navegador (`client/`) e código comum
(`shared/`). Todo texto visível passa por `tr('texto em PT')`, com as traduções em `shared/locales/` (`npm run
i18n:check`), e toda mudança visível entra em "Não lançado" no `CHANGELOG.md`. O resto está no `CONTRIBUTING.md`.

## Sem Habblaud World

Este fork é 100% local: o Habblaud World (a cidade online, a conta e o prédio no mundo) foi removido. Nada do
escritório é enviado a servidores de terceiros; as únicas saídas são a consulta de versão nova no GitHub
(`HABBLAUD_UPDATE_CHECK=0` desliga) e o que os próprios agentes fazem. Não reintroduza conexões com o World.
