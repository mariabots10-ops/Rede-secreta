import config from '../config.js';

// Não há integração SMS/WhatsApp configurada. Estados devolvidos:
//   NOT_CONFIGURED -> o administrador entrega o código por canal autorizado
//   SENT_DEV       -> só em desenvolvimento (SMS_PROVIDER=console), escreve no log
// Para ligar um fornecedor real, implementar aqui e devolver 'SENT' ou lançar erro.
export async function sendInviteSms(phone, code) {
  if (config.smsProvider === 'console') {
    if (config.isProd) throw new Error('SMS_PROVIDER=console é proibido em produção');
    console.log(`[DEV] convite para ${phone}: ${code}`);
    return 'SENT_DEV';
  }
  return 'NOT_CONFIGURED';
}
