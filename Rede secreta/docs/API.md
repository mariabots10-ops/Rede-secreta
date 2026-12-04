# API — Fase 3

Todos os pedidos que alteram estado exigem o cabeçalho `Origin` igual a `APP_ORIGIN`.
Com sessão ativa exigem também `x-csrf-token` (devolvido em `/login` e `/me`).
Erros: `{ "error": "mensagem" }`; validação: `{ "error", "details": [{campo, mensagem}] }`.

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| POST | /api/auth/register | público | Convite + conta + ficha. Cria candidatura PENDING |
| POST | /api/auth/login | público | `username`, `password`, `totp` (se MFA ativa). Cookie `sid` |
| POST | /api/auth/logout | sessão | Revoga a sessão |
| GET | /api/auth/me | sessão | Estado da conta e da candidatura |
| POST | /api/auth/mfa/setup | sessão | Gera segredo TOTP |
| POST | /api/auth/mfa/enable | sessão | `code` de 6 dígitos confirma a MFA |
| POST | /api/admin/invites | manage_invites + MFA | `kind` CODE ou PHONE, `ttl_hours`, `phone` |
| GET | /api/admin/invites | manage_invites + MFA | Lista com estado ACTIVE/USED/REVOKED/EXPIRED |
| POST | /api/admin/invites/:id/revoke | manage_invites + MFA | Revoga convite ativo |
| GET | /api/private/ping | conta ACTIVE | Rota-teste do portão de acesso |

## Pendente de credenciais externas
- **SMS/WhatsApp:** `src/services/sms.js` devolve `NOT_CONFIGURED` (o administrador entrega o código por canal autorizado). Falta escolher o fornecedor e as suas chaves.
- **Confirmação do número:** hoje o convite por telefone só é aceite se o número da ficha coincidir com o convidado.

# API — Fase 4 (candidaturas)

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| GET | /api/admin/applications?status= | review_applications + MFA | Fila de candidaturas (mais antigas primeiro) |
| GET | /api/admin/applications/:id | idem | Ficha completa e histórico; a consulta fica auditada |
| POST | /api/admin/applications/:id/review | idem | `action` + `reason` (obrigatório, exceto START_REVIEW) |
| POST | /api/applications/me/respond | sessão | O candidato responde a um pedido de esclarecimento |

**Transições:** START_REVIEW (PENDING→UNDER_REVIEW) · REQUEST_CLARIFICATION (UNDER_REVIEW→NEEDS_CLARIFICATION) ·
APPROVE (UNDER_REVIEW→APPROVED, conta ACTIVE) · REJECT (PENDING/UNDER_REVIEW/NEEDS_CLARIFICATION→REJECTED) ·
SUSPEND (APPROVED→SUSPENDED, conta SUSPENDED) · REINSTATE (SUSPENDED→APPROVED, conta ACTIVE).
Transição inválida devolve 409 com o estado atual. Ninguém revê a própria candidatura.

**Credenciais:** o sistema não recebe nem guarda documentos militares. O administrador verifica pelo canal autorizado
e regista apenas o resultado e o motivo, por isso não há ficheiros temporários a eliminar.

# API — Fase 5 (comunidade)

Todas as rotas exigem conta ACTIVE. Migration `002_community.sql`.

| Método | Rota | Descrição |
|---|---|---|
| GET | /api/community/messages | `limit` (1–100, def. 30), `before=<seq>` (histórico), `after=<seq>` (reconexão), `q=` (pesquisa). Devolve `has_more` e `next_before` |
| POST | /api/community/messages | `client_id` (uuid gerado no cliente), `body` (1–4000), `reply_to` opcional. 201 nova; 200 + `duplicate:true` se o `client_id` já existe |
| PATCH | /api/community/messages/:id | Só o autor, nos primeiros 15 minutos |
| DELETE | /api/community/messages/:id | Autor, ou moderação (`moderate_content` + MFA, auditado). Soft delete |
| WS | /api/ws | Mesmo cookie `sid` e `Origin` obrigatório. Só empurra eventos |

**Eventos WS:** `ready`, `message.new`, `message.edit`, `message.delete` (`{id, seq}`).
Fecho com código 4401 = sessão terminada (logout, suspensão, expiração).

**Reconexão no cliente:** guardar o maior `seq` recebido; ao reabrir o WebSocket chamar `GET ...?after=<seq>` e
juntar por `id`. Reenviar mensagens pendentes com o mesmo `client_id` é seguro.

