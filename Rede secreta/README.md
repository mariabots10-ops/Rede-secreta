# Classifield Network — plataforma web privada de comunicação

Estado: **backend funcional com hardening operacional, painel administrativo, gestão de candidaturas/contas e módulos de grupos/notificações.**

## Estrutura
```
server/   API REST + WebSocket (Node.js, Express 5, PostgreSQL)
web/      aplicação web ligada à API (HTML, CSS e JavaScript)
```

## Requisitos
Node.js 20 ou superior e PostgreSQL 14 ou superior.

## Produção e hardening
O backend já inclui:
- validação rígida do ambiente (`APP_ORIGIN`, `MFA_ENC_KEY`, `PROFILE_DATA_ENC_KEY`, `PROFILE_LOOKUP_HMAC_KEY` e `DATABASE_URL`),
- `helmet` com CSP para o shell web,
- healthcheck `/api/health` com verificação do PostgreSQL,
- painel administrativo básico em `/api/admin/overview` e `/api/admin/audit`,
- logging estruturado e encerramento limpo (`SIGTERM`/`SIGINT`),
- suporte a múltiplas origens (`ALLOWED_ORIGINS`) por ambiente.

O painel administrativo inclui revisão de candidaturas, gestão de convites, restrições reversíveis de contas e aprovação de pedidos de exclusão. Membros podem escolher um emoji de perfil, confirmar um endereço de email e solicitar a remoção da conta. A recuperação de senha só funciona para emails confirmados.

### Email, recuperação de senha e exclusão de conta

Configure no Render:
- `PROFILE_DATA_ENC_KEY`: chave hexadecimal aleatória de 32 bytes para cifrar dados de perfil com AES-256-GCM.
- `PROFILE_LOOKUP_HMAC_KEY`: chave hexadecimal aleatória de 32 bytes, independente da chave de cifragem, para busca e unicidade sem guardar email/telefone em claro.
- `TURBOSMTP_CONSUMER_KEY`, `TURBOSMTP_CONSUMER_SECRET` e `TURBOSMTP_FROM_EMAIL`: credenciais do Turbo SMTP e endereço remetente autorizado na conta.
- `TURBOSMTP_API_URL`: opcional; por padrão `https://api.turbo-smtp.com/api/v2/mail/send`. O endpoint EU suportado é `https://api.eu.turbo-smtp.com/api/v2/mail/send`.
- O Turbo SMTP é usado quando as três variáveis de credenciais estão configuradas. Se nenhuma estiver definida, o projeto mantém o fallback SMTP legado. Uma configuração parcial do Turbo SMTP impede o arranque para evitar fallback silencioso.
- `SMTP_HOST`, `SMTP_PORT` e `SMTP_SECURE`: servidor SMTP (`587` e `0` para STARTTLS ou `465` e `1` para TLS implícito).
- `SMTP_USER` e `SMTP_PASS`: credenciais opcionais, mas devem ser definidas em conjunto.
- `EMAIL_FROM`: remetente autorizado pelo servidor SMTP legado, por exemplo `Rede Secreta <acesso@seudominio.com>`.

O Turbo SMTP usa os cabeçalhos `consumerKey` e `consumerSecret` (a chave precisa da permissão **HTTP API Sending**), envia `content` em texto simples e `html_content` em HTML; não há credenciais no frontend. Pedidos ao serviço têm timeout de 10 segundos, não são repetidos automaticamente e erros/logs não incluem respostas brutas nem credenciais. Um remetente rejeitado gera um erro operacional explícito; confirme a autorização do endereço no painel Turbo SMTP. Pedidos de reenvio/recuperação têm limite de três por hora por IP e cooldown transacional de um minuto por conta para evitar mensagens duplicadas. O limite por IP usa o armazenamento em memória de cada instância; o cooldown por conta é protegido por transação na base de dados.

No Render, adicione as três credenciais Turbo SMTP como variáveis privadas/secretas e defina `TURBOSMTP_FROM_EMAIL` com um remetente autorizado no painel Turbo SMTP. Mantenha `TURBOSMTP_API_URL` no endpoint global indicado acima, ou use o endpoint EU. Após guardar, publique um novo deploy. Não é necessária migração de base de dados.

Sem Turbo SMTP ou SMTP configurado, cadastro e perfil continuam disponíveis, mas não é possível enviar confirmação ou recuperação. Tokens de confirmação e recuperação duram 30 minutos, são de uso único e guardados apenas como hash. A alteração de senha encerra as sessões existentes. O pedido de recuperação mantém sempre a mesma resposta pública, independentemente de o endereço existir.

O membro solicita a exclusão na página **O meu perfil**. Um administrador aprova ou recusa o pedido em **Administração → Exclusões pendentes**. A aprovação desativa e anonimiza os dados de perfil e candidatura, remove o membro dos grupos, encerra as sessões e mantém a auditoria necessária. As mensagens do membro passam a aparecer como removidas.

### Contactos privados e convites diretos

Uma conta ativa pode gerar um convite privado de uso único em **Contactos**. O convidado pode criar uma conta `PRIVATE_CONTACT` com nome visível, utilizador e senha, ou aceitar o código com uma conta existente. O cadastro externo não cria candidatura, não exige email/SMS e não concede acesso à comunidade nem ao diretório de membros.

Cada aceitação estabelece uma relação direta entre duas contas. A lista de contactos, a criação de conversas e o acesso ao histórico privado verificam essa relação no servidor; não há acesso transitivo. Contas existentes com conversas privadas são migradas como contactos diretos para preservar o acesso já estabelecido. O titular pode remover uma relação, o que também retira a conversa da lista e impede novas consultas ao histórico.

