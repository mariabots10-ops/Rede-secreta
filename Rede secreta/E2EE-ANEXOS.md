# E2EE e anexos privados

## Protocolo e armazenamento

As novas mensagens numa conversa só passam a usar E2EE depois de ambos os contactos aprovarem a ativação. A aplicação cifra no navegador, para cada dispositivo ativo dos dois participantes, com HPKE RFC 9180 (DHKEM P-256, HKDF-SHA-256 e AES-128-GCM). Os envelopes incluem contexto associado à conversa e ao dispositivo e são assinados com ECDSA P-256/SHA-256. A chave de assinatura de cada dispositivo é, por sua vez, autenticada pela chave de identidade da conta.

Para mensagens protegidas, `private_messages.body` fica `NULL`; a base de dados guarda apenas `encrypted_payload` (envelopes cifrados e assinaturas), além de metadados necessários à entrega, leitura, ordenação e relações de resposta. Mensagens antigas em texto simples não são migradas nem reescritas. O servidor recusa novas mensagens em texto simples depois da ativação e só aceita mensagens cifradas assinadas por um dispositivo ativo registado.

Os anexos são cifrados no navegador com AES-256-GCM antes do upload. Chave, IV, nome, tipo e tamanho seguem dentro do conteúdo E2EE; o servidor guarda o ciphertext sem nome nem MIME original. O limite é 10 MiB por ficheiro e o cliente aceita imagens JPEG/PNG/GIF/WebP e documentos PDF/TXT/DOC/DOCX/ODT/XLS/XLSX/PPT/PPTX. O destinatário autenticado pode descarregar cada anexo uma vez; o registo é removido nesse primeiro download ou após 24 horas. A limpeza de expirados executa a cada minuto e no arranque. O remetente mantém a cópia local original.

## Chaves, dispositivos e recuperação

- Cada conta tem uma chave de identidade ECDSA P-256. Cada navegador/dispositivo cria a sua própria chave de cifragem HPKE e chave de assinatura ECDSA; o servidor associa as chaves públicas e a identidade assina o registo.
- Chaves privadas de dispositivo são guardadas no IndexedDB local como PKCS#8. A chave privada de identidade só permanece no cliente durante o registo/recuperação do dispositivo; não fica na cópia local normal.
- Na primeira configuração é gerada uma chave de recuperação aleatória de 256 bits. O cliente deriva uma chave AES-256-GCM com HKDF-SHA-256 e cifra a chave privada de identidade. O servidor recebe apenas esta cópia cifrada e a respetiva assinatura. A chave de recuperação é apresentada uma vez; deve ser guardada fora do dispositivo.
- Para adicionar um dispositivo, é necessário restaurar a identidade com a chave de recuperação. O novo dispositivo cria chaves próprias. A cópia não contém chaves privadas de dispositivos anteriores: mensagens antigas endereçadas apenas a esses dispositivos não podem ser recuperadas no novo dispositivo; mensagens novas são enviadas a todos os dispositivos ativos.
- Um utilizador pode revogar os seus dispositivos. A revogação exclui o dispositivo dos novos envelopes e impede-o de assinar novas mensagens. Não apaga conteúdo já recebido nem chaves já copiadas para esse dispositivo.

## Limitações de segurança

- A verificação de identidade usa TOFU (trust on first use) e fixa a chave no IndexedDB. Uma substituição na primeira ligação não é detetada sem comparar a impressão digital por um canal externo. Uma alteração posterior é recusada.
- HPKE com chaves estáticas por dispositivo não implementa Double Ratchet nem forward secrecy. O comprometimento de uma chave de dispositivo pode expor mensagens históricas endereçadas a ela enquanto os envelopes estiverem armazenados.
- O servidor ainda observa quem conversa com quem, horários, estado de entrega/leitura, número de dispositivos, tamanho dos ciphertexts e frequência. Esses metadados não são cifrados.
- A aplicação web é servida pelo próprio servidor. Um servidor que altere deliberadamente o JavaScript servido pode tentar capturar conteúdo antes da cifragem; os testes de armazenamento não protegem contra esse modelo de ameaça. Não é uma implementação equivalente ao Signal Protocol nem uma auditoria criptográfica independente.
- IndexedDB é armazenamento local do navegador e não é cifrado por uma senha local. Proteja o perfil do sistema operativo, mantenha o navegador atualizado e encerre sessões em dispositivos partilhados.
- A exclusão permanente de mensagens remove o ciphertext e os anexos associados da base de dados, mas não consegue apagar cópias já descarregadas por um dispositivo.