**Segurança antes do envio:** sessão e conta ativas, limite de 20 mensagens/minuto por utilizador, recusa de
repetição idêntica em 30 s, texto sem caracteres de controlo, 4000 caracteres no máximo. O texto nunca é
interpretado como HTML (o frontend tem de o escapar). Não há bloqueio por palavras.
**Links:** cada mensagem traz `links[{url, host, flags}]` com os sinais `ip_host`, `punycode`, `shortener`,
`non_https`, `userinfo`. O frontend deve mostrar aviso e nunca abrir links automaticamente. Isto não deteta todos os riscos.

**Retenção:** mensagens eliminadas ficam com o texto retido na base de dados (invisível na API) para moderação;
a política de eliminação definitiva fica por definir (Fase 7/8).
**Sessão e WS:** a ligação não renova a inatividade; passada a janela (60 min), a ligação fecha e é preciso novo login.

# API — Fase 6 (reações, membros, conversas privadas)

Todas as rotas exigem conta ACTIVE. Migration `003_social.sql`.

## Reações
Emojis permitidos: 👍 ❤️ 😂 😮 😢 🔥 👏 💯 🤝 🫡 🎯 🙏. Uma por pessoa e tipo; "alterar" = DELETE + PUT.

| Método | Rota | Descrição |
|---|---|---|
| PUT | /api/community/messages/:id/reactions/:emoji | Adicionar (idempotente) |
| DELETE | idem | Remover |
| GET | /api/community/messages/:id/reactions | Quem reagiu, por emoji |

O mesmo em `/api/chats/:chatId/messages/:id/reactions[/:emoji]`. As listas de mensagens trazem
`reactions: [{emoji, count, mine}]`. Evento WS `reaction.update`: `{message_id, counts, actor, emoji, action}`
(nas privadas inclui `chat_id`). Os eventos `message.edit` / `private.edit` não trazem `reactions`: o cliente mantém as que já tem.

## Membros e perfil
| Método | Rota | Descrição |
|---|---|---|
| GET | /api/members | `q` (nome), `after=<id>`, `limit`. Só contas ACTIVE; exclui quem me bloqueou |
| GET | /api/members/:id | Perfil público |
| GET/PATCH | /api/profile | O meu perfil: `display_name`, `bio`, `show_branch` |

Nunca se expõe telefone, nome de utilizador, ficha ou credenciais. O ramo só aparece com `show_branch`.
Presença/localização **não existe**: só seria implementável com consentimento explícito e não foi pedida.

## Conversas privadas (1:1)
| Método | Rota | Descrição |
|---|---|---|
| POST | /api/chats | `{user_id}`: abre ou devolve a conversa (uma por par) |
| GET | /api/chats | Lista: último texto, `unread`, `muted`, `blocked_by_me` |
| GET/POST | /api/chats/:id/messages | Mesma paginação, `client_id` e regras da comunidade |
| PATCH/DELETE | /api/chats/:id/messages/:mid | Só o autor (edição nos primeiros 15 min) |
| POST | /api/chats/:id/read | `{up_to_seq}`: marca como lidas |
| PUT | /api/chats/:id/mute | `{muted}` |

**Privacidade:** só os dois participantes acedem; qualquer outro, incluindo administração e moderação, recebe 404.
A moderação não apaga nem lê mensagens privadas.
**Estados:** `status` = `sent` → `delivered` (destinatário ligado ou abriu a conversa) → `read` (`/read`).
Eventos WS só para os participantes: `private.new`, `private.edit`, `private.delete`, `private.receipt {chat_id, ids, state}`.
**Limites:** o máximo de 20 mensagens/minuto é partilhado entre comunidade e privadas.
**Silenciar** fica guardado; só afetará notificações quando estas existirem (Fase 7).

## Bloqueio e denúncia
| Método | Rota | Descrição |
|---|---|---|
| GET | /api/blocks | Quem bloqueei |
| PUT/DELETE | /api/blocks/:userId | Bloquear / desbloquear |
| POST | /api/reports | `kind` (user, community_message, private_message), `reported_user_id`, `message_id`, `reason`, `details` |

Bloquear impede envio e novas conversas nos dois sentidos e esconde-me do diretório de quem me bloqueou. O feed da
comunidade não é filtrado (espaço partilhado). Uma denúncia de mensagem privada guarda **apenas essa mensagem**
(`snapshot`), nunca a conversa, e só quem participa pode denunciar. Máximo de 10 denúncias/hora. A gestão das
denúncias pelo painel fica para a Fase 7.

**Desvio ao plano:** não existe tabela `message_receipts`; em conversas 1:1 os recibos vivem em `delivered_at` e
`read_at`. Será criada se houver grupos (Fase 7).