Em **Conversas**, os contactos podem enviar mensagens, responder, reagir, editar mensagens ainda não lidas e apagar para si ou para todos. As ações privadas verificam a relação e a participação no servidor. Mensagens e anexos E2EE só são ativados depois da aprovação de ambos os contactos; mensagens antigas permanecem inalteradas. Consulte [E2EE-ANEXOS.md](./E2EE-ANEXOS.md) para o protocolo, recuperação e limitações de segurança.

Os convites administrativos expiram após 48 horas por padrão. `CONTACT_INVITE_TTL_HOURS` controla a validade dos novos convites privados (72 horas por padrão). Como email e telefone são opcionais, a recuperação de senha por email não está disponível para um contacto que não associe e confirme um endereço.

### Aplicação Android e notificações Pushy

O projeto Android em [android/](./android/) usa o identificador obrigatório `com.classifieldnetwor.app`, abre o site atual numa WebView e integra Pushy sem Firebase. O ícone e o splash são derivados de [logo/logo.png](./logo/logo.png). A configuração, compilação, limitações de entrega e testes em dispositivo estão documentados em [android/README.md](./android/README.md).

No Render, defina `PUSHY_APP_ID` e `PUSHY_SECRET_API_KEY` no backend. A chave secreta não deve ser colocada no APK nem no frontend. A migração `011_push_devices.sql` é aplicada automaticamente pelo migrador existente durante o arranque do backend.

## Instalação (desenvolvimento)
```bash
cd server
npm install
npm run build:web
cp .env.example .env            # preencher DATABASE_URL, APP_ORIGIN, ALLOWED_ORIGINS e as três chaves de 32 bytes
npm run migrate                 # cria as tabelas
SEED_ADMIN_USERNAME=admin SEED_ADMIN_PASSWORD='uma-palavra-passe-longa' npm run seed
npm start
```
O primeiro SUPER_ADMIN tem de ativar a MFA (`/api/auth/mfa/setup` e `/enable`) antes de gerir convites.

## Testes
Usam uma base de dados PostgreSQL própria, que é **apagada e recriada** em cada execução. O nome tem de conter "test" e o host tem de ser local. Nunca aponte os testes para uma base de produção.
```bash
cd server
npm run test:isolated
```
O comando inicia um PostgreSQL descartável em WASM (PGlite), escutando somente em loopback, configura `DATABASE_URL` exclusivamente para a base de testes e encerra o processo ao terminar. Também pode executar `npm test` com uma instância local de testes já preparada e `DATABASE_URL` local. A execução isolada desta entrega passou os 63 testes, incluindo autorização, mensagens privadas, anexos/E2EE, presença, email, administração e dispositivos/notificações Pushy. A validação final de compatibilidade ainda deve incluir a versão de PostgreSQL usada em produção.

## Deploy pronto (produção)
Estes ficheiros dão um arranque real em ambiente de produção:
- `server/.env.production.example` — variáveis de produção
- `server/Dockerfile` — imagem da API
- `server/docker-compose.production.yml` — PostgreSQL + app em um único comando
- `server/nginx.conf` — TLS/NGINX reverse proxy de exemplo

### 1) Preparar ambiente
```bash
cd server
cp .env.production.example .env.production
# editar APP_ORIGIN, ALLOWED_ORIGINS, DATABASE_URL, MFA_ENC_KEY, PROFILE_DATA_ENC_KEY, PROFILE_LOOKUP_HMAC_KEY, credenciais de email e senha do PostgreSQL
# alternativamente, configurar SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS e EMAIL_FROM
```

### 2) Gerar as chaves de cifragem
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Gere três valores diferentes para `MFA_ENC_KEY`, `PROFILE_DATA_ENC_KEY` e `PROFILE_LOOKUP_HMAC_KEY`. Mantenha-os em variáveis secretas e em backups seguros: perder as chaves de perfil impede descriptografar os dados existentes.

### 3) Subir em produção
```bash
cd server
export POSTGRES_PASSWORD='sua-senha-forte'
export APP_ORIGIN='https://app.seudominio.com'
export ALLOWED_ORIGINS='https://app.seudominio.com'
docker compose --env-file .env.production -f docker-compose.production.yml up -d --build
```
O contexto Docker é a raiz do repositório, para incluir `web/`; no Render, use a raiz do repositório como contexto e `server/Dockerfile` como Dockerfile.

### 4) Inicializar admin
```bash
docker compose --env-file .env.production -f docker-compose.production.yml exec app npm run seed
```

### 5) Configurar NGINX / TLS
- colocar o `nginx.conf` num host com TLS e apontar `server_name` para o domínio real
- garantir `APP_ORIGIN` e `ALLOWED_ORIGINS` iguais ao domínio externo
- ativar `TRUST_PROXY=1`
- deixar o backend só em localhost:3000, sem expor diretamente à internet

### 6) Check de saúde
```bash
curl https://app.seudominio.com/api/health
```

## Notas
- `argon2` usa binários pré-compilados; em Android/Termux pode ser preciso compilar.
- Em produção: HTTPS obrigatório, `NODE_ENV=production`, `TRUST_PROXY=1` atrás de proxy, `APP_ORIGIN` com https, `SESSION_COOKIE_SECURE=1`.
- O serviço já está pronto para ser colocado em produção em infraestrutura real, mas ainda exige monitorização, backups e validação de browser para operação 24/7.