## Migrações e execução

A migração `server/migrations/010_e2ee_attachments.sql` cria as colunas, identidades/dispositivos e armazenamento temporário de anexos. O processo de arranque do servidor executa as migrações; também é possível executar `npm run migrate` em `server/`.

O bundle do navegador é construído com `npm run build:web` em `server/`. A imagem Docker executa esse comando durante a construção. Não são necessárias variáveis de ambiente novas; continuam obrigatórias as variáveis já usadas pelo serviço, incluindo `DATABASE_URL`, `APP_ORIGIN` e `MFA_ENC_KEY`.

Os testes E2EE usam a base de dados descartável PGlite do runner `npm run test:isolated`; não aponte testes destrutivos para produção.

## Mensagens de áudio (expiração)

Os áudios são anexos reproduzíveis (`x-attachment-playback: replayable`) e podem ser ouvidos várias vezes pelo remetente e pelo destinatário. A contagem de 24 horas fica parada (`expires_at` nulo) enquanto o destinatário não reproduzir o áudio. Quando o destinatário começa a reproduzir, o cliente chama `POST /api/chats/:chatId/attachments/:id/played`; o servidor regista `first_played_at` e define `expires_at = agora + 24 h` (uma só vez; o remetente e terceiros não conseguem iniciar a contagem). Passadas as 24 h o áudio fica indisponível e a limpeza (a cada minuto) elimina-o. Áudios ainda sem mensagem associada continuam a expirar 24 h após o upload. O servidor só valida tamanho (máx. 10 MiB) e exige E2EE; o formato é validado no cliente, porque o conteúdo é cifrado.

## Gestão automática de chaves (revisão de dezembro de 2026)

- **Enviar nunca depende da recuperação.** Anexos e áudios só precisam das chaves do dispositivo, que se preparam sozinhas ao iniciar sessão. A chave de recuperação serve apenas para repor a identidade num dispositivo novo, perdido ou reautorizado.
- **Sem chaves novas em silêncio.** Uma cópia de recuperação existente nunca é substituída; só se cria uma quando não existe nenhuma. O cliente experimenta, por ordem, o campo manual, a chave em memória e a chave derivada da senha (um valor errado no campo já não bloqueia). A identidade privada só sai do dispositivo depois de a cópia ser confirmada como utilizável.
- **Dispositivo revogado = decisão do utilizador.** Nunca é reinscrito automaticamente. Em "Segurança avançada" aparece "Reautorizar este dispositivo" (confirma a senha). As chaves antigas ficam no dispositivo e continuam a decifrar mensagens antigas.
- **Dispositivos antigos sem chave de assinatura** já não bloqueiam a conversa: não são revogados nem apagados, ficam pendentes e atualizam-se no mesmo `device_id` quando o dispositivo entra. Registos revogados que já não validam são ignorados.
- **Recuperação automática, sem chaves à vista.** No uso normal a cópia de recuperação é criada e usada sozinha, protegida pela senha da conta; ninguém vê nem cola chaves. Se a sessão foi restaurada sem senha, a cópia fica para o próximo início de sessão e a identidade mantém-se no dispositivo até existir cópia. Limite conhecido: como o servidor recebe a senha no login, esta proteção depende de o servidor ser de confiança, e uma redefinição de senha ("Esqueci a senha") torna a cópia ilegível em dispositivos novos ou revogados.
- **Chave de recuperação própria (opcional, v2).** Quem quiser tirar essa dependência do servidor pode usar "Gerar chave própria (opcional)" em "Segurança avançada" (`PUT /api/e2ee/backup-v2`, migração 019). Mostra uma chave aleatória; a cópia antiga só é removida quando o utilizador cola a chave de volta para confirmar (`POST /api/e2ee/backup-legacy/remove`, pedido assinado pela identidade). Não é obrigatória nem aparece sem ser pedida.
- **Anexos.** Todos os anexos novos são reproduzíveis: a contagem de 24 h começa quando o destinatário os abre e, até lá, podem ser abertos outra vez e noutro dispositivo. Imagens e áudios recebidos carregam automaticamente. Anexos antigos de leitura única continuam a pedir clique.
- **Erros claros.** Falhas do próprio dispositivo já não são apresentadas como "o contacto tem de atualizar".
- **Service worker** com rede primeiro para HTML, JS e CSS, para ninguém ficar preso a uma versão antiga.

Teste do cliente (simulação com criptografia real e servidor falso): `node server/tests-client/e2ee-device-simulation.mjs`.
