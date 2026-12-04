from common import *
from playwright.sync_api import sync_playwright
logs, results = [], []
def ok(name, cond, extra=''):
    results.append((name, bool(cond))); print(('PASS ' if cond else 'FAIL ') + name + (f'  [{str(extra)[:200]}]' if extra and not cond else ''))
def click(pg, sel): pg.evaluate(f"document.querySelector('{sel}').click()")
def err(pg): return pg.inner_text('#chat-error').strip()
def wait_for(pg, js, t=10):
    end = time.time()+t
    while time.time()<end:
        if pg.evaluate(js): return True
        time.sleep(.3)
    return False
def chat_enabled(pg): return pg.evaluate("fetch('/api/chats',{credentials:'include'}).then(r=>r.json()).then(j=>j.chats[0].e2ee_enabled)")
def visible_text(pg): return pg.evaluate("document.body.innerText")
def msgs(pg): return pg.evaluate("[...document.querySelectorAll('#chat-messages .chat-message')].map(m=>m.innerText.replace(/\\s+/g,' '))")
def record_and_send(pg):
    pg.click('#chat-audio-button'); time.sleep(2)
    pg.click('#chat-audio-stop'); wait_for(pg, "!document.querySelector('#chat-audio-preview').classList.contains('hidden')")
    pg.click('#chat-compose-form button[type=submit]')
def send_text(pg, t):
    pg.fill('#chat-message-input', t); pg.click('#chat-compose-form button[type=submit]')
BAD = ['Guarde esta chave', 'Aprove', 'pedir ativação', 'Configurar e pedir', 'aprovação', 'Os áudios só podem']
with sync_playwright() as p:
    b = p.chromium.launch(args=ARGS)
    dev = p.devices['Pixel 7']
    mk = lambda: b.new_context(**dev, permissions=['microphone']).new_page()
    A, B, B2 = mk(), mk(), mk()
    login(A, 'ana_e2e', logs); open_chat(A); time.sleep(4)
    ok('Ana: painel de segurança fechado por defeito', not A.evaluate("document.querySelector('#chat-e2ee-advanced').open"))
    ok('Ana: sem avisos/pedidos de E2EE visíveis', not any(t in visible_text(A) for t in BAD), visible_text(A)[:300])
    ok('Ana: botão de áudio utilizável', not A.is_disabled('#chat-audio-button'))
    A.click('#chat-audio-button'); time.sleep(1.5)
    ok('contacto ainda sem a app: mensagem simples (sem protocolos)', 'ainda não abriu' in err(A), err(A))
    send_text(A, 'olá antes'); time.sleep(2)
    ok('texto envia-se mesmo assim', any('olá antes' in m for m in msgs(A)), msgs(A))
    # Bruno entra: a E2EE ativa-se sozinha
    login(B, 'bruno_e2e', logs); open_chat(B); time.sleep(4)
    ok('E2EE ativada automaticamente para a Ana (sem cliques)', wait_for(A, "fetch('/api/chats',{credentials:'include'}).then(r=>r.json()).then(j=>window.__en=j.chats[0].e2ee_enabled)||window.__en", 8) or chat_enabled(A))
    ok('E2EE ativada automaticamente para o Bruno', chat_enabled(B))
    ok('Bruno: sem avisos/pedidos de E2EE visíveis', not any(t in visible_text(B) for t in BAD))
    time.sleep(2)
    # áudio sem ativar nada
    record_and_send(A)
    ok('áudio chega ao Bruno sem qualquer ativação', wait_for(B, "document.querySelectorAll('[data-audio-load]').length===1", 12), err(A))
    B.click('[data-audio-load]')
    ok('Bruno reproduz o áudio', wait_for(B, "(()=>{const a=document.querySelector('#chat-messages audio');return a&&a.duration>0})()"))
    ok('contagem de 24h iniciada ao reproduzir', wait_for(B, "!!document.querySelector('.chat-audio-expiry')?.textContent.startsWith('Reproduzido')", 8))
    # texto cifrado
    send_text(A, 'segredo-1'); time.sleep(3)
    ok('texto cifrado chega decifrado ao Bruno', any('segredo-1' in m and 'Criptografada' in m for m in msgs(B)), msgs(B))
    # novo dispositivo do Bruno: restauro automático (chave derivada da palavra-passe)
    login(B2, 'bruno_e2e', logs); open_chat(B2); time.sleep(6)
    ok('novo dispositivo: sem pedir chave de recuperação', not any(t in visible_text(B2) for t in BAD), visible_text(B2)[:200])
    send_text(A, 'segredo-2'); time.sleep(3)
    ok('novo dispositivo lê mensagens novas', wait_for(B2, "[...document.querySelectorAll('#chat-messages .chat-message')].some(m=>m.innerText.includes('segredo-2'))", 12), msgs(B2))
    send_text(B2, 'do-telemovel-novo'); time.sleep(3)
    ok('novo dispositivo envia e a Ana lê', wait_for(A, "[...document.querySelectorAll('#chat-messages .chat-message')].some(m=>m.innerText.includes('do-telemovel-novo'))", 12), msgs(A))
    A.screenshot(path='auto_A.png')
    bad = [l for l in logs if 'pageerror' in l]
    ok('sem erros JavaScript não tratados', not bad, bad)
    print('\nOK %d/%d' % (sum(r[1] for r in results), len(results)))
    b.close()
