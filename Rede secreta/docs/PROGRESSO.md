# Progresso e trabalho em falta

## Feito (testado onde indicado)
| Fase | Conteúdo | Testes |
|---|---|---|
| 1 | Arquitetura, estrutura, plano | n/a |
| 2 | Interface e identidade visual (`web/index.html`) | **não testada em navegador**; só revisão de código |
| 3 | Autenticação, convites (código e telefone), MFA, sessões, RBAC, auditoria imutável | 13 |
| 4 | Candidaturas e aprovação administrativa (máquina de estados, histórico) | 8 |
| 5 | Comunidade: mensagens, paginação, WebSocket, reconexão sem duplicados, links assinalados | 10 |
| 6 | Reações, diretório, conversas privadas (estados de entrega/leitura), bloqueio, denúncia | 12 |

Total: 43 testes a passar contra PostgreSQL real. Migrations 001 a 003.

## Falta fazer

### Fase 7 — segurança e administração
- **Painel administrativo** (nenhuma rota nem ecrã existe ainda): dashboard com totais, gestão de utilizadores,
  tratar denúncias (a tabela `message_reports` já recebe dados), consulta da auditoria, configurações.
- **SUPER_ADMIN:** atribuir e retirar roles, gerir administradores.
- **Grupos** (`groups`, `group_members`) e **comunicados**; criar `message_receipts` se houver grupos.
- **Notificações:** nova mensagem, privada, reação, resposta, convite, candidatura aprovada/esclarecimento,
  comunicados. Preferências de silenciar (o estado "silenciada" já é guardado, mas ainda não faz nada).
- **Anexos:** upload com validação de extensão e MIME, limite de tamanho, análise de malware, armazenamento fora
  da pasta pública, URLs temporárias autorizadas. A análise de malware depende de um serviço externo (por exemplo ClamAV) ainda por escolher.
- **Endurecimento:** proteção contra reutilização de códigos TOTP, códigos de recuperação da MFA, alteração e
  recuperação de palavra-passe, listar e revogar sessões, política de eliminação definitiva das mensagens apagadas.

### Fase 8 — frontend ligado, testes e publicação
- **Ligar o frontend à API:** login, ficha de candidatura, estado da candidatura, comunidade, privadas, membros e administração.
  Hoje o `index.html` guarda tudo em memória.
- Separar CSS e JS em ficheiros para permitir uma CSP estrita (o Helmet bloqueia scripts inline) e servir o frontend.
- **PWA:** manifest e service worker, sem cache de dados privados.
- Mostrar no cliente os avisos de links suspeitos; escapar sempre o texto das mensagens.
- Desempenho: índice de pesquisa (hoje `ILIKE` sem índice), compressão de imagens, lazy loading.
- Testes de ponta a ponta no navegador, em Android 12+ e iPhone.
- Logs estruturados completos, backups, monitorização.
- Instruções de publicação (HTTPS, variáveis, proxy) e `.env` de produção.

### Dependem de credenciais ou decisões externas
- **SMS/WhatsApp:** sem fornecedor configurado, os convites por telefone ficam `NOT_CONFIGURED` e o administrador entrega o código por canal autorizado.
  A "confirmação do número" é hoje só a coincidência do número da ficha com o convidado.
- Fornecedor de análise de malware para anexos.
- Nome definitivo e logótipo final.

## Limitações conhecidas
- A ligação WebSocket não renova a inatividade: passados 60 minutos sem atividade é preciso novo login.
- Quem é bloqueado recebe um 403 genérico ao enviar, o que lhe permite deduzir o bloqueio.
- O feed da comunidade não filtra autores bloqueados (espaço partilhado).
- O pacote `argon2` pode precisar de compilar em Android/Termux.
- Em conversas 1:1 os recibos vivem em `delivered_at`/`read_at`, em vez de `message_receipts`.
